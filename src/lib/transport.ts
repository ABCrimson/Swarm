import { isTauri, invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen, type UnlistenFn } from "@tauri-apps/api/event";
import { getLastSeq } from "#lib/event-cursor";
import { FrameQueue } from "#lib/frame-queue";
import { isError } from "#lib/is-error";

/**
 * What a transport can honestly promise. `hasTransport()` in
 * `#lib/tauri` reads `kind`; `hasCapability()` there reads the feature
 * flags, and the desktop-only controls gate on it (ADR-0024): file
 * dialogs and workspace browsing, the local stores (session snapshots,
 * saved templates), the native-notification setting, the update check
 * and the webview-direct AI chat are hidden, or disabled with
 * `DESKTOP_ONLY_REASON`, where a flag is false. The flags are fixed
 * per build, so call sites that invoke a Tauri plugin also check
 * `isTauri()`: a plain-browser preview of the desktop build has every
 * flag but no bridge.
 */
export interface TransportCapabilities {
  readonly kind: "tauri" | "ws";
  /** Local filesystem browsing (FileTree/FileViewer/export) — plugin-fs/plugin-dialog-backed, Tauri-only. */
  readonly workspaceBrowsing: boolean;
  /** Native OS notifications (`tauri-plugin-notification`). */
  readonly nativeNotifications: boolean;
  /** The in-app auto-updater (`tauri-plugin-updater`). */
  readonly autoUpdate: boolean;
  /** The webview-direct AI chat path (`AIChat.tsx`, `dangerouslyAllowBrowser` fetch straight to Anthropic) — never available remotely; remote AI goes through the agent-adapter RPC surface instead. */
  readonly localAiChat: boolean;
  /** The local store files (`#lib/lazy-store`, the desktop shell's `store_*` commands): session snapshots, saved templates, automatic snapshots and the tools of the Tools page — Tauri-only. */
  readonly localStores: boolean;
}

/** The seam every backend call and event subscription crosses. */
export interface Transport {
  /**
   * Runs one backend command. Rejects with the command's own error
   * value (a string, or a structured object such as a ship error) on
   * failure, exactly as Tauri IPC does, and with an `Error` for a
   * transport failure. Over the daemon a sent command whose reply never
   * arrives rejects with a {@link RpcTimeoutError} (after
   * {@link rpcDeadlineMs}) or {@link RpcConnectionLostError}; see
   * {@link isOutcomeUnknown}. Tauri IPC has no deadline.
   */
  invoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  /**
   * Subscribes to a backend event channel. Rejects only for a failure no
   * reconnect can fix: over the daemon, a refused token
   * ({@link DaemonAuthError}).
   */
  listen<T>(event: string, handler: (payload: T) => void): Promise<UnlistenFn>;
  /** Idempotent. Establishes (or confirms) connectivity; a no-op for `tauriTransport`. */
  connect(): Promise<void>;
  readonly capabilities: TransportCapabilities;
}

const noopUnlisten: UnlistenFn = () => {};

// ── tauriTransport ───────────────────────────────────────────────────

/** The events that the shell sent, each for the one who listens. An answer that comes after them is told after them. */
const arrived = new FrameQueue<() => void>((tell) => tell());

/**
 * Tauri IPC. Outside the desktop shell (a plain `pnpm dev` browser
 * preview) every command resolves `undefined` and every subscription is
 * a no-op, so the UI renders its empty states instead of crashing.
 */
export const tauriTransport: Transport = {
  async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
    if (!isTauri()) return undefined as T;
    try {
      return await tauriInvoke<T>(cmd, args);
    } finally {
      arrived.flush();
    }
  },
  async listen<T>(event: string, handler: (payload: T) => void): Promise<UnlistenFn> {
    if (!isTauri() || LINK_CHANNELS.includes(event)) return noopUnlisten;
    if (event !== EVENT_CHANNEL) return tauriListen<T>(event, (e) => handler(e.payload));
    let isOver = false;
    const unlisten = await tauriListen<T>(event, ({ payload }) =>
      arrived.push(() => {
        if (!isOver) handler(payload);
      }),
    );
    return () => {
      isOver = true;
      unlisten();
    };
  },
  async connect(): Promise<void> {
    // Tauri IPC has no connection lifecycle to establish.
  },
  capabilities: {
    kind: "tauri",
    workspaceBrowsing: true,
    nativeNotifications: true,
    autoUpdate: true,
    localAiChat: true,
    localStores: true,
  },
};

// ── wsTransport ──────────────────────────────────────────────────────
//
// Wire protocol mirrors `swarm_core::protocol` exactly (see that
// module's doc): every frame is one JSON text message; five kinds carry
// a `"frame"` tag (`hello`/`ready`/`replayEnd`/`rpc`/`rpcResult`); the
// sixth (`event`) is a BARE `DomainEvent` — no wrapper — distinguished
// from every control frame by the absence of a `"frame"` key.

const TOKEN_STORAGE_KEY = "swarmd.token";
/** The one event channel; `#lib/event-bus` listens on it. */
export const EVENT_CHANNEL = "swarm://events";
/**
 * Brackets the daemon's replay for each socket, for `#lib/event-bus`:
 * `{ phase: "start" }` when `ready` arrives (the replay for this `hello`
 * follows on {@link EVENT_CHANNEL}), `{ phase: "end", seq }` on
 * `replayEnd` (live events follow `seq`). Only `wsTransport` serves it;
 * Tauri IPC has no reconnect and no replay.
 */
export const REPLAY_CHANNEL = "swarm://replay";
/**
 * Delivers the {@link DaemonAuthError} when `swarmd` refuses the token on
 * a socket the reconnect loop opened (the backoff timer or a wake), where
 * no caller awaits the rejection: a tab that was connected and meets a
 * daemon restarted with a new token, or one whose first handshake failed
 * for another reason, so its {@link EVENT_CHANNEL} subscription already
 * resolved. A refusal a `listen` on {@link EVENT_CHANNEL} rejects with is
 * not repeated here. The loop stops on the refusal, so a tab hears it
 * once. Only `wsTransport` serves it; Tauri IPC has no token.
 */
export const REFUSED_CHANNEL = "swarm://refused";
/**
 * Says that the link to `swarmd` was lost, and that it is back, once for
 * each; a refused token says the first a second time, with `refused`. It is
 * back at the `replayEnd`, when this tab has what it missed. Who subscribes
 * while the link is lost hears that at once. Only `wsTransport` serves it;
 * Tauri IPC has no link to lose.
 */
export const LINK_CHANNEL = "swarm://link";
/** What `wsTransport` alone serves, about its own socket. */
const LINK_CHANNELS: readonly string[] = [REPLAY_CHANNEL, REFUSED_CHANNEL, LINK_CHANNEL];

/** What {@link LINK_CHANNEL} delivers. */
export interface LinkState {
  readonly up: boolean;
  /** When the last frame arrived, in epoch milliseconds; 0 when none ever did. */
  readonly heardAt: number;
  /** `swarmd` refused the token, so nothing is tried any more. */
  readonly refused: boolean;
}

/** What {@link REPLAY_CHANNEL} delivers. */
export type ReplayMarker =
  { readonly phase: "start" } | { readonly phase: "end"; readonly seq: number };
const BASE_RECONNECT_DELAY_MS = 500;
const MAX_RECONNECT_DELAY_MS = 15_000;
const JITTER_FRACTION = 0.3;
/**
 * How long an OPEN socket gets to deliver any frame after the page woke
 * (tab visible again, back/forward-cache restore, network back). The
 * daemon sends an ephemeral `system_metrics` event every 500 ms
 * (`METRICS_INTERVAL`, `crates/swarm-core/src/metrics.rs`), so three
 * periods of silence mean the link died while the page slept.
 */
export const WAKE_PROBE_MS = 1500;
/**
 * The idle watchdog's starting period. The watchdog runs while a ready
 * socket has an event listener, and a check that finds no frame since
 * the previous one abandons the socket. The daemon sends every session
 * a `system_metrics` event every 500 ms (see {@link WAKE_PROBE_MS}), so
 * 5 s is ten missed heartbeats and a dead link is noticed 5 to 10 s
 * after its last frame.
 *
 * Silence does not prove a dead link. A browser delivers a WebSocket
 * message only once all of it has arrived and reports nothing while one
 * is in transit, and the heartbeats queue behind it on the same stream,
 * so a live link carrying one message that takes longer than the period
 * to arrive (an uncapped tool result over a slow tunnel: about 600 KB at
 * 1 Mbit/s) looks the same. So does a page frozen just after a check,
 * if its timer runs before the queued messages on resume. Each false
 * trip costs one reconnect, whose `hello` replays from `lastSeq`, and
 * doubles the next socket's period, up to {@link DEFAULT_RPC_DEADLINE_MS}
 * (5, 10, 20, 30 s). A widened socket keeps its period until the first
 * check after its `replayEnd` that sees a frame, at most one period after
 * the replay that re-carries the slow message; a link that dies before
 * then is noticed within two widened periods (up to 60 s). From then on
 * it watches at 5 s, so a dead link found later is still noticed 5 to
 * 10 s after its last frame, and the socket after it starts at 10 s.
 * Only a persisted event is re-carried: an `rpcResult` or ephemeral
 * event a trip cut off is lost, and its retry runs at the window in
 * force then. A message that takes longer than 30 s to arrive trips
 * every socket, as it trips the rpc watchdog.
 */
export const IDLE_SILENCE_MS = 5_000;
/**
 * Bound on the `hello` → `ready` handshake, the deadline of every `rpc`
 * that runs no budgeted git call (see {@link rpcDeadlineMs}), and the
 * period of the rpc watchdog (see `WsTransport`). A hung daemon, a
 * lost response or a proxy that holds the upgrade open rejects the
 * caller instead of leaving it pending forever.
 */
export const DEFAULT_RPC_DEADLINE_MS = 30_000;
/**
 * The daemon's budget for one ship index mutation (`add`, `restore
 * --staged`, `commit`, which runs the user's pre-commit hooks):
 * `MUTATE_TIMEOUT` in `crates/swarm-core/src/git/cli.rs`.
 * `transport.deadlines.test.ts` reads that file and fails when the two
 * drift.
 */
export const GIT_MUTATE_BUDGET_MS = 600_000;
/**
 * The daemon's budget for a ship `git push`: `PUSH_TIMEOUT` in
 * `crates/swarm-core/src/git/cli.rs`, pinned by
 * `transport.deadlines.test.ts`.
 */
export const GIT_PUSH_BUDGET_MS = 600_000;
/**
 * The daemon's budget for one whole-tree or whole-history git query
 * (`status`, `diff --numstat`, `show --numstat`, `rev-list --count`,
 * `ls-files --stage`, `cat-file --batch-check`): `SCAN_TIMEOUT` in
 * `crates/swarm-core/src/git/cli.rs`, pinned by
 * `transport.deadlines.test.ts`.
 */
export const GIT_SCAN_BUDGET_MS = 60_000;
/**
 * The daemon's budget for one cheap git query (`rev-parse`,
 * `symbolic-ref`, `remote get-url`, `config`; also the bookkeeping
 * `branch --set-upstream-to` after a push): `READ_TIMEOUT` in
 * `crates/swarm-core/src/git/cli.rs`, pinned by
 * `transport.deadlines.test.ts`.
 */
export const GIT_READ_BUDGET_MS = 15_000;
/**
 * Slack added to the summed git budgets of a command: the daemon's
 * `rpcResult` crosses the socket, and the daemon's own scheduling
 * (task spawn, event-log reads, JSON) sits outside every git budget. It
 * does not cover the wait for the per-repo ship lock (`RepoLocks`):
 * a mutation queued behind another worker's ship in the same repository
 * can outlast this margin, so an expiry always means "outcome unknown",
 * never "failed".
 */
export const RPC_DEADLINE_MARGIN_MS = 30_000;

/**
 * How long a client waits for the `rpcResult` of `cmd`. The daemon sets
 * no deadline on an rpc, so this is the one place a per-command wait is
 * decided. A command that runs budgeted git calls is bounded as an
 * operation: the sum of the budgets of every git call its worst-case
 * path runs, and of every look at the files themselves that has a budget of
 * its own, plus {@link RPC_DEADLINE_MARGIN_MS}. Counted from the
 * daemon source (`crates/swarm-core/src`), each call once:
 *
 * - `git_stage_commit` (`stage_and_commit` in `git/ship/commit.rs`): 24 of
 *   `SCAN_TIMEOUT` (`stays_on_this_machine`'s `ls-files --stage` and
 *   `--others`; `StatusSnapshot::read` twice; in each of two
 *   `deny::partition` runs the look at the names with a `~` and
 *   `index_blob_sizes`' `ls-files --stage` and `cat-file --batch-check`; the
 *   `ls-files --stage`, `check-attr` and the reading of the files of two seals;
 *   `update-index --force-remove`; `unlike_what_was_shown`'s `ls-tree`,
 *   `update-index` and `diff`; then `commit_diff_stat`'s `show --numstat`; after a
 *   refusal two `ls-files` and `update-index --index-info`), 4 mutations (the
 *   `restore --staged`, `add`, `add --sparse` and `commit` `mutate` calls; `MUTATE_TIMEOUT`
 *   each) and 16 reads (`repo::locate` in `guard_not_primary_checkout`,
 *   `resolve_live_branch`'s `symbolic-ref`, `repo::locate` and `--version` in
 *   `stays_on_this_machine`, `config` and `sparse-checkout check-rules` for each
 *   status, `write-tree`, `repo::head_sha`, then `made`'s
 *   `show`, `stripspace`, `interpret-trailers` and `symbolic-ref`;
 *   `repo::locate` and `repo::head_sha` for the index that a refusal puts back;
 *   `READ_TIMEOUT` each) = 24 × 60 s + 4 × 600 s + 16 × 15 s, plus the margin.
 *   The `ls-files` of a refusal takes the place of what no longer runs.
 *   A submodule that changed costs one read more for each seal, and all of them two
 *   `config` more for each status, here and in a preflight, which the sum does not
 *   hold. The first partition measures index blobs (2 scans) and the
 *   second seal lists the index and the attributes only for "staged" mode, `add`
 *   and the removal run only for "all", and the seals and `made` only for a call with `expectedSeal`, so no
 *   single call runs every one; the deadline takes the union because it does
 *   not see the arguments.
 * - `git_push` (`push` in `git/ship/push.rs`): the push (`mutate` with
 *   `PUSH_TIMEOUT`) and 7 reads (`repo::locate`; `resolve_live_branch`'s
 *   `symbolic-ref`; `resolve_base_branch`'s `origin_head_branch` and
 *   `configured_default_branch`; `push_urls`' `remote get-url`;
 *   `resolve_push_sha`'s `rev-parse refs/heads/<branch>`; and, after the
 *   push, `set_upstream_args`' `branch --set-upstream-to`, a `mutate` call
 *   that runs under `READ_TIMEOUT`) = 600 s + 7 × 15 s.
 * - `git_ship_preflight` (`preflight` in `git/ship/preflight.rs`): 15 of
 *   `SCAN_TIMEOUT` (`stays_on_this_machine`'s two `ls-files`;
 *   `StatusSnapshot::read`; `ahead_since_base`'s `rev-list --count`;
 *   `deny::partition`'s look at the names with a `~`, `ls-files --stage` and
 *   `cat-file --batch-check`; `preview_diff_stat`'s two `diff --numstat`; the
 *   seal's `ls-files --stage`, `check-attr` and reading of the files; `log` and
 *   `diff-tree` for the commits that wait to be pushed, and one budget for all
 *   that is asked of those that another branch has, `elsewhere`) and 9 reads (`repo::locate` twice,
 *   `--version`, the status' `config` and `sparse-checkout check-rules`,
 *   `resolve_base_branch`'s two queries, `push_urls`,
 *   `remote get-url`; `READ_TIMEOUT` each) = 15 × 60 s + 9 × 15 s. The two index-blob scans run
 *   only in "staged" mode and for a file that a sparse checkout leaves out, and
 *   the second `diff` only for such a file; the bound covers them.
 * - `ship_compare_url` (`compare_url_with_record` in `git/ship/push.rs`):
 *   4 reads (`resolve_live_branch`, which runs only when no push is on
 *   record; `push_urls`; `resolve_base_branch`'s two queries;
 *   `READ_TIMEOUT` each) = 4 × 15 s.
 * - `worker_changes` and `worker_file_diff` (`compare` in
 *   `commands/git.rs`): at most `READ_TIMEOUT` for a place among the two
 *   comparisons that run at once (`GIT_READS`), then one `SCAN_TIMEOUT` for
 *   all the comparison's git calls and file reads together = 15 s + 60 s.
 *
 * Every other command gets {@link DEFAULT_RPC_DEADLINE_MS}. The ship
 * flow reuses this as the window in which a lost reply may still be
 * reconciled. The wait for the per-repo ship lock is in none of these
 * sums (see {@link RPC_DEADLINE_MARGIN_MS}). A mutation that fails on
 * lock contention is retried once (`RepoLocks::run_serialized`), which can
 * spend its budget twice; like the ship-lock wait, that overrun lands in
 * the reconcile window.
 */
export function rpcDeadlineMs(cmd: string): number {
  switch (cmd) {
    case "git_stage_commit":
      return (
        24 * GIT_SCAN_BUDGET_MS +
        4 * GIT_MUTATE_BUDGET_MS +
        16 * GIT_READ_BUDGET_MS +
        RPC_DEADLINE_MARGIN_MS
      );
    case "git_push":
      return GIT_PUSH_BUDGET_MS + 7 * GIT_READ_BUDGET_MS + RPC_DEADLINE_MARGIN_MS;
    case "git_ship_preflight":
      return 15 * GIT_SCAN_BUDGET_MS + 9 * GIT_READ_BUDGET_MS + RPC_DEADLINE_MARGIN_MS;
    case "ship_compare_url":
      return 4 * GIT_READ_BUDGET_MS + RPC_DEADLINE_MARGIN_MS;
    case "worker_changes":
    case "worker_file_diff":
      return GIT_READ_BUDGET_MS + GIT_SCAN_BUDGET_MS + RPC_DEADLINE_MARGIN_MS;
    default:
      return DEFAULT_RPC_DEADLINE_MS;
  }
}

/** Close code `swarmd` sends when the `hello` token is missing or wrong (`crates/swarmd/src/ws.rs`). */
const UNAUTHORIZED_CLOSE_CODE = 4401;

/**
 * Thrown by {@link WsTransport.invoke} when no `rpcResult` arrives within
 * {@link rpcDeadlineMs} of the command. The frame was sent, so the
 * command may still be running on the daemon: the outcome is unknown
 * ({@link isOutcomeUnknown}). When nothing at all arrived on the socket in
 * that window, the socket is also closed so the reconnect loop replaces it.
 */
export class RpcTimeoutError extends Error {
  readonly cmd: string;
  readonly deadlineMs: number;

  constructor(cmd: string, deadlineMs: number) {
    super(`RPC "${cmd}" Timed Out After ${deadlineMs}ms.`);
    this.name = "RpcTimeoutError";
    this.cmd = cmd;
    this.deadlineMs = deadlineMs;
  }
}

/**
 * Thrown to every rpc still pending when its socket closes. The frame
 * was sent, and the daemon finishes a command even after its connection
 * drops, so the outcome is unknown ({@link isOutcomeUnknown}).
 */
export class RpcConnectionLostError extends Error {
  readonly cmd: string;

  constructor(cmd: string) {
    super("WebSocket Connection Closed.");
    this.name = "RpcConnectionLostError";
    this.cmd = cmd;
  }
}

/**
 * True when `err` says an rpc was sent but its reply never arrived (a
 * {@link RpcTimeoutError} or {@link RpcConnectionLostError}), so the
 * command may have run. A command's own error value, and a failure
 * before the frame was sent (not connected, handshake, auth), are
 * definite and return false.
 */
export function isOutcomeUnknown(err: unknown): err is RpcTimeoutError | RpcConnectionLostError {
  return err instanceof RpcTimeoutError || err instanceof RpcConnectionLostError;
}

/**
 * Thrown when `swarmd` refuses the access token (close code 4401), by
 * the handshake that was refused and by every later `connect`, `invoke`
 * and `listen` while the token is the one refused: those fail at
 * once, opening no socket, and nothing reconnects, because the same token
 * cannot succeed. A refusal on a socket the reconnect loop opened, which
 * no caller awaits, is delivered on {@link REFUSED_CHANNEL} instead.
 * Opening a fresh `#t=` link in the same tab reloads the
 * page with the fragment in its URL, and the reloaded page stores the new
 * token (see the `hashchange` listener in {@link WsTransport}'s
 * constructor). Nothing was sent, so the failure is definite
 * ({@link isOutcomeUnknown} is false).
 */
export class DaemonAuthError extends Error {
  constructor() {
    super("The Swarm Daemon Rejected The Access Token. Reopen The Link Printed By swarmd.");
    this.name = "DaemonAuthError";
  }
}

/** In-memory fallback for when `sessionStorage` throws (private-mode Safari, etc.) — keeps the CURRENT tab working even though a reload would lose it. */
let inMemoryToken: string | null = null;

/**
 * Reads a token out of `location.hash`, if present, persists it to
 * `sessionStorage`, and immediately scrubs the fragment, so it never
 * lingers in browser history, a shared screenshot, or a
 * `Referer`-leaking outbound request.
 *
 * Called at module init in the `pnpm build:web` build (bottom of this
 * file), before any network I/O: a lazy first-connect read would leave
 * the token in the visible URL for the whole first connect attempt. `WsTransport` calls it again
 * when a `#t=` fragment arrives by `hashchange` in a tab whose token was
 * not refused (a refused tab reloads and lands here). The fragment
 * is scrubbed even when it cannot be decoded, and a malformed one never
 * throws: this runs at import time, where an exception would stop the
 * app from booting. Exported so tests can re-run it after changing
 * `location.hash`.
 */
export function initTokenFromLocationHash(): void {
  if (typeof window === "undefined") return;
  const hash = window.location.hash;
  if (!hash.startsWith("#t=")) return;

  try {
    const token = decodeURIComponent(hash.slice(3));
    inMemoryToken = token;
    try {
      window.sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
    } catch {
      // sessionStorage unavailable — `inMemoryToken` still covers this tab.
    }
  } catch {
    console.warn("[transport] Ignoring an undecodable #t= token fragment.");
  } finally {
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
  }
}

/**
 * The daemon token for a `hello`: `sessionStorage` first (populated by
 * {@link initTokenFromLocationHash}), then `inMemoryToken` when
 * `sessionStorage` has none or throws.
 */
function readToken(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const stored = window.sessionStorage.getItem(TOKEN_STORAGE_KEY);
    if (stored !== null) return stored;
  } catch {
    // fall through to inMemoryToken below
  }
  return inMemoryToken;
}

interface PendingRpc {
  /** The command, so a close can name what was in flight. */
  readonly cmd: string;
  readonly resolve: (value: unknown) => void;
  /** A command error value (as the daemon sent it) or a transport `Error`. */
  readonly reject: (error: unknown) => void;
}

/** One socket and the RPCs sent on it — a stale socket's close only fails its own calls. */
interface Connection {
  readonly ws: WebSocket;
  readonly pending: Map<string, PendingRpc>;
  /** Frames received so far; an RPC timeout or a watchdog check with no change since its start means the link is dead. */
  framesReceived: number;
  /** `ready` arrived: the handshake succeeded and an `rpc` may be sent. Until then `connect()` waits for the handshake. */
  ready: boolean;
  /** `replayEnd` arrived: every persisted event the `hello` asked for has been delivered, so a slow replayed message is behind this socket. */
  replayEnded: boolean;
  /** The rpc watchdog's interval while any rpc is pending; see {@link WsTransport.armWatchdog}. */
  watchdog: ReturnType<typeof setInterval> | null;
  /** The idle watchdog's interval while the socket is ready and has a listener; see {@link WsTransport.syncIdleWatchdog}. */
  idleWatchdog: ReturnType<typeof setInterval> | null;
  /** Rejects this socket's pending handshake, if any, so an abandoned connect clears `connectPromise`. */
  failHandshake: () => void;
}

interface ReadyFrame {
  frame: "ready";
  serverSeq: number;
  version: number;
  caps: unknown;
}
interface ReplayEndFrame {
  frame: "replayEnd";
  seq: number;
}
interface RpcResultFrame {
  frame: "rpcResult";
  id: string;
  ok: boolean;
  result?: unknown;
  error?: unknown;
}
type ServerControlFrame = ReadyFrame | ReplayEndFrame | RpcResultFrame;

function isControlFrame(raw: unknown): raw is ServerControlFrame {
  return typeof raw === "object" && raw !== null && "frame" in raw;
}

/**
 * Backs `#lib/tauri`'s `invoke`/`listen` in the `pnpm build:web` build
 * that `swarmd --serve-ui` serves (`__SWARM_TRANSPORT__ === "ws"`).
 *
 * One shared socket for the whole tab: `rpc` calls and the live
 * `swarm://events` subscription share it. Sharing it orders nothing
 * between rpcs: the daemon runs each as its own task (at most 8 at once
 * per connection, refusing the excess), so a caller that needs order
 * keeps one call in flight, as terminal input does (`openTerminalInput`
 * in `#lib/tauri`). Reconnects with capped,
 * jittered exponential backoff; every reconnect's `hello` carries the
 * event bus's `lastSeq`, so the daemon replays only what this tab
 * missed. The link is up once the daemon's `ready` arrives, not when the
 * socket opens: `connect()` and every `invoke` wait for it, so no `rpc`
 * goes out on a socket the daemon may still refuse. Exported (besides
 * the {@link wsTransport} singleton) so tests can construct isolated
 * instances against a fake `WebSocket`.
 */
export class WsTransport implements Transport {
  private connection: Connection | null = null;
  private connectPromise: Promise<void> | null = null;
  private readonly listeners = new Set<(payload: unknown) => void>();
  /** The events of the socket. Every other frame, and the end of the socket, is told after those that came before it. */
  private readonly arrived = new FrameQueue((event) => {
    for (const listener of this.listeners) listener(event);
  });
  /** Who listens on each of {@link LINK_CHANNELS}. */
  private readonly reports = new Map(
    LINK_CHANNELS.map((channel) => [channel, new Set<(payload: unknown) => void>()]),
  );
  /** What {@link LINK_CHANNEL} said last. */
  private link: LinkState = { up: true, heardAt: 0, refused: false };
  private heardAt = 0;
  private reconnectAttempt = 0;
  /** The period the next socket's idle watchdog runs with; see {@link IDLE_SILENCE_MS}. */
  private idleSilenceMs = IDLE_SILENCE_MS;
  /** Correlates `rpc` with `rpcResult`; unique for the life of the tab (an opaque string to the daemon). */
  private lastRpcId = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  /**
   * The token swarmd refused, boxed because `null` (no token) can be
   * refused too. While `readToken()` still returns it, `connect()` fails
   * with {@link DaemonAuthError} without opening a socket and wakes are
   * ignored.
   */
  private refused: { readonly token: string | null } | null = null;
  private wakeProbe: ReturnType<typeof setTimeout> | null = null;
  /** Aborted by `dispose`; removes the wake listeners. */
  private readonly lifetime = new AbortController();

  constructor() {
    const { signal } = this.lifetime;
    const wake = (): void => this.wake();
    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.visibilityState === "visible") this.wake();
      },
      { signal },
    );
    window.addEventListener("pageshow", wake, { signal });
    window.addEventListener("online", wake, { signal });
    // A `#t=` link opened in a tab that already shows the app is a
    // fragment navigation, with no reload. A refused tab has lost its event
    // subscription and startup data, so it restarts with the fragment still
    // in its URL: the new document's module init stores and scrubs it, which
    // also works where `sessionStorage` throws and an in-memory token would
    // die with this document. A healthy tab stores and scrubs the token now
    // and uses it on its next reconnect.
    window.addEventListener(
      "hashchange",
      () => {
        if (!window.location.hash.startsWith("#t=")) return;
        if (this.refused !== null) {
          window.location.reload();
          return;
        }
        initTokenFromLocationHash();
      },
      { signal },
    );
  }

  readonly capabilities: TransportCapabilities = {
    kind: "ws",
    workspaceBrowsing: false,
    nativeNotifications: false,
    autoUpdate: false,
    localAiChat: false,
    localStores: false,
  };

  private wsUrl(): string {
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${window.location.host}/ws`;
  }

  /**
   * Resolves once the daemon's `ready` has arrived on the current socket.
   * A socket that is OPEN but still in its handshake is not connected: the
   * caller waits for that handshake and gets its outcome.
   */
  async connect(): Promise<void> {
    const conn = this.connection;
    if (conn?.ready && conn.ws.readyState === WebSocket.OPEN) return;
    if (this.refused !== null && this.refused.token === readToken()) throw new DaemonAuthError();
    this.connectPromise ??= this.openOnce().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  private openOnce(): Promise<void> {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    this.refused = null;
    let settled = false;
    /** The token this socket's `hello` carried; remembered if swarmd refuses it. */
    let helloToken: string | null = null;
    /** The cursor that `hello` carried; 0 for a cold attach. */
    let helloSeq = 0;
    const settle = (outcome: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(handshakeTimer);
      outcome();
    };

    // A socket from an earlier attempt that is still closing must not
    // deliver events or clobber this one when its `close` finally fires.
    const previous = this.connection;
    this.connection = null;
    previous?.ws.close();

    let ws: WebSocket;
    try {
      ws = new WebSocket(this.wsUrl());
    } catch (err) {
      this.armReconnect();
      return Promise.reject(isError(err) ? err : new Error(String(err), { cause: err }));
    }
    const conn: Connection = {
      ws,
      pending: new Map(),
      framesReceived: 0,
      ready: false,
      replayEnded: false,
      watchdog: null,
      idleWatchdog: null,
      failHandshake: () =>
        settle(() => reject(new Error("WebSocket Closed Before The Handshake Completed."))),
    };
    this.connection = conn;

    const handshakeTimer = setTimeout(() => {
      settle(() => reject(new Error("The Swarm Daemon Did Not Complete The Handshake In Time.")));
      this.abandon(conn);
    }, DEFAULT_RPC_DEADLINE_MS);

    ws.addEventListener("open", () => {
      const lastSeq = getLastSeq();
      helloSeq = lastSeq;
      helloToken = readToken();
      ws.send(
        JSON.stringify({
          frame: "hello",
          lastSeq: lastSeq > 0 ? lastSeq : null,
          token: helloToken,
        }),
      );
    });

    ws.addEventListener("message", (ev) => {
      if (this.connection !== conn) return;
      conn.framesReceived++;
      this.heardAt = Date.now();
      let raw: unknown;
      try {
        raw = JSON.parse(String(ev.data));
      } catch {
        return; // malformed frame — ignore, never crash the socket loop
      }

      if (isControlFrame(raw)) {
        this.arrived.flush();
        if (raw.frame === "ready") {
          // The log was deleted or restored from a backup, so everything
          // this tab shows belongs to another log, and the event bus would
          // drop each new event as already seen. The new document attaches
          // cold and hydrates from the daemon as it is now.
          if (raw.serverSeq < helloSeq) {
            window.location.reload();
            return;
          }
          conn.ready = true;
          this.reconnectAttempt = 0;
          // Before anything else: the replay's events follow this frame.
          this.emitReplay({ phase: "start" });
          settle(resolve);
          this.syncIdleWatchdog(conn);
        } else if (raw.frame === "replayEnd") {
          // The replay's events were delivered as they arrived, in order,
          // on the same lane (see the protocol doc); this marks the switch
          // to live events.
          conn.replayEnded = true;
          this.emitReplay({ phase: "end", seq: raw.seq });
          this.tellLink(true);
        } else if (raw.frame === "rpcResult") {
          const pending = conn.pending.get(raw.id);
          if (pending) {
            this.releasePending(conn, raw.id);
            if (raw.ok) pending.resolve(raw.result);
            else pending.reject(raw.error);
          }
        }
        return;
      }

      // Bare `DomainEvent` — for every `swarm://events` listener.
      if (raw != null) this.arrived.push(raw);
    });

    ws.addEventListener("close", (ev) => {
      this.arrived.flush();
      this.clearWatchdogs(conn);
      for (const pending of conn.pending.values()) {
        pending.reject(new RpcConnectionLostError(pending.cmd));
      }
      conn.pending.clear();
      const unauthorized = !settled && ev.code === UNAUTHORIZED_CLOSE_CODE;
      // Before `settle`, so a caller woken by the rejection already finds the token refused.
      if (unauthorized) this.refused = { token: helloToken };
      settle(() =>
        reject(
          unauthorized
            ? new DaemonAuthError()
            : new Error("WebSocket Closed Before The Handshake Completed."),
        ),
      );
      if (this.connection !== conn) return;
      this.connection = null;
      if (unauthorized) this.tellLink(false, true);
      else if (!this.disposed) this.armReconnect();
    });

    ws.addEventListener("error", () => {
      settle(() => reject(new Error("WebSocket Connection Failed.")));
    });

    return promise;
  }

  private clearRpcWatchdog(conn: Connection): void {
    if (conn.watchdog === null) return;
    clearInterval(conn.watchdog);
    conn.watchdog = null;
  }

  private clearIdleWatchdog(conn: Connection): void {
    if (conn.idleWatchdog === null) return;
    clearInterval(conn.idleWatchdog);
    conn.idleWatchdog = null;
  }

  private clearWatchdogs(conn: Connection): void {
    this.clearRpcWatchdog(conn);
    this.clearIdleWatchdog(conn);
  }

  /** Closes `conn` and, without waiting for its `close` event (a half-open socket's closing handshake can stall until the browser gives up on TCP), rejects its pending calls and handshake and starts the reconnect. Idempotent with the `close` listener. */
  private abandon(conn: Connection): void {
    this.arrived.flush();
    conn.ws.close();
    this.clearWatchdogs(conn);
    for (const pending of conn.pending.values())
      pending.reject(new RpcConnectionLostError(pending.cmd));
    conn.pending.clear();
    conn.failHandshake();
    if (this.connection !== conn) return;
    this.connection = null;
    if (!this.disposed) this.armReconnect();
  }

  /** Forgets a settled rpc; the rpc watchdog stops with the last one (the idle watchdog does not). */
  private releasePending(conn: Connection, id: string): void {
    conn.pending.delete(id);
    if (conn.pending.size === 0) this.clearRpcWatchdog(conn);
  }

  /**
   * An interval that checks every `periodMs` that `conn` delivered at
   * least one frame since the previous check, and abandons it when none
   * did (see `abandon`). That rejects the pending calls with
   * {@link RpcConnectionLostError} and starts the reconnect at once,
   * without waiting for the `close` event a half-open socket may never
   * deliver in time; the reconnect's `hello` replays the log from
   * `lastSeq`, so the ship flow can learn the outcome of a call it lost.
   * It rests on the daemon's ephemeral `system_metrics` event every
   * 500 ms (`METRICS_INTERVAL`, `crates/swarm-core/src/metrics.rs`): a
   * period without any frame means the link is dead or one message is
   * taking longer than the period to arrive (see {@link IDLE_SILENCE_MS}),
   * never that a command is slow. `onCheck` hears each check's verdict
   * before a silent one abandons the socket.
   */
  private watchFrames(
    conn: Connection,
    periodMs: number,
    onCheck?: (sawFrames: boolean) => void,
  ): ReturnType<typeof setInterval> {
    let framesAtLastCheck = conn.framesReceived;
    return setInterval(() => {
      const sawFrames = conn.framesReceived !== framesAtLastCheck;
      onCheck?.(sawFrames);
      if (!sawFrames) {
        this.abandon(conn);
        return;
      }
      framesAtLastCheck = conn.framesReceived;
    }, periodMs);
  }

  /**
   * The rpc watchdog: while any rpc is pending, {@link watchFrames} with
   * a {@link DEFAULT_RPC_DEADLINE_MS} period. It keeps dead-link
   * detection at one period even for a ship call whose deadline is
   * minutes long, on a socket that has no listener for the idle watchdog.
   */
  private armWatchdog(conn: Connection): void {
    if (conn.watchdog !== null) return;
    conn.watchdog = this.watchFrames(conn, DEFAULT_RPC_DEADLINE_MS);
  }

  /**
   * The idle watchdog: while `conn` is ready and at least one
   * `swarm://events` listener exists, {@link watchFrames}, whether or
   * not an rpc is pending. It catches a link that dies while the page
   * shows live state with no command in flight (a dropped tunnel, a NAT
   * timeout, a suspended daemon host), which the browser may not report
   * as `close` for minutes. Its period is the transport's window when
   * the socket arms it: a trip doubles the window for the next socket (at
   * most {@link DEFAULT_RPC_DEADLINE_MS}) and a check that sees a frame
   * sets it back to {@link IDLE_SILENCE_MS}, so a persisted event that
   * takes under 30 s to arrive gets through, re-carried by the replay,
   * after at most three reconnects; an `rpcResult` or ephemeral event a
   * trip cut off is lost, and its retry runs at the window in force then.
   * A widened socket re-arms at {@link IDLE_SILENCE_MS} at the first
   * check that sees a frame after its `replayEnd`, at most one period
   * after the replay that re-carries the slow message; a link that dies
   * before then is noticed within two widened periods (up to 60 s).
   * Called on `ready` and whenever a listener comes or goes; stopped
   * with the socket (`close`, `abandon`, `dispose`).
   */
  private syncIdleWatchdog(conn: Connection | null): void {
    if (conn === null) return;
    if (!conn.ready || this.listeners.size === 0) {
      this.clearIdleWatchdog(conn);
      return;
    }
    if (conn.idleWatchdog !== null) return;
    const periodMs = this.idleSilenceMs;
    conn.idleWatchdog = this.watchFrames(conn, periodMs, (sawFrames) => {
      if (!sawFrames) {
        this.idleSilenceMs = Math.min(periodMs * 2, DEFAULT_RPC_DEADLINE_MS);
        return;
      }
      this.idleSilenceMs = IDLE_SILENCE_MS;
      if (periodMs > IDLE_SILENCE_MS && conn.replayEnded) {
        this.clearIdleWatchdog(conn);
        this.syncIdleWatchdog(conn);
      }
    });
  }

  /**
   * The page woke (`visibilitychange` to visible, `pageshow`, `online`):
   * timers were throttled or frozen and the link may have died unseen.
   * A pending backoff timer is cleared and the connect runs now with the
   * backoff reset. An OPEN socket is probed: no frame within
   * {@link WAKE_PROBE_MS} abandons it (see `abandon`). A transport that
   * never connected, was disposed, or stopped on `DaemonAuthError`
   * ignores the wake.
   */
  private wake(): void {
    if (this.disposed || this.refused !== null) return;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.reconnectAttempt = 0;
      this.reconnect();
      return;
    }
    const conn = this.connection;
    if (conn?.ws.readyState !== WebSocket.OPEN) return;
    if (this.wakeProbe !== null) clearTimeout(this.wakeProbe);
    const framesAtWake = conn.framesReceived;
    this.wakeProbe = setTimeout(() => {
      this.wakeProbe = null;
      if (conn.framesReceived === framesAtWake && this.connection === conn) this.abandon(conn);
    }, WAKE_PROBE_MS);
  }

  private armReconnect(): void {
    this.tellLink(false);
    if (this.reconnectTimer !== null) return;
    const attempt = this.reconnectAttempt++;
    const backoff = Math.min(MAX_RECONNECT_DELAY_MS, BASE_RECONNECT_DELAY_MS * 2 ** attempt);
    const jitter = Math.random() * backoff * JITTER_FRACTION;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.reconnect();
    }, backoff + jitter);
  }

  /**
   * A connect the reconnect loop starts (the backoff timer, a wake). No
   * caller awaits it, so a refused token goes to {@link REFUSED_CHANNEL};
   * after any other failure the next attempt is armed elsewhere: by the
   * `close` handler, by `abandon` (a handshake that timed out or a silent
   * wake probe), or by `openOnce` when the socket cannot be constructed.
   */
  private reconnect(): void {
    this.connect().catch((err: unknown) => {
      if (!(err instanceof DaemonAuthError)) return;
      this.report(REFUSED_CHANNEL, err);
    });
  }

  async invoke<T = unknown>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
    await this.connect();
    const conn = this.connection;
    if (conn === null || !conn.ready || conn.ws.readyState !== WebSocket.OPEN) {
      throw new Error("Not Connected To The Swarm Daemon.");
    }
    const id = `r${++this.lastRpcId}`;
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const framesAtSend = conn.framesReceived;
    const deadlineMs = rpcDeadlineMs(cmd);
    const timer = setTimeout(() => {
      this.releasePending(conn, id);
      reject(new RpcTimeoutError(cmd, deadlineMs));
      // Not one frame (no result, no event) in the whole window: the
      // socket is half-open (laptop sleep, a NAT timeout) even though
      // `readyState` still says OPEN. Closing it starts a reconnect now
      // instead of whenever the browser notices the dead TCP link.
      if (conn.framesReceived === framesAtSend && this.connection === conn) this.abandon(conn);
    }, deadlineMs);
    conn.pending.set(id, {
      cmd,
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value as T);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    this.armWatchdog(conn);
    conn.ws.send(JSON.stringify({ frame: "rpc", id, cmd, args }));
    return promise;
  }

  private emitReplay(marker: ReplayMarker): void {
    this.report(REPLAY_CHANNEL, marker);
  }

  /** Says a change on {@link LINK_CHANNEL}, and nothing where nothing changed. */
  private tellLink(up: boolean, refused = false): void {
    if (up === this.link.up && refused === this.link.refused) return;
    this.link = { up, heardAt: this.heardAt, refused };
    this.report(LINK_CHANNEL, this.link);
  }

  private report(channel: string, payload: unknown): void {
    for (const listener of this.reports.get(channel) ?? []) listener(payload);
  }

  /**
   * Subscribes to `swarm://events` at once, whether or not the socket is
   * up yet, and resolves when the first connect settles. A failed
   * handshake only delays delivery until the reconnect loop gets
   * through; a refused token rejects with {@link DaemonAuthError} and
   * removes the listener, since no reconnect follows.
   * {@link REPLAY_CHANNEL}, {@link REFUSED_CHANNEL} and
   * {@link LINK_CHANNEL} subscribe at once and connect nothing: they only
   * report on the event subscription's sockets. Any other channel is a no-op.
   */
  async listen<T>(event: string, handler: (payload: T) => void): Promise<UnlistenFn> {
    const listener = (payload: unknown): void => handler(payload as T);
    const listeners = this.reports.get(event);
    if (listeners !== undefined) {
      listeners.add(listener);
      if (event === LINK_CHANNEL && !this.link.up) listener(this.link);
      return () => {
        listeners.delete(listener);
      };
    }
    if (event !== EVENT_CHANNEL) return noopUnlisten;
    this.listeners.add(listener);
    this.syncIdleWatchdog(this.connection);
    const unlisten = (): void => {
      this.listeners.delete(listener);
      this.syncIdleWatchdog(this.connection);
    };
    try {
      await this.connect();
    } catch (err) {
      if (err instanceof DaemonAuthError) {
        unlisten();
        throw err;
      }
      // Any other failure is retried by the reconnect loop.
    }
    return unlisten;
  }

  /** Test-only: tears down the socket and stops reconnecting. */
  dispose(): void {
    this.disposed = true;
    this.lifetime.abort();
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    if (this.wakeProbe !== null) clearTimeout(this.wakeProbe);
    const conn = this.connection;
    this.connection = null;
    if (conn) this.clearWatchdogs(conn);
    conn?.pending.clear();
    conn?.ws.close();
    this.listeners.clear();
    this.reports.clear();
  }
}

// ── Selection ────────────────────────────────────────────────────────

/**
 * True in the `pnpm build:web` build (`vite --mode web` defines
 * `__SWARM_TRANSPORT__` as `"ws"`); false in every other build and under
 * Vitest, which does not define it. Never auto-detected at runtime, so a
 * `pnpm dev` browser preview never attempts a doomed
 * `ws://localhost:1420/ws` connection against the Vite dev server itself.
 */
const isWebBuild = typeof __SWARM_TRANSPORT__ !== "undefined" && __SWARM_TRANSPORT__ === "ws";

// Runs once, at import time and only in the web build, before the transport
// exists — see `initTokenFromLocationHash`'s doc for why this must not wait
// for the first connect attempt. No other build reads a token, so a `#t=`
// fragment there is left alone.
if (isWebBuild) initTokenFromLocationHash();

/**
 * The tab's one `WsTransport`, constructed only when {@link isWebBuild},
 * so no other build installs its wake and `hashchange` listeners; `null`
 * in every other build and under Vitest.
 */
export const wsTransport: Transport | null = isWebBuild ? new WsTransport() : null;

/** {@link wsTransport} in the `pnpm build:web` build, `tauriTransport` in every other. */
export const transport: Transport = wsTransport ?? tauriTransport;
