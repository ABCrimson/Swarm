/**
 * What a listed question lacks (an input or a message cut for the list), read
 * from the event log before anyone can allow it. Only a chat needs it, so it is
 * no part of the first screen.
 *
 * @module whole-request
 */

import * as z from "zod";
import {
  type AgentPermissionRequestPayload,
  AgentPermissionRequestPayloadSchema,
} from "#lib/agent-events";
import { DomainEventSchema } from "#lib/event-bus";
import { invoke } from "#lib/tauri";

/** The request event at `seq`, whole; `null` when the log holds something else there. */
export async function readWholeRequest(
  seq: number,
  ask: Pick<AgentPermissionRequestPayload, "workerId" | "turnId" | "requestId">,
): Promise<AgentPermissionRequestPayload | null> {
  const read = await invoke("events_since", { afterSeq: seq - 1, limit: 1 });
  const [event] = z.array(DomainEventSchema).parse(read);
  if (event?.seq !== seq || event.type !== "agent_permission_request") return null;
  const payload = AgentPermissionRequestPayloadSchema.parse(event.payload);
  const same =
    payload.workerId === ask.workerId &&
    payload.turnId === ask.turnId &&
    payload.requestId === ask.requestId;
  return same ? payload : null;
}
