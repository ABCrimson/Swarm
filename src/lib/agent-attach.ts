/**
 * What a client that attaches late reads for itself. The events it missed are
 * not replayed, so the server's list says which sessions run, what each one is
 * doing and what it is asking. `#lib/whole-request` completes a listed question
 * that is not all there.
 *
 * @module agent-attach
 */

import { toast } from "sonner";
import { listAgentSessions } from "#lib/tauri";
import { RpcConnectionLostError } from "#lib/transport";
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

/**
 * Asks the list what became of a command that failed with `error` after it may
 * have arrived. Where the connection went with the reply nothing is asked: the
 * list is read once the stream is attached again.
 */
export function listAfterLoss(error: unknown): void {
  if (!(error instanceof RpcConnectionLostError)) {
    void attachSessions(new AbortController().signal);
  }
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
