import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainEvent } from "#lib/event-bus";
import {
  type HistorySource,
  type HistoryState,
  ThreadHistory,
  workerEvents,
} from "#lib/thread/history";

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
  };
  const tell = (event: DomainEvent) => {
    for (const listener of listeners) listener(event);
  };
  return { source, read, tell, listeners };
}
const said = ({ recording }: HistoryState) =>
  recording?.lanes.get(ME)?.turns.flatMap((turn) => turn.said.map(({ seq }) => seq)) ?? [];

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

  it("reads down to a seq by itself and shows nothing of the way", async () => {
    const { source, read } = server([1, 2, 3, 4, 5, 6, 7, 8].map((seq) => block(seq)));
    const history = new ThreadHistory(ME, source);
    const seen: number[][] = [];
    history.subscribe(() => seen.push(said(history.getState())));
    history.reach(4);
    await settle();
    expect(new Set(seen.map(String))).toEqual(new Set(["7,8", "3,4,5,6,7,8"]));
    expect(history.getState()).toMatchObject({ from: 3, earlier: true });
    history.reach(4);
    await settle();
    expect(read).toHaveBeenCalledTimes(3);
    history.reach(1);
    await settle();
    expect(said(history.getState())).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("keeps what it read on the way down when a page fails, and goes on only when asked", async () => {
    const { source, read, tell } = server([1, 2, 3, 4, 5, 6, 7, 8].map((seq) => block(seq)));
    const answer = read.getMockImplementation();
    read.mockImplementation(async (thread, before, after) => {
      if (before === 5) throw "Event Log: disk I/O error";
      return (await answer?.(thread, before, after)) ?? null;
    });
    const history = new ThreadHistory(ME, source);
    history.subscribe(() => {});
    history.reach(1);
    await settle();
    expect(history.getState()).toMatchObject({
      from: 5,
      earlierError: "Event Log: disk I/O error",
    });
    tell(block(9));
    await settle();
    expect(said(history.getState())).toEqual([5, 6, 7, 8, 9]);
    expect(read).toHaveBeenCalledTimes(3);
    read.mockImplementation(answer ?? (async () => null));
    history.loadEarlier();
    await settle();
    expect(history.getState()).toMatchObject({ from: null, earlierError: null });
    expect(said(history.getState())).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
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

  it("reads after a jump only what came since, however long the thread was quiet", async () => {
    let head = 200_000;
    const log = [block(100)];
    const { source, tell } = server(log);
    // A call looks through 60,000 seqs before its time is up.
    const read = vi.fn<HistorySource["read"]>(async (_, before = head + 1, after = 0) => {
      const from = Math.max(after + 1, before - 60_000);
      const events = log.filter(({ seq }) => seq >= from && seq < before);
      return { events, nextBefore: from > after + 1 ? from : null, asOfSeq: head };
    });
    const history = new ThreadHistory(ME, { ...source, read, head: () => head });
    history.subscribe(() => {});
    await settle();
    expect(said(history.getState())).toEqual([100]);
    read.mockClear();
    log.push(block(200_003));
    head = 200_005;
    tell(block(head, OTHER));
    await settle();
    expect(read.mock.calls).toEqual([[ME, undefined, 200_000]]);
    expect(said(history.getState())).toEqual([100, 200_003]);
    log.push(block(200_008));
    head = 200_010;
    tell(block(head, OTHER));
    await settle();
    expect(read).toHaveBeenLastCalledWith(ME, undefined, 200_005);
    expect(said(history.getState())).toEqual([100, 200_003, 200_008]);
  });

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
