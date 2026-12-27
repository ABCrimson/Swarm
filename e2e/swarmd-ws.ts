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
 * (a warm `hello`'s replay of every logged event after `lastSeq`, none
 * when `lastSeq` is past the head) →
 * `replayEnd` → live events, with every `rpc` answered by an `rpcResult`.
 * A wrong token is closed with 4401 before `ready`, as the daemon does.
 *
 * What the stand-in decides for itself rather than taking from the daemon:
 * every published event counts as persistent (it is logged and replayed;
 * publish no ephemeral kinds), `caps` carry the daemon's default limits
 * (`Limits::default()` in `crates/swarmd/src/lib.rs`), and commands answer
 * from {@link SwarmdScript} over a fresh backend, with `list_workers`
 * naming also each worker a published event spawned, until one kills it or
 * the log is reset, `events_since`
 * paging its own log (`limit` capped at `PAGE_LIMIT`, as the daemon caps
 * it), `worker_events` paging one worker's events of that log, newest page
 * first, `list_agent_sessions` naming no session at its head,
 * `agent_send_turn` logging and publishing the message's
 * `agent_turn_requested` before it resolves to its `{ requestId, seq }`,
 * `agent_permission_respond` resolving to `{ applied: true }`, a command in
 * `unknown` refused as an older daemon refuses it, and any other command
 * resolving `null`. A script's own reply replaces any of these but
 * `events_since` and `worker_events`. What a session writes (a turn's
 * start, its rows, the end of a question, the settle) is the spec's to
 * publish.
 * The `system_metrics` heartbeat runs every 500 ms from the first
 * accepted socket on, whether or not a socket is open, and takes the next
 * seq without being logged, as the daemon's ephemeral events do
 * (`is_persistent` in `orchestration/engine.rs`); it goes to every live
 * socket, so the transport's watchdogs see a live link. The stand-in
 * numbers published events too (see {@link FakeSwarmd.publish}), so a
 * warm reconnect meets the daemon's post-replay gap whenever a heartbeat
 * took a seq between the last replayed event and the new socket's
 * `ready`: the first live event lies past `replayEnd.seq + 1` and the
 * event bus asks `events_since` once, from `replayEnd.seq`. The daemon's
 * metrics run from its start instead of from the first socket. And `rpcResult` shares the event channel's
 * order, where the daemon serves it on a priority lane
 * (`crates/swarmd/src/ws.rs`).
 */
export interface SwarmdScript {
  /** The daemon token a `hello` must carry. */
  readonly token: string;
  /** Results per command name, over a fresh backend: a value, or a function of the arguments. */
  readonly replies?: Readonly<Record<string, unknown>>;
  /** Commands this daemon is too old to know. */
  readonly unknown?: readonly string[];
  /** Events of one thread to a page of `worker_events`; the daemon's own limit when absent. */
  readonly threadPage?: number;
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
    }
  | {
      readonly frame: "rpcResult";
      readonly id: string;
      readonly ok: false;
      readonly error: unknown;
    };

/** `PROTOCOL_VERSION` in `protocol.rs`. */
const PROTOCOL_VERSION = 1;
/** `Limits::default()` (`max_message_bytes`, `max_connections`) and `REPLAY_PAGE_SIZE` (`PAGE_LIMIT`). */
const CAPS = { maxFrameBytes: 2 * 1024 * 1024, maxConnections: 32, replayPageSize: 5000 };
/** `CLOSE_UNAUTHORIZED` in `ws.rs`. */
const CLOSE_UNAUTHORIZED = 4401;
/** `METRICS_INTERVAL` in `crates/swarm-core/src/metrics.rs`: the daemon's heartbeat period. */
const METRICS_INTERVAL_MS = 500;

/** No workers, no sessions, no startup notices: a daemon with an empty registry and a clean start. */
const FRESH_BACKEND: Readonly<Record<string, unknown>> = {
  list_workers: [],
  list_sessions: [],
  startup_notices: [],
};

/** Rust's `AgentSessionList`. `asOfSeq` is the log head read before the sessions. */
export function agentSessions(asOfSeq: number, sessions: readonly unknown[]): unknown {
  return { asOfSeq, turns: { limit: 3, running: sessions.length, queued: 0 }, sessions };
}

/** Rust's `AgentSessionSnapshot` of the session that `started` announced, while it runs `turnId`. */
export function listedSession(
  started: DomainEventFrame | undefined,
  openPermissions: readonly unknown[],
  turnId = "t1",
): unknown {
  return {
    ...started?.payload,
    trustTier: "standard",
    startedAtMs: started?.ts,
    turn: { turnId, startedAtMs: started?.ts, cancelling: false },
    openPermissions,
  };
}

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
  /** Every `rpc` received, as its command and arguments, in arrival order. */
  readonly rpcs: Array<{ readonly cmd: string; readonly args: Readonly<Record<string, unknown>> }> =
    [];
  private readonly connections: Connection[] = [];
  private readonly log: DomainEventFrame[];
  /** The `list_workers` rows of the workers that published events spawned, by id. */
  private readonly spawned = new Map<unknown, unknown>();
  /** The last seq issued, heartbeats included. */
  private seq: number;
  private readonly script: SwarmdScript;
  /** The token a `hello` must carry: the script's, until {@link rotateToken}. */
  private token: string;
  private isAway = false;
  /** The `system_metrics` heartbeat, running from the first accepted socket until {@link stop}. */
  private heartbeat: ReturnType<typeof setInterval> | null = null;

  constructor(script: SwarmdScript) {
    this.script = script;
    this.token = script.token;
    this.log = [...(script.log ?? [])];
    this.seq = this.log.at(-1)?.seq ?? 0;
  }

  /** Every `rpc` command name received, in arrival order. */
  get commands(): string[] {
    return this.rpcs.map((rpc) => rpc.cmd);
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

  /** The head `seq`, heartbeats included (`OrchestrationEngine::head_seq`). */
  get headSeq(): number {
    return this.seq;
  }

  /**
   * Gives each of `events` the next seq, as the engine does (the `seq` a
   * spec's `EventLog` put on it is replaced, since heartbeats take seqs
   * too), appends it to the log and sends it to every live socket, in
   * order. Returns the seqs given.
   */
  publish(events: readonly DomainEventFrame[]): number[] {
    return events.map((event) => {
      const logged = { ...event, seq: ++this.seq };
      this.log.push(logged);
      this.register(logged);
      for (const conn of this.connections) if (conn.open) this.send(conn, logged);
      return logged.seq;
    });
  }

  /** Keeps the registry behind `list_workers`: a spawn's Rust `WorkerInfo`, whose `startedAt` is in seconds. */
  private register({ type, ts, payload }: DomainEventFrame): void {
    const { workerId, name, pid = null } = payload;
    if (type === "worker_killed") this.spawned.delete(workerId);
    if (type !== "worker_spawned") return;
    const row = { id: workerId, state: "running", name, pid, startedAt: Math.trunc(ts / 1000) };
    this.spawned.set(workerId, { ...row, worktreePath: null, branch: null });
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

  /** The daemon is gone: its live sockets close, and no later one is answered until {@link comeBack}. */
  async goAway(): Promise<void> {
    this.isAway = true;
    for (const conn of this.connections) {
      if (!conn.open) continue;
      conn.open = false;
      await conn.route.close({ code: 1001, reason: "Going Away" });
    }
  }

  comeBack(): void {
    this.isAway = false;
  }

  /**
   * The daemon restarted with a new token (its `daemon-token` file was
   * deleted, so it minted another): every later `hello` must carry `token`,
   * and any other is closed with 4401. Sockets already open stay open until
   * {@link drop}.
   */
  rotateToken(token: string): void {
    this.token = token;
  }

  /**
   * The daemon's event log was deleted and the daemon restarted: the log is
   * empty, no worker runs and seqs start over, so an open tab's `lastSeq`
   * lies past the head. Sockets already open stay open until {@link drop}.
   */
  resetLog(): void {
    this.spawned.clear();
    this.log.length = 0;
    this.seq = 0;
  }

  /** The `WebSocketRoute` handler: one call per socket the page opens. */
  accept(route: WebSocketRoute): void {
    if (this.isAway) {
      void route.close({ code: 1001, reason: "Going Away" });
      return;
    }
    let conn: Connection | null = null;
    route.onMessage((message) => {
      const frame: unknown = JSON.parse(String(message));
      if (!isClientFrame(frame)) throw new Error(`not a client frame: ${String(message)}`);
      if (conn === null) {
        // The first data frame must be `hello` (`read_hello`).
        if (frame.frame !== "hello") throw new Error(`expected hello, got ${frame.frame}`);
        this.hellos.push(frame);
        if (frame.token !== this.token) {
          void route.close({ code: CLOSE_UNAUTHORIZED, reason: "Unauthorized." });
          return;
        }
        conn = { route, hello: frame, sent: [], replayed: [], open: false };
        this.connections.push(conn);
        this.attach(conn);
      } else if (frame.frame === "rpc") {
        // A second `hello` on an established connection is ignored.
        const args = frame.args ?? {};
        this.rpcs.push({ cmd: frame.cmd, args });
        this.send(
          conn,
          this.script.unknown?.includes(frame.cmd)
            ? {
                frame: "rpcResult",
                id: frame.id,
                ok: false,
                // `Registry::dispatch`'s refusal (`crates/swarm-core/src/commands/mod.rs`).
                error: `Unknown Command: "${frame.cmd}".`,
              }
            : { frame: "rpcResult", id: frame.id, ok: true, result: this.reply(frame.cmd, args) },
        );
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
    // A cursor past the head belongs to another log: attached cold.
    if (lastSeq !== null && lastSeq <= serverSeq) {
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

  /** One `system_metrics` event with the next seq, unlogged, to every live socket and kept out of `sent`. */
  private beat(): void {
    const now = Date.now();
    const frame: DomainEventFrame = {
      seq: ++this.seq,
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
    if (cmd === "worker_events") {
      const { workerId, beforeSeq, afterSeq, types, limit = CAPS.replayPageSize } = args;
      const before = typeof beforeSeq === "number" ? beforeSeq : Number.POSITIVE_INFINITY;
      const after = typeof afterSeq === "number" ? afterSeq : 0;
      const mine = this.log.filter(
        ({ seq, type, payload }) =>
          seq < before &&
          seq > after &&
          (!Array.isArray(types) || types.includes(type)) &&
          Reflect.get(Object(payload), "workerId") === workerId,
      );
      const size = Math.min(Number(limit), this.script.threadPage ?? CAPS.replayPageSize);
      const events = mine.slice(-Math.max(1, size));
      return structuredClone({
        events,
        nextBefore: events.length < mine.length ? (events[0]?.seq ?? null) : null,
        asOfSeq: this.log.at(-1)?.seq ?? 0,
      });
    }
    const replies: Readonly<Record<string, unknown>> = {
      ...FRESH_BACKEND,
      list_agent_sessions: agentSessions(this.headSeq, []),
      agent_send_turn: (sent: Readonly<Record<string, unknown>>) => this.record(sent),
      agent_permission_respond: { applied: true },
      ...this.script.replies,
    };
    const reply = replies[cmd];
    const result: unknown = typeof reply === "function" ? reply(args) : reply;
    if (cmd === "list_workers") {
      return structuredClone([...(result as unknown[]), ...this.spawned.values()]);
    }
    return structuredClone(result ?? null);
  }

  /** `agent_send_turn`: the message is in the log before the caller hears of it, with its text. */
  private record(sent: Readonly<Record<string, unknown>>): unknown {
    const { workerId, clientRequestId, prompt } = sent;
    const text = String(prompt);
    const requestId = crypto.randomUUID();
    const [seq] = this.publish([
      {
        seq: 0,
        ts: Date.now(),
        type: "agent_turn_requested",
        payload: {
          workerId,
          requestId,
          ...(clientRequestId != null && { clientRequestId }),
          prompt: text,
          promptBytes: new TextEncoder().encode(text).length,
        },
      },
    ]);
    return { requestId, seq };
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
