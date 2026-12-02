import { isTauri, invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen, type UnlistenFn } from "@tauri-apps/api/event";
import { getLastSeq } from "#lib/event-bus";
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
  /** The local plugin-store files (`tauri-plugin-store`): session snapshots, saved templates and automatic snapshots — Tauri-only. */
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
  /** Subscribes to a backend event channel. Never rejects for a transport that reconnects on its own. */
  listen<T>(event: string, handler: (payload: T) => void): Promise<UnlistenFn>;
  /** Idempotent. Establishes (or confirms) connectivity; a no-op for `tauriTransport`. */
  connect(): Promise<void>;
  readonly capabilities: TransportCapabilities;
}

const noopUnlisten: UnlistenFn = () => {};

// ── tauriTransport ───────────────────────────────────────────────────

/**
 * Tauri IPC. Outside the desktop shell (a plain `pnpm dev` browser
 * preview) every command resolves `undefined` and every subscription is
 * a no-op, so the UI renders its empty states instead of crashing.
 */
export const tauriTransport: Transport = {
  async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
    if (!isTauri()) return undefined as T;
    return tauriInvoke<T>(cmd, args);
  },
  async listen<T>(event: string, handler: (payload: T) => void): Promise<UnlistenFn> {
    if (!isTauri()) return noopUnlisten;
    return tauriListen<T>(event, (e) => handler(e.payload));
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
/** The one event channel; `#lib/event-bus` listens on it and `wsTransport.listen` serves only it. */
export const EVENT_CHANNEL = "swarm://events";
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
 * Bound on the `hello` → `ready` handshake, the deadline of every `rpc`
 * that runs no budgeted git call (see {@link rpcDeadlineMs}), and the
 * period of the link watchdog (see `WsTransport`). A hung daemon, a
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
 * path runs, plus {@link RPC_DEADLINE_MARGIN_MS}. Counted from the
 * daemon source (`crates/swarm-core/src`), each call once:
 *
 * - `git_stage_commit` (`stage_and_commit` in `git/ship/commit.rs`):
 *   7 scans (`StatusSnapshot::read` twice; two `deny::partition` runs of
 *   `index_blob_sizes`' `ls-files --stage` and `cat-file --batch-check`;
 *   then `commit_diff_stat`'s `show --numstat`; all `SCAN_TIMEOUT`), 3
 *   mutations (the `restore --staged`, `add` and `commit` `mutate` calls;
 *   `MUTATE_TIMEOUT` each) and 3 reads (`repo::locate` in
 *   `guard_not_primary_checkout`, `resolve_live_branch`'s `symbolic-ref`,
 *   then `repo::head_sha`; `READ_TIMEOUT` each) = 7 × 60 s + 3 × 600 s +
 *   3 × 15 s, plus the margin. The
 *   first partition measures index blobs (2 scans) only for "staged" mode
 *   and `add` runs only for "all", so no single mode runs every call; the
 *   deadline takes the union because it does not see the mode.
 * - `git_push` (`push` in `git/ship/push.rs`): the push (`mutate` with
 *   `PUSH_TIMEOUT`) and 7 reads (`repo::locate`; `resolve_live_branch`'s
 *   `symbolic-ref`; `resolve_base_branch`'s `origin_head_branch` and
 *   `configured_default_branch`; `remote_url`'s `remote get-url`;
 *   `resolve_push_sha`'s `rev-parse refs/heads/<branch>`; and, after the
 *   push, `set_upstream_args`' `branch --set-upstream-to`, a `mutate` call
 *   that runs under `READ_TIMEOUT`) = 600 s + 7 × 15 s.
 * - `git_ship_preflight` (`preflight` in `git/ship/preflight.rs`): 5 scans
 *   (`StatusSnapshot::read`, `ahead_since_base`'s `rev-list --count`,
 *   `deny::partition`'s `ls-files --stage` and `cat-file --batch-check`,
 *   `preview_diff_stat`'s `diff --numstat`; `SCAN_TIMEOUT` each) and 4
 *   reads (`repo::locate`, `resolve_base_branch`'s two queries,
 *   `remote_url`; `READ_TIMEOUT` each) = 5 × 60 s + 4 × 15 s. The two
 *   index-blob scans run only in "staged" mode; the bound covers it.
 * - `ship_compare_url` (`compare_url_with_record` in `git/ship/push.rs`):
 *   4 reads (`resolve_live_branch`, which runs only when no push is on
 *   record; `remote_url`; `resolve_base_branch`'s two queries;
 *   `READ_TIMEOUT` each) = 4 × 15 s.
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
        7 * GIT_SCAN_BUDGET_MS +
        3 * GIT_MUTATE_BUDGET_MS +
        3 * GIT_READ_BUDGET_MS +
        RPC_DEADLINE_MARGIN_MS
      );
    case "git_push":
      return GIT_PUSH_BUDGET_MS + 7 * GIT_READ_BUDGET_MS + RPC_DEADLINE_MARGIN_MS;
    case "git_ship_preflight":
      return 5 * GIT_SCAN_BUDGET_MS + 4 * GIT_READ_BUDGET_MS + RPC_DEADLINE_MARGIN_MS;
    case "ship_compare_url":
      return 4 * GIT_READ_BUDGET_MS + RPC_DEADLINE_MARGIN_MS;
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
 * Thrown when `swarmd` refuses the access token (close code 4401).
 * Automatic reconnects stop: retrying the same token cannot succeed. The
 * next `invoke`/`connect` tries once more, e.g. after the page is
 * reopened with a fresh `#t=` link.
 */
export class DaemonAuthError extends Error {
  constructor() {
    super("The SWARM Daemon Rejected The Access Token. Reopen The Link Printed By swarmd.");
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
 * Called once at module init (bottom of this file), before any network
 * I/O: a lazy first-connect read would leave the token in the visible
 * URL for the whole first connect attempt. The fragment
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
  /** Frames received so far; an RPC timeout with no change since its send means the link is dead. */
  framesReceived: number;
  /** The link watchdog's interval while any rpc is pending; see {@link WsTransport.armWatchdog}. */
  watchdog: ReturnType<typeof setInterval> | null;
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
 * `swarm://events` subscription share it (PTY input is a command per
 * keystroke; an HTTP request per keystroke would flood the connection
 * count and lose cross-request ordering). Reconnects with capped,
 * jittered exponential backoff; every reconnect's `hello` carries the
 * event bus's `lastSeq`, so the daemon replays only what this tab
 * missed. Exported (besides the {@link wsTransport} singleton) so tests
 * can construct isolated instances against a fake `WebSocket`.
 */
export class WsTransport implements Transport {
  private connection: Connection | null = null;
  private connectPromise: Promise<void> | null = null;
  private readonly listeners = new Set<(payload: unknown) => void>();
  private reconnectAttempt = 0;
  /** Correlates `rpc` with `rpcResult`; unique for the life of the tab (an opaque string to the daemon). */
  private lastRpcId = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  /** Set when swarmd refuses the token: no wake revives the loop; an explicit `connect()` clears it. */
  private stopped = false;
  private wakeProbe: ReturnType<typeof setTimeout> | null = null;
  /** Aborted by `dispose`; removes the wake listeners. */
  private readonly lifetime = new AbortController();

  constructor() {
    // The module-level singleton also exists under Node-environment suites.
    if (typeof document === "undefined") return;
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

  async connect(): Promise<void> {
    if (this.connection?.ws.readyState === WebSocket.OPEN) return;
    this.connectPromise ??= this.openOnce().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  private openOnce(): Promise<void> {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    this.stopped = false;
    let settled = false;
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
      watchdog: null,
      failHandshake: () =>
        settle(() => reject(new Error("WebSocket Closed Before The Handshake Completed."))),
    };
    this.connection = conn;

    const handshakeTimer = setTimeout(() => {
      settle(() => reject(new Error("The SWARM Daemon Did Not Complete The Handshake In Time.")));
      ws.close();
    }, DEFAULT_RPC_DEADLINE_MS);

    ws.addEventListener("open", () => {
      const lastSeq = getLastSeq();
      ws.send(
        JSON.stringify({
          frame: "hello",
          lastSeq: lastSeq > 0 ? lastSeq : null,
          token: readToken(),
        }),
      );
    });

    ws.addEventListener("message", (ev) => {
      if (this.connection !== conn) return;
      conn.framesReceived++;
      let raw: unknown;
      try {
        raw = JSON.parse(String(ev.data));
      } catch {
        return; // malformed frame — ignore, never crash the socket loop
      }

      if (isControlFrame(raw)) {
        if (raw.frame === "ready") {
          this.reconnectAttempt = 0;
          settle(resolve);
        } else if (raw.frame === "rpcResult") {
          const pending = conn.pending.get(raw.id);
          if (pending) {
            this.releasePending(conn, raw.id);
            if (raw.ok) pending.resolve(raw.result);
            else pending.reject(raw.error);
          }
        }
        // `replayEnd` needs no bookkeeping here — the `event` frames
        // it concludes were already delivered to listeners as they
        // arrived, in order, on the SAME lane (see the protocol doc).
        return;
      }

      // Bare `DomainEvent` — deliver to every `swarm://events` listener.
      for (const listener of this.listeners) listener(raw);
    });

    ws.addEventListener("close", (ev) => {
      this.clearWatchdog(conn);
      for (const pending of conn.pending.values()) {
        pending.reject(new RpcConnectionLostError(pending.cmd));
      }
      conn.pending.clear();
      const unauthorized = !settled && ev.code === UNAUTHORIZED_CLOSE_CODE;
      settle(() =>
        reject(
          unauthorized
            ? new DaemonAuthError()
            : new Error("WebSocket Closed Before The Handshake Completed."),
        ),
      );
      if (unauthorized) this.stopped = true;
      if (this.connection !== conn) return;
      this.connection = null;
      if (!this.disposed && !unauthorized) this.armReconnect();
    });

    ws.addEventListener("error", () => {
      settle(() => reject(new Error("WebSocket Connection Failed.")));
    });

    return promise;
  }

  private clearWatchdog(conn: Connection): void {
    if (conn.watchdog === null) return;
    clearInterval(conn.watchdog);
    conn.watchdog = null;
  }

  /** Closes `conn` and, without waiting for its `close` event (a half-open socket's closing handshake can stall until the browser gives up on TCP), rejects its pending calls and handshake and starts the reconnect. Idempotent with the `close` listener. */
  private abandon(conn: Connection): void {
    conn.ws.close();
    this.clearWatchdog(conn);
    for (const pending of conn.pending.values())
      pending.reject(new RpcConnectionLostError(pending.cmd));
    conn.pending.clear();
    conn.failHandshake();
    if (this.connection !== conn) return;
    this.connection = null;
    if (!this.disposed) this.armReconnect();
  }

  /** Forgets a settled rpc; the watchdog stops with the last one. */
  private releasePending(conn: Connection, id: string): void {
    conn.pending.delete(id);
    if (conn.pending.size === 0) this.clearWatchdog(conn);
  }

  /**
   * While any rpc is pending, checks every {@link DEFAULT_RPC_DEADLINE_MS}
   * that the socket delivered at least one frame since the previous
   * check, and abandons it when none did (see `abandon`). That rejects
   * the pending calls with {@link RpcConnectionLostError} and starts the
   * reconnect at once, without waiting for the `close` event a half-open
   * socket may never deliver in time. The reconnect's `hello` replays the log from `lastSeq`, so the ship flow can
   * learn the outcome of a call it lost. Sound because the daemon sends
   * an ephemeral `system_metrics` event every 500 ms
   * (`METRICS_INTERVAL`, `crates/swarm-core/src/metrics.rs`): thirty
   * seconds without any frame means the link is dead, not that a command
   * is slow. That keeps dead-link detection at one period even for a
   * ship call whose deadline is minutes long.
   */
  private armWatchdog(conn: Connection): void {
    if (conn.watchdog !== null) return;
    let framesAtLastCheck = conn.framesReceived;
    conn.watchdog = setInterval(() => {
      if (conn.framesReceived === framesAtLastCheck) {
        this.abandon(conn);
        return;
      }
      framesAtLastCheck = conn.framesReceived;
    }, DEFAULT_RPC_DEADLINE_MS);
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
    if (this.disposed || this.stopped) return;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.reconnectAttempt = 0;
      this.connect().catch(() => {
        // `close`'s handler already re-armed the NEXT attempt.
      });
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
    if (this.reconnectTimer !== null) return;
    const attempt = this.reconnectAttempt++;
    const backoff = Math.min(MAX_RECONNECT_DELAY_MS, BASE_RECONNECT_DELAY_MS * 2 ** attempt);
    const jitter = Math.random() * backoff * JITTER_FRACTION;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch(() => {
        // `close`'s handler already re-armed the NEXT attempt.
      });
    }, backoff + jitter);
  }

  async invoke<T = unknown>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
    await this.connect();
    const conn = this.connection;
    if (conn?.ws.readyState !== WebSocket.OPEN) {
      throw new Error("Not Connected To The SWARM Daemon.");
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

  /**
   * Subscribes to `swarm://events` at once, whether or not the socket is
   * up yet: a failed first handshake only delays delivery until the
   * reconnect loop gets through. Any other channel is a no-op.
   */
  async listen<T>(event: string, handler: (payload: T) => void): Promise<UnlistenFn> {
    if (event !== EVENT_CHANNEL) return noopUnlisten;
    const listener = (payload: unknown): void => handler(payload as T);
    this.listeners.add(listener);
    this.connect().catch(() => {
      // Reported by `invoke`; a non-auth failure is retried by the reconnect loop.
    });
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Test-only: tears down the socket and stops reconnecting. */
  dispose(): void {
    this.disposed = true;
    this.lifetime.abort();
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    if (this.wakeProbe !== null) clearTimeout(this.wakeProbe);
    const conn = this.connection;
    this.connection = null;
    if (conn) this.clearWatchdog(conn);
    conn?.pending.clear();
    conn?.ws.close();
    this.listeners.clear();
  }
}

// Runs once, at import time — see `initTokenFromLocationHash`'s doc
// for why this must not wait for the first connect attempt.
initTokenFromLocationHash();

export const wsTransport: Transport = new WsTransport();

// ── Selection ────────────────────────────────────────────────────────

/**
 * `wsTransport` only in the `pnpm build:web` build (`vite --mode web`
 * defines `__SWARM_TRANSPORT__` as `"ws"`); `tauriTransport` for every
 * other build and under Vitest, which does not define it. Never
 * auto-detected at runtime, so a `pnpm dev` browser preview never
 * attempts a doomed `ws://localhost:1420/ws` connection against the
 * Vite dev server itself.
 */
function selectTransport(): Transport {
  return typeof __SWARM_TRANSPORT__ !== "undefined" && __SWARM_TRANSPORT__ === "ws"
    ? wsTransport
    : tauriTransport;
}

export const transport: Transport = selectTransport();
