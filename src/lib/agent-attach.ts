/**
 * What a client that attaches late reads for itself. The events it missed are
 * not replayed, so the server's list says which sessions run, what each one is
 * doing and what it is asking; and a listed question that is not all there (an
 * input cut for the list, a file change whose patch is on an earlier call) is
 * completed from the event log before anyone can allow it.
 *
 * @module agent-attach
 */

import { toast } from "sonner";
import * as z from "zod";
import {
  type AgentPermissionRequestPayload,
  AgentPermissionRequestPayloadSchema,
  type AgentToolCallPayload,
  AgentToolCallPayloadSchema,
} from "#lib/agent-events";
import { type DomainEvent, DomainEventSchema } from "#lib/event-bus";
import { invoke, listAgentSessions } from "#lib/tauri";
import { useAgentSessionStore } from "#store/agent-sessions";

/** The waits before each try after the first; five, as the event bus's backfill has. */
export const RETRY_WAITS_MS: readonly number[] = [250, 500, 1000, 2000, 4000];

/** Resolves after `ms`, or at once when `signal` aborts. */
export function pause(ms: number, signal: AbortSignal): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const done = (): void => {
    clearTimeout(timer);
    signal.removeEventListener("abort", done);
    resolve();
  };
  const timer = setTimeout(done, ms);
  if (signal.aborted) done();
  else signal.addEventListener("abort", done);
  return promise;
}

let reading: Promise<boolean> | null = null;

/** The one toast that says the list could not be read; any answer takes it away. */
const UNREAD_TOAST = "agent-list-unread";

/**
 * Reads the server's session list into the store; `true` once it is there.
 * Calls that overlap share one read. A server without the command changes
 * nothing and gives `false`; a failed read rejects.
 */
export function readSessionList(): Promise<boolean> {
  reading ??= listAgentSessions()
    .then((list) => {
      toast.dismiss(UNREAD_TOAST);
      if (list !== null) useAgentSessionStore.getState().hydrate(list);
      return list !== null;
    })
    .finally(() => {
      reading = null;
    });
  return reading;
}

/**
 * Reads the list for a client that has just attached, trying again while it
 * fails. When no try succeeds a toast says so and offers another round: without
 * the list the page looks as if no agent ran and none were asking.
 */
export async function attachSessions(signal: AbortSignal): Promise<void> {
  for (const wait of [0, ...RETRY_WAITS_MS]) {
    if (wait > 0) await pause(wait, signal);
    if (signal.aborted) return;
    try {
      await readSessionList();
      return;
    } catch (err) {
      console.warn("agent-attach: the session list could not be read", err);
    }
  }
  sayUnread(signal, false);
}

/**
 * Shows the toast. Its button stays while another round runs (`retrying`), so
 * the press keeps its focus and is seen to do something; the read takes the
 * toast down.
 */
function sayUnread(signal: AbortSignal, retrying: boolean): void {
  toast.error("Running Agents Could Not Be Read", {
    id: UNREAD_TOAST,
    description: "An Agent May Be Waiting For An Answer That Is Not Shown Here.",
    duration: Number.POSITIVE_INFINITY,
    action: {
      label: retrying ? "Retrying…" : "Retry",
      onClick: (event) => {
        // Sonner removes the toast after an action that does not prevent it.
        event.preventDefault();
        if (retrying) return;
        sayUnread(signal, true);
        void attachSessions(signal);
      },
    },
  });
}

/** How far before a request its file change's call is looked for: one server page. */
const PATCH_WINDOW = 5000;

async function eventsSince(afterSeq: number, limit: number): Promise<readonly DomainEvent[]> {
  return z.array(DomainEventSchema).parse(await invoke("events_since", { afterSeq, limit }));
}

/** The request event at `seq`, whole; `null` when the log holds something else there. */
export async function readWholeRequest(
  seq: number,
  ask: Pick<AgentPermissionRequestPayload, "workerId" | "turnId" | "requestId">,
): Promise<AgentPermissionRequestPayload | null> {
  const [event] = await eventsSince(seq - 1, 1);
  if (event?.seq !== seq || event.type !== "agent_permission_request") return null;
  const payload = AgentPermissionRequestPayloadSchema.parse(event.payload);
  const same =
    payload.workerId === ask.workerId &&
    payload.turnId === ask.turnId &&
    payload.requestId === ask.requestId;
  return same ? payload : null;
}

/**
 * The changes a Codex `fileChange` call names, or `null` when it names none:
 * the field is left out, empty, or `null`, as the adapter logs an item that
 * came without it. Allow must not stand beside such a call, so the chat and
 * the read of the log both go by this.
 */
export function changesOf(input: unknown): readonly unknown[] | null {
  const changes =
    typeof input === "object" && input !== null && "changes" in input ? input.changes : null;
  return Array.isArray(changes) && changes.length > 0 ? changes : null;
}

/**
 * The newest call `toolUseId` of a worker's turn among the events before `seq`;
 * `null` when none is there or it names no changes: an older one with its id is
 * another call.
 */
export async function readPatchCall(
  seq: number,
  { workerId, turnId }: Pick<AgentToolCallPayload, "workerId" | "turnId">,
  toolUseId: string,
): Promise<{ readonly seq: number; readonly payload: AgentToolCallPayload } | null> {
  const events = await eventsSince(Math.max(0, seq - PATCH_WINDOW), PATCH_WINDOW);
  for (const event of events.toReversed()) {
    if (event.type !== "agent_tool_call" || event.seq >= seq) continue;
    const payload = AgentToolCallPayloadSchema.safeParse(event.payload);
    if (!payload.success) continue;
    const { data } = payload;
    if (data.workerId === workerId && data.turnId === turnId && data.toolUseId === toolUseId) {
      return changesOf(data.input) === null ? null : { seq: event.seq, payload: data };
    }
  }
  return null;
}

/** How long after a question's deadline the list is read, how often again, and how many times. */
const DEADLINE_MARGIN_MS = 1000;
const DEADLINE_WAIT_MS = 30_000;
const DEADLINE_READS = 20;

/**
 * Reads the list again once the server should have denied a question
 * unanswered. A server that records how a question ended closes the row by
 * itself; the log of an older one holds only the tool's failed result, which
 * does not name the request. The server decides, not this page's clock: its own may be
 * behind, and its timer stands still while the machine sleeps. So it is asked
 * again while it still lists the question, over the ten minutes a question
 * has. Ends when `signal` aborts: the row closed.
 */
export async function readAfterDeadline(expiresAtMs: number, signal: AbortSignal): Promise<void> {
  await pause(Math.max(0, expiresAtMs + DEADLINE_MARGIN_MS - Date.now()), signal);
  for (let reads = 0; reads < DEADLINE_READS && !signal.aborted; reads += 1) {
    await readSessionList().catch((err: unknown) => {
      console.warn("agent-attach: the session list could not be read", err);
    });
    await pause(DEADLINE_WAIT_MS, signal);
  }
}
