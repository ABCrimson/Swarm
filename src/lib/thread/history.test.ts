import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainEvent } from "#lib/event-bus";
import { foldLog, LogFold, type Recording } from "#lib/recorder/recording";
import {
  type HistorySource,
  type HistoryState,
  ThreadHistory,
  workerEvents,
} from "#lib/thread/history";
import { computed } from "#test/quick";

const invoke = vi.hoisted(() => vi.fn());
vi.mock(import("#lib/tauri"), async (original) => ({ ...(await original()), invoke }));

const ME = "963cca9c-9f1a-42e5-9b7e-6742c0c103ed";
const OTHER = "67680114-2e46-460b-ab6c-46e0bc102c25";
const block = (seq: number, workerId = ME): DomainEvent => ({
  seq,
  ts: seq,
  type: "agent_block",
  payload: {
    workerId,
    turnId: `t${seq}`,
    blockIndex: 0,
    kind: "text",
    content: { type: "text", text: `Said At ${seq}` },
  },
});

/** A server whose log is `log`, `size` events of one thread to a page. */
function server(log: DomainEvent[], size = 2) {
  const listeners = new Set<(event: DomainEvent) => void>();
  const read = vi.fn<HistorySource["read"]>(
    async (thread, beforeSeq = Number.POSITIVE_INFINITY, afterSeq = -1) => {
      const asOfSeq = log.at(-1)?.seq ?? 0;
      const mine = log.filter(
        (event) =>
          event.seq < beforeSeq &&
          event.seq > afterSeq &&
          Reflect.get(Object(event.payload), "workerId") === thread,
      );
      const events = mine.slice(-size);
      return { events, nextBefore: mine.length > size ? (events[0]?.seq ?? null) : null, asOfSeq };
    },
  );
  const source: HistorySource = {
    read,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    head: () => log.at(-1)?.seq ?? 0,
    reachOf: () => null,
  };
  const tell = (event: DomainEvent) => {
    for (const listener of listeners) listener(event);
  };
  return { source, read, tell, listeners };
}
const said = ({ recording }: HistoryState) =>
  recording?.lanes.get(ME)?.turns.flatMap((turn) => turn.said.map(({ seq }) => seq)) ?? [];

/** What the swarm-wide feed shows of `log` from the seq `first` on. */
const sharedFrom = (log: readonly DomainEvent[], first: number, earlier = true): Recording => ({
  ...foldLog(log.filter(({ seq }) => seq >= first)),
  earlier,
});

describe("ThreadHistory", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const settle = () => vi.advanceTimersByTimeAsync(1000);

  it("reads the newest page first and earlier ones when asked, without a gap or a repeat", async () => {
    const { source } = server([1, 2, 3, 4, 5].map((seq) => block(seq)));
    const history = new ThreadHistory(ME, source);
    history.subscribe(() => {});
    await settle();
    expect(said(history.getState())).toEqual([4, 5]);
    expect(history.getState()).toMatchObject({ earlier: true, from: 4 });
    expect(history.getState().recording?.earlier).toBe(true);

    history.loadEarlier();
    expect(history.getState().loadingEarlier).toBe(true);
    await settle();
    expect(said(history.getState())).toEqual([2, 3, 4, 5]);
    history.loadEarlier();
    await settle();
    expect(said(history.getState())).toEqual([1, 2, 3, 4, 5]);
    expect(history.getState()).toMatchObject({ earlier: false, from: null, loadingEarlier: false });
  });

  it("reads on below the shared log by itself and shows nothing of the way", async () => {
    const all = [1, 2, 3, 4, 5, 6, 7, 8].map((seq) => block(seq));
    const { source, read } = server(all);
    const history = new ThreadHistory(ME, source);
    let shared = sharedFrom(all, 4);
    const seen = new Set<string>();
    history.over(shared);
    history.subscribe(() => seen.add(`${said(history.over(shared))}`));
    await settle();
    expect(seen).toEqual(new Set(["4,5,6,7,8", "2,3,4,5,6,7,8"]));
    expect(history.getState()).toMatchObject({ from: 2, earlier: true, loadingEarlier: false });
    history.reach(4, true);
    await settle();
    expect(read).toHaveBeenCalledTimes(2);
    // The shared log caught up, and is no better than what is here until something is below it.
    shared = sharedFrom(all, 2);
    expect(history.over(shared).recording).toBe(shared);
    history.reach(2, true);
    expect(history.getState().loadingEarlier).toBe(true);
    await settle();
    expect(said(history.over(shared))).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(history.getState()).toMatchObject({ from: null, earlier: false });
  });

  it("keeps what it read on the way down when a page fails, and goes on only when asked", async () => {
    const { source, read, tell } = server([1, 2, 3, 4, 7, 8].map((seq) => block(seq)));
    const answer = read.getMockImplementation();
    read.mockImplementation(async (thread, before, after) => {
      if (before === 7) return { events: [], nextBefore: 5, asOfSeq: 8 };
      if (before === 5) throw "Event Log: disk I/O error";
      return (await answer?.(thread, before, after)) ?? null;
    });
    const history = new ThreadHistory(ME, source);
    history.subscribe(() => {});
    await settle();
    history.loadEarlier();
    await settle();
    expect(history.getState()).toMatchObject({
      from: 5,
      earlierError: "Event Log: disk I/O error",
    });
    tell(block(9));
    await settle();
    expect(said(history.getState())).toEqual([7, 8, 9]);
    expect(read).toHaveBeenCalledTimes(3);
    read.mockImplementation(answer ?? (async () => null));
    history.loadEarlier();
    await settle();
    expect(history.getState()).toMatchObject({ from: 3, earlierError: null });
    history.loadEarlier();
    await settle();
    expect(history.getState()).toMatchObject({ from: null, earlierError: null });
    expect(said(history.getState())).toEqual([1, 2, 3, 4, 7, 8, 9]);
  });

  it("folds an event that both the page and the wire bring once, and none of another thread", async () => {
    const log = [block(1), block(2)];
    const { source, read, tell } = server(log);
    const page = Promise.withResolvers<void>();
    const answer = read.getMockImplementation();
    read.mockImplementationOnce(async (...args) => {
      await page.promise;
      return (await answer?.(...args)) ?? null;
    });
    const history = new ThreadHistory(ME, source);
    history.subscribe(() => {});
    log.push(block(3), block(4, OTHER));
    tell(block(3));
    tell(block(4, OTHER));
    page.resolve();
    tell(block(5));
    await settle();
    expect(said(history.getState())).toEqual([2, 3, 5]);
    expect(history.getState().recording?.lanes.has(OTHER)).toBe(false);
  });

  it("reads what a jump in the live events may hide", async () => {
    const log = [block(1), block(2)];
    const { source, tell } = server(log);
    const history = new ThreadHistory(ME, source);
    history.subscribe(() => {});
    await settle();
    log.push(block(3), block(4), block(5), block(6));
    tell(block(6));
    await settle();
    expect(said(history.getState())).toEqual([1, 2, 3, 4, 5, 6]);
  });

  /** A thread that was quiet for long: a call looks through 60,000 seqs before its time is up. */
  function quiet() {
    const log = [block(100)];
    const { source, tell } = server(log);
    const world = { log, head: 200_000 };
    const read = vi.fn<HistorySource["read"]>(async (_, before = world.head + 1, after = 0) => {
      const from = Math.max(after + 1, before - 60_000);
      const events = log.filter(({ seq }) => seq >= from && seq < before);
      return { events, nextBefore: from > after + 1 ? from : null, asOfSeq: world.head };
    });
    /** The log grows by an event of the thread, which the wire drops, and one of another thread. */
    const jump = () => {
      log.push(block(world.head + 3));
      world.head += 5;
      tell(block(world.head, OTHER));
    };
    const history = new ThreadHistory(ME, { ...source, read, head: () => world.head });
    return { world, read, jump, history };
  }

  it("reads after a jump only what came since, however long the thread was quiet", async () => {
    const { read, jump, history } = quiet();
    history.subscribe(() => {});
    await settle();
    expect(said(history.getState())).toEqual([100]);
    read.mockClear();
    jump();
    await settle();
    expect(read.mock.calls).toEqual([[ME, undefined, 200_000]]);
    expect(said(history.getState())).toEqual([100, 200_003]);
    jump();
    await settle();
    expect(read).toHaveBeenLastCalledWith(ME, undefined, 200_005);
    expect(said(history.getState())).toEqual([100, 200_003, 200_008]);
  });

  it.each([1, 2, 3])(
    "loses nothing to a jump while the first page is looked for, at call %i",
    async (at) => {
      const { read, jump, history } = quiet();
      const answer = read.getMockImplementation();
      let calls = 0;
      read.mockImplementation(async (...args) => {
        const page = (await answer?.(...args)) ?? null;
        calls += 1;
        // The page is on its way when the log grows.
        if (calls === at) jump();
        return page;
      });
      history.subscribe(() => {});
      await settle();
      expect(calls).toBeGreaterThanOrEqual(4);
      expect(said(history.getState())).toEqual([100, 200_003]);
      expect(history.getState().recording?.tears).toEqual([]);
    },
  );

  it.each([1, 2, 3])(
    "loses nothing to a jump during the read after a seq, at call %i",
    async (at) => {
      const { world, read, jump, history } = quiet();
      history.subscribe(() => {});
      await settle();
      const answer = read.getMockImplementation();
      let calls = 0;
      read.mockImplementation(async (...args) => {
        const page = (await answer?.(...args)) ?? null;
        calls += 1;
        if (calls === at) jump();
        return page;
      });
      // So much was dropped that one call does not reach through it.
      world.log.push(block(200_001));
      world.head = 350_000;
      jump();
      await settle();
      expect(calls).toBeGreaterThanOrEqual(3);
      expect(said(history.getState())).toEqual([100, 200_001, 350_003, 350_008]);
      expect(history.getState().recording?.tears).toEqual([]);
    },
  );

  it("does not fold what the log never holds", async () => {
    const { source, tell } = server([block(1)]);
    const history = new ThreadHistory(ME, source);
    history.subscribe(() => {});
    await settle();
    tell({ ...block(2), type: "agent_turn_delta" });
    tell(block(3));
    await settle();
    expect([...(history.getState().recording?.log ?? [])].map(({ seq }) => seq)).toEqual([1, 3]);
  });

  it("marks no place that a later read made whole", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const log = [block(1), block(2)];
    const { source, read, tell } = server(log);
    const history = new ThreadHistory(ME, source);
    history.subscribe(() => {});
    await settle();
    log.push(block(3), block(4, OTHER));
    read.mockRejectedValueOnce("Event Log: disk I/O error");
    tell(block(4, OTHER));
    await settle();
    expect(history.getState().recording?.tears).toHaveLength(1);
    log.push(block(5), block(6, OTHER));
    tell(block(6, OTHER));
    await settle();
    expect(said(history.getState())).toEqual([1, 2, 3, 5]);
    expect(history.getState().recording?.tears).toEqual([]);
  });

  it("marks the one place where a read failed, and no event that came in order after it", async () => {
    const complain = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = [1, 2, 3, 4].map((seq) => block(seq));
    const { source, read, tell } = server(log, 4);
    const history = new ThreadHistory(ME, source);
    history.subscribe(() => {});
    await settle();
    read.mockRejectedValueOnce("Event Log: disk I/O error");
    // 5 never arrives, and what it was cannot be read.
    for (const seq of [6, 7, 8]) {
      tell(block(seq));
      await settle();
      expect(history.getState().recording?.tears.map(({ fromSeq }) => fromSeq)).toEqual([4]);
    }
    expect(said(history.getState())).toEqual([1, 2, 3, 4, 6, 7, 8]);
    expect(complain).toHaveBeenCalledOnce();
  });

  it("asks again for a place that could not be read when earlier turns are asked for", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const log = [block(1), block(2)];
    const { source, read, tell } = server(log, 1);
    const history = new ThreadHistory(ME, source);
    history.subscribe(() => {});
    await settle();
    log.push(block(3, OTHER), block(4));
    read.mockRejectedValueOnce("Event Log: disk I/O error");
    tell(block(4));
    await settle();
    expect(history.getState().recording?.tears).toMatchObject([{ fromSeq: 2, toSeq: 4 }]);
    history.loadEarlier();
    await settle();
    expect(said(history.getState())).toEqual([1, 2, 4]);
    expect(history.getState().recording?.tears).toEqual([]);
  });

  it("takes in what was heard after thousands of jumps at once when the read of them fails", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const log = [block(1)];
    const { source, read, tell } = server(log, 1e5);
    const history = new ThreadHistory(ME, source);
    history.subscribe(() => {});
    await settle();
    read.mockRejectedValueOnce("Event Log: disk I/O error");
    for (let seq = 3; seq <= 10_001; seq += 2) {
      log.push(block(seq - 1, OTHER), block(seq));
      tell(block(seq));
    }
    const start = computed();
    await settle();
    // One by one they would take a hundred times as long as this takes.
    expect(computed() - start).toBeLessThan(1000);
    expect(said(history.getState())).toHaveLength(5001);
    expect(history.getState().recording?.tears).toHaveLength(5000);
    history.retry();
    await settle();
    expect(history.getState().recording?.tears).toEqual([]);
  });

  it("tells a place that is only being read from one that could not be", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const log = [1, 2, 3].map((seq) => block(seq));
    const { source, read, tell } = server(log, 9);
    const answer = read.getMockImplementation();
    const history = new ThreadHistory(ME, source);
    const leave = history.subscribe(() => {});
    await settle();
    leave();
    /** The next read waits until it is let go, and then fails or not. */
    const held = () => {
      const { promise, resolve } = Promise.withResolvers<boolean>();
      read.mockImplementationOnce(async (...args) => {
        if (await promise) throw "Event Log: disk I/O error";
        return (await answer?.(...args)) ?? null;
      });
      return async (fails: boolean) => {
        resolve(fails);
        await settle();
      };
    };
    let shared = sharedFrom(log, 1);
    const place = () => {
      const { recording, closing } = history.over(shared);
      return (recording?.tears.length ?? 0) === 0 ? "whole" : closing ? "being read" : "lost";
    };
    const grow = (...seqs: number[]) => {
      log.push(...seqs.map((seq) => block(seq)));
      shared = sharedFrom(log, seqs.at(-1) ?? 0);
    };

    // The shared log was read anew, and begins after what is here.
    grow(4, 5, 6);
    expect(place()).toBe("being read");
    let go = held();
    history.subscribe(() => {});
    await settle();
    expect(place()).toBe("being read");
    await go(true);
    expect(place()).toBe("lost");

    // It stays lost while a jump has it read again, until that brings it.
    go = held();
    grow(7, 8);
    tell(block(8));
    await settle();
    expect(place()).toBe("lost");
    await go(false);
    expect(place()).toBe("whole");

    // A later place has nothing to do with it.
    go = held();
    grow(9, 10);
    tell(block(10));
    expect(place()).toBe("being read");
    await settle();
    expect(place()).toBe("being read");
    await go(true);
    expect(place()).toBe("lost");
    go = held();
    history.retry();
    expect(place()).toBe("being read");
    await go(false);
    expect(place()).toBe("whole");
  });

  it("calls no place lost that the shared log still reads, and takes it from there", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const log = [1, 2, 3].map((seq) => block(seq));
    const { source, read, tell } = server(log, 9);
    let reach = { to: 3, isBehind: false };
    const history = new ThreadHistory(ME, { ...source, reachOf: () => reach });
    let shared = sharedFrom(log, 2);
    history.over(shared);
    history.subscribe(() => {});
    await settle();
    const place = () => {
      const { recording, closing } = history.over(shared);
      return (recording?.tears.length ?? 0) === 0 ? "whole" : closing ? "being read" : "lost";
    };
    expect(place()).toBe("whole");

    // 4 is lost on the wire, and this reader cannot read it.
    read.mockRejectedValue("Event Log: disk I/O error");
    log.push(block(4), block(5));
    reach = { to: 3, isBehind: true };
    tell(block(5));
    await settle();
    expect(place()).toBe("being read");
    // The shared log has it.
    shared = sharedFrom(log, 2);
    reach = { to: 5, isBehind: false };
    expect(place()).toBe("whole");
    expect(said(history.over(shared))).toEqual([1, 2, 3, 4, 5]);

    // The next one neither of them can read.
    log.push(block(6, OTHER), block(7));
    reach = { to: 5, isBehind: true };
    tell(block(7));
    await settle();
    expect(place()).toBe("being read");
    reach = { to: 7, isBehind: false };
    const torn = new LogFold();
    torn.append(log.slice(1, 5));
    torn.append(log.slice(6), true);
    shared = torn.snapshot(0, { earlier: true });
    expect(place()).toBe("lost");
  });

  it("calls a place lost once the shared log has given it up, though that recorded nothing since", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const log = [1, 2, 3].map((seq) => block(seq));
    const { source, read, tell } = server(log, 9);
    let reach = { to: 3, isBehind: true };
    const history = new ThreadHistory(ME, { ...source, reachOf: () => reach });
    const shared = sharedFrom(log, 2);
    history.over(shared);
    history.subscribe(() => {});
    await settle();
    read.mockRejectedValue("Event Log: disk I/O error");
    tell(block(5));
    await settle();
    expect(history.over(shared)).toMatchObject({ closing: true });
    // It reads no more, and its recording is the same one.
    reach = { to: 3, isBehind: false };
    expect(history.over(shared)).toMatchObject({ closing: false });
  });

  it("knows from the shared log that a jump hid nothing, though that recorded nothing since", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const log = [1, 2, 3].map((seq) => block(seq));
    const { source, read, tell } = server(log, 9);
    let reach = { to: 3, isBehind: false };
    const history = new ThreadHistory(ME, { ...source, reachOf: () => reach });
    const shared = sharedFrom(log, 2);
    history.over(shared);
    history.subscribe(() => {});
    await settle();
    read.mockRejectedValue("Event Log: disk I/O error");
    // The heartbeats 4 to 8 were lost on the wire, and 9 came.
    tell({ ...block(9, OTHER), type: "system_metrics" });
    await settle();
    expect(history.over(shared).recording?.tears).toHaveLength(1);
    reach = { to: 9, isBehind: false };
    const { recording, closing } = history.over(shared);
    expect(recording?.tears ?? []).toEqual([]);
    expect(closing).toBe(true);
    // The heartbeat goes on, and so does the answer.
    const seen = history.over(shared);
    reach = { to: 12, isBehind: false };
    expect(history.over(shared)).toBe(seen);
  });

  it("shows what it heard at once when the shared log begins after it", async () => {
    const log = [block(1)];
    const { source, tell } = server(log);
    const history = new ThreadHistory(ME, source);
    history.subscribe(() => {});
    await settle();
    for (const seq of [2, 3, 4]) {
      log.push(block(seq));
      tell(block(seq));
    }
    const { recording } = history.over(sharedFrom(log, 4));
    expect([...(recording?.log ?? [])].map(({ seq }) => seq)).toEqual([1, 2, 3, 4]);
    expect(recording?.tears).toEqual([]);
  });

  it("reads what the shared log begins after, though no live event says that it is missing", async () => {
    const log = [block(1)];
    const { source, read } = server(log);
    const history = new ThreadHistory(ME, source);
    history.subscribe(() => {});
    await settle();
    log.push(block(2), block(3));
    const shared = sharedFrom(log, 3);
    expect(history.over(shared)).toMatchObject({ closing: true });
    history.reach(3, true);
    await settle();
    expect(said(history.over(shared))).toEqual([1, 2, 3]);
    expect(history.over(shared).recording?.tears).toEqual([]);
    expect(read).toHaveBeenCalledTimes(2);
    // Then nothing is missing, and nothing is read.
    history.reach(2, true);
    await settle();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("says that something is missing behind what the shared log has", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const log = [block(1), block(2)];
    const { source, read, tell } = server(log);
    const history = new ThreadHistory(ME, source);
    history.subscribe(() => {});
    await settle();
    const shared = sharedFrom(log, 1, false);
    expect(history.over(shared).recording).toBe(shared);
    read.mockRejectedValueOnce("Event Log: disk I/O error");
    // What 3 was nobody knows, and 4 is another thread's.
    tell(block(4, OTHER));
    await settle();
    expect(history.over(shared).recording?.tears).toMatchObject([{ fromSeq: 2 }]);
  });

  it("tells no longer of a place that turned out to hold nothing of the thread", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const log = [block(1), block(2)];
    const { source, read, tell } = server(log, 5);
    const history = new ThreadHistory(ME, source);
    history.subscribe(() => {});
    await settle();
    log.push(block(3, OTHER), block(4));
    read.mockRejectedValueOnce("Event Log: disk I/O error");
    tell(block(4));
    await settle();
    expect(history.getState().recording?.tears).toHaveLength(1);
    log.push(block(5, OTHER), block(6));
    tell(block(6));
    await settle();
    expect(said(history.getState())).toEqual([1, 2, 4, 6]);
    expect(history.getState().recording?.tears).toEqual([]);
  });

  it("calls what is missing before the first event earlier, and reads it when asked", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const log = [block(1, OTHER)];
    const { source, read, tell } = server(log);
    const history = new ThreadHistory(ME, source);
    history.subscribe(() => {});
    await settle();
    expect(history.getState()).toMatchObject({ from: null, earlier: false });
    log.push(block(2), block(3));
    read.mockRejectedValueOnce("Event Log: disk I/O error");
    tell(block(3));
    await settle();
    // No tear can stand there: the log could be whole.
    expect(said(history.getState())).toEqual([3]);
    expect(history.getState()).toMatchObject({ from: 3, earlier: true });
    history.loadEarlier();
    await settle();
    expect(said(history.getState())).toEqual([2, 3]);
    expect(history.getState()).toMatchObject({ from: null, earlier: false });
  });

  it.each([
    ["newer", 7000, 9010],
    ["older", 2, 9000],
  ])(
    "loses nothing %s that the shared log brings while a long thread is folded anew",
    async (_, first, last) => {
      const all = Array.from({ length: 9010 }, (_, i) => block(i + 1));
      const { source } = server(all.slice(0, 9000), 3000);
      const history = new ThreadHistory(ME, source);
      history.over(sharedFrom(all.slice(0, 9000), 7000));
      history.subscribe(() => {});
      await settle();
      expect(history.getState().from).toBe(6001);
      history.loadEarlier();
      // The page is here, and the first slice of the fold is done.
      await vi.advanceTimersByTimeAsync(0);
      expect(history.getState().loadingEarlier).toBe(true);
      history.over(sharedFrom(all.slice(0, last), first));
      await settle();
      const from = Math.min(first, 3001);
      expect(history.getState()).toMatchObject({ from, loadingEarlier: false });
      expect(said(history.getState())).toEqual(all.slice(from - 1, last).map(({ seq }) => seq));
    },
  );

  it("takes the whole of a result that a page brought cut", async () => {
    const result = (content: string, more = {}): DomainEvent => ({
      ...block(2),
      type: "agent_tool_result",
      payload: { workerId: ME, turnId: "t2", toolUseId: "u", isError: false, content, ...more },
    });
    const { source } = server([block(1), result("Beg", { truncated: true }), block(3)], 3);
    const history = new ThreadHistory(ME, source);
    history.subscribe(() => {});
    await settle();
    const back = (shared: Recording | null) =>
      Reflect.get(Object(history.over(shared).recording?.log.find(2)?.payload), "content");
    expect(back(null)).toBe("Beg");
    const shared = sharedFrom([block(1), result("Begin To End"), block(3)], 2);
    expect(history.over(shared).recording).not.toBe(shared);
    expect(back(shared)).toBe("Begin To End");
  });

  it("knows from the shared log that its turn fell silent", async () => {
    const log = [block(1), block(2)];
    const { source } = server(log);
    const history = new ThreadHistory(ME, source);
    history.subscribe(() => {});
    await settle();
    const silent = (now: number) =>
      history
        .over({ ...foldLog([block(2)], now), earlier: true })
        .recording?.moments.map(({ kind }) => kind);
    expect(silent(60_000)).not.toContain("silent");
    expect(silent(3_600_000)).toContain("silent");
  });

  it("asks again below a page that ran out of time before it found anything", async () => {
    const { source, read } = server([block(1)]);
    read.mockResolvedValueOnce({ events: [], nextBefore: 9000, asOfSeq: 20_000 });
    const history = new ThreadHistory(ME, source);
    history.subscribe(() => {});
    await settle();
    expect(read.mock.calls).toEqual([
      [ME, undefined],
      [ME, 9000],
    ]);
    expect(said(history.getState())).toEqual([1]);
  });

  it("keeps what it has when a page fails, says why, and can be asked again", async () => {
    const { source, read } = server([1, 2, 3].map((seq) => block(seq)));
    const history = new ThreadHistory(ME, source);
    history.subscribe(() => {});
    await settle();
    read.mockRejectedValueOnce("Too Many Reads Are Running. Try Again.");
    history.loadEarlier();
    await settle();
    expect(history.getState()).toMatchObject({
      status: "ready",
      earlier: true,
      loadingEarlier: false,
      earlierError: "Too Many Reads Are Running. Try Again.",
    });
    expect(said(history.getState())).toEqual([2, 3]);
    history.loadEarlier();
    await settle();
    expect(said(history.getState())).toEqual([1, 2, 3]);
    expect(history.getState().earlierError).toBeNull();
  });

  it.each(["retry", "loadEarlier"] as const)(
    "says why the first page did not come, and %s reads it again",
    async (again) => {
      const { source, read, listeners } = server([block(1)]);
      read.mockRejectedValueOnce("Too Many Reads Are Running. Try Again.");
      const history = new ThreadHistory(ME, source);
      const told = vi.fn(() => history.getState().status);
      history.subscribe(told);
      await settle();
      expect(history.getState()).toMatchObject({
        status: "failed",
        error: "Too Many Reads Are Running. Try Again.",
        recording: null,
      });
      expect(listeners.size).toBe(0);
      history[again]();
      expect(told).toHaveLastReturnedWith("loading");
      await settle();
      expect(history.getState()).toMatchObject({ status: "ready", error: null });
      expect(said(history.getState())).toEqual([1]);
    },
  );

  it("leaves the thread to the shared log when the server that comes back is an old one", async () => {
    const log = [block(1)];
    const { source, read, tell, listeners } = server(log);
    const history = new ThreadHistory(ME, source);
    history.subscribe(() => {});
    await settle();
    log.push(block(2), block(3));
    read.mockResolvedValueOnce(null);
    tell(block(3));
    await settle();
    expect(history.getState()).toMatchObject({ status: "unsupported", recording: null });
    expect(listeners.size).toBe(0);
  });

  it("says that an old server cannot tell, and listens to nothing more", async () => {
    const { source, read, listeners } = server([]);
    read.mockResolvedValueOnce(null);
    const history = new ThreadHistory(ME, source);
    history.subscribe(() => {});
    await settle();
    expect(history.getState().status).toBe("unsupported");
    expect(listeners.size).toBe(0);
  });

  it("goes on after a pause with the pages it had", async () => {
    const log = [1, 2, 3].map((seq) => block(seq));
    const { source } = server(log);
    const history = new ThreadHistory(ME, source);
    const leave = history.subscribe(() => {});
    await settle();
    history.loadEarlier();
    await settle();
    leave();
    log.push(block(4), block(5), block(6));
    history.subscribe(() => {});
    expect(said(history.getState())).toEqual([1, 2, 3]);
    await settle();
    expect(said(history.getState())).toEqual([1, 2, 3, 4, 5, 6]);
  });
});

describe("workerEvents", () => {
  it("asks for what came after a seq", async () => {
    invoke.mockResolvedValueOnce({ events: [], nextBefore: null, asOfSeq: 9 });
    await workerEvents(ME, undefined, 7);
    expect(invoke).toHaveBeenCalledWith("worker_events", { workerId: ME, afterSeq: 7 });
  });

  it("asks for the page before a seq and leaves out a row that is no event", async () => {
    const complain = vi.spyOn(console, "error").mockImplementation(() => {});
    invoke.mockResolvedValueOnce({ events: [{ seq: "1" }, block(2)], nextBefore: 2, asOfSeq: 9 });
    await expect(workerEvents(ME, 5)).resolves.toEqual({
      events: [block(2)],
      nextBefore: 2,
      asOfSeq: 9,
    });
    expect(invoke).toHaveBeenCalledWith("worker_events", { workerId: ME, beforeSeq: 5 });
    expect(complain).toHaveBeenCalledOnce();
  });

  it("is null for a server too old to know the command, and rejects for any other failure", async () => {
    invoke.mockRejectedValueOnce('Unknown Command: "worker_events".');
    await expect(workerEvents(ME)).resolves.toBeNull();
    invoke.mockRejectedValueOnce("Event Log: disk I/O error");
    await expect(workerEvents(ME)).rejects.toBe("Event Log: disk I/O error");
  });
});
