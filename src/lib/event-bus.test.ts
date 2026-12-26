import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LooseHandler } from "#test/mock-types";

const listeners = new Map<string, LooseHandler<unknown>>();
const invokeMock = vi.fn();

vi.mock(import("#lib/tauri"), () => ({
  listen: vi.fn(async (event: string, handler: LooseHandler<unknown>) => {
    listeners.set(event, handler);
    return () => listeners.delete(event);
  }),
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import {
  connectEventBus,
  type DomainEvent,
  onAttached,
  onEvent,
  resetEventBus,
  waitFor,
} from "#lib/event-bus";
import { getLastSeq } from "#lib/event-cursor";

function push(e: unknown): void {
  listeners.get("swarm://events")?.(e);
}

function marker(m: unknown): void {
  listeners.get("swarm://replay")?.(m);
}

const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** A `worker_spawned` envelope whose payload matches the Rust `WorkerSpawnedPayload`. */
const ev = (seq: number): DomainEvent => ({
  seq,
  ts: seq * 1000,
  type: "worker_spawned",
  payload: { workerId: uuid(seq), name: `Worker ${seq}`, pid: null, isolation: "none" },
});

const page = (from: number, to: number): DomainEvent[] =>
  Array.from({ length: to - from + 1 }, (_, i) => ev(from + i));

describe("event-bus", () => {
  beforeEach(() => {
    listeners.clear();
    invokeMock.mockReset();
    resetEventBus();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("onAttached", () => {
    it("runs once the live stream is connected, never before, and at once for a late subscriber", async () => {
      const early = vi.fn(() => expect(listeners.has("swarm://events")).toBe(true));
      onAttached(early);
      expect(early).not.toHaveBeenCalled();

      const off = await connectEventBus();
      expect(early).toHaveBeenCalledTimes(1);
      const late = vi.fn();
      onAttached(late);
      expect(late).toHaveBeenCalledTimes(1);

      off();
      const detached = vi.fn();
      onAttached(detached);
      expect(detached).not.toHaveBeenCalled();
    });

    it("runs again after every daemon replay, with the replay already delivered", async () => {
      await connectEventBus();
      const seqs: number[] = [];
      const off = onAttached(() => seqs.push(getLastSeq()));

      marker({ phase: "start" });
      push(ev(7));
      expect(seqs).toStrictEqual([0]);
      marker({ phase: "end", seq: 7 });
      expect(seqs).toStrictEqual([0, 7]);

      off();
      marker({ phase: "start" });
      marker({ phase: "end", seq: 7 });
      expect(seqs).toStrictEqual([0, 7]);
    });

    it("outlives one of two overlapping connections, as a remount makes", async () => {
      const first = await connectEventBus();
      await connectEventBus();
      first();
      const handler = vi.fn();
      onAttached(handler);
      expect(handler).toHaveBeenCalledTimes(1);
    });
  });

  describe("dispatch", () => {
    it("dispatches events to type subscribers in order", async () => {
      await connectEventBus();
      const seen: number[] = [];
      onEvent("worker_spawned", (e) => seen.push(e.seq));
      push(ev(1));
      push(ev(2));
      expect(seen).toStrictEqual([1, 2]);
    });

    it("hands typed subscribers the parsed payload", async () => {
      await connectEventBus();
      const names: string[] = [];
      onEvent("worker_spawned", (e) => names.push(e.payload.name));
      push(ev(1));
      expect(names).toStrictEqual(["Worker 1"]);
    });

    it("keeps payload fields the schema does not declare", async () => {
      await connectEventBus();
      let payload: Record<string, unknown> | undefined;
      onEvent("worker_killed", (e) => {
        payload = e.payload;
      });
      push({
        seq: 1,
        ts: 1,
        type: "worker_killed",
        payload: { workerId: uuid(1), reason: "exit" },
      });
      expect(payload).toStrictEqual({ workerId: uuid(1), reason: "exit" });
    });

    it("drops an invalid payload for typed subscribers but still gives wildcard subscribers the envelope", async () => {
      await connectEventBus();
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const typed = vi.fn();
      const all: DomainEvent[] = [];
      onEvent("worker_state", typed);
      onEvent("*", (e) => all.push(e));

      const bad = {
        seq: 1,
        ts: 1,
        type: "worker_state",
        payload: { workerId: uuid(1), state: "zombie" },
      };
      push(bad);

      expect(typed).not.toHaveBeenCalled();
      expect(all).toStrictEqual([bad]);
      expect(error).toHaveBeenCalledWith(
        "event-bus: invalid worker_state payload at seq 1",
        expect.any(Array),
      );
      expect(getLastSeq()).toBe(1);
    });

    it("drops an invalid envelope without dispatching it", async () => {
      await connectEventBus();
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const all = vi.fn();
      onEvent("*", all);

      push({ seq: "x", type: "worker_spawned" });

      expect(all).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith("event-bus: invalid envelope", expect.any(Array));
      expect(getLastSeq()).toBe(0);
    });

    it.each([
      ["a fractional seq", { ...ev(1), seq: 1.5 }],
      ["a negative seq", { ...ev(1), seq: -1 }],
      ["an unsafe-integer seq", { ...ev(1), seq: 2 ** 53 }],
      ["a fractional ts", { ...ev(1), ts: 1000.5 }],
      ["a negative causeSeq", { ...ev(1), causeSeq: -1 }],
    ])("drops an envelope with %s", async (_, e) => {
      await connectEventBus();
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const all = vi.fn();
      onEvent("*", all);

      push(e);

      expect(all).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith("event-bus: invalid envelope", expect.any(Array));
      expect(getLastSeq()).toBe(0);
    });

    it("delivers every event to wildcard subscribers and tracks the last seq", async () => {
      await connectEventBus();
      const seen: string[] = [];
      onEvent("*", (e) => seen.push(`${e.seq}:${e.type}`));
      push(ev(1));
      push({ seq: 2, ts: 2, type: "future_event_type", payload: 42 });
      expect(seen).toStrictEqual(["1:worker_spawned", "2:future_event_type"]);
      expect(getLastSeq()).toBe(2);
    });

    it("unsubscribe stops delivery", async () => {
      await connectEventBus();
      const seen: number[] = [];
      const off = onEvent("worker_spawned", (e) => seen.push(e.seq));
      push(ev(1));
      off();
      push(ev(2));
      expect(seen).toStrictEqual([1]);
    });

    it("a throwing handler does not break fan-out to other subscribers or waitFor", async () => {
      await connectEventBus();
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const seen: number[] = [];
      onEvent("worker_spawned", () => {
        throw new Error("boom");
      });
      onEvent("worker_spawned", (e) => seen.push(e.seq));
      const settled = waitFor((e) => e.type === "worker_spawned");

      push(ev(1));

      expect(seen).toStrictEqual([1]);
      await expect(settled).resolves.toMatchObject({ seq: 1 });
      expect(error).toHaveBeenCalledWith("event-bus: handler threw", expect.any(Error));
    });

    it("delivers a stamped envelope's originWorker/causeSeq unstripped", async () => {
      await connectEventBus();
      let received: DomainEvent | undefined;
      onEvent("worker_input", (e) => {
        received = e;
      });

      push({
        seq: 1,
        ts: 1000,
        type: "worker_input",
        payload: { workerId: uuid(1), bytes: 3, source: "tool" },
        originWorker: "w-origin",
        causeSeq: 41,
      });

      expect(received?.originWorker).toBe("w-origin");
      expect(received?.causeSeq).toBe(41);
    });

    it("leaves an unstamped envelope's originWorker/causeSeq undefined", async () => {
      await connectEventBus();
      let received: DomainEvent | undefined;
      onEvent("worker_spawned", (e) => {
        received = e;
      });

      push(ev(1));

      expect(received).not.toHaveProperty("originWorker");
      expect(received).not.toHaveProperty("causeSeq");
    });
  });

  describe("waitFor", () => {
    it("resolves on a matching receipt", async () => {
      await connectEventBus();
      const settled = waitFor((e) => e.type === "ship_settled");
      push({
        seq: 1,
        ts: 1,
        type: "ship_settled",
        payload: { shipId: uuid(101), workerId: uuid(1), status: "ok" },
      });
      await expect(settled).resolves.toMatchObject({ type: "ship_settled" });
    });

    it("by type, resolves with the parsed payload of the first match", async () => {
      await connectEventBus();
      const settled = waitFor("ship_settled", (e) => e.payload.shipId === uuid(102));
      push({
        seq: 1,
        ts: 1,
        type: "ship_settled",
        payload: { shipId: uuid(101), workerId: uuid(1), status: "ok" },
      });
      push({
        seq: 2,
        ts: 2,
        type: "ship_settled",
        payload: { shipId: uuid(102), workerId: uuid(1), status: "error" },
      });
      await expect(settled).resolves.toMatchObject({ seq: 2, payload: { status: "error" } });
    });

    it("rejects on timeout", async () => {
      vi.useFakeTimers();
      await connectEventBus();
      const settled = waitFor((e) => e.type === "never", 100);
      const assertion = expect(settled).rejects.toThrow("waitFor timeout after 100ms");
      await vi.advanceTimersByTimeAsync(150);
      await assertion;
    });
  });

  describe("backfill", () => {
    it("backfills a seq gap via events_since and preserves order", async () => {
      invokeMock.mockResolvedValueOnce([ev(2), ev(3)]);
      await connectEventBus();
      const seen: number[] = [];
      onEvent("worker_spawned", (e) => seen.push(e.seq));

      push(ev(1));
      push(ev(4)); // gap: 2 and 3 missing
      await vi.waitFor(() => expect(seen).toStrictEqual([1, 2, 3, 4]));
      expect(invokeMock).toHaveBeenCalledExactlyOnceWith("events_since", { afterSeq: 1 });
    });

    it("does not double-dispatch backfilled events already seen live", async () => {
      invokeMock.mockResolvedValueOnce([ev(2), ev(3), ev(4)]);
      await connectEventBus();
      const seen: number[] = [];
      onEvent("worker_spawned", (e) => seen.push(e.seq));

      push(ev(1));
      push(ev(4)); // triggers a backfill that also contains 4
      await vi.waitFor(() => expect(seen).toStrictEqual([1, 2, 3, 4]));
    });

    it("pages through a full events_since page from the last row's seq", async () => {
      invokeMock.mockResolvedValueOnce(page(2, 5001));
      invokeMock.mockResolvedValueOnce(page(5002, 5003));
      await connectEventBus();
      const seen: number[] = [];
      onEvent("worker_spawned", (e) => seen.push(e.seq));

      push(ev(1));
      push(ev(5004));
      await vi.waitFor(() => expect(seen).toHaveLength(5004));
      expect(seen).toStrictEqual(Array.from({ length: 5004 }, (_, i) => i + 1));
      expect(invokeMock).toHaveBeenNthCalledWith(1, "events_since", { afterSeq: 1 });
      expect(invokeMock).toHaveBeenNthCalledWith(2, "events_since", { afterSeq: 5001 });
    });

    it("skips an invalid backfill row and dispatches the rest", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      invokeMock.mockResolvedValueOnce([ev(2), { seq: "3" }, ev(4)]);
      await connectEventBus();
      const seen: number[] = [];
      onEvent("worker_spawned", (e) => seen.push(e.seq));

      push(ev(1));
      push(ev(5));
      await vi.waitFor(() => expect(seen).toStrictEqual([1, 2, 4, 5]));
      expect(error).toHaveBeenCalledWith(
        "event-bus: skipped an invalid backfill row",
        expect.any(Array),
      );
    });

    it("skips a gap that holds only invalid rows after one backfill", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "debug").mockImplementation(() => {});
      invokeMock.mockResolvedValueOnce([{ seq: 3, ts: -1, type: "worker_killed", payload: {} }]);
      // A second pass would read an empty page, so a repeat fails the call count instead of hanging.
      invokeMock.mockResolvedValue([]);
      await connectEventBus();
      const seen: number[] = [];
      onEvent("worker_spawned", (e) => seen.push(e.seq));

      push(ev(1));
      push(ev(2));
      push(ev(4)); // gap: the only persisted row in it is invalid
      await vi.waitFor(() => expect(seen).toStrictEqual([1, 2, 4]));
      expect(invokeMock).toHaveBeenCalledExactlyOnceWith("events_since", { afterSeq: 2 });

      push(ev(5));
      expect(seen).toStrictEqual([1, 2, 4, 5]);
      expect(invokeMock).toHaveBeenCalledOnce();
    });

    it("retries a failed backfill after a backoff, with the original afterSeq, and delivers in order", async () => {
      vi.useFakeTimers();
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      invokeMock.mockRejectedValueOnce(new Error("network down"));
      invokeMock.mockResolvedValueOnce([ev(2), ev(3)]);
      await connectEventBus();
      const seen: number[] = [];
      onEvent("worker_spawned", (e) => seen.push(e.seq));

      push(ev(1));
      push(ev(4)); // gap: backfill(afterSeq 1) rejects
      await vi.advanceTimersByTimeAsync(0);
      expect(invokeMock).toHaveBeenCalledOnce();
      expect(error).toHaveBeenCalledWith("event-bus: backfill failed:", expect.any(Error));

      push(ev(5)); // buffered while the retry waits: no second call yet
      await vi.advanceTimersByTimeAsync(249);
      expect(invokeMock).toHaveBeenCalledOnce();
      expect(seen).toStrictEqual([1]);

      await vi.advanceTimersByTimeAsync(1);
      expect(invokeMock).toHaveBeenNthCalledWith(2, "events_since", { afterSeq: 1 });
      expect(seen).toStrictEqual([1, 2, 3, 4, 5]);

      push(ev(6)); // the bus works normally afterwards
      expect(seen).toStrictEqual([1, 2, 3, 4, 5, 6]);
      expect(invokeMock).toHaveBeenCalledTimes(2);
    });

    it("backs off exponentially and gives up on the gap after six failures, delivering what it buffered", async () => {
      vi.useFakeTimers();
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "debug").mockImplementation(() => {});
      invokeMock.mockRejectedValue(new Error("Not Connected To The SWARM Daemon."));
      await connectEventBus();
      const seen: number[] = [];
      onEvent("worker_spawned", (e) => seen.push(e.seq));

      push(ev(1));
      push(ev(4));
      const callTimes: number[] = [];
      for (let t = 0; t <= 20_000; t += 50) {
        if (invokeMock.mock.calls.length > callTimes.length) callTimes.push(t);
        await vi.advanceTimersByTimeAsync(50);
      }

      expect(callTimes).toStrictEqual([0, 250, 750, 1750, 3750, 7750]);
      expect(seen).toStrictEqual([1, 4]);
      expect(error).toHaveBeenCalledWith(
        "event-bus: backfill after seq 1 failed 6 times; giving up on the missing events",
      );

      push(ev(5));
      expect(seen).toStrictEqual([1, 4, 5]);
      expect(invokeMock).toHaveBeenCalledTimes(6);
    });

    it("a gap detected among flushed pending events triggers a second backfill", async () => {
      invokeMock.mockResolvedValueOnce([ev(2)]); // first backfill: afterSeq 1
      invokeMock.mockResolvedValueOnce([ev(4), ev(5)]); // second: afterSeq 3, from a gap within the flush
      await connectEventBus();
      const seen: number[] = [];
      onEvent("worker_spawned", (e) => seen.push(e.seq));

      push(ev(1));
      push(ev(3)); // gap: triggers backfill(afterSeq 1)
      push(ev(6)); // arrives mid-backfill; buffered without a gap check yet

      await vi.waitFor(() => expect(seen).toStrictEqual([1, 2, 3, 4, 5, 6]));
      expect(invokeMock).toHaveBeenCalledTimes(2);
      expect(invokeMock).toHaveBeenNthCalledWith(1, "events_since", { afterSeq: 1 });
      expect(invokeMock).toHaveBeenNthCalledWith(2, "events_since", { afterSeq: 3 });
    });

    it("an entirely ephemeral gap converges instead of re-triggering backfill forever", async () => {
      // Every events_since call comes back empty: seqs 2-4 were consumed
      // by events that are never persisted (e.g. terminal-source input).
      const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
      invokeMock.mockResolvedValue([]);
      await connectEventBus();
      const seen: number[] = [];
      onEvent("worker_spawned", (e) => seen.push(e.seq));

      push(ev(1));
      push(ev(5));

      await vi.waitFor(() => expect(seen).toStrictEqual([1, 5]));
      expect(invokeMock).toHaveBeenCalledOnce();
      expect(debug).toHaveBeenCalledWith(
        "event-bus: gap after seq 1 is entirely ephemeral; skipping ahead to seq 5",
      );

      push(ev(6));
      expect(seen).toStrictEqual([1, 5, 6]);
      expect(invokeMock).toHaveBeenCalledOnce();
    });

    it("a gap with a persisted head and an ephemeral tail backfills the persisted part, then converges", async () => {
      vi.spyOn(console, "debug").mockImplementation(() => {});
      invokeMock.mockResolvedValueOnce([ev(2), ev(3)]); // real rows, but they do not reach seq 10
      invokeMock.mockResolvedValueOnce([]); // seqs 4-9 are entirely ephemeral
      await connectEventBus();
      const seen: number[] = [];
      onEvent("worker_spawned", (e) => seen.push(e.seq));

      push(ev(1));
      push(ev(10));

      await vi.waitFor(() => expect(seen).toStrictEqual([1, 2, 3, 10]));
      expect(invokeMock).toHaveBeenCalledTimes(2);
      expect(invokeMock).toHaveBeenNthCalledWith(1, "events_since", { afterSeq: 1 });
      expect(invokeMock).toHaveBeenNthCalledWith(2, "events_since", { afterSeq: 3 });
    });

    it("dispatches the ephemeral events buffered below a backfilled row before that row", async () => {
      const { promise: rows, resolve: answer } = Promise.withResolvers<DomainEvent[]>();
      invokeMock.mockReturnValueOnce(rows);
      await connectEventBus();
      const seen: number[] = [];
      onEvent("*", (e) => seen.push(e.seq));
      push(ev(100));

      // 103 opens the gap; 104 (say terminal output) and 105 arrive live during the backfill.
      push(ev(103));
      push(ev(104));
      push(ev(105));
      answer([ev(105)]); // 101-104 were never persisted but for 105

      await vi.waitFor(() => expect(seen).toStrictEqual([100, 103, 104, 105]));
      expect(invokeMock).toHaveBeenCalledExactlyOnceWith("events_since", { afterSeq: 100 });
    });

    it("leaves backfilled rows newer than the newest live event to the live lane", async () => {
      const { promise: rows, resolve: answer } = Promise.withResolvers<DomainEvent[]>();
      invokeMock.mockReturnValueOnce(rows);
      await connectEventBus();
      const seen: number[] = [];
      onEvent("*", (e) => seen.push(e.seq));
      push(ev(100));

      // 103 opens the gap and 104 (say terminal output) arrives during the
      // backfill; 105 to 107 are still queued on the event lane behind the
      // page, which the daemon sends first.
      push(ev(103));
      push(ev(104));
      answer([ev(105), ev(110)]);
      await vi.waitFor(() => expect(seen).toStrictEqual([100, 103, 104]));

      push(ev(105));
      push(ev(106));
      push(ev(107));
      expect(seen).toStrictEqual([100, 103, 104, 105, 106, 107]);
      expect(invokeMock).toHaveBeenCalledExactlyOnceWith("events_since", { afterSeq: 100 });
    });
  });

  describe("daemon replay", () => {
    /** One reconnect's `ready` → replay → `replayEnd`, as `wsTransport` reports it. */
    const replay = (events: readonly DomainEvent[], endSeq: number): void => {
      marker({ phase: "start" });
      for (const e of events) push(e);
      marker({ phase: "end", seq: endSeq });
    };

    it("delivers a warm reconnect's gappy replay once, in seq order, with no events_since", async () => {
      await connectEventBus();
      const seen: number[] = [];
      onEvent("worker_spawned", (e) => seen.push(e.seq));
      push(ev(1));
      push(ev(2));

      // Seqs 3-6, 8 and 10-11 went to ephemeral events during the outage.
      replay([ev(7), ev(9), ev(12)], 12);
      push(ev(12)); // the live lane never repeats a replayed row, but dedup holds if it did
      push(ev(13));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(seen).toStrictEqual([1, 2, 7, 9, 12, 13]);
      expect(invokeMock).not.toHaveBeenCalled();
      expect(getLastSeq()).toBe(13);
    });

    it("takes the replay end's seq as the cursor when the replay sent nothing past it", async () => {
      await connectEventBus();
      push(ev(1));

      replay([], 1);
      expect(getLastSeq()).toBe(1);

      // A cold attach (`hello{lastSeq: null}`) ends at the daemon's head.
      resetEventBus();
      await connectEventBus();
      replay([], 40);
      expect(getLastSeq()).toBe(40);
    });

    it("a cold attach still backfills a gap on the live lane after it", async () => {
      invokeMock.mockResolvedValueOnce([ev(41), ev(42)]);
      await connectEventBus();
      const seen: number[] = [];
      onEvent("worker_spawned", (e) => seen.push(e.seq));

      replay([], 40);
      push(ev(43));

      await vi.waitFor(() => expect(seen).toStrictEqual([41, 42, 43]));
      expect(invokeMock).toHaveBeenCalledExactlyOnceWith("events_since", { afterSeq: 40 });
    });

    it("after a warm replay, a gap on the live lane still backfills from the replay's end", async () => {
      invokeMock.mockResolvedValueOnce([ev(14)]);
      await connectEventBus();
      const seen: number[] = [];
      onEvent("worker_spawned", (e) => seen.push(e.seq));
      push(ev(1));

      replay([ev(5), ev(12)], 12);
      push(ev(15));

      await vi.waitFor(() => expect(seen).toStrictEqual([1, 5, 12, 14, 15]));
      expect(invokeMock).toHaveBeenCalledExactlyOnceWith("events_since", { afterSeq: 12 });
    });

    it("folds events buffered behind a failed backfill into the replay, in order, and drops the retry", async () => {
      vi.useFakeTimers();
      vi.spyOn(console, "error").mockImplementation(() => {});
      invokeMock.mockRejectedValueOnce(new Error("WebSocket Connection Closed."));
      await connectEventBus();
      const seen: number[] = [];
      onEvent("worker_spawned", (e) => seen.push(e.seq));
      push(ev(1));
      push(ev(4)); // gap: the backfill dies with the socket
      push(ev(6)); // buffered behind it
      await vi.advanceTimersByTimeAsync(0);
      expect(invokeMock).toHaveBeenCalledOnce();

      // The reconnect's hello carried lastSeq 1: the daemon replays 3 and 6
      // (4 was ephemeral and is not in the log), then 9.
      replay([ev(3), ev(6), ev(9)], 9);
      push(ev(10));
      await vi.advanceTimersByTimeAsync(60_000);

      expect(seen).toStrictEqual([1, 3, 4, 6, 9, 10]);
      expect(invokeMock).toHaveBeenCalledOnce();
    });

    it("a replay cut short by another reconnect resumes with the next one", async () => {
      await connectEventBus();
      const seen: number[] = [];
      onEvent("worker_spawned", (e) => seen.push(e.seq));
      push(ev(1));

      marker({ phase: "start" });
      push(ev(4)); // the socket dies before replayEnd
      replay([ev(6), ev(8)], 8);
      push(ev(9));

      expect(seen).toStrictEqual([1, 4, 6, 8, 9]);
      expect(invokeMock).not.toHaveBeenCalled();
    });

    it("ignores a malformed replay marker", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      await connectEventBus();
      push(ev(1));

      marker({ phase: "end", seq: "9" });

      expect(getLastSeq()).toBe(1);
      expect(error).toHaveBeenCalledWith("event-bus: invalid replay marker", expect.any(Array));
    });

    it("stops listening to both channels when disconnected", async () => {
      const disconnect = await connectEventBus();

      disconnect();

      expect(listeners.size).toBe(0);
    });
  });
});
