import * as z from "zod";
import { MODEL_KEYS } from "#lib/models";

// ── Worker schemas ──────────────────────────────────

/** Zod schema for worker lifecycle states. */
export const WorkerStateSchema = z.enum(["idle", "running", "paused", "error"]);

/** Lifecycle state of a SWARM worker process. */
export type WorkerState = z.infer<typeof WorkerStateSchema>;

/** A SWARM worker process with its current state and metadata. */
export interface Worker {
  id: string;
  state: WorkerState;
  name?: string | undefined;
  pid?: number | undefined;
  startedAt: string;
  output?: string | undefined;
  /**
   * How many code units of output have ever arrived, those the buffer dropped
   * included: the stream position of `output`'s end. Absent before the first.
   */
  outputReceived?: number | undefined;
  /**
   * Which `worker_output` event each stretch of `output` came from, oldest
   * first, with `start` and `end` counted as `outputReceived` is. A terminal
   * opened later names the event a program's question stood in from this. What
   * no entry covers has no known event.
   */
  outputChunks?: { seq: number; start: number; end: number }[] | undefined;
  /**
   * Absolute path of this worker's git worktree, mirrored from the
   * `worktree_created` event (`#hooks/useWorkerEvents`). Absent for a
   * worker spawned without isolation.
   */
  worktreePath?: string | undefined;
  /** Branch checked out in `worktreePath` (`swarm/<slug>-<id8>`). */
  branch?: string | undefined;
  /** Root of the repository that `worktreePath` was made from. */
  repoRoot?: string | undefined;
  /** Commit that the worktree began at. */
  baseCommit?: string | undefined;
  /**
   * Log seq that the last successful push shipped through. As of the last
   * `list_workers`: a push since then is in its `ship_settled`.
   */
  lastShippedSeq?: number | undefined;
  /**
   * Commit of the last successful push. As of the last `list_workers`: a push
   * since then is in its `ship_settled`.
   */
  lastShippedCommit?: string | undefined;
  /**
   * Build number of the Windows whose ConPTY runs the worker, which can be
   * another machine than this client's. Absent on every other system.
   */
  windowsBuild?: number | undefined;
}

// ── Session schemas ─────────────────────────────────

/** Zod schema for session metadata (description, tags, template reference). */
const SessionMetadataSchema = z.object({
  description: z.string().optional(),
  tags: z.array(z.string()).optional(),
  templateId: z.string().optional(),
});

/** Zod schema for a SWARM orchestration session. */
export const SessionSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  workerIds: z.array(z.uuid()),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  config: z.record(z.string(), z.unknown()).optional(),
  metadata: SessionMetadataSchema.optional(),
  snapshotIds: z.array(z.uuid()).optional(),
});

/** A SWARM session grouping one or more workers with shared config. */
export type Session = z.infer<typeof SessionSchema>;

// ── Snapshot schemas ────────────────────────────────

/** Zod schema for a point-in-time session snapshot. */
export const SnapshotSchema = z.object({
  id: z.uuid(),
  sessionId: z.uuid(),
  timestamp: z.iso.datetime(),
  data: z.record(z.string(), z.unknown()),
});

/** Point-in-time snapshot of a session's state for time-travel debugging. */
export type Snapshot = z.infer<typeof SnapshotSchema>;

// ── Template schemas ────────────────────────────────

/** Zod schema for worktree isolation mode — mirrors Rust's `WorkerIsolation`. */
const WorkerIsolationSchema = z.enum(["worktree", "none"]);

/**
 * Zod schema for the process options half of a worker spawn spec —
 * fields that map 1:1 onto Rust's `WorkerConfig`
 * (`crates/swarm-core/src/worker/handle.rs`) and are sent
 * over IPC to `spawn_worker`. Deliberately excludes `rows`/`cols` (PTY
 * dimensions, Rust-defaulted and not template-configurable).
 *
 * `repoRoot` and `isolation` are optional. Without `repoRoot` the worker
 * spawns at `cwd` without touching git; when `repoRoot` is given,
 * `isolation` defaults server-side to `"worktree"`.
 */
const WorkerProcessOptionsSchema = z.object({
  name: z.string(),
  shell: z.string().optional(),
  cwd: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  repoRoot: z.string().optional(),
  isolation: WorkerIsolationSchema.optional(),
});

/** Process-level spawn options sent to the Rust `spawn_worker` command. */
export type WorkerProcessOptions = z.infer<typeof WorkerProcessOptionsSchema>;

/**
 * Zod schema for the agent-metadata half of a worker spawn spec —
 * client-side only, never sent to Rust. Stored per worker id in
 * `useWorkerAgentStore` (`#store/worker-agents`) at spawn time so
 * WorkerAIPanel/AIChat can preselect the model and inject the system
 * prompt for a worker spawned from a template.
 */
const WorkerAgentMetadataSchema = z.object({
  role: z.string().optional(),
  model: z.enum(MODEL_KEYS).optional(),
  systemPrompt: z.string().optional(),
});

/** Client-side-only agent metadata for a worker (role/model/system prompt). */
export type WorkerAgentMetadata = z.infer<typeof WorkerAgentMetadataSchema>;

/**
 * Zod schema for a full worker spawn spec within a session template:
 * process options (sent to Rust) plus agent metadata (kept client-side).
 * Only the process-options half maps onto Rust's `WorkerConfig`
 * (`crates/swarm-core/src/worker/handle.rs`).
 */
const WorkerSpawnSpecSchema = z.object({
  ...WorkerProcessOptionsSchema.shape,
  ...WorkerAgentMetadataSchema.shape,
});

/** Full spawn spec for a single worker in a session template. */
export type WorkerSpawnSpec = z.infer<typeof WorkerSpawnSpecSchema>;

/** Zod schema for a reusable session template. */
export const SessionTemplateSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  description: z.string(),
  workerConfigs: z.array(WorkerSpawnSpecSchema),
  builtIn: z.boolean().optional(),
  createdAt: z.iso.datetime().optional(),
});

/** Reusable session template defining a preset worker configuration. */
export type SessionTemplate = z.infer<typeof SessionTemplateSchema>;

// ── System metrics ──────────────────────────────────

/** A single time-series data point for system metrics. */
export interface MetricPoint {
  time: number;
  cpu: number;
  memory: number;
  workerCount: number;
}

/** Aggregate system metrics including CPU, memory, and AI throughput. */
export interface SystemMetrics {
  cpuPercent: number;
  memoryMb: number;
  memoryTotalMb: number;
  workerCount: number;
  tokensPerSec: number;
  history: MetricPoint[];
}

// ── AI ──────────────────────────────────────────────

/** A single AI conversation message (user or assistant) with optional tool calls. */
export interface AiMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  timestamp: string;
  toolCalls?:
    | {
        id?: string | undefined;
        name: string;
        input: Record<string, unknown>;
        result?: string | undefined;
      }[]
    | undefined;
}

/** A queued AI request with priority, status, and associated worker. */
export interface AiQueueItem {
  id: string;
  priority: "critical" | "high" | "normal" | "low";
  workerId: string;
  messages: AiMessage[];
  status: "pending" | "streaming" | "complete" | "error";
}

/** A single token usage record with cost tracking. */
export interface TokenUsageRecord {
  inputTokens: number;
  outputTokens: number;
  model: string;
  provider: string;
  costUsd: number;
  timestamp: number;
}

/** Cumulative token usage and cost tracking across sessions. */
export interface CumulativeUsage {
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number;
  history: TokenUsageRecord[];
}

// ── Ship schemas ─────────────────────────────────────
//
// Mirror Rust's `swarm_core::git::ship` types
// (`crates/swarm-core/src/git/ship/`) and, for `ship_context`, the
// `swarm_core::git::causal` types (`crates/swarm-core/src/git/causal.rs`)
// field for field, except that `PushOutcomeSchema` leaves out the `remote`
// and `remoteRef` the backend also sends. `ShipError` is a documented
// divergence from the rest of the IPC surface's `Result<T, String>`
// convention — it serializes as a structured
// `{ kind, message, remedy, output }` object so the UI can branch on `kind`.

/** Zod schema mirroring Rust's `ShipErrorKind` (camelCased variant names). */
const ShipErrorKindSchema = z.enum([
  "workerNotFound",
  "noWorktree",
  "primaryCheckout",
  "invalidBranch",
  "noRemote",
  "nonGitHubHost",
  "nothingToCommit",
  "identityMissing",
  "hookFailed",
  "pushRejected",
  "changed",
  "authExpired",
  "timeout",
  "unknown",
]);

/** The full enumeration of ways a ship operation can fail. */
export type ShipErrorKind = z.infer<typeof ShipErrorKindSchema>;

/** Zod schema mirroring Rust's `ShipRemedy`. */
const ShipRemedySchema = z.enum(["fetchAndRebase", "reAuthenticate", "configureIdentity"]);

/** A suggested next action for a `ShipError`. */
export type ShipRemedy = z.infer<typeof ShipRemedySchema>;

/**
 * Zod schema for a typed ship failure. Every ship command
 * (`git_ship_preflight`, `git_stage_commit`, `git_push`,
 * `ship_compare_url`, `ship_context`) can reject with this shape;
 * arguments that do not deserialize, a panicked task, and an event log
 * `ship_context` cannot read reject with a plain string instead. See
 * `#lib/tauri`'s `ShipCommandError`, which wraps a parsed instance of
 * this in a real `Error` subclass so callers can `catch` normally
 * while still reading `.shipError.kind`. `message` is one Title Case
 * sentence and never carries git's text; `output` is git's or a hook's own
 * text, the failed call's error text or the paths a refusal names, and
 * `null` when there is none. The backend always sends `output` (an explicit
 * `null` when empty), but a `ship_settled` row persisted before the field
 * existed has no such key, so a missing one parses as `null`. A `kind` this
 * client does not know (a newer daemon over `swarmd --serve-ui`) parses as
 * `"unknown"`, so the failure still shows the daemon's own lead and output,
 * and a `remedy` string it does not know parses as `null` (no remedy shown)
 * for the same reason. The `remedy` key itself, a string or `null`, must be
 * there: it is what tells a typed failure from an `Error` (a transport
 * timeout or a lost connection, which `useShip` reconciles by class), whose
 * own `message` would otherwise pass for a lead.
 */
export const ShipErrorSchema = z.object({
  kind: ShipErrorKindSchema.catch("unknown"),
  message: z.string(),
  remedy: z.union([ShipRemedySchema, z.null(), z.string().transform(() => null)]),
  output: z.string().nullable().default(null),
});

/** A typed ship failure — `{ kind, message, remedy, output }`. */
export type ShipError = z.infer<typeof ShipErrorSchema>;

/** Zod schema for one file the secret/size deny list caught. */
const SkippedFileSchema = z.object({
  path: z.string(),
  reason: z.string(),
});

/** Zod schema for a diff stat summary. */
const DiffStatSchema = z.object({
  filesChanged: z.int(),
  insertions: z.int(),
  deletions: z.int(),
});

/** File/insertion/deletion counts for a diff or commit. */
export type DiffStat = z.infer<typeof DiffStatSchema>;

/** Zod schema for a commit that a push would send, also one the agent made. */
const UnpushedCommitSchema = z.object({
  sha: z.string(),
  subject: z.string(),
  message: z.string(),
  /** How many files it changed; `null` when the clone does not have them, so nobody looked for `withheld`. */
  files: z.int().nullable(),
  /** Files in it that the deny list would have kept out of a commit made here. */
  withheld: z.array(SkippedFileSchema),
});

/** A commit that a push would send. */
export type UnpushedCommit = z.infer<typeof UnpushedCommitSchema>;

/** Zod schema for the commits of a push that another branch of `origin` has. */
const UnpushedElsewhereSchema = z.object({
  /** At most 50, those with the most first; the base branch before them. */
  branches: z.array(z.object({ branch: z.string(), commits: z.int() })),
  moreBranches: z.int(),
  /** Those that the base branch lacks, each counted once. */
  waiting: z.int(),
  /** The newest 50 with a file that the deny list would have kept out. */
  withheld: z.array(
    z.object({
      sha: z.string(),
      subject: z.string(),
      branch: z.string().nullable(),
      files: z.array(SkippedFileSchema),
    }),
  ),
  /** Whether every one of them was looked through for such files. */
  allRead: z.boolean(),
});

/** The commits of a push that another branch of `origin` has, by this clone's word. */
export type UnpushedElsewhere = z.infer<typeof UnpushedElsewhereSchema>;

/** Zod schema for the full `git_ship_preflight` response. */
export const ShipPreflightSchema = z.object({
  workerId: z.uuid(),
  branch: z.string(),
  baseBranch: z.string(),
  remote: z.string().nullable(),
  host: z.string().nullable(),
  /** Whether `host` looks like GitHub/GHES — the "Open Compare Page" action is the only one gated on this. */
  hostSupportsCompare: z.boolean(),
  upstream: z.string().nullable(),
  ahead: z.int(),
  behind: z.int(),
  staged: z.array(z.string()),
  unstaged: z.array(z.string()),
  untracked: z.array(z.string()),
  skipped: z.array(SkippedFileSchema),
  diffStat: DiffStatSchema,
  canShip: z.boolean(),
  blockers: z.array(z.string()),
  // An older daemon sends none of these.
  /** The commit checked out; `null` on a branch without one. */
  headSha: z.string().nullable().optional(),
  /** The digest of what a commit would hold: `gitStageCommit`'s `expectedSeal`. */
  seal: z.string().optional(),
  /** What the commit takes away although the deny list names it. */
  gone: z.array(z.string()).optional(),
  /** The newest commits that a push would send and no branch of `origin` has. */
  unpushed: z.array(UnpushedCommitSchema).optional(),
  /** Whether more than those wait. */
  unpushedMore: z.boolean().optional(),
  /** What a push would send beside those. */
  unpushedElsewhere: UnpushedElsewhereSchema.optional(),
});

/** Ship preflight state for a worker's worktree. */
export type ShipPreflight = z.infer<typeof ShipPreflightSchema>;

/** Staging strategy: stage every changed file, or commit exactly what's already staged. */
export type StagingMode = "all" | "staged";

/** Zod schema for the `git_stage_commit` response. */
export const CommitOutcomeSchema = z.object({
  sha: z.string(),
  filesChanged: z.int(),
  insertions: z.int(),
  deletions: z.int(),
  seqFrom: z.int(),
  seqTo: z.int(),
  skipped: z.array(SkippedFileSchema),
  /** Whether the commit is what was shown; `null` without a seal, absent from an older daemon. */
  asShown: z.boolean().nullable().optional(),
  /** The message as git kept it, redacted; `null` without a seal, absent from an older daemon. */
  message: z.string().nullable().optional(),
});

/** Result of a successful staged commit. */
export type CommitOutcome = z.infer<typeof CommitOutcomeSchema>;

/** Zod schema for the `git_push` response. */
export const PushOutcomeSchema = z.object({
  pushedRef: z.string(),
  /** The commit sha that was pushed: the branch tip the backend resolved and recorded in the worker's push record — never a caller-supplied value. */
  sha: z.string(),
});

/** Result of a successful push. */
export type PushOutcome = z.infer<typeof PushOutcomeSchema>;

/**
 * Zod schema for one tool call within a `ship_context` turn — the row
 * shape the ship preview's Causal Record table renders, and the same
 * shape fed to the AI prose model (see `#lib/ship-causal`). `target` is a
 * best-effort extraction from an allowlist of path/command-shaped input
 * fields on the Rust side (`git::causal::extract_target`) — never a raw
 * tool input, which can legitimately contain file contents.
 */
const CausalToolCallSchema = z.object({
  seq: z.int(),
  name: z.string(),
  target: z.string().nullable(),
  ok: z.boolean().nullable(),
});

/**
 * Zod schema for one AI/agent turn within a `ship_context` range,
 * identified by the `turnId` its `agent_block`/`agent_tool_call`/
 * `agent_tool_result`/`agent_turn_settled` events share.
 */
const CausalTurnSchema = z.object({
  turnId: z.string(),
  status: z.string().nullable(),
  /** `true` when a person stopped the turn, whose `status` is `error` then. A daemon of 0.14.1 or older does not say. */
  cancelled: z.boolean().nullish(),
  toolCalls: z.array(CausalToolCallSchema),
});

/** One AI/agent turn in a `ship_context` range. */
export type CausalTurn = z.infer<typeof CausalTurnSchema>;

/** Zod schema for a commit made within a `ship_context` range. */
const CausalCommitSchema = z.object({
  sha: z.string(),
  branch: z.string(),
  seqFrom: z.int(),
  seqTo: z.int(),
});

/**
 * Zod schema for the full `ship_context` response — the evidence half of
 * a ship's PR body. See `#lib/ship-causal`'s `renderCausalRecordSection`
 * for how this renders into the deterministic "Causal Record" section a
 * model never writes.
 */
export const ShipContextSchema = z.object({
  workerId: z.uuid(),
  seqFrom: z.int(),
  seqTo: z.int(),
  turns: z.array(CausalTurnSchema),
  commits: z.array(CausalCommitSchema),
  omittedTurnCount: z.int(),
  /** `true` when the backend's row fetch for this range hit its own cap — older turns than `omittedTurnCount` alone can account for may exist. Folded into the same honest disclosure `omittedTurnCount` renders. */
  eventsTruncated: z.boolean(),
  /** `true` when this worker had `agent_turn_started` (webview chat) activity in range that produced no `CausalTurn` — distinguishes "genuinely no activity" from "activity the causal record structurally can't see". */
  hasUncapturedWebviewActivity: z.boolean(),
});

/** The causal record for one worker's ship range. */
export type ShipContext = z.infer<typeof ShipContextSchema>;
