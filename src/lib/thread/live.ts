// What the server says about a session that runs now, and which request of the
// log a question in its list is. Pure.

import type {
  AgentPermissionRequestPayload,
  AgentSessionStartedPayload,
  OpenPermission,
  OpenTurn,
  TrustTier,
} from "#lib/agent-events";
import { fields, text } from "#lib/recorder/payload";
import { CODEX_ASKS, type PermissionRequest } from "#lib/recorder/recording";

/**
 * The part of a live session that the threads read. An entry of the
 * agent-session store fits it as it is; the store's own type also holds what
 * only its merging of the list and the events needs. The optional fields stay
 * undefined until the server's list, or an event, has said them.
 */
export interface LiveSession extends AgentSessionStartedPayload {
  readonly trustTier?: TrustTier | null | undefined;
  /** Null when no turn runs. */
  readonly turn?: OpenTurn | null | undefined;
  readonly openPermissions?: readonly OpenPermission[] | undefined;
}

/** What tells one question from another. `seq` is null while the log has not acknowledged it. */
type AskName = Pick<AgentPermissionRequestPayload, "requestId" | "turnId"> &
  Pick<OpenPermission, "seq">;

/** Above every seq of a log. */
const UNLOGGED = 2 ** 52;

/**
 * What stands for the seq of a question that the log has not acknowledged: the
 * same for each time the server names it, and another for another question.
 */
export function unloggedSeq({ requestId, turnId }: AskName, worker: string): number {
  let hash = 0x811c9dc5;
  for (const letter of `${worker} ${turnId} ${requestId}`) {
    hash = Math.imul(hash ^ (letter.codePointAt(0) ?? 0), 0x01000193) >>> 0;
  }
  return UNLOGGED + hash;
}

/** Whether `request` has an event in the log, so that all of it can be read. */
export const isLogged = ({ seq }: Pick<PermissionRequest, "seq">): boolean => seq < UNLOGGED;

/** The turn that asked. A recorded request's `turn` is its worker's: a sub-agent's own stands in the input. */
const askedIn = ({ tool, input, turn }: PermissionRequest): string | null =>
  (CODEX_ASKS.has(tool) ? text(fields(input).turnId) : null) ?? turn;

/** Whether `ask` is `request`. The id alone does not say it: Codex counts from 0 again in every process. */
export function isAsk(ask: AskName, request: PermissionRequest): boolean {
  if (ask.seq !== null) return ask.seq === request.seq;
  return ask.requestId === request.requestId && ask.turnId === askedIn(request);
}

/**
 * Whether `ask` is a newer question with the id of `request`, whose process is
 * then gone. One without a seq is newer than all that the log holds.
 */
export function replaces(ask: AskName, request: PermissionRequest): boolean {
  if (ask.requestId !== request.requestId) return false;
  return ask.seq === null ? !isAsk(ask, request) : ask.seq > request.seq;
}
