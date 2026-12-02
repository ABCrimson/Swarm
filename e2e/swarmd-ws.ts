import type { Page, WebSocketRoute } from "@playwright/test";
import type { DomainEventFrame } from "./tauri-ipc.ts";

/**
 * A stand-in for `swarmd`'s `/ws` endpoint, faked at the frame level with
 * `page.routeWebSocket`, so the `pnpm build:web` bundle (`wsTransport`)
 * runs unchanged against it: no Rust process, no test-only code in `src/`.
 *
 * The frames are the serde shapes of `swarm_core::protocol`
 * (`crates/swarm-core/src/protocol.rs`) and the order is the one
 * `crates/swarmd/src/ws.rs` and `ws/feed.rs` produce: `hello` → `ready` →
 * (a warm `hello`'s replay of every logged event after `lastSeq`) →
 * `replayEnd` → live events, with every `rpc` answered by an `rpcResult`.
 * A wrong token is closed with 4401 before `ready`, as the daemon does.
 *
 * What the stand-in decides for itself rather than taking from the daemon:
 * every published event counts as persistent (it is logged and replayed;
 * publish no ephemeral kinds), `caps` carry the daemon's default limits
 * (`Limits::default()` in `crates/swarmd/src/lib.rs`), and commands answer
 * from {@link SwarmdScript} over a fresh backend, with `events_since`
 * paging its own log (`limit` capped at `PAGE_LIMIT`, as the daemon caps
 * it) and any other command resolving `null`, always with `ok: true`.
 * The `system_metrics` heartbeat goes to every live socket every 500 ms,
 * as the daemon's does, so the transport's watchdogs see a live link; it
 * carries `seq` 0 where the daemon's takes the next seq, because the
 * specs number the log themselves. No real event has seq 0, so the event
 * bus drops it as already seen and it moves nothing but the watchdogs,
 * except during a backfill, which buffers it with the live events where
 * it sorts first and keeps the bus from skipping an ephemeral gap: no
 * spec here drives a backfill. And `rpcResult` shares the event channel's order, where the
 * daemon serves it on a priority lane (`crates/swarmd/src/ws.rs`).
 */
export interface SwarmdScript {
  /** The daemon token a `hello` must carry. */
  readonly token: string;
  /** Fixed results per command name, over a fresh backend. */
  readonly replies?: Readonly<Record<string, unknown>>;
  /** Events already in the daemon's log when the page attaches. */
  readonly log?: readonly DomainEventFrame[];
}

/** `ClientFrame::Hello`: the token is `#[serde(default)]`, so absent and `null` both mean none. */
export interface HelloFrame {
  readonly frame: "hello";
  readonly lastSeq: number | null;
  readonly token?: string | null;
}

/** `ClientFrame::Rpc`: `args` is `#[serde(default)]`, so absent and `null` both mean none. */
interface RpcFrame {
  readonly frame: "rpc";
  readonly id: string;
  readonly cmd: string;
  readonly args?: Readonly<Record<string, unknown>> | null;
}

/**
 * `ServerFrame`. `rpcResult` mirrors `rpc_result` in `ws.rs`: a success
 * always carries `result` (a void command's is `null`), a failure `error`.
 */
type ServerFrame =
  | {
      readonly frame: "ready";
      readonly serverSeq: number;
      readonly version: number;
      readonly caps: {
        readonly maxFrameBytes: number;
        readonly maxConnections: number;
        readonly replayPageSize: number;
      };
    }
  | { readonly frame: "replayEnd"; readonly seq: number }
  | {
      readonly frame: "rpcResult";
      readonly id: string;
      readonly ok: true;
      readonly result: unknown;
    };

/** `PROTOCOL_VERSION` in `protocol.rs`. */
const PROTOCOL_VERSION = 1;
/** `Limits::default()` (`max_message_bytes`, `max_connections`) and `REPLAY_PAGE_SIZE` (`PAGE_LIMIT`). */
const CAPS = { maxFrameBytes: 2 * 1024 * 1024, maxConnections: 32, replayPageSize: 5000 };
/** `CLOSE_UNAUTHORIZED` in `ws.rs`. */
const CLOSE_UNAUTHORIZED = 4401;
/** `METRICS_INTERVAL` in `crates/swarm-core/src/metrics.rs`: the daemon's heartbeat period. */
const METRICS_INTERVAL_MS = 500;

/** No workers, no sessions: what `list_*` returns on a daemon with an empty registry. */
const FRESH_BACKEND: Readonly<Record<string, unknown>> = {
  list_workers: [],
  list_sessions: [],
};

/** One accepted socket. */
interface Connection {
  readonly route: WebSocketRoute;
  /** The `hello` the socket was accepted with. */
  readonly hello: HelloFrame;
  /** Every frame sent to the page on this socket but the heartbeat, in wire order. */
  readonly sent: Array<ServerFrame | DomainEventFrame>;
  /** The `seq`s of the events this socket's warm `hello` replayed. */
  readonly replayed: number[];
  /** Past its `replayEnd` and not closed: live events reach it. */
  open: boolean;
}

/** What a spec reads back about one accepted socket. */
export type SwarmdConnection = Readonly<Pick<Connection, "hello" | "sent" | "replayed">>;

/** The fake daemon a spec drives. */
export class FakeSwarmd {
  /** Every `hello` received, refused ones included, in arrival order. */
  readonly hellos: HelloFrame[] = [];
  /** Every `rpc` command name received, in arrival order. */
  readonly commands: string[] = [];
  private readonly connections: Connection[] = [];
  private readonly log: DomainEventFrame[];
  private readonly script: SwarmdScript;
  /** The `system_metrics` heartbeat, running from the first accepted socket until {@link stop}. */
  private heartbeat: ReturnType<typeof setInterval> | null = null;

  constructor(script: SwarmdScript) {
    this.script = script;
    this.log = [...(script.log ?? [])];
  }

  /** Stops the heartbeat; {@link installSwarmd} calls it when the page closes. */
  stop(): void {
    if (this.heartbeat !== null) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  /** The accepted sockets, oldest first. */
  get accepted(): readonly SwarmdConnection[] {
    return this.connections;
  }

  /** The head `seq` (`OrchestrationEngine::head_seq`). */
  get headSeq(): number {
    return this.log.at(-1)?.seq ?? 0;
  }

  /** Appends `events` to the log and sends them to every live socket, in order. */
  publish(events: readonly DomainEventFrame[]): void {
    for (const event of events) {
      if (event.seq <= this.headSeq) throw new Error(`seq ${event.seq} is not past the head`);
      this.log.push(event);
      for (const conn of this.connections) if (conn.open) this.send(conn, event);
    }
  }

  /**
   * Closes the newest live socket from the daemon's side with a code the
   * daemon sends: 1001 when it shuts down, 1011 when a replay fails.
   */
  async drop(code: 1001 | 1011, reason: string): Promise<void> {
    const conn = this.connections.findLast((c) => c.open);
    if (conn === undefined) throw new Error("no live socket to drop");
    conn.open = false;
    await conn.route.close({ code, reason });
  }

  /** The `WebSocketRoute` handler: one call per socket the page opens. */
  accept(route: WebSocketRoute): void {
    let conn: Connection | null = null;
    route.onMessage((message) => {
      const frame: unknown = JSON.parse(String(message));
      if (!isClientFrame(frame)) throw new Error(`not a client frame: ${String(message)}`);
      if (conn === null) {
        // The first data frame must be `hello` (`read_hello`).
        if (frame.frame !== "hello") throw new Error(`expected hello, got ${frame.frame}`);
        this.hellos.push(frame);
        if (frame.token !== this.script.token) {
          void route.close({ code: CLOSE_UNAUTHORIZED, reason: "Unauthorized." });
          return;
        }
        conn = { route, hello: frame, sent: [], replayed: [], open: false };
        this.connections.push(conn);
        this.attach(conn);
      } else if (frame.frame === "rpc") {
        // A second `hello` on an established connection is ignored.
        this.commands.push(frame.cmd);
        this.send(conn, {
          frame: "rpcResult",
          id: frame.id,
          ok: true,
          result: this.reply(frame.cmd, frame.args ?? {}),
        });
      }
    });
    route.onClose(() => {
      if (conn !== null) conn.open = false;
    });
  }

  /** `ready`, the replay a warm `hello` asks for, `replayEnd`, then live (`stream_events`). */
  private attach(conn: Connection): void {
    const serverSeq = this.headSeq;
    this.send(conn, { frame: "ready", serverSeq, version: PROTOCOL_VERSION, caps: CAPS });
    let cursor = serverSeq;
    const { lastSeq } = conn.hello;
    if (lastSeq !== null) {
      cursor = lastSeq;
      for (const event of this.log) {
        if (event.seq <= lastSeq) continue;
        this.send(conn, event);
        conn.replayed.push(event.seq);
        cursor = event.seq;
      }
    }
    this.send(conn, { frame: "replayEnd", seq: cursor });
    conn.open = true;
    this.heartbeat ??= setInterval(() => this.beat(), METRICS_INTERVAL_MS);
  }

  /** One `system_metrics` event to every live socket, with `seq` 0 (see the class doc), kept out of `sent`. */
  private beat(): void {
    const now = Date.now();
    const frame: DomainEventFrame = {
      seq: 0,
      ts: now,
      type: "system_metrics",
      payload: { cpuPercent: 0, memoryMb: 0, memoryTotalMb: 0, workerCount: 0, timestamp: now },
    };
    const message = JSON.stringify(frame);
    for (const conn of this.connections) if (conn.open) conn.route.send(message);
  }

  private reply(cmd: string, args: Readonly<Record<string, unknown>>): unknown {
    if (cmd === "events_since") {
      const { afterSeq = 0, limit = CAPS.replayPageSize } = args;
      // `clamp_limit` in `commands/orchestration.rs`: never more than `PAGE_LIMIT` rows.
      const pageSize = Math.min(Number(limit), CAPS.replayPageSize);
      return this.log.filter((e) => e.seq > Number(afterSeq)).slice(0, pageSize);
    }
    const replies = { ...FRESH_BACKEND, ...this.script.replies };
    return structuredClone(replies[cmd] ?? null);
  }

  private send(conn: Connection, frame: ServerFrame | DomainEventFrame): void {
    conn.sent.push(frame);
    conn.route.send(JSON.stringify(frame));
  }
}

function isClientFrame(raw: unknown): raw is HelloFrame | RpcFrame {
  return (
    typeof raw === "object" &&
    raw !== null &&
    "frame" in raw &&
    (raw.frame === "hello" || raw.frame === "rpc")
  );
}

/**
 * Routes the page's `/ws` socket to a new {@link FakeSwarmd}; call before
 * `page.goto`.
 *
 * Every wake event reaches the page. `wsTransport` answers a wake
 * (`online`, `pageshow`, the tab turning visible) by abandoning an open
 * socket that delivers no frame within `WAKE_PROBE_MS` (1.5 s), and the
 * heartbeat, every 500 ms from the first `replayEnd` on, puts three frames
 * inside that window, as the daemon's does; before `replayEnd` the
 * handshake's own frames answer the probe. WebKit fires `online` on the
 * page after load at times (measured on 2026-12-02 in WSL Ubuntu 26.10 with
 * Playwright's WebKit 27.2, about 1.5 s after `pageshow` in 1 of 20 runs),
 * and the transport keeps the socket through it.
 */
export async function installSwarmd(page: Page, script: SwarmdScript): Promise<FakeSwarmd> {
  const daemon = new FakeSwarmd(script);
  page.on("close", () => daemon.stop());
  await page.routeWebSocket(/\/ws$/, (route) => daemon.accept(route));
  return daemon;
}
