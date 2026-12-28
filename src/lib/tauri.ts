import { isTauri } from "@tauri-apps/api/core";
import type { UnlistenFn } from "@tauri-apps/api/event";
import * as z from "zod";
import type {
  AgentSessionList,
  PermissionDecision,
  ProbeReport,
  ProviderId,
  TrustTier,
} from "#lib/agent-events";
import { AgentSessionListSchema, ProbeReportSchema } from "#lib/agent-events";
import {
  EVENT_PAYLOAD_SCHEMAS,
  type EventPayload,
  type WorkerInputSource,
} from "#lib/event-payloads";
import { isError } from "#lib/is-error";
import { type TransportCapabilities, transport } from "#lib/transport";
import type {
  CommitOutcome,
  PushOutcome,
  Session,
  ShipContext,
  ShipError,
  ShipPreflight,
  StagingMode,
  Worker,
  WorkerProcessOptions,
} from "#store/types";
import {
  CommitOutcomeSchema,
  PushOutcomeSchema,
  SessionSchema,
  ShipContextSchema,
  ShipErrorSchema,
  ShipPreflightSchema,
  WorkerStateSchema,
} from "#store/types";

// ── Transport ────────────────────────────────────────
//
// Every backend command goes through the transport `#lib/transport`
// selects once at load: Tauri IPC in the desktop shell, a swarmd
// WebSocket `rpc` round trip in the `pnpm build:web` page. Both reject
// with the command's own error value (a string, or a structured object
// for ship and `agent_spawn` errors) and with an `Error` for transport
// failures. The typed wrappers below validate every response with zod
// before handing it on, and keep the original failure as the `cause`.

/**
 * `true` inside the Tauri desktop webview: `@tauri-apps/api/core`'s
 * `isTauri()`, which reads the `globalThis.isTauri` flag the shell
 * injects. Desktop-only controls (file dialogs and workspace browsing,
 * native alert notifications, the update check, the webview-direct AI
 * chat, the local snapshot and template stores) decide whether to offer
 * themselves with {@link hasCapability};
 * this is the runtime check for call sites that invoke a plugin and need
 * the bridge itself (there is no opener capability: WorkerDetail checks
 * this before `openWorkerDirectory`, ShipPanel's compare button opens a tab with
 * `window.open` without it, and useShip's post-ship `openUrl` runs only
 * inside it, where a failure becomes the warning toast). A
 * `wsTransport` connection is a real backend but not a Tauri bridge, so
 * this is `false` there; see {@link hasTransport}.
 */
export { isTauri };

/**
 * `true` when some backend is reachable: the Tauri bridge or a swarmd
 * `wsTransport` connection. Commands that work over either transport
 * degrade on this instead of {@link isTauri}, so they work on a
 * swarmd-served page and still degrade in a plain `pnpm dev` browser
 * preview, where `tauriTransport` has no bridge.
 */
export function hasTransport(): boolean {
  return transport.capabilities.kind === "ws" || isTauri();
}

/** A desktop-only feature a transport may or may not offer: `TransportCapabilities` minus `kind`. */
export type TransportFeature = Exclude<keyof TransportCapabilities, "kind">;

/**
 * Whether the active transport offers `feature`, read from its capability
 * metadata. The flags are fixed per build (the desktop build offers all
 * five, the `pnpm build:web` page none), so a control gated on this keeps
 * its UI in a plain-browser preview of the desktop build; the runtime
 * bridge checks ({@link isTauri}) stay in addition where a plugin call
 * needs the bridge itself.
 */
export function hasCapability(feature: TransportFeature): boolean {
  return transport.capabilities[feature];
}

/** Shown beside (or as the reason for) a control the active transport cannot serve. */
export const DESKTOP_ONLY_REASON = "Available In The Desktop App Only";

/**
 * Runs one backend command on the active transport. `T` is not checked:
 * validate the result (the typed wrappers below do) unless it is
 * `void`. Under `tauriTransport` without a bridge it resolves
 * `undefined`.
 */
export async function invoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  return transport.invoke<T>(cmd, args);
}

/**
 * Subscribes to a backend event channel on the active transport. A
 * no-op (with a no-op unlisten) when no transport can deliver events.
 */
export async function listen<T>(event: string, handler: (payload: T) => void): Promise<UnlistenFn> {
  return transport.listen<T>(event, handler);
}

/** Validates a command response, throwing `message` (with the zod error as `cause`) on a mismatch. */
export function parseResponse<S extends z.ZodType>(
  schema: S,
  raw: unknown,
  message: string,
): z.output<S> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new Error(message, { cause: parsed.error });
  return parsed.data;
}

/** Wraps a rejection value that is not already an `Error`, keeping it as the `cause`. */
function asError(err: unknown): Error {
  return isError(err) ? err : new Error(String(err), { cause: err });
}

// ── Startup notices ──────────────────────────────────

/**
 * What the backend found wrong while it started (Rust's
 * `startup_notices`), oldest first, the same list on every call; `[]`
 * without a backend transport. Each entry has a `system_log` payload's
 * shape: those events are never replayed, so a page that attached after
 * the backend started learns of a startup problem only here.
 */
export async function startupNotices(): Promise<EventPayload<"system_log">[]> {
  if (!hasTransport()) return [];
  const raw = await invoke("startup_notices");
  return parseResponse(
    z.array(EVENT_PAYLOAD_SCHEMAS.system_log),
    raw,
    "Startup Notices Returned An Unexpected Shape.",
  );
}

// ── Worker commands ──────────────────────────────────

/**
 * Causal attribution for an IPC call: the causer (`originWorker`,
 * distinct from a payload's own subject `workerId`) and the seq of the
 * event it's reacting to (`causeSeq`, typically an `agent_turn_started`
 * seq). Both optional and independently omittable — absent on the wire
 * (not `null`), matching Rust's `Provenance` fields exactly.
 */
export interface ProvenanceArgs {
  readonly originWorker?: string;
  readonly causeSeq?: number;
}

/**
 * The IPC `config` for a spawn: exactly the process options Rust's
 * `WorkerConfig` (`crates/swarm-core/src/worker/handle.rs`) reads, each
 * omitted when unset so Rust's `#[serde(default)]` applies.
 */
function workerConfig(options: WorkerProcessOptions): Record<string, unknown> {
  const { name, shell, cwd, env, repoRoot, isolation } = options;
  return Object.fromEntries(
    Object.entries({ name, shell, cwd, env, repoRoot, isolation }).filter(
      ([, value]) => value !== undefined,
    ),
  );
}

/**
 * Spawns a worker process from process options only: `name`, and
 * optionally `shell`/`cwd`/`env`/`repoRoot`/`isolation`, which map 1:1
 * onto Rust's `WorkerConfig`. Agent metadata (role/model/systemPrompt)
 * never belongs here: `spawnWorkerFromSpec` (`#lib/worker-spawn`) splits
 * a `WorkerSpawnSpec` (`#store/types`) and keeps that part client-side.
 *
 * Without `repoRoot` no git is touched. With it, a failed worktree
 * creation fails the whole spawn (see `spawn_worker`'s Errors in
 * `docs/api.md`) instead of falling back to a shared cwd, and this
 * promise rejects.
 *
 * Resolves the new worker's UUID (zod-validated), or `null` when there
 * is no backend transport at all (a plain `pnpm dev` browser preview),
 * so callers can skip their store writes. `prov` attributes the spawn
 * to its cause, e.g. the AI turn whose `spawn_worker` tool call made it.
 */
export async function spawnWorker(
  options: WorkerProcessOptions,
  prov?: ProvenanceArgs,
): Promise<string | null> {
  if (!hasTransport()) return null;
  const raw = await invoke("spawn_worker", {
    config: workerConfig(options),
    originWorker: prov?.originWorker,
    causeSeq: prov?.causeSeq,
  });
  return parseResponse(z.uuid(), raw, "Spawn Worker Returned An Invalid Worker ID.");
}

/**
 * An `agent_spawn` error value: `{ workerId, message }` (built by
 * `agent_spawn_error` in `crates/swarm-core/src/commands/agent.rs`; the
 * desktop forwarder in `src-tauri/src/commands/mod.rs` passes it over IPC
 * untouched).
 */
const AgentSpawnErrorSchema = z.object({
  workerId: z.uuid().nullish(),
  message: z.string(),
});

/**
 * An `agent_spawn` failure, carrying the worker id when the PTY worker
 * was already created before the agent-session attach step failed, so
 * a caller can still find and show that worker. Thrown by
 * {@link agentSpawn} in place of the raw rejection value (kept as the
 * `cause`), like {@link ShipCommandError}.
 */
export class AgentSpawnCommandError extends Error {
  readonly workerId: string | null;

  constructor(workerId: string | null, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AgentSpawnCommandError";
    this.workerId = workerId;
  }
}

function toAgentSpawnCommandError(err: unknown): Error {
  const parsed = AgentSpawnErrorSchema.safeParse(err);
  return parsed.success
    ? new AgentSpawnCommandError(parsed.data.workerId ?? null, parsed.data.message, { cause: err })
    : asError(err);
}

/**
 * Spawns a worker (through the same worktree-isolation path as
 * {@link spawnWorker}) and attaches a provider-adapter session to it in
 * one call: Rust's `agent_spawn`, routed by `provider` to
 * `ClaudeCodeAdapter` or `CodexAdapter`.
 *
 * `options` maps to `WorkerConfig` exactly like {@link spawnWorker}.
 * `model`/`trustTier` use the same trust-tier vocabulary for either
 * provider (see `#lib/agent-events`' `TrustTierSchema`); the
 * backend defaults `trustTier` to `"standard"`. The session's
 * `sessionKey`/`capabilities` arrive with the `agent_session_started`
 * event (`#hooks/useAgentSessionEvents`), not in this call's result.
 *
 * If the PTY worker spawns but the session fails to attach (provider
 * CLI missing or signed out), the worker still exists as a plain
 * terminal and this rejects with an {@link AgentSpawnCommandError}
 * carrying its id: "spawned, but Not Signed In", not "nothing happened".
 */
export async function agentSpawn(
  options: WorkerProcessOptions,
  provider: Extract<ProviderId, "claude_code" | "codex">,
  model: string | undefined,
  trustTier: TrustTier | undefined,
  prov?: ProvenanceArgs,
): Promise<string | null> {
  if (!hasTransport()) return null;
  let raw: unknown;
  try {
    raw = await invoke("agent_spawn", {
      config: workerConfig(options),
      provider,
      model,
      trustTier,
      originWorker: prov?.originWorker,
      causeSeq: prov?.causeSeq,
    });
  } catch (err) {
    throw toAgentSpawnCommandError(err);
  }
  return parseResponse(z.uuid(), raw, "Agent Spawn Returned An Invalid Worker ID.");
}

const SentTurnSchema = z.object({ requestId: z.uuid(), seq: z.int().nonnegative() });

/**
 * Sends one message to `workerId`'s attached agent session (Claude Code or
 * Codex; Rust's `agent_send_turn`). Resolves once the message is recorded and
 * queued, not when its turn completes: the transcript renders from the
 * `agent_*` event stream. What comes back is the request: its `requestId`,
 * which its start (`agent_turn_dispatched`) and its ending
 * (`agent_turn_settled`) carry, and the `seq` of its `agent_turn_requested`.
 * `clientRequestId` is the caller's own id for the message, and that event
 * repeats it. `null` from a daemon that answers nothing: the message was taken.
 *
 * Rejects with nothing recorded when `workerId` is not a UUID, the worker has
 * no attached session, the queue is full, or the log cannot take the message.
 * Three rejections can leave it recorded, always with its ending: a kill or the
 * app's close that overtook it, a log that took too long, and a scheduler that
 * has stopped. And a reply that was lost on the way (`isOutcomeUnknown`) says
 * nothing: the message may be recorded, and may run.
 */
export async function agentSendTurn(
  workerId: string,
  prompt: string,
  clientRequestId?: string,
): Promise<{ requestId: string; seq: number } | null> {
  const raw = await invoke("agent_send_turn", {
    workerId,
    prompt,
    clientRequestId,
  });
  if (raw == null) return null;
  return parseResponse(SentTurnSchema, raw, "Agent Send Turn Returned An Unexpected Shape.");
}

/**
 * Cancels `workerId`'s in-flight turn (Rust's `agent_cancel`). `turnId`
 * comes from that turn's own events, first of all its `agent_turn_dispatched`. A
 * stale or already-settled `turnId` is a benign no-op.
 */
export async function agentCancel(workerId: string, turnId: string): Promise<void> {
  return invoke<void>("agent_cancel", { workerId, turnId });
}

/**
 * Every live agent session with its running turn and open questions, and the
 * turn slots (Rust's `list_agent_sessions`). `null` when nobody can say:
 * without a backend transport, and from a server too old to know the command.
 */
export async function listAgentSessions(): Promise<AgentSessionList | null> {
  if (!hasTransport()) return null;
  let raw: unknown;
  try {
    raw = await invoke("list_agent_sessions");
  } catch (err) {
    if (typeof err === "string" && err.startsWith("Unknown Command:")) return null;
    throw err;
  }
  if (raw == null) return null;
  return parseResponse(
    AgentSessionListSchema,
    raw,
    "Agent Session List Returned An Unexpected Shape.",
  );
}

/**
 * Checks whether `provider`'s CLI is installed, new enough and signed in
 * (Rust's `agent_probe`, bounded, never hangs). Resolves
 * `{ available: false, detail }` rather than throwing when the provider
 * is unusable or there is no backend transport; `detail` is a
 * human-readable reason, never a credential.
 */
export async function agentProbe(
  provider: Extract<ProviderId, "claude_code" | "codex"> = "claude_code",
): Promise<ProbeReport> {
  if (!hasTransport()) {
    return { available: false, detail: "No Backend Transport Available." };
  }
  const raw = await invoke("agent_probe", { provider });
  return parseResponse(ProbeReportSchema, raw, "Agent Probe Returned An Unexpected Shape.");
}

const PermissionAnswerSchema = z.object({ applied: z.boolean() });

/**
 * Answers a pending `agent_permission_request` (Rust's
 * `agent_permission_respond`): a real round trip for both providers
 * (Codex's JSON-RPC approval request, Claude Code's `can_use_tool`
 * control request). Render an Allow/Deny affordance only when the
 * session's `capabilities.interactivePermissions` is `true` and the
 * request carries no `suggestedDecision` (see
 * `AgentPermissionRequestPayloadSchema`); one with a suggested decision
 * reports a decision already made.
 *
 * `applied` says whether the answer counted: `false` when the question had
 * ended before it, and its `agent_permission_resolved` says how. `null` from a
 * daemon that answers nothing: the answer counted. Rejects when the answer
 * could not be written, which leaves the question open. `note` goes with a
 * denial only, to Claude Code and the log, at most 4,096 bytes: with an allow,
 * or to a Codex session, a note is refused.
 */
export async function agentPermissionRespond(
  workerId: string,
  requestId: string,
  decision: PermissionDecision,
  note?: string,
): Promise<{ applied: boolean } | null> {
  const raw = await invoke("agent_permission_respond", {
    workerId,
    requestId,
    decision,
    note,
  });
  if (raw == null) return null;
  return parseResponse(
    PermissionAnswerSchema,
    raw,
    "Agent Permission Respond Returned An Unexpected Shape.",
  );
}

/** Pauses a running worker (`pause_worker`). */
export async function pauseWorker(id: string): Promise<void> {
  return invoke<void>("pause_worker", { id });
}

/** Resumes a paused worker (`resume_worker`). */
export async function resumeWorker(id: string): Promise<void> {
  return invoke<void>("resume_worker", { id });
}

/**
 * Terminates a worker process by UUID (`kill_worker`). `prov` stamps the
 * resulting `worker_killed` event with its causer (an AI turn's tool call).
 */
export async function killWorker(id: string, prov?: ProvenanceArgs): Promise<void> {
  return invoke<void>("kill_worker", {
    id,
    originWorker: prov?.originWorker,
    causeSeq: prov?.causeSeq,
  });
}

/** Unix seconds as Rust's `i64` timestamps send them, read as an ISO 8601 string. */
const UnixSecondsAsIso = z.int().transform((seconds) => new Date(seconds * 1000).toISOString());

/**
 * One entry of `list_workers`: Rust's `WorkerInfo`
 * (`crates/swarm-core/src/worker/handle.rs`). `startedAt` is Unix
 * seconds; it becomes the ISO string `Worker.startedAt` holds. Rust
 * writes `pid`, `worktreePath` and `branch` as `null` when unset and
 * never omits them, so a renamed key fails the parse. `repoRoot`,
 * `baseCommit`, `lastShippedSeq`, `lastShippedCommit` and `windowsBuild` may
 * be missing, because a daemon older than the field can serve this bundle.
 */
const WorkerInfoSchema = z
  .object({
    id: z.uuid(),
    state: WorkerStateSchema,
    name: z.string(),
    pid: z.int().nonnegative().nullable(),
    startedAt: UnixSecondsAsIso,
    worktreePath: z.string().nullable(),
    branch: z.string().nullable(),
    repoRoot: z.string().nullish(),
    baseCommit: z.string().nullish(),
    lastShippedSeq: z.int().nonnegative().nullish(),
    lastShippedCommit: z.string().nullish(),
    windowsBuild: z.int().nonnegative().nullish(),
  })
  .transform(
    ({
      id,
      state,
      name,
      pid,
      startedAt,
      worktreePath,
      branch,
      repoRoot,
      baseCommit,
      lastShippedSeq,
      lastShippedCommit,
      windowsBuild,
    }): Worker => ({
      id,
      state,
      name,
      startedAt,
      ...(pid == null ? {} : { pid }),
      ...(worktreePath == null ? {} : { worktreePath }),
      ...(branch == null ? {} : { branch }),
      ...(repoRoot == null ? {} : { repoRoot }),
      ...(baseCommit == null ? {} : { baseCommit }),
      ...(lastShippedSeq == null ? {} : { lastShippedSeq }),
      ...(lastShippedCommit == null ? {} : { lastShippedCommit }),
      ...(windowsBuild == null ? {} : { windowsBuild }),
    }),
  );

/**
 * Every worker the backend is running, e.g. to repopulate the worker
 * store after a reload (`#hooks/useWorkerEvents`). Resolves `[]` when
 * there is no backend transport.
 */
export async function listWorkers(): Promise<Worker[]> {
  if (!hasTransport()) return [];
  const raw = await invoke("list_workers");
  return parseResponse(
    z.array(WorkerInfoSchema),
    raw,
    "List Workers Returned An Unexpected Shape.",
  );
}

/**
 * Writes `data` to a worker's PTY stdin. A string, not bytes: Rust's
 * `worker_input` takes `data: String`.
 *
 * `source` is required (not defaulted) so every call site states
 * deliberately where the bytes came from. It drives both the backend's
 * persistence carve-out (`terminal` input is ephemeral — never
 * archived, see `is_persistent`) and its preview policy (`tool`/
 * `automation` get a credential-redacted preview, or a withheld notice
 * when the input contains any control other than CR or LF; `terminal`
 * never gets one).
 *
 * Each call is its own rpc, unordered against any other; a terminal
 * types through {@link openTerminalInput} instead, which orders them.
 */
export async function workerInput(
  id: string,
  data: string,
  source: WorkerInputSource,
  prov?: ProvenanceArgs,
): Promise<void> {
  return invoke<void>("worker_input", {
    id,
    data,
    source,
    originWorker: prov?.originWorker,
    causeSeq: prov?.causeSeq,
  });
}

/**
 * The most UTF-16 code units one terminal `worker_input` carries. A
 * paste longer than this goes out as several writes, in order, one at a
 * time. JSON spells a code unit in at most 6 bytes (`\u001b`), so a
 * chunk stays far below the daemon's 2 MiB frame cap (`maxFrameBytes`;
 * a larger frame closes the socket), and one PTY write never holds a
 * daemon rpc slot for a whole multi-megabyte paste.
 */
export const TERMINAL_INPUT_CHUNK = 65_536;

/**
 * The question of a program that input answers: the `seq` of the
 * `worker_output` event it stood in and its place among the questions there,
 * from 0. The same for every client that shows the output, so the backend
 * writes the first answer and lets every other one fall (Rust's `Answers`).
 */
interface AnsweredQuestion {
  readonly seq: number;
  readonly index: number;
}

/** Human keystrokes for one worker's PTY; see {@link openTerminalInput}. */
export interface TerminalInput {
  /**
   * Queues `data` behind earlier input. Resolves once the write that
   * carried its last code unit succeeded. Rejects with a write's error
   * when that write carried any of `data` or went out ahead of it, and
   * with an `AbortError` when this terminal closed before all of `data`
   * went out; only a paste longer than {@link TERMINAL_INPUT_CHUNK} can
   * have been partly sent then.
   *
   * With `answers`, `data` is what the terminal says to a program's
   * question. It goes out in its order but alone, and resolves also when
   * the backend dropped it because another terminal answered first.
   */
  write(data: string, answers?: AnsweredQuestion): Promise<void>;
  /** Discards this terminal's queued input; nothing more of it is sent. A write already in flight completes. */
  close(): void;
}

interface QueuedInput {
  readonly owner: TerminalInput;
  /** Not yet sent; shrinks from the front when a large paste is chunked. */
  data: string;
  readonly answers: AnsweredQuestion | undefined;
  readonly reply: PromiseWithResolvers<void>;
}

/** One worker's terminal input: what waits, and whether a write is out. */
interface InputLane {
  readonly queue: QueuedInput[];
  busy: boolean;
}

/** Lanes with a write in flight; a lane is removed when it drains. */
const inputLanes = new Map<string, InputLane>();

function closedTerminalError(): DOMException {
  return new DOMException("The Terminal Is Closed.", "AbortError");
}

/** One `worker_input` of a lane, and the queued entries it completes. */
interface InputChunk {
  readonly data: string;
  readonly answers?: AnsweredQuestion;
  readonly completed: readonly QueuedInput[];
}

/**
 * Takes the next write off the front of `queue`: an answer to a program
 * alone, or everything queued before the next answer, up to
 * {@link TERMINAL_INPUT_CHUNK} code units, never splitting a surrogate pair.
 * An entry cut short keeps its remainder at the front.
 */
function takeChunk(queue: QueuedInput[]): InputChunk {
  const [first] = queue;
  if (first?.answers !== undefined) {
    queue.shift();
    return { data: first.data, answers: first.answers, completed: [first] };
  }
  let data = "";
  const completed: QueuedInput[] = [];
  for (const entry of queue) {
    if (entry.answers !== undefined) break;
    const room = TERMINAL_INPUT_CHUNK - data.length;
    if (entry.data.length <= room) {
      data += entry.data;
      completed.push(entry);
      continue;
    }
    let cut = room;
    const last = entry.data.charCodeAt(cut - 1);
    if (cut > 0 && last >= 0xd800 && last <= 0xdbff) cut--;
    data += entry.data.slice(0, cut);
    entry.data = entry.data.slice(cut);
    break;
  }
  queue.splice(0, completed.length);
  return { data, completed };
}

/** Sends `lane`'s queue for worker `id`, one write at a time, until it is empty. */
async function drainInputLane(id: string, lane: InputLane): Promise<void> {
  lane.busy = true;
  while (lane.queue.length > 0) {
    const { data, answers, completed } = takeChunk(lane.queue);
    const args = { id, data, source: "terminal" };
    try {
      await invoke<void>("worker_input", answers === undefined ? args : { ...args, answers });
    } catch (err) {
      // Input typed after a lost keystroke must not reach the PTY without
      // it, so the queue goes with it.
      for (const entry of [...completed, ...lane.queue.splice(0)]) entry.reply.reject(err);
      break;
    }
    for (const entry of completed) entry.reply.resolve();
  }
  lane.busy = false;
  inputLanes.delete(id);
}

/**
 * Opens a terminal's input path to worker `id`'s PTY: human keystrokes
 * (`source: "terminal"`, no provenance, never persisted). Every rpc runs
 * as its own task on the daemon, so two `worker_input` calls in flight
 * together can reach the PTY in either order, and a burst can exceed the
 * daemon's per-connection rpc cap (8), which refuses the excess. So each
 * worker has one lane, shared by every terminal open on it: at most one
 * `worker_input` in flight, and input typed meanwhile is appended to the
 * next write (chunked at {@link TERMINAL_INPUT_CHUNK}), except an answer to
 * a program, which is a write of its own. A keystroke with
 * nothing in flight is sent at once, with no added delay; otherwise it
 * waits for the write ahead of it, about one round trip. A failed write
 * rejects its callers and everything queued behind it, and the lane
 * starts afresh with the next input.
 */
export function openTerminalInput(id: string): TerminalInput {
  let closed = false;
  const input: TerminalInput = {
    write(data, answers) {
      if (closed) return Promise.reject(closedTerminalError());
      if (data === "") return Promise.resolve();
      let lane = inputLanes.get(id);
      if (lane === undefined) {
        lane = { queue: [], busy: false };
        inputLanes.set(id, lane);
      }
      const reply = Promise.withResolvers<void>();
      lane.queue.push({
        owner: input,
        data,
        // Cut into two writes, its second half would be dropped as a repeat of the first.
        answers: data.length > TERMINAL_INPUT_CHUNK ? undefined : answers,
        reply,
      });
      if (!lane.busy) void drainInputLane(id, lane);
      return reply.promise;
    },
    close() {
      closed = true;
      const lane = inputLanes.get(id);
      if (lane === undefined) return;
      for (let i = lane.queue.length - 1; i >= 0; i--) {
        const entry = lane.queue[i];
        if (entry?.owner !== input) continue;
        lane.queue.splice(i, 1);
        entry.reply.reject(closedTerminalError());
      }
    },
  };
  return input;
}

/**
 * Resizes a worker's terminal to `rows` × `cols` character cells (Rust's
 * `resize_worker`, which rejects a zero dimension and a worker without a
 * PTY). The shell sees the new size at once: `SIGWINCH` on Unix, a
 * pseudoconsole resize on Windows. Emits no event.
 */
export async function resizeWorker(id: string, rows: number, cols: number): Promise<void> {
  return invoke<void>("resize_worker", { id, rows, cols });
}

/**
 * Records the start of one AI/agent turn and returns the persisted seq
 * the engine assigned it: the `causeSeq` every tool-driven side effect
 * of that turn then cites (see `runTurn` in `#lib/ai-chat`).
 */
export async function agentTurnStarted(
  workerId: string,
  model: string,
  requestId: string,
): Promise<number> {
  const raw = await invoke("agent_turn_started", { workerId, model, requestId });
  return parseResponse(z.int().nonnegative(), raw, "Agent Turn Started Returned An Invalid Seq.");
}

/**
 * The reply of a setting command: the cap in force once the call applied
 * (a positive integer), normalized to `null` when no value came back.
 * `undefined` is what `tauriTransport` resolves in a plain-browser
 * preview with no bridge; `null` is "the backend did not report a value".
 */
const AppliedCapReply = z
  .int()
  .positive()
  .nullish()
  .transform((cap) => cap ?? null);

/**
 * Sets the backend worker-registry cap. Applies to new spawns at once
 * and persists across restarts (config key `max_workers`). Resolves to
 * the cap in force once this call applied, or `null` when no value
 * came back (no backend); a reply of any other shape rejects.
 */
export async function setMaxWorkers(max: number): Promise<number | null> {
  const raw = await invoke("set_max_workers", { max });
  return parseResponse(AppliedCapReply, raw, "Set Max Workers Returned An Unexpected Shape.");
}

/**
 * Sets the backend agent-turn scheduler's concurrency cap. Applies at
 * once (updating the scheduler's live cap, see
 * `AgentScheduler::set_concurrency` in `crates/swarm-core`) and persists
 * across restarts (config key `agent_concurrency`). The backend
 * counterpart of `useAiStore`'s `concurrentLimit`, which only bounds the
 * webview-direct chat path; `useSettingsBridge` keeps the two in step.
 * Resolves to the cap in force once this call applied, or `null` when no
 * value came back (no backend); a reply of any other shape rejects.
 */
export async function setAgentConcurrency(limit: number): Promise<number | null> {
  const raw = await invoke("set_agent_concurrency", { limit });
  return parseResponse(AppliedCapReply, raw, "Set Agent Concurrency Returned An Unexpected Shape.");
}

/**
 * Checks that `path` is inside a git repository (Rust's
 * `swarm_core::git::repo::discover_toplevel`) and resolves the repo's
 * canonical toplevel. The Project Root picker calls it before saving
 * `default_repo_root`, so an invalid root is caught up front instead of
 * failing every later isolated spawn.
 *
 * Rejects (never resolves `null`) for an invalid path or a missing
 * backend; callers show a Title Case toast.
 */
export async function validateRepoRoot(path: string): Promise<string> {
  const raw = await invoke("validate_repo_root", { path });
  return parseResponse(z.string().min(1), raw, "Validate Repo Root Returned An Invalid Response.");
}

// ── Session commands ─────────────────────────────────

/**
 * A `Session` as every session command returns it: Rust's `Session`
 * (`crates/swarm-core/src/session/manager.rs`), with `createdAt` in Unix
 * seconds and no `updatedAt` (Rust does not track one). Normalized into
 * a frontend `Session`: `createdAt` becomes an ISO string, `updatedAt`
 * starts equal to it, and the result must pass `SessionSchema`, so the
 * session store never holds an `updatedAt` that `Temporal.Instant.from`
 * or a sort cannot read.
 */
const SessionResponseSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    workerIds: z.array(z.uuid()),
    createdAt: UnixSecondsAsIso,
    config: z.record(z.string(), z.unknown()).optional(),
  })
  .transform((raw) => ({ ...raw, updatedAt: raw.createdAt }))
  .pipe(SessionSchema);

const SESSION_SHAPE_ERROR = "The Session Backend Returned An Unexpected Shape.";

/**
 * Creates a session named `name`. Sends `config: {}` because Rust's
 * `create_session` requires the argument (no `#[serde(default)]`).
 */
export async function createSession(name: string): Promise<Session> {
  const raw = await invoke("create_session", { name, config: {} });
  return parseResponse(SessionResponseSchema, raw, SESSION_SHAPE_ERROR);
}

/** Deletes a session by UUID, with its associated data. */
export async function deleteSession(id: string): Promise<void> {
  return invoke<void>("delete_session", { id });
}

/** Every session in the backend store; `[]` without a backend transport. */
export async function listSessions(): Promise<Session[]> {
  if (!hasTransport()) return [];
  const raw = await invoke("list_sessions");
  return parseResponse(z.array(SessionResponseSchema), raw, SESSION_SHAPE_ERROR);
}

/**
 * Adds a worker to a session's `workerIds` (`session_add_worker`).
 * When the membership actually changes the backend emits
 * `session_worker_added`, which `useSessionEvents` mirrors into
 * `useSessionStore`; `spawnWorkerFromSpec` (`#lib/worker-spawn`) also
 * mirrors the result itself, through the idempotent
 * `addWorkerToSession`, so either may land first.
 */
export async function sessionAddWorker(sessionId: string, workerId: string): Promise<void> {
  return invoke<void>("session_add_worker", { sessionId, workerId });
}

/**
 * Removes a worker from a session's `workerIds`
 * (`session_remove_worker`). The backend emits `session_worker_removed`,
 * which `useSessionEvents` mirrors into `useSessionStore`; callers do not
 * update the store themselves.
 */
export async function sessionRemoveWorker(sessionId: string, workerId: string): Promise<void> {
  return invoke<void>("session_remove_worker", { sessionId, workerId });
}

// ── Worktree Folder ──────────────────────────────────

/**
 * Opens worker `workerId`'s worktree folder in the system file manager
 * (`open_worker_directory`, `src-tauri/src/commands/native.rs`). The shell
 * looks the path up in its own registry and opens it only while it is a
 * real directory: the webview names a worker, never a path, and holds no
 * opener path scope, because an agent can write a `run.bat` into its
 * worktree and a path grant would let the webview have the OS run it.
 * Desktop-only like `send_notification`, so callers gate on {@link isTauri}.
 */
export async function openWorkerDirectory(workerId: string): Promise<void> {
  return invoke<void>("open_worker_directory", { workerId });
}

// ── Notifications ────────────────────────────────────

/**
 * Shows a native OS notification (`send_notification`). Desktop-only:
 * swarmd has no such command (`swarm_core::commands::NATIVE_ONLY`), so
 * this gates on {@link isTauri} and is a no-op on a swarmd-served page
 * and in a browser preview.
 */
export async function sendNotification(title: string, body: string): Promise<void> {
  if (!isTauri()) return;
  return invoke<void>("send_notification", { title, body });
}

// ── Updater ──────────────────────────────────────────

/** `check_for_updates`' result (`src-tauri/src/commands/native.rs`). */
const UpdateCheckResultSchema = z.object({
  available: z.boolean(),
  version: z.string().optional(),
  body: z.string().nullish(),
  date: z.string().nullish(),
});

/** Result of a manual or on-launch update check. */
type UpdateCheckResult = z.output<typeof UpdateCheckResultSchema>;

/**
 * Asks the configured update endpoint for a newer version.
 * Desktop-only. Unlike {@link sendNotification}, which is a silent no-op
 * there, it rejects with an `Error` ("Update Checks Need The Desktop
 * App") when the transport has no updater or there is no Tauri bridge,
 * because a check that never ran must not read as "up to date".
 */
export async function checkForUpdates(): Promise<UpdateCheckResult> {
  if (!hasCapability("autoUpdate") || !isTauri()) {
    throw new Error("Update Checks Need The Desktop App");
  }
  const raw = await invoke("check_for_updates");
  return parseResponse(UpdateCheckResultSchema, raw, "Update Check Returned An Unexpected Shape.");
}

// ── Config ───────────────────────────────────────────

/**
 * Reads `key` through the Rust-owned config (`read_config`): the flat
 * `swarm-config.json`, or the OS keychain for `anthropic_api_key`
 * (`swarm-secrets.json` on a host without one), validated with
 * `schema`. Resolves `null` when the key is unset, the value does not
 * match `schema` (logged with the zod issues, which never include the
 * value), or there is no backend.
 */
export async function readConfig<S extends z.ZodType>(
  key: string,
  schema: S,
): Promise<z.output<S> | null> {
  const raw = (await invoke("read_config", { key })) ?? null;
  if (raw === null) return null;
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  console.warn(`[config] Ignoring invalid "${key}" in the config.`, parsed.error.issues);
  return null;
}

/**
 * Writes `key` through the Rust-owned config (`write_config`):
 * `swarm-config.json`, or the OS keychain for `anthropic_api_key`
 * (`swarm-secrets.json` on a host without one).
 */
export async function writeConfig<T>(key: string, value: T): Promise<void> {
  return invoke<void>("write_config", { key, value });
}

// ── Ship chain ────────────────────────────────────────
//
// Every ship command can reject with a typed `ShipError`
// (`{ kind, message, remedy, output }`, see `swarm_core::git::ship::ShipError`;
// a rejection without `output` parses with `output: null`)
// instead of a string. Each wrapper re-throws that as a
// `ShipCommandError`, so callers catch a real `Error` and narrow with
// `instanceof ShipCommandError` when they need `kind`/`remedy`.

/**
 * A ship command failure carrying the typed `ShipError` the backend
 * returned (Tauri and swarmd both deliver it as the plain object, kept
 * here as the `cause`).
 */
export class ShipCommandError extends Error {
  readonly shipError: ShipError;

  constructor(shipError: ShipError, options?: ErrorOptions) {
    super(shipError.message, options);
    this.name = "ShipCommandError";
    this.shipError = shipError;
  }
}

/**
 * Runs a ship command: a rejection matching `ShipErrorSchema` becomes a
 * {@link ShipCommandError}, any other one (a task panic, a missing
 * backend) an `Error`; the result is validated with `schema`. A `null` or
 * `undefined` rejection carries no text, so its `Error` is blank (the ship
 * flow then shows no Git Output for it) instead of reading "null".
 */
async function shipCommand<S extends z.ZodType>(
  cmd: string,
  args: Record<string, unknown>,
  schema: S,
  shapeError: string,
): Promise<z.output<S>> {
  let raw: unknown;
  try {
    raw = await invoke(cmd, args);
  } catch (err) {
    const parsed = ShipErrorSchema.safeParse(err);
    if (parsed.success) throw new ShipCommandError(parsed.data, { cause: err });
    throw err == null ? new Error("", { cause: err }) : asError(err);
  }
  return parseResponse(schema, raw, shapeError);
}

/**
 * Computes the read-only ship preflight for `workerId`, evaluated for
 * `mode` (the backend defaults to `"all"`): branch/remote/tracking
 * state, working-tree status, the secret/size deny-list preview (a
 * `"staged"` preview covers only what is already indexed, exactly what
 * `gitStageCommit` would commit), the `canShip`/`blockers` verdict, the
 * `seal` of what a commit in `mode` would hold, and the commits that a push
 * would send now (`unpushed`, and `unpushedElsewhere` for those that another
 * branch of `origin` has). A page that shows the changes reads them after
 * it has the seal, and gives the seal back to {@link gitStageCommit}.
 */
export async function gitShipPreflight(
  workerId: string,
  mode?: StagingMode,
): Promise<ShipPreflight> {
  return shipCommand(
    "git_ship_preflight",
    { workerId, mode },
    ShipPreflightSchema,
    "Ship Preflight Returned An Unexpected Shape.",
  );
}

/**
 * Stages (per `mode`) and commits `workerId`'s worktree; the backend
 * appends the `Swarm-Seq-Range` trailer. `shipId` (a fresh
 * `crypto.randomUUID()` per ship attempt) correlates the
 * `ship_progress`/`ship_settled` events with the caller's progress UI.
 * `finalStep` is `true` only for "Commit Only": it makes a success also
 * emit the terminal `ship_settled` receipt. A failure emits the receipt
 * whatever `finalStep` is, except `nothingToCommit`, which emits only a
 * `ship_progress` error row and leaves the attempt open, so the caller can
 * still {@link gitPush} commits that already exist (`ShipPreflight.ahead >
 * 0`) under the same `shipId`. A call whose arguments do not deserialize or
 * whose `shipId` is not a UUID, which rejects before it reports a step, or
 * whose backend task panics settles nothing either; a malformed `workerId`
 * with a valid `shipId` still settles, under the nil worker id.
 * `expectedSeal` is the `ShipPreflight.seal`, of the same `mode`, under which
 * the changes were shown. The backend compares it with the worktree before it
 * stages anything and once more when everything is staged, refuses a
 * difference as `changed` with nothing committed, and says in
 * `CommitOutcome.asShown` whether the finished commit is what was shown (a
 * hook runs last). Omitted, nothing is compared.
 */
export async function gitStageCommit(
  workerId: string,
  shipId: string,
  message: string,
  mode: StagingMode,
  finalStep: boolean,
  expectedSeal?: string,
): Promise<CommitOutcome> {
  const args = { workerId, shipId, message, mode, finalStep };
  return shipCommand(
    "git_stage_commit",
    expectedSeal === undefined ? args : { ...args, expectedSeal },
    CommitOutcomeSchema,
    "Git Stage Commit Returned An Unexpected Shape.",
  );
}

/**
 * Pushes `workerId`'s branch to `origin` (fixed argv, never forced; the
 * upstream is recorded after the push). The backend resolves the tip of the checked-out
 * branch itself and pushes that commit as `<sha>:refs/heads/<branch>`
 * (see `swarm_core::git::ship::push`), so already-committed, unpushed
 * work (`ShipPreflight.ahead > 0`) can be pushed without a
 * `gitStageCommit` in the same attempt. On success it records the
 * worker's push (`PushRecord`: sha and refs) and
 * `lastShippedSeq`/`lastShippedCommit`. `finalStep` is `true` for
 * "Commit + Push" and `false` when a {@link shipCompareUrl} call follows.
 * `expectedRemote` is the `ShipPreflight.remote` the user was shown: the
 * backend re-reads `origin`'s redacted push URL under the repo lock and
 * refuses a mismatch as `pushRejected` ("The `origin` Push URL Changed
 * After The Preview, So Nothing Was Pushed — Refresh Preflight To Review
 * The New Destination.") before anything is sent. Omitted (or `null`), the
 * destination is not bound to a preview. `shown` is the branch and the commit
 * the user was shown (`ShipPreflight.headSha`, or the `CommitOutcome.sha` of
 * this attempt): the backend compares them with the checked-out branch and its
 * tip and refuses a difference as `changed` before anything is sent. They are
 * never what is pushed. Omitted, they are not compared.
 */
export async function gitPush(
  workerId: string,
  shipId: string,
  finalStep: boolean,
  expectedRemote?: string | null,
  shown?: { readonly branch: string; readonly sha: string },
): Promise<PushOutcome> {
  const args = { workerId, shipId, finalStep, expectedRemote };
  return shipCommand(
    "git_push",
    shown === undefined ? args : { ...args, expectedBranch: shown.branch, expectedSha: shown.sha },
    PushOutcomeSchema,
    "Git Push Returned An Unexpected Shape.",
  );
}

/**
 * Builds the GitHub compare URL for `workerId`'s worktree, prefilled
 * with `title`/`body` through `quick_pull=1` (capped server-side at 6000
 * characters, `body` truncated first). The receipt carries the sha and
 * ref of the worker's latest recorded push (its `PushRecord`), never
 * values from the caller. Always the final step of "Commit
 * + Push + Open Compare Page": emits the terminal `ship_settled` receipt
 * on success and failure (not for arguments that do not deserialize or a
 * `shipId` that is not a UUID, which reject before it reports a step, or a
 * panicked backend task; a malformed `workerId` with a valid `shipId` still
 * settles, under the nil worker id).
 */
export async function shipCompareUrl(
  workerId: string,
  shipId: string,
  title: string,
  body: string,
): Promise<string> {
  return shipCommand(
    "ship_compare_url",
    { workerId, shipId, title, body },
    z.string().min(1),
    "Ship Compare URL Returned An Unexpected Shape.",
  );
}

/**
 * The causal record of `workerId`'s current ship range: turns, tool
 * calls and any commits already made in the range the next
 * `gitStageCommit` would cite. Read-only; the range is resolved
 * server-side with the same algorithm `git_stage_commit` uses. See
 * `#lib/ship-causal`'s `renderCausalRecordSection` for its rendering.
 */
export async function shipContext(workerId: string): Promise<ShipContext> {
  return shipCommand(
    "ship_context",
    { workerId },
    ShipContextSchema,
    "Ship Context Returned An Unexpected Shape.",
  );
}
