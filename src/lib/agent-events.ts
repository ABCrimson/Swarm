/**
 * Zod schemas for the `agent_*` event family and the agent command
 * results — the webview side of the provider-adapter layer
 * (`crates/swarm-core/src/agent/`, payloads emitted from
 * `crates/swarm-core/src/events/emitter.rs`).
 *
 * `#lib/event-bus` validates each agent-session payload against these
 * schemas (registered in `#lib/event-payloads`, which holds the inline
 * schema for `agent_turn_started`) before handing it to a typed
 * `onEvent` subscriber such as `#hooks/useAgentSessionEvents`; a payload
 * of unexpected shape is logged and withheld, never trusted via `as`.
 *
 * Field names are camelCase, mirroring the Rust structs'
 * `#[serde(rename_all = "camelCase")]`; closed enums mirror their Rust
 * `#[serde(rename_all = "snake_case")]` variants. `agent-events.contract.test.ts`
 * checks both against the Rust source, so a field or variant added on
 * either side without the other fails the test suite.
 *
 * @module agent-events
 */

import * as z from "zod";

// ── Enums ────────────────────────────────────────────

/** Mirrors Rust's `ProviderId` (`agent/adapter.rs`). */
export const ProviderIdSchema = z.enum([
  "claude_code",
  "codex",
  "open_code",
  "gemini",
  "webview_anthropic",
]);
export type ProviderId = z.infer<typeof ProviderIdSchema>;

/** Title Case display label per provider — the one list every provider-naming UI uses. */
export const PROVIDER_LABELS: Readonly<Record<ProviderId, string>> = {
  claude_code: "Claude Code",
  codex: "Codex",
  open_code: "Open Code",
  gemini: "Gemini",
  webview_anthropic: "Webview Anthropic",
};

/** Mirrors Rust's `CancelGranularity`. */
export const CancelGranularitySchema = z.enum(["kill_only", "graceful"]);

/** Mirrors Rust's `PermissionDecision`. */
export const PermissionDecisionSchema = z.enum(["allow", "deny"]);
export type PermissionDecision = z.infer<typeof PermissionDecisionSchema>;

/** Mirrors Rust's `AgentTurnStatus`. */
export const AgentTurnStatusSchema = z.enum(["ok", "error"]);

/** Mirrors Rust's `ResolvedBy`: what ended a question. */
export const ResolvedBySchema = z.enum([
  "user",
  "timeout",
  "turn_cancelled",
  "provider",
  "turn_ended",
  "session_closed",
]);
export type ResolvedBy = z.infer<typeof ResolvedBySchema>;

/**
 * The spawn-time trust dial, mirroring Rust's `TrustTier`
 * (`agent/adapter.rs`). Each adapter maps the three tokens onto its
 * provider's own permission vocabulary, and neither mapping can express
 * a bypass-everything mode.
 */
export const TrustTierSchema = z.enum(["restricted", "standard", "write_enabled"]);
export type TrustTier = z.infer<typeof TrustTierSchema>;

// ── Capabilities & probe ─────────────────────────────

/**
 * Mirrors Rust's `Capabilities`: what a provider can honestly promise,
 * each flag measured rather than assumed. A UI disables — never
 * silently no-ops — an affordance a session reports as unsupported.
 */
export const CapabilitiesSchema = z.object({
  partialDeltas: z.boolean(),
  resume: z.boolean(),
  nativeCost: z.boolean(),
  permissionModes: z.array(z.string()),
  cancelGranularity: CancelGranularitySchema,
  /** Sending during a turn interrupts it; otherwise the new turn queues behind it. */
  interruptMidturn: z.boolean(),
  worktreeAware: z.boolean(),
  /**
   * The provider blocks on an `agent_permission_request` until it is
   * answered with `agentPermissionRespond` (`#lib/tauri`). When `false`,
   * the event reports a decision the provider already made.
   */
  interactivePermissions: z.boolean(),
});
export type Capabilities = z.infer<typeof CapabilitiesSchema>;

/**
 * The `agent_probe` command's result (Rust's `ProbeReport`). `detail` is
 * always human-readable and never a credential.
 */
export const ProbeReportSchema = z.object({
  available: z.boolean(),
  version: z.string().nullish(),
  detail: z.string().nullish(),
});
export type ProbeReport = z.infer<typeof ProbeReportSchema>;

// ── Event payloads ───────────────────────────────────

/** `agent_session_started`. */
export const AgentSessionStartedPayloadSchema = z.object({
  workerId: z.uuid(),
  provider: ProviderIdSchema,
  sessionKey: z.string(),
  model: z.string(),
  cwd: z.string(),
  /** `true` when that is the user's home folder, which is no project. */
  inHome: z.boolean().nullish(),
  capabilities: CapabilitiesSchema,
  /** Absent on rows of older builds. */
  trustTier: TrustTierSchema.nullish(),
  /** `true` when the session continues an earlier conversation. */
  resumed: z.boolean().nullish(),
});
export type AgentSessionStartedPayload = z.infer<typeof AgentSessionStartedPayloadSchema>;

/**
 * `agent_turn_requested`: a person's message, on disk before it was queued.
 * `prompt` is its text, redacted, and absent on a row of a build that kept
 * none; `truncated` says it is only the start.
 */
export const AgentTurnRequestedPayloadSchema = z.object({
  workerId: z.uuid(),
  requestId: z.uuid(),
  clientRequestId: z.string().nullish(),
  prompt: z.string().nullish(),
  promptBytes: z.int().nonnegative().nullish(),
  truncated: z.boolean().nullish(),
});
export type AgentTurnRequestedPayload = z.infer<typeof AgentTurnRequestedPayloadSchema>;

/**
 * `agent_turn_dispatched`: the message is handed to the provider; the turn's
 * first event. One without a `requestId` starts a turn that Codex runs by
 * itself, and a message that joins it adds a second one.
 */
export const AgentTurnDispatchedPayloadSchema = z.object({
  workerId: z.uuid(),
  turnId: z.string(),
  requestId: z.uuid().nullish(),
});
export type AgentTurnDispatchedPayload = z.infer<typeof AgentTurnDispatchedPayloadSchema>;

/**
 * `agent_turn_delta` — ephemeral: never persisted or replayed, so a
 * consumer that misses one cannot recover it; the finalized
 * `agent_block` supersedes it. With `restart` the provider makes its request
 * again: what the turn has streamed and no `agent_block` holds is void, and
 * `text` is empty.
 */
export const AgentTurnDeltaPayloadSchema = z.object({
  workerId: z.uuid(),
  turnId: z.string(),
  blockIndex: z.int().nonnegative(),
  kind: z.string(),
  text: z.string(),
  restart: z.boolean().nullish(),
});
export type AgentTurnDeltaPayload = z.infer<typeof AgentTurnDeltaPayloadSchema>;

/**
 * `agent_block` — a finalized content block (the persisted counterpart of
 * `agent_turn_delta`). A `partial` one was never completed: its turn ended
 * first, or Codex went on to another item under the same id, and `content`
 * holds the words that had streamed by then.
 */
export const AgentBlockPayloadSchema = z.object({
  workerId: z.uuid(),
  turnId: z.string(),
  blockIndex: z.int().nonnegative(),
  kind: z.string(),
  content: z.unknown(),
  partial: z.boolean().nullish(),
});
export type AgentBlockPayload = z.infer<typeof AgentBlockPayloadSchema>;

/** `agent_tool_call`. */
export const AgentToolCallPayloadSchema = z.object({
  workerId: z.uuid(),
  turnId: z.string(),
  toolUseId: z.string(),
  name: z.string(),
  input: z.unknown(),
});
export type AgentToolCallPayload = z.infer<typeof AgentToolCallPayloadSchema>;

/** `agent_tool_result` — `toolUseId` correlates it with its `agent_tool_call`. */
export const AgentToolResultPayloadSchema = z.object({
  workerId: z.uuid(),
  turnId: z.string(),
  toolUseId: z.string(),
  isError: z.boolean(),
  content: z.unknown(),
});
export type AgentToolResultPayload = z.infer<typeof AgentToolResultPayloadSchema>;

/**
 * `agent_permission_request` — the only permission-gating surface. Two
 * kinds, told apart by `suggestedDecision`:
 * - absent: a pending question from a session with
 *   `capabilities.interactivePermissions` (Codex's approval requests,
 *   Claude Code's `can_use_tool` asks), answered through
 *   `agent_permission_respond`; the provider blocks until it is answered
 *   (Claude Code denies an ask nobody answers within 10 minutes);
 * - `"deny"`: a report of a denial the provider already made (Claude
 *   Code), classified by `denialSubclass` when possible (`mode`,
 *   `ungranted_write`, `redirection_guard` — free-form
 *   provider-observed text, not a closed set). It needs no answer.
 *
 * A provider's auto-approve list is never surfaced here, and its
 * absence is not a denial.
 *
 * Optional fields are omitted on the wire when unset but accepted as
 * `null` too.
 */
export const AgentPermissionRequestPayloadSchema = z.object({
  workerId: z.uuid(),
  turnId: z.string(),
  requestId: z.string(),
  /**
   * The provider's id of the call it is about, which `agent_tool_call` has too
   * where the call is recorded (a Claude Code sub-agent's is not). Absent for
   * Codex, whose `input` names it as `itemId`, and in rows of older builds.
   */
  toolUseId: z.string().nullish(),
  tool: z.string(),
  /**
   * What the tool would be given. A `fileChange` of Codex's has the whole patch in `changes`, as its
   * `agent_tool_call` has it: Codex names only the item, and the adapter adds the patch that runs under that
   * id. Without them (a sub-agent's question, a log of an older build) nobody can say what Allow would allow.
   */
  input: z.unknown(),
  suggestedDecision: PermissionDecisionSchema.nullish(),
  denialSubclass: z.string().nullish(),
  /**
   * Human-readable text: the provider's denial message (SWARM's own
   * `Not Supported By The SWARM Host` when SWARM refused the ask), or the
   * dialog text of a pending request.
   */
  message: z.string().nullish(),
  /** When SWARM denies an unanswered question, Unix ms; absent when nothing does (Codex), and on a report. */
  expiresAtMs: z.int().nullish(),
});
export type AgentPermissionRequestPayload = z.infer<typeof AgentPermissionRequestPayloadSchema>;

/**
 * `agent_permission_resolved`: a question's one ending. `decision` comes with `by: "user"` alone; a `note` with
 * `by: "provider"` says why SWARM declined it by itself.
 */
export const AgentPermissionResolvedPayloadSchema = z.object({
  workerId: z.uuid(),
  turnId: z.string(),
  requestId: z.string(),
  decision: PermissionDecisionSchema.nullish(),
  by: ResolvedBySchema,
  note: z.string().nullish(),
});
export type AgentPermissionResolvedPayload = z.infer<typeof AgentPermissionResolvedPayloadSchema>;

/**
 * `agent_turn_settled` — exactly once per turn, on success and on an
 * ungraceful child exit alike. `costUsd`/`usage` are `null` on a
 * synthesized (kill-path) settlement: honestly absent, never estimated.
 */
export const AgentTurnSettledPayloadSchema = z.object({
  workerId: z.uuid(),
  turnId: z.string(),
  status: AgentTurnStatusSchema,
  error: z.string().nullish(),
  costUsd: z.number().nullish(),
  usage: z.unknown().nullish(),
  durationMs: z.int().nonnegative(),
  numTurns: z.int().nonnegative().nullish(),
  /** `true` when a person stopped the turn: Stop, a kill, the app closing. A crash is not one. */
  cancelled: z.boolean().nullish(),
  /** The `requestId` of the `agent_turn_requested` this ends. */
  requestId: z.uuid().nullish(),
});
export type AgentTurnSettledPayload = z.infer<typeof AgentTurnSettledPayloadSchema>;

/**
 * Whether a settle has the shape of one that ends a message which never became
 * a turn: an error that names its message and tells of no work. It is one unless
 * its turn has another event. `may_be_unsent` in `git/causal.rs` is its twin.
 */
export function mayBeUnsent(
  settle: {
    readonly [field in keyof AgentTurnSettledPayload]?: unknown;
  },
): boolean {
  const { requestId, status, costUsd, numTurns, durationMs } = settle;
  return (
    requestId != null &&
    status === "error" &&
    costUsd == null &&
    numTurns == null &&
    (durationMs ?? 0) === 0
  );
}

/** Mirrors Rust's `ModelChangeScope`. */
export const ModelChangeScopeSchema = z.enum(["session", "turn"]);

/**
 * `agent_model_changed`: the provider answers with another model than the
 * session started on. Scope `session` (a Claude Code refusal fallback) holds
 * for every later turn; `turn` (a Codex reroute) holds for `turnId` alone.
 */
export const AgentModelChangedPayloadSchema = z.object({
  workerId: z.uuid(),
  turnId: z.string().nullish(),
  from: z.string(),
  to: z.string(),
  scope: ModelChangeScopeSchema,
  /** The provider's own reason; free-form, not a closed set. */
  reason: z.string(),
});
export type AgentModelChangedPayload = z.infer<typeof AgentModelChangedPayloadSchema>;

/** `agent_session_exited`. */
export const AgentSessionExitedPayloadSchema = z.object({
  workerId: z.uuid(),
  exitCode: z.int().nullish(),
  signal: z.string().nullish(),
});

// ── The list a client reads when it attaches ─────────

/** Mirrors Rust's `TurnSlots`: turns running and waiting under the concurrency limit. */
export const TurnSlotsSchema = z.object({
  limit: z.int().nonnegative(),
  running: z.int().nonnegative(),
  queued: z.int().nonnegative(),
});
export type TurnSlots = z.infer<typeof TurnSlotsSchema>;

/** Mirrors Rust's `OpenTurn`: the turn a session runs now. */
export const OpenTurnSchema = z.object({
  turnId: z.string(),
  startedAtMs: z.int(),
  cancelling: z.boolean(),
});
export type OpenTurn = z.infer<typeof OpenTurnSchema>;

/**
 * Mirrors Rust's `OpenPermission`: a question the provider is blocked on.
 * `seq` is its event's, `null` while the log has not acknowledged it. With
 * `inputTruncated`, `input` or `message` is a part of what the event holds.
 */
export const OpenPermissionSchema = z.object({
  requestId: z.string(),
  seq: z
    .int()
    .nonnegative()
    .nullish()
    .transform((seq) => seq ?? null),
  turnId: z.string(),
  toolUseId: z.string().nullish(),
  tool: z.string(),
  input: z.unknown(),
  inputTruncated: z.boolean(),
  message: z.string().nullish(),
  askedAtMs: z.int(),
  expiresAtMs: z.int().nullish(),
});
export type OpenPermission = z.infer<typeof OpenPermissionSchema>;

/** Mirrors Rust's `AgentSessionSnapshot`: one live session, as the server holds it. */
export const AgentSessionSnapshotSchema = AgentSessionStartedPayloadSchema.omit({
  resumed: true,
}).extend({
  trustTier: TrustTierSchema,
  startedAtMs: z.int(),
  turn: OpenTurnSchema.nullish(),
  openPermissions: z.array(OpenPermissionSchema),
});
export type AgentSessionSnapshot = z.infer<typeof AgentSessionSnapshotSchema>;

/**
 * Mirrors Rust's `AgentSessionList`, the `list_agent_sessions` command's
 * result. `asOfSeq` is the log head read before the sessions were asked: what
 * they say is at least that new.
 */
export const AgentSessionListSchema = z.object({
  asOfSeq: z.int().nonnegative(),
  turns: TurnSlotsSchema,
  sessions: z.array(AgentSessionSnapshotSchema),
});
export type AgentSessionList = z.infer<typeof AgentSessionListSchema>;

/** The fields that say what a call does. */
interface Deed {
  readonly command?: unknown;
  readonly changes?: unknown;
}

/**
 * What a call, or the result of one, says that it does: its command, or the changes it makes to files, of
 * which `parts` names the fields that count, by default all. Only Codex's results say it.
 */
function deedOf(value: unknown, parts?: string[]): unknown {
  const { command, changes }: Deed = Object(value);
  if (command !== undefined || !Array.isArray(changes) || changes.length === 0) return command;
  return JSON.stringify(changes, parts);
}

/** Whether the result `content` can be that of a call with `input`: false when both name a command, or the files they change, and not the same. */
export function mayBeResultOf(input: unknown, content: unknown): boolean {
  const [asked, ran] = [input, content].map((value) => deedOf(value, ["path"]));
  return asked === undefined || ran === undefined || asked === ran;
}

/**
 * The one of `calls`, which share an id and are in their order, that the result `content` belongs to: the
 * newest that names the same command, or the same changes to the letter, or else the newest that it may be of
 * ({@link mayBeResultOf}). Undefined where it is of none of them.
 */
export function newestOf<T>(
  calls: readonly T[],
  inputOf: (call: T) => unknown,
  content: unknown,
): T | undefined {
  const did = deedOf(content);
  return (
    calls.findLast((call) => did && deedOf(inputOf(call)) === did) ??
    calls.findLast((call) => mayBeResultOf(inputOf(call), content))
  );
}
