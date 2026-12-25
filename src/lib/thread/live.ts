// What the server says about a session that runs now.

import type { AgentSessionStartedPayload, TrustTier } from "#lib/agent-events";

/** An entry of the agent-session store fits it as it is. The optional fields stay undefined while no source fills them. */
export interface LiveSession extends AgentSessionStartedPayload {
  readonly trustTier?: TrustTier | null | undefined;
  /** Undefined while nobody has said; null when no turn runs. */
  readonly turn?:
    | { readonly turnId: string; readonly startedAtMs: number; readonly cancelling: boolean }
    | null
    | undefined;
  readonly openPermissions?: readonly OpenPermission[] | undefined;
}

/** A question the server says is open. No command lists these yet. */
export interface OpenPermission {
  readonly requestId: string;
  /** The seq of its event; null while the log has not acknowledged it. */
  readonly seq: number | null;
  readonly turnId: string;
  readonly tool: string;
  readonly input: unknown;
  /** The input was cut: only the event holds the whole of it. */
  readonly inputTruncated: boolean;
  readonly message?: string | null | undefined;
  readonly askedAtMs: number;
  /** Absent when the provider waits for as long as it takes (Codex). */
  readonly expiresAtMs?: number | null | undefined;
}
