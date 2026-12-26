/**
 * What a listed question lacks (an input cut for the list, a file change whose
 * patch is on an earlier call), read from the event log before anyone can allow
 * it. Only a chat needs it, so it is no part of the first screen.
 *
 * @module whole-request
 */

import * as z from "zod";
import {
  type AgentPermissionRequestPayload,
  AgentPermissionRequestPayloadSchema,
  type AgentToolCallPayload,
  AgentToolCallPayloadSchema,
} from "#lib/agent-events";
import { type DomainEvent, DomainEventSchema } from "#lib/event-bus";
import { patchIn } from "#lib/recorder/payload";
import { invoke } from "#lib/tauri";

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
 * The call that the file change asked for at `seq` names by `toolUseId`, among the
 * events before it (`patchIn`); `null` when none is there or it names no changes:
 * another one with its id is another call. `several` when nothing tells which.
 */
export async function readPatchCall(
  seq: number,
  { workerId, turnId, input }: Pick<AgentPermissionRequestPayload, "workerId" | "turnId" | "input">,
  toolUseId: string,
): Promise<{ readonly seq: number; readonly payload: AgentToolCallPayload } | "several" | null> {
  const events = await eventsSince(Math.max(0, seq - PATCH_WINDOW), PATCH_WINDOW);
  const ask = { seq, worker: workerId, turn: turnId, call: toolUseId, input };
  const call = patchIn(events, ask);
  if (call === "several") return call;
  const payload = AgentToolCallPayloadSchema.safeParse(call?.payload);
  if (call === undefined || !payload.success || changesOf(payload.data.input) === null) return null;
  return { seq: call.seq, payload: payload.data };
}
