import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Minimal fake `WebSocket` — mimics the browser API surface
 * `WsTransport` actually touches (`addEventListener`/`send`/`close`/
 * `readyState`), with test-only `simulate*` helpers standing in for a
 * real `swarmd` server. `FakeWebSocket.instances` lets a test inspect
 * every socket the transport under test has opened, including across a
 * reconnect (a NEW instance each time, exactly like the real
 * `WebSocket` constructor).
 */
class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  readonly url: string;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Set<(ev: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, handler: (ev: unknown) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(handler);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, handler: (ev: unknown) => void): void {
    this.listeners.get(type)?.delete(handler);
  }

  send(data: string): void {
    if (this.readyState !== FakeWebSocket.OPEN) {
      throw new Error("FakeWebSocket: send() while not OPEN");
    }
    this.sent.push(data);
  }

  /** Client-initiated close: fires `close` synchronously (a real socket fires it later). */
  close(): void {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.emit("close", { code: 1005 });
  }

  // ── Test-only "server" simulation ────────────────────────────────

  simulateOpen(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.emit("open", {});
  }

  simulateServerFrame(frame: unknown): void {
    this.emit("message", { data: JSON.stringify(frame) });
  }

  simulateRawMessage(data: string): void {
    this.emit("message", { data });
  }

  /** The server's close frame arrived; the `close` event has not fired yet. */
  simulateClosing(): void {
    this.readyState = FakeWebSocket.CLOSING;
  }

  simulateAbruptClose(code = 1006): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.emit("close", { code });
  }

  simulateError(): void {
    this.emit("error", {});
  }

  sentFrames(): unknown[] {
    return this.sent.map((s) => JSON.parse(s));
  }

  lastSentFrame(): unknown {
    return this.sentFrames().at(-1);
  }

  private emit(type: string, ev: unknown): void {
    for (const handler of this.listeners.get(type) ?? []) handler(ev);
  }
}

// Re-stubbed before every test: `unstubGlobals` restores the real WebSocket first.
beforeEach(() => {
  vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);
});

vi.mock(import("#lib/event-cursor"), () => ({
  getLastSeq: () => mockLastSeq,
}));
let mockLastSeq = 0;

import { listen as tauriListen } from "@tauri-apps/api/event";
import {
  DaemonAuthError,
  DEFAULT_RPC_DEADLINE_MS,
  EVENT_CHANNEL,
  IDLE_SILENCE_MS,
  initTokenFromLocationHash,
  isOutcomeUnknown,
  LINK_CHANNEL,
  type LinkState,
  REFUSED_CHANNEL,
  REPLAY_CHANNEL,
  type ReplayMarker,
  RpcConnectionLostError,
  RpcTimeoutError,
  rpcDeadlineMs,
  transport as selectedTransport,
  tauriTransport,
  WAKE_PROBE_MS,
  WsTransport,
  wsTransport,
} from "#lib/transport";

function latestSocket(): FakeWebSocket {
  const s = FakeWebSocket.instances.at(-1);
  if (!s) throw new Error("no FakeWebSocket instance created yet");
  return s;
}

/** Drives a fresh socket through open + `ready` so tests that don't care about the handshake itself can skip straight to the interesting part. */
function openAndReady(serverSeq = 0): FakeWebSocket {
  const socket = latestSocket();
  socket.simulateOpen();
  socket.simulateServerFrame({ frame: "ready", serverSeq, version: 1, caps: {} });
  return socket;
}

/** The last `rpc` frame sent on `socket`. */
function lastRpc(socket: FakeWebSocket): { frame: string; id: string; cmd: string; args: unknown } {
  return socket.lastSentFrame() as { frame: string; id: string; cmd: string; args: unknown };
}

/**
 * Advances fake time by `ms` while the daemon keeps talking (its
 * `system_metrics` heartbeat), so the rpc watchdog sees a live socket.
 * Its 10 s steps exceed IDLE_SILENCE_MS: use it only without a
 * `swarm://events` listener.
 */
async function advanceWithTraffic(socket: FakeWebSocket, ms: number): Promise<void> {
  const STEP_MS = 10_000;
  for (let elapsed = 0; elapsed < ms; elapsed += STEP_MS) {
    await vi.advanceTimersByTimeAsync(Math.min(STEP_MS, ms - elapsed));
    socket.simulateServerFrame(event(++heartbeatSeq));
  }
}
let heartbeatSeq = 0;

const event = (seq: number) => ({ seq, ts: seq, type: "worker_spawned", payload: {} });

describe("wsTransport", () => {
  let transport: WsTransport;

  beforeEach(() => {
    FakeWebSocket.instances = [];
    mockLastSeq = 0;
    window.sessionStorage.clear();
    transport = new WsTransport();
  });

  afterEach(() => {
    transport.dispose();
    vi.useRealTimers();
  });

  describe("token handling", () => {
    it("sends hello with the token from the URL fragment, then scrubs it", async () => {
      window.location.hash = "#t=secret-token-123";
      const replaceStateSpy = vi.spyOn(window.history, "replaceState");
      // Production reads the hash exactly once, at module init — re-run
      // it to simulate a fresh page load carrying a fresh fragment.
      initTokenFromLocationHash();

      const connectPromise = transport.connect();
      const socket = latestSocket();
      socket.simulateOpen();

      expect(socket.lastSentFrame()).toStrictEqual({
        frame: "hello",
        lastSeq: null,
        token: "secret-token-123",
      });
      expect(replaceStateSpy).toHaveBeenCalledOnce();
      expect(window.location.hash).toBe("");

      socket.simulateServerFrame({ frame: "ready", serverSeq: 0, version: 1, caps: {} });
      await connectPromise;
    });

    it("percent-decodes the fragment token", () => {
      window.location.hash = "#t=a%2Fb%20c";
      initTokenFromLocationHash();

      expect(window.sessionStorage.getItem("swarmd.token")).toBe("a/b c");
    });

    it("ignores an undecodable fragment without throwing, and still scrubs it", () => {
      window.sessionStorage.setItem("swarmd.token", "earlier");
      window.location.hash = "#t=abc%E0%A4%A";
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      expect(() => initTokenFromLocationHash()).not.toThrow();
      expect(window.location.hash).toBe("");
      expect(window.sessionStorage.getItem("swarmd.token")).toBe("earlier");
      expect(warn).toHaveBeenCalledWith("[transport] Ignoring an undecodable #t= token fragment.");
    });

    it("reuses the stored token from sessionStorage on a later connect with no fragment present", async () => {
      window.sessionStorage.setItem("swarmd.token", "stored-token");
      window.location.hash = "";

      const connectPromise = transport.connect();
      const socket = latestSocket();
      socket.simulateOpen();
      expect((socket.lastSentFrame() as { token: string }).token).toBe("stored-token");

      socket.simulateServerFrame({ frame: "ready", serverSeq: 0, version: 1, caps: {} });
      await connectPromise;
    });

    it("stores and scrubs a fresh #t= link opened in the same tab, and the next hello carries it", async () => {
      window.sessionStorage.setItem("swarmd.token", "old-token");
      window.location.hash = "#t=fresh-token";
      window.dispatchEvent(new HashChangeEvent("hashchange"));

      expect(window.sessionStorage.getItem("swarmd.token")).toBe("fresh-token");
      expect(window.location.hash).toBe("");

      const connectPromise = transport.connect();
      const socket = latestSocket();
      socket.simulateOpen();
      expect((socket.lastSentFrame() as { token: string }).token).toBe("fresh-token");
      socket.simulateServerFrame({ frame: "ready", serverSeq: 0, version: 1, caps: {} });
      await connectPromise;
    });

    it("reloads a refused tab with the fresh #t= fragment still in its URL, for the new document to store and scrub", async () => {
      window.sessionStorage.setItem("swarmd.token", "old-token");
      const refusal = expect(transport.connect()).rejects.toBeInstanceOf(DaemonAuthError);
      latestSocket().simulateOpen();
      latestSocket().simulateAbruptClose(4401);
      await refusal;

      // jsdom implements no navigation, so its reload leaves this document
      // as it was; the reload itself is proven by the refused-token spec in
      // e2e/serve-ui.spec.ts.
      window.location.hash = "#t=fresh-token";
      window.dispatchEvent(new HashChangeEvent("hashchange"));

      expect(window.location.hash).toBe("#t=fresh-token");
      expect(window.sessionStorage.getItem("swarmd.token")).toBe("old-token");
      window.location.hash = "";
    });

    it("ignores a fragment change that carries no token", () => {
      window.sessionStorage.setItem("swarmd.token", "kept-token");
      window.location.hash = "#settings";
      window.dispatchEvent(new HashChangeEvent("hashchange"));

      expect(window.sessionStorage.getItem("swarmd.token")).toBe("kept-token");
      expect(window.location.hash).toBe("#settings");
    });

    it("keeps the token in memory for this tab when sessionStorage throws", async () => {
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new DOMException("QuotaExceededError");
      });
      vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
        throw new DOMException("SecurityError");
      });
      window.location.hash = "#t=memory-only";
      initTokenFromLocationHash();

      const connectPromise = transport.connect();
      const socket = latestSocket();
      socket.simulateOpen();
      expect((socket.lastSentFrame() as { token: string }).token).toBe("memory-only");

      socket.simulateServerFrame({ frame: "ready", serverSeq: 0, version: 1, caps: {} });
      await connectPromise;
    });
  });

  describe("handshake", () => {
    it("sends the CURRENT event-bus lastSeq (not null) when one exists", async () => {
      mockLastSeq = 41;
      const connectPromise = transport.connect();
      const socket = latestSocket();
      socket.simulateOpen();
      expect((socket.lastSentFrame() as { lastSeq: number | null }).lastSeq).toBe(41);

      socket.simulateServerFrame({ frame: "ready", serverSeq: 41, version: 1, caps: {} });
      await connectPromise;
    });

    // The daemon's log was deleted or restored. jsdom implements no
    // navigation, so its reload leaves this document as it was; the reload
    // itself is proven by the replaced-log spec in e2e/serve-ui.spec.ts.
    it("starts no replay when the daemon's head is behind the cursor its hello carried", async () => {
      mockLastSeq = 41;
      const markers: unknown[] = [];
      await transport.listen(REPLAY_CHANNEL, (m) => markers.push(m));
      transport.connect().catch(() => {}); // stays pending until dispose()
      openAndReady(3);

      expect(markers).toStrictEqual([]);
    });

    it("shares one socket between concurrent connect() callers", async () => {
      const first = transport.connect();
      const second = transport.connect();
      openAndReady();

      await Promise.all([first, second]);
      expect(FakeWebSocket.instances).toHaveLength(1);
    });

    it("rejects connect() when the socket errors before the handshake", async () => {
      const connectPromise = transport.connect();
      latestSocket().simulateError();

      await expect(connectPromise).rejects.toThrow("WebSocket Connection Failed.");
    });

    it("rejects a stalled handshake instead of hanging, and reconnects", async () => {
      vi.useFakeTimers();
      const invokePromise = transport.invoke("list_workers");
      const assertion = expect(invokePromise).rejects.toThrow(
        "The Swarm Daemon Did Not Complete The Handshake In Time.",
      );
      latestSocket().simulateOpen(); // the server accepts, then never sends `ready`

      await vi.advanceTimersByTimeAsync(30_000);
      await assertion;
      expect(latestSocket().readyState).toBe(FakeWebSocket.CLOSED);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(FakeWebSocket.instances).toHaveLength(2);
    });

    it("reconnects after a stalled handshake whose close event never fires", async () => {
      vi.useFakeTimers();
      const assertion = expect(transport.connect()).rejects.toThrow(
        "The Swarm Daemon Did Not Complete The Handshake In Time.",
      );
      const socket = latestSocket();
      socket.close = () => socket.simulateClosing();
      socket.simulateOpen();

      await vi.advanceTimersByTimeAsync(DEFAULT_RPC_DEADLINE_MS);
      await assertion;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(FakeWebSocket.instances).toHaveLength(2);

      // The late close arms no second reconnect.
      socket.simulateAbruptClose(1005);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(FakeWebSocket.instances).toHaveLength(2);
    });
  });

  describe("auth failure", () => {
    it("a close with no prior ready frame rejects connect()", async () => {
      const connectPromise = transport.connect();
      const socket = latestSocket();
      socket.simulateOpen();
      socket.simulateAbruptClose();

      await expect(connectPromise).rejects.toThrow(
        "WebSocket Closed Before The Handshake Completed.",
      );
    });

    it("invoke() surfaces the same rejection to its caller rather than hanging forever", async () => {
      const invokePromise = transport.invoke("list_workers");
      const socket = latestSocket();
      socket.simulateOpen();
      socket.simulateAbruptClose();

      await expect(invokePromise).rejects.toThrow(
        "WebSocket Closed Before The Handshake Completed.",
      );
    });

    it("stops reconnecting when swarmd refuses the token (close code 4401)", async () => {
      vi.useFakeTimers();
      // The refused token, stated here: with sessionStorage empty the hello
      // would carry whatever in-memory token an earlier test left behind.
      window.sessionStorage.setItem("swarmd.token", "stale-token");
      const connectPromise = transport.connect();
      const assertion = expect(connectPromise).rejects.toBeInstanceOf(DaemonAuthError);
      latestSocket().simulateOpen();
      latestSocket().simulateAbruptClose(4401);
      await assertion;

      await vi.advanceTimersByTimeAsync(60_000);
      expect(FakeWebSocket.instances).toHaveLength(1);

      // An explicit call does not retry the refused token either: it fails at once, before a socket.
      await expect(transport.connect()).rejects.toBeInstanceOf(DaemonAuthError);
      const invokeErr = await transport.invoke("git_push").catch((err: unknown) => err);
      expect(invokeErr).toBeInstanceOf(DaemonAuthError);
      expect(isOutcomeUnknown(invokeErr)).toBe(false);
      expect(FakeWebSocket.instances).toHaveLength(1);

      // A different token (a page opened from a fresh #t= link) is tried.
      window.sessionStorage.setItem("swarmd.token", "fresh-token");
      void transport.connect().catch(() => {});
      expect(FakeWebSocket.instances).toHaveLength(2);
      latestSocket().simulateOpen();
      expect((latestSocket().lastSentFrame() as { token: string }).token).toBe("fresh-token");
    });

    it("an rpc invoked after open but before ready waits for ready, then goes out", async () => {
      const connectPromise = transport.connect();
      const socket = latestSocket();
      socket.simulateOpen();
      const invokePromise = transport.invoke<number>("list_workers");
      await Promise.resolve();
      await Promise.resolve();
      expect(socket.sentFrames()).toStrictEqual([expect.objectContaining({ frame: "hello" })]);

      socket.simulateServerFrame({ frame: "ready", serverSeq: 0, version: 1, caps: {} });
      await connectPromise;
      await vi.waitFor(() => expect(lastRpc(socket).cmd).toBe("list_workers"));
      socket.simulateServerFrame({
        frame: "rpcResult",
        id: lastRpc(socket).id,
        ok: true,
        result: 3,
      });
      await expect(invokePromise).resolves.toBe(3);
    });

    it("an rpc invoked during the handshake gets DaemonAuthError, never an unknown outcome, when the token is refused", async () => {
      const connectPromise = transport.connect().catch((err: unknown) => err);
      const socket = latestSocket();
      socket.simulateOpen();
      const outcome = transport.invoke("git_push").catch((err: unknown) => err);
      await Promise.resolve();
      await Promise.resolve();
      socket.simulateAbruptClose(4401);

      const err = await outcome;
      expect(err).toBeInstanceOf(DaemonAuthError);
      expect(isOutcomeUnknown(err)).toBe(false);
      expect(await connectPromise).toBeInstanceOf(DaemonAuthError);
      expect(socket.sentFrames()).toStrictEqual([expect.objectContaining({ frame: "hello" })]);
    });
  });

  describe("event delivery", () => {
    it("delivers replayed events, keeps replayEnd off the event channel, then continues with live events", async () => {
      const received: number[] = [];
      const listening = transport.listen<{ seq: number }>("swarm://events", (e) =>
        received.push(e.seq),
      );
      const socket = openAndReady(0);
      await listening;

      socket.simulateServerFrame(event(1));
      socket.simulateServerFrame(event(2));
      socket.simulateServerFrame(event(3));
      socket.simulateServerFrame({ frame: "replayEnd", seq: 3 });
      socket.simulateServerFrame(event(4));
      socket.simulateServerFrame(event(5));

      // What came before the end of the replay is told before it; a live burst has its frames.
      expect(received).toStrictEqual([1, 2, 3]);
      await vi.waitFor(() => expect(received).toStrictEqual([1, 2, 3, 4, 5]));
    });

    it("tells a burst of events in one pass a frame, though each comes by itself", async () => {
      vi.useFakeTimers();
      const received: number[] = [];
      const listening = transport.listen<{ seq: number }>(EVENT_CHANNEL, ({ seq }) =>
        received.push(seq),
      );
      const socket = openAndReady(0);
      await listening;
      for (let seq = 1; seq <= 50; seq++) socket.simulateServerFrame(event(seq));
      expect(received).toHaveLength(1);
      vi.advanceTimersToNextFrame();
      expect(received).toStrictEqual(Array.from({ length: 50 }, (_, index) => index + 1));
    });

    it("tells the answer to an rpc, and the end of the socket, after the events before them", async () => {
      const received: number[] = [];
      const listening = transport.listen<{ seq: number }>(EVENT_CHANNEL, ({ seq }) =>
        received.push(seq),
      );
      const socket = openAndReady(0);
      await listening;
      const answered = transport.invoke("list_workers").then(() => received.length);
      await vi.waitFor(() => expect(lastRpc(socket).cmd).toBe("list_workers"));
      for (const seq of [1, 2, 3]) socket.simulateServerFrame(event(seq));
      socket.simulateServerFrame({
        frame: "rpcResult",
        id: lastRpc(socket).id,
        ok: true,
        result: [],
      });
      expect(received).toStrictEqual([1, 2, 3]);
      await expect(answered).resolves.toBe(3);

      for (const seq of [4, 5, 6]) socket.simulateServerFrame(event(seq));
      socket.simulateAbruptClose();
      expect(received).toStrictEqual([1, 2, 3, 4, 5, 6]);
    });

    it("tells all that came before it gives up a silent socket, however far the page is behind", async () => {
      vi.useFakeTimers();
      let clock = 0;
      vi.spyOn(performance, "now").mockImplementation(() => clock);
      const told: (number | string)[] = [];
      const listening = transport.listen<{ seq: number }>(EVENT_CHANNEL, ({ seq }) => {
        told.push(seq);
        clock += 1000;
      });
      const socket = openAndReady(0);
      await listening;
      // A real socket fires `close` only after the closing handshake; this one stalls.
      socket.close = () => socket.simulateClosing();
      void transport.invoke("list_workers").catch(() => told.push("lost"));
      await vi.waitFor(() => expect(lastRpc(socket).cmd).toBe("list_workers"));
      const all = Array.from({ length: 5000 }, (_, index) => index + 1);
      for (const seq of all) socket.simulateServerFrame(event(seq));
      while (socket.readyState === FakeWebSocket.OPEN) {
        expect(told.length).toBeLessThan(all.length);
        await vi.advanceTimersByTimeAsync(250);
      }
      expect(told).toStrictEqual([...all, "lost"]);
    });

    it("never delivers a control frame or a malformed frame to an event listener", async () => {
      const received: unknown[] = [];
      const listening = transport.listen("swarm://events", (e) => received.push(e));
      const socket = openAndReady(0);
      await listening;

      socket.simulateServerFrame({ frame: "replayEnd", seq: 0 });
      socket.simulateServerFrame({ frame: "rpcResult", id: "unknown", ok: true, result: 1 });
      socket.simulateRawMessage("{not json");
      socket.simulateServerFrame(event(1));

      expect(received).toStrictEqual([event(1)]);
    });

    it("does not dedupe by seq — the event bus owns that", async () => {
      const received: number[] = [];
      const listening = transport.listen<{ seq: number }>("swarm://events", (e) =>
        received.push(e.seq),
      );
      const socket = openAndReady(0);
      await listening;

      socket.simulateServerFrame(event(3));
      socket.simulateServerFrame({ frame: "replayEnd", seq: 3 });
      socket.simulateServerFrame(event(4));

      await vi.waitFor(() => expect(received).toStrictEqual([3, 4]));
    });

    it("brackets each socket's replay on swarm://replay: start on ready, end with replayEnd's seq", async () => {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(0);
      const timeline: unknown[] = [];
      await transport.listen<ReplayMarker>(REPLAY_CHANNEL, (m) => timeline.push(m));
      const listening = transport.listen<{ seq: number }>(EVENT_CHANNEL, (e) =>
        timeline.push(e.seq),
      );
      const socket = openAndReady(9);
      await listening;

      socket.simulateServerFrame(event(4));
      socket.simulateServerFrame(event(7));
      socket.simulateServerFrame({ frame: "replayEnd", seq: 7 });
      socket.simulateServerFrame(event(10));
      socket.simulateAbruptClose(1006);
      await vi.advanceTimersByTimeAsync(500);
      const socket2 = openAndReady(12);
      socket2.simulateServerFrame({ frame: "replayEnd", seq: 10 });

      expect(timeline).toStrictEqual([
        { phase: "start" },
        4,
        7,
        { phase: "end", seq: 7 },
        10,
        { phase: "start" },
        { phase: "end", seq: 10 },
      ]);
    });

    it("stops delivering replay markers once that listener unlistens", async () => {
      const markers: unknown[] = [];
      const unlisten = await transport.listen(REPLAY_CHANNEL, (m) => markers.push(m));
      const listening = transport.listen(EVENT_CHANNEL, () => {});
      const socket = openAndReady(0);
      await listening;

      unlisten();
      socket.simulateServerFrame({ frame: "replayEnd", seq: 0 });

      expect(markers).toStrictEqual([{ phase: "start" }]);
    });

    it("says on swarm://link that the server is gone and when it was heard last, once for a loss, and that it is back after the replay", async () => {
      vi.useFakeTimers({ now: 1_000_000 });
      vi.spyOn(Math, "random").mockReturnValue(0);
      const told: LinkState[] = [];
      await transport.listen<LinkState>(LINK_CHANNEL, (state) => told.push(state));
      const listening = transport.listen(EVENT_CHANNEL, () => {});
      const socket = openAndReady(0);
      await listening;
      socket.simulateServerFrame({ frame: "replayEnd", seq: 0 });
      await vi.advanceTimersByTimeAsync(3_000);
      socket.simulateServerFrame(event(1));
      expect(told).toStrictEqual([]);

      await vi.advanceTimersByTimeAsync(2_000);
      socket.simulateAbruptClose(1006);
      const away = { up: false, heardAt: 1_003_000, refused: false };
      expect(told).toStrictEqual([away]);

      // Every further attempt that fails changes nothing of that.
      await vi.advanceTimersByTimeAsync(500);
      latestSocket().simulateAbruptClose(1006);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(told).toStrictEqual([away]);
      const late: LinkState[] = [];
      await transport.listen<LinkState>(LINK_CHANNEL, (state) => late.push(state));
      expect(late).toStrictEqual([away]);

      const again = openAndReady(1);
      // What the log held meanwhile is still on its way.
      expect(told).toStrictEqual([away]);
      again.simulateServerFrame({ frame: "replayEnd", seq: 1 });
      expect(told).toStrictEqual([away, { up: true, heardAt: 1_006_500, refused: false }]);
    });

    it("says on swarm://link that the server took no token, after which nothing is tried", async () => {
      vi.useFakeTimers({ now: 1_000_000 });
      const told: LinkState[] = [];
      await transport.listen<LinkState>(LINK_CHANNEL, (state) => told.push(state));
      const listening = transport.listen(EVENT_CHANNEL, () => {});
      openAndReady(0);
      await listening;
      latestSocket().simulateAbruptClose(1001);
      await vi.advanceTimersByTimeAsync(1_000);
      latestSocket().simulateOpen();
      latestSocket().simulateAbruptClose(4401);
      await vi.advanceTimersByTimeAsync(0);
      expect(told).toStrictEqual([
        { up: false, heardAt: 1_000_000, refused: false },
        { up: false, heardAt: 1_000_000, refused: true },
      ]);
    });

    it("says of a server that was never heard that it is gone, and not since when", async () => {
      const told: LinkState[] = [];
      await transport.listen<LinkState>(LINK_CHANNEL, (state) => told.push(state));
      const listening = transport.listen(EVENT_CHANNEL, () => {});
      latestSocket().simulateError();
      latestSocket().simulateAbruptClose(1006);
      await listening;
      expect(told).toStrictEqual([{ up: false, heardAt: 0, refused: false }]);
    });

    it.each([REPLAY_CHANNEL, LINK_CHANNEL])(
      "tauriTransport does not serve %s (desktop IPC has no connection to lose)",
      async (channel) => {
        vi.stubGlobal("isTauri", true);
        const handler = vi.fn();
        const unlisten = await tauriTransport.listen(channel, handler);

        expect(tauriListen).not.toHaveBeenCalled();
        unlisten();
      },
    );

    it("stops delivering to a listener once it unlistens", async () => {
      const received: number[] = [];
      const listening = transport.listen<{ seq: number }>("swarm://events", (e) =>
        received.push(e.seq),
      );
      const socket = openAndReady(0);
      const unlisten = await listening;
      socket.simulateServerFrame(event(1));

      unlisten();
      socket.simulateServerFrame(event(2));

      expect(received).toStrictEqual([1]);
    });

    it("listen() on any other channel is a no-op that opens no connection", async () => {
      const unlisten = await transport.listen("some://other/channel", () => {});
      expect(FakeWebSocket.instances).toHaveLength(0);
      expect(() => unlisten()).not.toThrow();
    });

    it("a listener registered while the first handshake fails still receives events after the reconnect", async () => {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(0);
      const received: number[] = [];

      const unlisten = transport.listen<{ seq: number }>("swarm://events", (e) =>
        received.push(e.seq),
      );
      latestSocket().simulateOpen();
      latestSocket().simulateAbruptClose(); // daemon restarting while the page loads
      await expect(unlisten).resolves.toBeTypeOf("function");

      await vi.advanceTimersByTimeAsync(500);
      const socket2 = openAndReady(0);
      socket2.simulateServerFrame(event(1));

      expect(received).toStrictEqual([1]);
    });

    it("listen() resolves only once the first handshake has settled", async () => {
      const settled = vi.fn();
      void transport.listen("swarm://events", () => {}).then(settled);
      latestSocket().simulateOpen();
      await Promise.resolve();
      expect(settled).not.toHaveBeenCalled();

      latestSocket().simulateServerFrame({ frame: "ready", serverSeq: 0, version: 1, caps: {} });
      await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce());
    });

    it("listen() rejects with DaemonAuthError when swarmd refuses the token, and drops its listener", async () => {
      vi.useFakeTimers();
      const received: unknown[] = [];
      const listening = transport.listen("swarm://events", (e) => received.push(e));
      const assertion = expect(listening).rejects.toBeInstanceOf(DaemonAuthError);
      latestSocket().simulateOpen();
      latestSocket().simulateAbruptClose(4401);
      await assertion;

      await vi.advanceTimersByTimeAsync(60_000);
      expect(FakeWebSocket.instances).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("leaves swarm://refused silent for a refusal that listen() already rejects with", async () => {
      const refusals: unknown[] = [];
      await transport.listen(REFUSED_CHANNEL, (err) => refusals.push(err));
      const listening = transport.listen(EVENT_CHANNEL, () => {});
      const assertion = expect(listening).rejects.toBeInstanceOf(DaemonAuthError);
      latestSocket().simulateOpen();
      latestSocket().simulateAbruptClose(4401);
      await assertion;

      expect(refusals).toStrictEqual([]);
    });

    it("reports a refusal on a reconnect of a connected tab on swarm://refused, once, and stops reconnecting", async () => {
      vi.useFakeTimers();
      const refusals: unknown[] = [];
      await transport.listen(REFUSED_CHANNEL, (err) => refusals.push(err));
      const listening = transport.listen(EVENT_CHANNEL, () => {});
      openAndReady(0);
      await listening;

      // swarmd restarts with a new token: the socket drops, and the
      // reconnect's `hello` carries the token the tab already holds.
      latestSocket().simulateAbruptClose(1001);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(FakeWebSocket.instances).toHaveLength(2);
      latestSocket().simulateOpen();
      latestSocket().simulateAbruptClose(4401);
      await vi.advanceTimersByTimeAsync(0);

      expect(refusals).toHaveLength(1);
      expect(refusals[0]).toBeInstanceOf(DaemonAuthError);
      window.dispatchEvent(new Event("online"));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(FakeWebSocket.instances).toHaveLength(2);
      expect(refusals).toHaveLength(1);
      await expect(transport.invoke("list_workers")).rejects.toBeInstanceOf(DaemonAuthError);
    });

    it("leaves swarm://refused silent while the reconnect loop of a connected tab fails without a refusal (offline)", async () => {
      vi.useFakeTimers();
      const refusals: unknown[] = [];
      await transport.listen(REFUSED_CHANNEL, (err) => refusals.push(err));
      const listening = transport.listen(EVENT_CHANNEL, () => {});
      openAndReady(0);
      await listening;

      // The network drops: every backoff retry fails before a handshake.
      latestSocket().simulateAbruptClose(1006);
      await vi.advanceTimersByTimeAsync(1_000);
      latestSocket().simulateError();
      latestSocket().simulateAbruptClose(1006);
      await vi.advanceTimersByTimeAsync(5_000);

      expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(3);
      expect(refusals).toStrictEqual([]);
    });

    it("reports a refusal the reconnect loop meets after a failed first handshake, since listen() has already resolved", async () => {
      vi.useFakeTimers();
      const refusals: unknown[] = [];
      await transport.listen(REFUSED_CHANNEL, (err) => refusals.push(err));
      const listening = transport.listen(EVENT_CHANNEL, () => {});
      latestSocket().simulateOpen();
      latestSocket().simulateAbruptClose(1006);
      await expect(listening).resolves.toBeTypeOf("function");

      await vi.advanceTimersByTimeAsync(1_000);
      latestSocket().simulateOpen();
      latestSocket().simulateAbruptClose(4401);
      await vi.advanceTimersByTimeAsync(0);

      expect(refusals).toHaveLength(1);
      expect(refusals[0]).toBeInstanceOf(DaemonAuthError);
    });

    it("stops reporting refusals once that listener unlistens", async () => {
      vi.useFakeTimers();
      const refusals: unknown[] = [];
      const unlisten = await transport.listen(REFUSED_CHANNEL, (err) => refusals.push(err));
      const listening = transport.listen(EVENT_CHANNEL, () => {});
      openAndReady(0);
      await listening;

      unlisten();
      latestSocket().simulateAbruptClose(1001);
      await vi.advanceTimersByTimeAsync(1_000);
      latestSocket().simulateOpen();
      latestSocket().simulateAbruptClose(4401);
      await vi.advanceTimersByTimeAsync(0);

      expect(refusals).toStrictEqual([]);
    });

    it("tauriTransport serves no refusal channel (desktop IPC has no token)", async () => {
      vi.stubGlobal("isTauri", true);
      const unlisten = await tauriTransport.listen(REFUSED_CHANNEL, vi.fn());

      expect(tauriListen).not.toHaveBeenCalled();
      unlisten();
    });
  });

  describe("reconnect", () => {
    it("a close mid-replay rejects in-flight rpc calls and schedules a reconnect", async () => {
      vi.useFakeTimers();
      const received: number[] = [];
      const listening = transport.listen<{ seq: number }>("swarm://events", (e) =>
        received.push(e.seq),
      );
      const socket1 = openAndReady(0);
      await listening;
      await vi.advanceTimersByTimeAsync(0);

      socket1.simulateServerFrame(event(1));
      const rpcPromise = transport.invoke("list_workers");
      await vi.advanceTimersByTimeAsync(0);
      socket1.simulateAbruptClose();

      await expect(rpcPromise).rejects.toThrow("WebSocket Connection Closed.");
      expect(received).toStrictEqual([1]);

      await vi.advanceTimersByTimeAsync(20_000);
      expect(FakeWebSocket.instances).toHaveLength(2);
    });

    it("reconnect's hello carries the event-bus lastSeq at reconnect time", async () => {
      vi.useFakeTimers();
      void transport.connect().catch(() => {});
      const socket1 = openAndReady(0);
      await vi.advanceTimersByTimeAsync(0);

      mockLastSeq = 77; // this tab processed more events since the first connect
      socket1.simulateAbruptClose();

      await vi.advanceTimersByTimeAsync(20_000);
      const socket2 = latestSocket();
      expect(socket2).not.toBe(socket1);
      socket2.simulateOpen();
      expect((socket2.lastSentFrame() as { lastSeq: number | null }).lastSeq).toBe(77);
    });

    it("backs off exponentially from 500 ms, capped at 15 s", async () => {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(0);
      void transport.connect().catch(() => {});

      const gaps: number[] = [];
      for (let i = 0; i < 8; i++) {
        const count = FakeWebSocket.instances.length;
        latestSocket().simulateAbruptClose();
        let elapsed = 0;
        while (FakeWebSocket.instances.length === count && elapsed < 30_000) {
          await vi.advanceTimersByTimeAsync(100);
          elapsed += 100;
        }
        gaps.push(elapsed);
      }

      expect(gaps).toStrictEqual([500, 1000, 2000, 4000, 8000, 15_000, 15_000, 15_000]);
    });

    it("resets the backoff after a successful handshake", async () => {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(0);
      void transport.connect().catch(() => {});
      latestSocket().simulateAbruptClose();
      await vi.advanceTimersByTimeAsync(500);
      latestSocket().simulateAbruptClose();
      await vi.advanceTimersByTimeAsync(1000);
      openAndReady(0);
      await vi.advanceTimersByTimeAsync(0);

      latestSocket().simulateAbruptClose();
      await vi.advanceTimersByTimeAsync(499);
      expect(FakeWebSocket.instances).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(FakeWebSocket.instances).toHaveLength(4);
    });

    it("a late close from a replaced socket neither fails the new socket's calls nor duplicates events", async () => {
      const received: number[] = [];
      const listening = transport.listen<{ seq: number }>("swarm://events", (e) =>
        received.push(e.seq),
      );
      const socketA = openAndReady(0);
      await listening;

      // The server sent its close frame; the `close` event has not fired yet.
      socketA.simulateClosing();
      const rpc = transport.invoke("worker_input", { id: "w", data: "x" });
      await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
      const socketB = openAndReady(0);
      await vi.waitFor(() => expect(lastRpc(socketB).cmd).toBe("worker_input"));

      socketA.simulateAbruptClose(); // A's close finally fires
      socketB.simulateServerFrame(event(1));
      socketB.simulateServerFrame({ frame: "rpcResult", id: lastRpc(socketB).id, ok: true });

      await expect(rpc).resolves.toBeUndefined();
      expect(received).toStrictEqual([1]);
      expect(FakeWebSocket.instances).toHaveLength(2);
    });
  });

  describe("rpc round-trip", () => {
    it("resolves invoke() with the matching rpcResult's result, correlated by id", async () => {
      const invokePromise = transport.invoke<{ ok: true }>("get_metrics", { foo: "bar" });
      const socket = openAndReady(0);
      await vi.waitFor(() => expect(socket.sentFrames()).toHaveLength(2));

      const sent = lastRpc(socket);
      expect(sent).toMatchObject({ frame: "rpc", cmd: "get_metrics", args: { foo: "bar" } });

      socket.simulateServerFrame({ frame: "rpcResult", id: "not-mine", ok: true, result: 0 });
      socket.simulateServerFrame({
        frame: "rpcResult",
        id: sent.id,
        ok: true,
        result: { ok: true },
      });
      await expect(invokePromise).resolves.toStrictEqual({ ok: true });
    });

    it("rejects with the daemon's error value unchanged, as Tauri IPC does", async () => {
      const invokePromise = transport.invoke("kill_worker", { id: "bad" });
      const socket = openAndReady(0);
      await vi.waitFor(() => expect(socket.sentFrames()).toHaveLength(2));

      socket.simulateServerFrame({
        frame: "rpcResult",
        id: lastRpc(socket).id,
        ok: false,
        error: "Worker Not Found",
      });
      await expect(invokePromise).rejects.toBe("Worker Not Found");
    });

    it("keeps a structured error (e.g. a ship error) structured", async () => {
      const shipError = { kind: "pushRejected", message: "Rejected.", remedy: "fetchAndRebase" };
      const invokePromise = transport.invoke("git_push", {});
      const socket = openAndReady(0);
      await vi.waitFor(() => expect(socket.sentFrames()).toHaveLength(2));

      socket.simulateServerFrame({
        frame: "rpcResult",
        id: lastRpc(socket).id,
        ok: false,
        error: shipError,
      });
      await expect(invokePromise).rejects.toStrictEqual(shipError);
    });

    it("rejects with RpcTimeoutError when no rpcResult ever arrives", async () => {
      vi.useFakeTimers();
      const invokePromise = transport.invoke("list_workers");
      openAndReady(0);
      const assertion = expect(invokePromise).rejects.toThrow(
        'RPC "list_workers" Timed Out After 30000ms.',
      );
      await vi.advanceTimersByTimeAsync(30_001);
      await assertion;
    });

    it("closes a silent (half-open) socket on an RPC timeout, so the reconnect loop replaces it", async () => {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(0);
      const invokePromise = transport.invoke("list_workers");
      const assertion = expect(invokePromise).rejects.toThrow(
        'RPC "list_workers" Timed Out After 30000ms.',
      );
      const socket = openAndReady(0);

      await vi.advanceTimersByTimeAsync(30_000);
      await assertion;
      expect(socket.readyState).toBe(FakeWebSocket.CLOSED);

      await vi.advanceTimersByTimeAsync(500);
      expect(FakeWebSocket.instances).toHaveLength(2);
    });

    it("keeps a socket that is still receiving frames when one RPC times out", async () => {
      vi.useFakeTimers();
      const invokePromise = transport.invoke("list_workers");
      const assertion = expect(invokePromise).rejects.toThrow(
        'RPC "list_workers" Timed Out After 30000ms.',
      );
      const socket = openAndReady(0);
      await vi.advanceTimersByTimeAsync(10_000);
      socket.simulateServerFrame(event(1));

      await vi.advanceTimersByTimeAsync(20_000);
      await assertion;
      expect(socket.readyState).toBe(FakeWebSocket.OPEN);
      expect(FakeWebSocket.instances).toHaveLength(1);
    });

    it("keeps a git_push rpc pending past 30 s and accepts its late rpcResult", async () => {
      vi.useFakeTimers();
      const invokePromise = transport.invoke<{ pushedRef: string }>("git_push", { shipId: "s" });
      const settled = vi.fn();
      invokePromise.then(settled, settled);
      const socket = openAndReady(0);
      await advanceWithTraffic(socket, 45_000);
      expect(settled).not.toHaveBeenCalled();

      socket.simulateServerFrame({
        frame: "rpcResult",
        id: lastRpc(socket).id,
        ok: true,
        result: { pushedRef: "origin/x" },
      });
      await expect(invokePromise).resolves.toStrictEqual({ pushedRef: "origin/x" });
      expect(socket.readyState).toBe(FakeWebSocket.OPEN);
    });

    it("rejects git_stage_commit with RpcTimeoutError only at its own deadline", async () => {
      vi.useFakeTimers();
      const deadline = rpcDeadlineMs("git_stage_commit");
      const outcome = transport.invoke("git_stage_commit").then(
        () => null,
        (err: unknown) => err,
      );
      const settled = vi.fn();
      void outcome.then(settled);
      const socket = openAndReady(0);

      await advanceWithTraffic(socket, deadline - 1);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      const err = await outcome;
      expect(err).toBeInstanceOf(RpcTimeoutError);
      expect(err).toMatchObject({ cmd: "git_stage_commit", deadlineMs: deadline });
      expect(isOutcomeUnknown(err)).toBe(true);
    });

    it("rejects a pending rpc with RpcConnectionLostError when the socket closes", async () => {
      vi.useFakeTimers();
      const outcome = transport.invoke("git_push").then(
        () => null,
        (err: unknown) => err,
      );
      const socket = openAndReady(0);
      await vi.advanceTimersByTimeAsync(0);
      socket.simulateAbruptClose();

      const err = await outcome;
      expect(err).toBeInstanceOf(RpcConnectionLostError);
      expect(err).toMatchObject({ cmd: "git_push", message: "WebSocket Connection Closed." });
      expect(isOutcomeUnknown(err)).toBe(true);
    });

    it("treats a failure before the frame is sent as a definite failure, not an unknown outcome", async () => {
      const notConnected = transport.invoke("git_push");
      const socket = openAndReady(0);
      socket.simulateAbruptClose();
      const notConnectedErr = await notConnected.catch((err: unknown) => err);
      expect(notConnectedErr).toMatchObject({ message: "Not Connected To The Swarm Daemon." });
      expect(isOutcomeUnknown(notConnectedErr)).toBe(false);

      expect(isOutcomeUnknown(new DaemonAuthError())).toBe(false);
      expect(isOutcomeUnknown({ kind: "pushRejected" })).toBe(false);
      expect(isOutcomeUnknown(new Error("WebSocket Closed Before The Handshake Completed."))).toBe(
        false,
      );
    });

    describe("rpc watchdog", () => {
      it("closes a socket that goes silent under a long git_push and rejects it as connection lost", async () => {
        vi.useFakeTimers();
        vi.spyOn(Math, "random").mockReturnValue(0);
        const outcome = transport.invoke("git_push").then(
          () => null,
          (err: unknown) => err,
        );
        const socket = openAndReady(0);
        await vi.advanceTimersByTimeAsync(DEFAULT_RPC_DEADLINE_MS * 2);

        expect(await outcome).toBeInstanceOf(RpcConnectionLostError);
        expect(socket.readyState).toBe(FakeWebSocket.CLOSED);
        await vi.advanceTimersByTimeAsync(500);
        expect(FakeWebSocket.instances).toHaveLength(2);
      });

      it("abandons a half-open socket whose close event never fires, rejecting pending calls and reconnecting", async () => {
        vi.useFakeTimers();
        vi.spyOn(Math, "random").mockReturnValue(0);
        const outcome = transport.invoke("git_push").then(
          () => null,
          (err: unknown) => err,
        );
        const socket = openAndReady(0);
        // A dead link: close() only starts the closing handshake, and the
        // `close` event never arrives.
        socket.close = () => socket.simulateClosing();
        await vi.advanceTimersByTimeAsync(DEFAULT_RPC_DEADLINE_MS * 2);

        expect(await outcome).toBeInstanceOf(RpcConnectionLostError);
        await vi.advanceTimersByTimeAsync(500);
        expect(FakeWebSocket.instances).toHaveLength(2);
      });

      it("leaves a long git_push pending while the socket keeps receiving frames", async () => {
        vi.useFakeTimers();
        const settled = vi.fn();
        transport.invoke("git_push").then(settled, settled);
        const socket = openAndReady(0);
        for (let seq = 1; seq <= 8; seq++) {
          await vi.advanceTimersByTimeAsync(10_000);
          socket.simulateServerFrame(event(seq));
        }

        expect(settled).not.toHaveBeenCalled();
        expect(socket.readyState).toBe(FakeWebSocket.OPEN);
        expect(FakeWebSocket.instances).toHaveLength(1);
      });

      it("leaves no timer behind once the last pending rpc has settled", async () => {
        vi.useFakeTimers();
        const invokePromise = transport.invoke("git_push");
        const socket = openAndReady(0);
        await vi.advanceTimersByTimeAsync(0);
        socket.simulateServerFrame({
          frame: "rpcResult",
          id: lastRpc(socket).id,
          ok: true,
          result: null,
        });
        await invokePromise;

        expect(vi.getTimerCount()).toBe(0);
      });
    });

    it("fails fast when the socket drops between the handshake and the send", async () => {
      const invokePromise = transport.invoke("list_workers");
      const socket = openAndReady(0);
      socket.simulateAbruptClose();

      await expect(invokePromise).rejects.toThrow("Not Connected To The Swarm Daemon.");
    });
  });

  describe("idle watchdog", () => {
    /** A listening transport whose socket is ready, with fake timers on. */
    async function listening(): Promise<{ socket: FakeWebSocket }> {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(0);
      const subscribed = transport.listen("swarm://events", () => {});
      const socket = openAndReady(0);
      await subscribed;
      return { socket };
    }

    it("abandons a listening socket that delivers no frame for IDLE_SILENCE_MS, and reconnects from lastSeq", async () => {
      const { socket } = await listening();
      await vi.advanceTimersByTimeAsync(IDLE_SILENCE_MS - 1);
      expect(socket.readyState).toBe(FakeWebSocket.OPEN);
      await vi.advanceTimersByTimeAsync(1);
      expect(socket.readyState).toBe(FakeWebSocket.CLOSED);

      mockLastSeq = 12;
      await vi.advanceTimersByTimeAsync(500);
      expect(FakeWebSocket.instances).toHaveLength(2);
      const socket2 = latestSocket();
      socket2.simulateOpen();
      expect(socket2.lastSentFrame()).toMatchObject({ frame: "hello", lastSeq: 12 });
    });

    it("abandons a half-open socket whose close event never fires", async () => {
      const { socket } = await listening();
      socket.close = () => socket.simulateClosing();
      await vi.advanceTimersByTimeAsync(IDLE_SILENCE_MS);
      await vi.advanceTimersByTimeAsync(500);
      expect(FakeWebSocket.instances).toHaveLength(2);
    });

    it("keeps a socket that delivers the daemon's heartbeat", async () => {
      const { socket } = await listening();
      for (let seq = 1; seq <= 40; seq++) {
        await vi.advanceTimersByTimeAsync(500);
        socket.simulateServerFrame(event(seq));
      }
      expect(socket.readyState).toBe(FakeWebSocket.OPEN);
      expect(FakeWebSocket.instances).toHaveLength(1);
    });

    it("rejects an rpc pending on the silent link as connection lost", async () => {
      const { socket } = await listening();
      const outcome = transport.invoke("git_push").catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(IDLE_SILENCE_MS);

      const err = await outcome;
      expect(err).toBeInstanceOf(RpcConnectionLostError);
      expect(isOutcomeUnknown(err)).toBe(true);
      expect(socket.readyState).toBe(FakeWebSocket.CLOSED);
    });

    it("keeps watching after the last pending rpc settles", async () => {
      const { socket } = await listening();
      const invokePromise = transport.invoke("list_workers");
      await vi.advanceTimersByTimeAsync(0);
      socket.simulateServerFrame({ frame: "rpcResult", id: lastRpc(socket).id, ok: true });
      await invokePromise;

      await vi.advanceTimersByTimeAsync(IDLE_SILENCE_MS * 2);
      expect(socket.readyState).toBe(FakeWebSocket.CLOSED);
    });

    it("watches the reconnected socket too", async () => {
      const { socket } = await listening();
      socket.simulateAbruptClose(1001);
      await vi.advanceTimersByTimeAsync(500);
      const socket2 = openAndReady(0);
      await vi.advanceTimersByTimeAsync(IDLE_SILENCE_MS * 2);
      expect(socket2.readyState).toBe(FakeWebSocket.CLOSED);
    });

    /**
     * Serves every socket the transport opens like a daemon on a slow
     * link: `ready`, then the replay's one event, which takes
     * `frameMs` to arrive, then the heartbeat every 500 ms (seq 0
     * here, so `delivered` holds only the replayed event). A socket the
     * transport abandons first never delivers it.
     */
    async function slowLink(frameMs: number): Promise<{ delivered: number[] }> {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(0);
      const delivered: number[] = [];
      const subscribed = transport.listen<{ seq: number }>("swarm://events", (payload) => {
        if (payload.seq === 0) return;
        delivered.push(payload.seq);
        mockLastSeq = payload.seq;
      });
      const serve = (socket: FakeWebSocket): void => {
        socket.simulateOpen();
        socket.simulateServerFrame({ frame: "ready", serverSeq: 1, version: 1, caps: {} });
        setTimeout(() => {
          if (socket.readyState !== FakeWebSocket.OPEN) return;
          if (mockLastSeq < 1) socket.simulateServerFrame(event(1));
          socket.simulateServerFrame({ frame: "replayEnd", seq: 1 });
          const heartbeat = setInterval(() => {
            if (socket.readyState === FakeWebSocket.OPEN) socket.simulateServerFrame(event(0));
            else clearInterval(heartbeat);
          }, 500);
        }, frameMs);
      };
      serve(latestSocket());
      await subscribed;
      let served = 1;
      for (let elapsed = 0; elapsed < 120_000; elapsed += 250) {
        await vi.advanceTimersByTimeAsync(250);
        while (served < FakeWebSocket.instances.length) {
          const socket = FakeWebSocket.instances[served];
          if (socket) serve(socket);
          served++;
        }
      }
      return { delivered };
    }

    it("lets through a frame that takes longer than IDLE_SILENCE_MS to arrive, doubling the window after each trip", async () => {
      const { delivered } = await slowLink(8_000);
      expect(delivered).toEqual([1]);
      // The first socket trips at 5 s; the second watches 10 s and gets the frame at 8 s.
      expect(FakeWebSocket.instances).toHaveLength(2);
      expect(latestSocket().readyState).toBe(FakeWebSocket.OPEN);
    });

    it("widens the window up to DEFAULT_RPC_DEADLINE_MS", async () => {
      const { delivered } = await slowLink(DEFAULT_RPC_DEADLINE_MS - 1_000);
      expect(delivered).toEqual([1]);
      // 5 s, 10 s and 20 s trip; the fourth socket watches 30 s.
      expect(FakeWebSocket.instances).toHaveLength(4);
      expect(latestSocket().readyState).toBe(FakeWebSocket.OPEN);
    });

    it("returns to IDLE_SILENCE_MS for the next socket once a widened socket delivers frames", async () => {
      await slowLink(8_000);
      latestSocket().simulateAbruptClose(1001);
      await vi.advanceTimersByTimeAsync(500);
      const socket3 = openAndReady(1);
      await vi.advanceTimersByTimeAsync(IDLE_SILENCE_MS);
      expect(socket3.readyState).toBe(FakeWebSocket.CLOSED);
    });

    it("watches a widened socket at IDLE_SILENCE_MS again once its replay has ended and a check sees a frame", async () => {
      await slowLink(8_000);
      const socket2 = latestSocket();
      socket2.simulateServerFrame = () => {};
      await vi.advanceTimersByTimeAsync(IDLE_SILENCE_MS * 2);
      expect(socket2.readyState).toBe(FakeWebSocket.CLOSED);
    });

    it("gives the socket after a dead link IDLE_SILENCE_MS * 2, not a window that keeps doubling", async () => {
      await slowLink(8_000);
      // Three dead links in a row, each after a healthy stretch.
      for (let link = 0; link < 3; link++) {
        const socket = latestSocket();
        socket.simulateServerFrame = () => {};
        await vi.advanceTimersByTimeAsync(IDLE_SILENCE_MS * 2);
        expect(socket.readyState).toBe(FakeWebSocket.CLOSED);
        await vi.advanceTimersByTimeAsync(500);
        const next = openAndReady(1);
        next.simulateServerFrame({ frame: "replayEnd", seq: 1 });
        for (let beat = 0; beat < 120; beat++) {
          await vi.advanceTimersByTimeAsync(500);
          next.simulateServerFrame(event(0));
        }
        expect(next.readyState).toBe(FakeWebSocket.OPEN);
      }
      const last = latestSocket();
      last.simulateServerFrame = () => {};
      await vi.advanceTimersByTimeAsync(IDLE_SILENCE_MS * 2);
      expect(last.readyState).toBe(FakeWebSocket.CLOSED);

      // The trip doubled the 5 s window once: the next socket watches 10 s.
      await vi.advanceTimersByTimeAsync(500);
      const after = openAndReady(1);
      await vi.advanceTimersByTimeAsync(IDLE_SILENCE_MS * 2 - 1);
      expect(after.readyState).toBe(FakeWebSocket.OPEN);
      await vi.advanceTimersByTimeAsync(1);
      expect(after.readyState).toBe(FakeWebSocket.CLOSED);
    });

    it("does not run before ready, without a listener, or after the last listener leaves", async () => {
      vi.useFakeTimers();
      void transport.connect();
      const socket = latestSocket();
      socket.simulateOpen();
      const unlisten = transport.listen("swarm://events", () => {});
      expect(vi.getTimerCount()).toBe(1); // only the handshake deadline

      socket.simulateServerFrame({ frame: "ready", serverSeq: 0, version: 1, caps: {} });
      (await unlisten)();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(IDLE_SILENCE_MS * 4);
      expect(socket.readyState).toBe(FakeWebSocket.OPEN);
    });

    it("leaves no timer behind on dispose", async () => {
      await listening();
      transport.dispose();
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe("wake", () => {
    const wakeUp = (): void => {
      Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    };

    afterEach(() => {
      Reflect.deleteProperty(document, "visibilityState");
    });

    it("connects at once when a wake lands during backoff", async () => {
      vi.useFakeTimers();
      void transport.connect().catch(() => {});
      latestSocket().simulateAbruptClose();
      await vi.advanceTimersByTimeAsync(0);
      expect(FakeWebSocket.instances).toHaveLength(1);

      window.dispatchEvent(new Event("online"));
      expect(FakeWebSocket.instances).toHaveLength(2);
    });

    it("abandons an open socket that stays silent for WAKE_PROBE_MS", async () => {
      vi.useFakeTimers();
      void transport.connect();
      const socket = openAndReady(0);
      wakeUp();
      await vi.advanceTimersByTimeAsync(WAKE_PROBE_MS - 1);
      expect(socket.readyState).toBe(FakeWebSocket.OPEN);
      await vi.advanceTimersByTimeAsync(1);
      expect(socket.readyState).toBe(FakeWebSocket.CLOSED);
      await vi.advanceTimersByTimeAsync(500 * 1.3);
      expect(FakeWebSocket.instances).toHaveLength(2);
    });

    it("reconnects when the probe abandons a socket whose handshake is unanswered", async () => {
      vi.useFakeTimers();
      void transport.connect().catch(() => {});
      const socket = latestSocket();
      // A real socket fires `close` only after the closing handshake; this one stalls.
      socket.close = () => {
        socket.readyState = FakeWebSocket.CLOSING;
      };
      socket.simulateOpen();
      wakeUp();
      await vi.advanceTimersByTimeAsync(WAKE_PROBE_MS);
      await vi.advanceTimersByTimeAsync(1000);
      expect(FakeWebSocket.instances).toHaveLength(2);

      socket.simulateAbruptClose(1005);
      await vi.advanceTimersByTimeAsync(1000);
      expect(FakeWebSocket.instances).toHaveLength(2);
    });

    it("keeps an open socket that delivers a frame within the probe", async () => {
      vi.useFakeTimers();
      void transport.connect();
      const socket = openAndReady(0);
      window.dispatchEvent(new Event("pageshow"));
      await vi.advanceTimersByTimeAsync(500);
      socket.simulateServerFrame(event(1));
      await vi.advanceTimersByTimeAsync(WAKE_PROBE_MS);
      expect(socket.readyState).toBe(FakeWebSocket.OPEN);
      expect(FakeWebSocket.instances).toHaveLength(1);
    });

    it("ignores a visibilitychange to hidden", async () => {
      vi.useFakeTimers();
      void transport.connect();
      const socket = openAndReady(0);
      Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(WAKE_PROBE_MS * 2);
      expect(socket.readyState).toBe(FakeWebSocket.OPEN);
    });

    it("removes its listeners on dispose", async () => {
      vi.useFakeTimers();
      void transport.connect();
      const socket = openAndReady(0);
      transport.dispose();
      window.dispatchEvent(new Event("online"));
      wakeUp();
      expect(vi.getTimerCount()).toBe(0);
      expect(socket.readyState).toBe(FakeWebSocket.CLOSED);
    });

    it("ignores wakes once swarmd refused the token", async () => {
      vi.useFakeTimers();
      const connectPromise = transport.connect();
      const assertion = expect(connectPromise).rejects.toBeInstanceOf(DaemonAuthError);
      latestSocket().simulateOpen();
      latestSocket().simulateAbruptClose(4401);
      await assertion;

      window.dispatchEvent(new Event("online"));
      wakeUp();
      expect(FakeWebSocket.instances).toHaveLength(1);
    });

    it("does nothing for a transport that never connected", () => {
      window.dispatchEvent(new Event("online"));
      expect(FakeWebSocket.instances).toHaveLength(0);
    });
  });

  describe("capabilities", () => {
    it("declares kind: ws and no native-only surfaces", () => {
      expect(transport.capabilities).toStrictEqual({
        kind: "ws",
        workspaceBrowsing: false,
        nativeNotifications: false,
        autoUpdate: false,
        localAiChat: false,
        localStores: false,
      });
    });
  });
});

describe("selection", () => {
  it("constructs no WsTransport outside the build:web build, so no wake or hashchange listener is installed", () => {
    expect(wsTransport).toBeNull();
    expect(selectedTransport).toBe(tauriTransport);
  });

  it("reads and scrubs a #t= fragment at module init only in the build:web build", async () => {
    window.sessionStorage.clear();
    window.location.hash = "#t=fragment-token";
    vi.resetModules();
    await import("#lib/transport");

    expect(window.location.hash).toBe("#t=fragment-token");
    expect(window.sessionStorage.getItem("swarmd.token")).toBeNull();

    vi.stubGlobal("__SWARM_TRANSPORT__", "ws");
    vi.resetModules();
    const web = await import("#lib/transport");
    const constructed = web.wsTransport;
    if (constructed instanceof web.WsTransport) constructed.dispose();

    expect(constructed).toBeInstanceOf(web.WsTransport);
    expect(window.location.hash).toBe("");
    expect(window.sessionStorage.getItem("swarmd.token")).toBe("fragment-token");
  });
});

describe("tauriTransport", () => {
  it("tells a burst of events in one pass a frame, and an answer after the events before it", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("isTauri", true);
    vi.resetModules();
    const { EVENT_CHANNEL, tauriTransport } = await import("#lib/transport");
    const { listen } = await import("@tauri-apps/api/event");
    const { invoke } = await import("@tauri-apps/api/core");
    let send: (payload: unknown) => void = () => {};
    vi.mocked(listen).mockImplementationOnce(async (event, handler) => {
      send = (payload) => handler({ event, id: 1, payload: payload as never });
      return () => {};
    });
    const received: number[] = [];
    const stop = await tauriTransport.listen<number>(EVENT_CHANNEL, (seq) => received.push(seq));
    for (let seq = 1; seq <= 5; seq++) send(seq);
    expect(received).toStrictEqual([1]);
    vi.advanceTimersToNextFrame();
    expect(received).toStrictEqual([1, 2, 3, 4, 5]);

    send(6);
    vi.mocked(invoke).mockResolvedValueOnce("done");
    await expect(tauriTransport.invoke("list_workers")).resolves.toBe("done");
    expect(received).toStrictEqual([1, 2, 3, 4, 5, 6]);

    send(7);
    stop();
    vi.advanceTimersToNextFrame();
    expect(received).toStrictEqual([1, 2, 3, 4, 5, 6]);
  });
});
