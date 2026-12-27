// The feed against a log of the test's own: which events it loads, that the
// seam with the live stream has no gap and no duplicate, and what it says when
// a read fails.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectEventBus, type DomainEvent, resetEventBus } from "#lib/event-bus";
import {
  appLog,
  isPersisted,
  type LogSource,
  PAGE_EVENTS,
  RecorderFeed,
  reachOf,
} from "#lib/recorder/feed";
import { foldLog } from "#lib/recorder/recording";
import { invoke, listen } from "#lib/tauri";
import { EVENT_CHANNEL } from "#lib/transport";
import { recordedNight } from "#test/recorded-night";
import { source as rustSource } from "#test/rust-source";

vi.mock("#lib/tauri", () => ({ invoke: vi.fn(), listen: vi.fn() }));

const A = "00000000-0000-4000-8000-00000000000a";
const event = (seq: number, type = "worker_state"): DomainEvent => ({
  seq,
  ts: 1_000_000 + seq * 10,
  type,
  payload: { workerId: A, state: "running" },
});
const tick = (seq: number): DomainEvent => event(seq, "system_metrics");

/** A backend: a log on disk, and a live stream that carries every event once. */
class FakeLog {
  readonly rows: DomainEvent[];
  readonly reads: { after: number; events: number }[] = [];
  readonly source: LogSource;
  head: number;
  /** Runs before each read answers. */
  onRead: (after: number) => void | Promise<void> = () => {};
  #listeners = new Set<(event: DomainEvent) => void>();
  readonly #attached = new Set<() => void>();

  constructor(rows: readonly DomainEvent[], head = rows.at(-1)?.seq ?? 0) {
    this.rows = [...rows];
    this.head = head;
    this.source = {
      read: async (after, limit) => {
        await this.onRead(after);
        const events = this.rows.filter(({ seq }) => seq > after).slice(0, limit);
        this.reads.push({ after, events: events.length });
        return { events, through: events.length < limit ? null : (events.at(-1)?.seq ?? null) };
      },
      subscribe: (listener) => {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
      },
      head: () => this.head,
      onAttached: (handler) => {
        this.#attached.add(handler);
        return () => this.#attached.delete(handler);
      },
    };
  }

  /** The stream is there anew. */
  attach(): void {
    for (const handler of [...this.#attached]) handler();
  }

  /** How many listen to it, and how many wait for it to attach. */
  get listening(): readonly [number, number] {
    return [this.#listeners.size, this.#attached.size];
  }

  /** Persists what the engine persists, then delivers; `lost` skips the delivery. */
  emit(next: DomainEvent, lost = false): void {
    if (isPersisted(next)) this.rows.push(next);
    if (lost) return;
    this.head = next.seq;
    for (const listener of this.#listeners) listener(next);
  }
}

const seqs = (feed: RecorderFeed) => {
  const { recording } = feed.getState();
  return recording === null ? null : [...recording.log].map(({ seq }) => seq);
};
const settle = () => vi.advanceTimersByTimeAsync(2000);
const range = (from: number, to: number, step = 1) =>
  Array.from({ length: Math.floor((to - from) / step) + 1 }, (_, i) => from + i * step);

let stop = () => {};
async function follow(log: FakeLog): Promise<RecorderFeed> {
  const feed = new RecorderFeed(log.source);
  stop = feed.start();
  await settle();
  return feed;
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  stop();
  vi.useRealTimers();
});

describe("the newest events first", () => {
  it.each<[string, number[]]>([
    ["every seq is an event", range(1, 12_000)],
    ["one seq in sixteen is", range(400_000, 600_000, 16)],
    ["an idle week follows a dense night", [...range(1, 12_000), 2_000_000]],
    ["a dense night follows an idle week", [3, ...range(2_000_000, 2_012_000)]],
    ["an idle month follows a long history", [...range(1, 90_000), 9_000_000]],
  ])("loads exactly a page of them when %s", async (_, all) => {
    const log = new FakeLog(all.map((seq) => event(seq)));
    const feed = await follow(log);
    expect(seqs(feed)).toEqual(all.slice(-PAGE_EVENTS));
    expect(feed.getState()).toMatchObject({ status: "ready", earlier: { seq: all[0] } });
    const read = log.reads.reduce((sum, { events }) => sum + events, 0);
    expect(read).toBeLessThan(6 * PAGE_EVENTS);
    expect(log.reads.length).toBeLessThan(24);
  });

  it("loads a short log whole and offers nothing earlier", async () => {
    const night = recordedNight();
    const feed = await follow(new FakeLog(night.events, 900_000));
    expect(feed.getState().earlier).toBeNull();
    const { log: rows, ...recording } = feed.getState().recording ?? foldLog([]);
    const { log: allRows, ...whole } = foldLog(night.events);
    expect(recording).toEqual(whole);
    expect([...rows]).toEqual([...allRows]);
  });

  it("finds the end of the log by itself before the stream has delivered anything", async () => {
    const all = range(7, 60_000, 5);
    const feed = await follow(
      new FakeLog(
        all.map((seq) => event(seq)),
        0,
      ),
    );
    expect(seqs(feed)).toEqual(all.slice(-PAGE_EVENTS));
  });

  it("is ready with an empty recording when nothing was ever recorded", async () => {
    const feed = await follow(new FakeLog([]));
    expect(feed.getState()).toMatchObject({ status: "ready", earlier: null });
    expect(seqs(feed)).toEqual([]);
  });
});

describe("earlier events on request", () => {
  it("adds page after page with no gap and no duplicate until the log is whole", async () => {
    // Denser further back, so the search overshoots and the first page is cut between neighbours.
    const all = [...range(17_990, 26_000), ...range(26_002, 40_000, 3)];
    const feed = await follow(new FakeLog(all.map((seq) => event(seq))));
    feed.loadEarlier();
    expect(feed.getState().loadingEarlier).toBe(true);
    await settle();
    expect(seqs(feed)).toEqual(all.slice(-2 * PAGE_EVENTS));
    expect(feed.getState()).toMatchObject({ loadingEarlier: false, earlier: { seq: 17_990 } });
    feed.loadEarlier();
    await settle();
    expect(seqs(feed)).toEqual(all);
    expect(feed.getState().earlier).toBeNull();
    feed.loadEarlier();
    expect(feed.getState().loadingEarlier).toBe(false);
  });

  it("reaches across idle stretches for as many as were asked for", async () => {
    const all = [...range(1, 400), ...range(3_000_000, 3_012_000), ...range(9_000_000, 9_004_999)];
    const feed = await follow(new FakeLog(all.map((seq) => event(seq))));
    expect(seqs(feed)).toEqual(range(9_000_000, 9_004_999));
    feed.loadEarlier(12_101);
    await settle();
    expect(seqs(feed)).toEqual(all.slice(300));
  });

  it("holds a live event back while an earlier page goes in, and then has both", async () => {
    const all = range(1, 7000);
    const log = new FakeLog(all.map((seq) => event(seq)));
    const feed = await follow(log);
    log.onRead = () => {
      log.onRead = () => {};
      log.emit(event(7001));
    };
    feed.loadEarlier();
    await settle();
    expect(seqs(feed)).toEqual([...all, 7001]);
  });

  it("keeps what is loaded when the read fails, says why, and can ask again", async () => {
    const log = new FakeLog(range(1, 7000).map((seq) => event(seq)));
    const feed = await follow(log);
    log.onRead = () => Promise.reject(new Error("Disk Gone"));
    feed.loadEarlier();
    await settle();
    expect(feed.getState()).toMatchObject({
      status: "ready",
      loadingEarlier: false,
      earlierError: "Disk Gone",
    });
    expect(seqs(feed)).toHaveLength(PAGE_EVENTS);
    log.onRead = () => {};
    feed.loadEarlier();
    await settle();
    expect(feed.getState().earlierError).toBeNull();
    expect(seqs(feed)).toHaveLength(7000);
  });
});

describe("the live seam", () => {
  it("has every event once when they arrive while the first page is read", async () => {
    const log = new FakeLog(range(1, 40).map((seq) => event(seq)));
    let next = 41;
    log.onRead = () => {
      // One the page may still catch, one that only the stream brings.
      log.emit(event(next++));
      log.emit(tick(next++));
      log.emit(event(next++));
    };
    const feed = await follow(log);
    log.emit(event(next++));
    await settle();
    expect(seqs(feed)).toEqual(log.rows.map(({ seq }) => seq));
  });

  it("leaves out what is never persisted, and does not read again for the holes", async () => {
    const log = new FakeLog(range(1, 10).map((seq) => event(seq)));
    const feed = await follow(log);
    const reads = log.reads.length;
    for (const seq of range(11, 20)) log.emit(tick(seq));
    log.emit({
      ...event(21, "worker_input"),
      payload: { workerId: A, source: "terminal", bytes: 1 },
    });
    log.emit(event(22));
    await settle();
    expect(seqs(feed)).toEqual([...range(1, 10), 22]);
    expect(feed.getState().recording?.tears).toEqual([]);
    expect(log.reads).toHaveLength(reads);
  });

  it("reads what a jump in the live seqs may hide, once for all jumps so far", async () => {
    const log = new FakeLog(range(1, 10).map((seq) => event(seq)));
    const feed = await follow(log);
    const reads = log.reads.length;
    for (const seq of [11, 12]) log.emit(event(seq), true);
    log.emit(event(15));
    log.emit(event(18), true);
    log.emit(event(19));
    log.emit(event(25));
    log.emit(tick(26));
    await settle();
    expect(seqs(feed)).toEqual([...range(1, 10), 11, 12, 15, 18, 19, 25]);
    expect(log.reads).toHaveLength(reads + 1);
    expect(feed.getState().recording?.tears).toEqual([]);
  });

  it("covers what was recorded between the first read and a stream that started late", async () => {
    const log = new FakeLog(
      range(1, 10).map((seq) => event(seq)),
      0,
    );
    const feed = await follow(log);
    log.emit(event(11), true);
    log.emit(event(12));
    await settle();
    expect(seqs(feed)).toEqual(range(1, 12));
  });

  it("shows a tear when that read fails, and closes it when the next one works", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const log = new FakeLog(range(1, 10).map((seq) => event(seq)));
    const feed = await follow(log);
    log.onRead = () => Promise.reject(new Error("Busy"));
    log.emit(event(12), true);
    log.emit(event(14));
    await settle();
    expect(seqs(feed)).toEqual([...range(1, 10), 14]);
    expect(feed.getState().recording?.tears).toMatchObject([{ fromSeq: 10, toSeq: 14 }]);
    log.onRead = () => {};
    feed.retry();
    await settle();
    expect(seqs(feed)).toEqual([...range(1, 10), 12, 14]);
    expect(feed.getState().recording?.tears).toEqual([]);
  });

  it("brings a burst in as a few recordings, not one each", async () => {
    const log = new FakeLog(range(1, 10).map((seq) => event(seq)));
    const feed = await follow(log);
    const changed = vi.fn();
    feed.subscribe(changed);
    for (const seq of range(11, 200)) {
      log.emit(event(seq));
      await vi.advanceTimersByTimeAsync(5);
    }
    await settle();
    expect(seqs(feed)).toEqual(range(1, 200));
    expect(changed.mock.calls.length).toBeLessThan(7);
  });

  it("marks a turn silent from the clock of events it does not record", async () => {
    const call = { workerId: A, turnId: "t", toolUseId: "c", name: "Bash", input: {} };
    const log = new FakeLog([{ ...event(1, "agent_tool_call"), payload: call }]);
    const feed = await follow(log);
    const changed = vi.fn();
    feed.subscribe(changed);
    log.emit(tick(2));
    await settle();
    expect(changed).not.toHaveBeenCalled();
    log.emit({ ...tick(3), ts: 1_000_010 + 16 * 60_000 });
    await settle();
    expect(feed.getState().recording?.moments).toMatchObject([{ kind: "silent", seq: 1 }]);
  });
});

describe("a read that failed", () => {
  /** A log of ten events that is followed, and whose reads fail from then on; `tries` counts them. */
  async function failing() {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const log = new FakeLog(range(1, 10).map((seq) => event(seq)));
    const feed = await follow(log);
    let tries = 0;
    log.onRead = () => {
      tries += 1;
      return Promise.reject(new Error("Busy"));
    };
    return { log, feed, tries: () => tries, works: () => (log.onRead = () => {}) };
  }

  it("is tried once for a replay that jumps thirty times, and then after longer and longer pauses", async () => {
    const { log, feed, tries } = await failing();
    for (const seq of range(12, 70, 2)) {
      log.emit(event(seq));
      await vi.advanceTimersByTimeAsync(2);
    }
    expect(tries()).toBe(1);
    const at: number[] = [];
    const began = Date.now();
    for (let had = 1; Date.now() - began < 600_000; await vi.advanceTimersByTimeAsync(100)) {
      if (tries() > had) at.push(Math.round((Date.now() - began) / 1000));
      had = tries();
    }
    expect(at).toEqual([1, 3, 7, 15, 31, 63]);
    expect(seqs(feed)).toEqual([...range(1, 10), ...range(12, 70, 2)]);

    // Later news is a reason to try again, and no more than once in a while.
    for (const seq of range(80, 90, 2)) log.emit(event(seq));
    await vi.advanceTimersByTimeAsync(59_000);
    expect(tries()).toBeLessThanOrEqual(8);
  });

  it("is tried once a minute after the last pause, however much is heard, and anew from the first after a press", async () => {
    const { log, feed, tries } = await failing();
    const at: number[] = [];
    let began = Date.now();
    let seq = 12;
    /** A jump each half second. */
    const hear = async (ms: number) => {
      at.length = 0;
      for (began = Date.now(); Date.now() - began < ms; seq += 2) {
        const had = tries();
        log.emit(event(seq));
        await vi.advanceTimersByTimeAsync(500);
        if (tries() > had) at.push(Math.floor((Date.now() - began) / 1000));
      }
    };
    await hear(320_000);
    expect(at).toEqual([0, 1, 3, 7, 15, 31, 63, 123, 183, 243, 303]);
    feed.retry();
    await hear(70_000);
    expect(at).toEqual([0, 1, 3, 7, 15, 31, 63]);
  });

  it("brings what was missing to its place once it works, and closes the tears", async () => {
    const { log, feed, tries, works } = await failing();
    // What is heard and never recorded goes on before the jump.
    log.emit(tick(11));
    log.emit(event(12), true);
    log.emit(event(14));
    log.emit(tick(17));
    log.emit(event(19), true);
    log.emit(event(20));
    await vi.advanceTimersByTimeAsync(500);
    expect(seqs(feed)).toEqual([...range(1, 10), 14, 20]);
    expect(feed.getState().recording?.tears).toHaveLength(2);
    const before = tries();
    works();
    log.emit(event(21));
    await vi.advanceTimersByTimeAsync(3000);
    expect(before).toBe(1);
    expect(seqs(feed)).toEqual([...range(1, 10), 12, 14, 19, 20, 21]);
    expect(feed.getState().recording?.tears).toEqual([]);
    const reads = log.reads.length;
    log.emit(event(22));
    await vi.advanceTimersByTimeAsync(100_000);
    expect(log.reads).toHaveLength(reads);
  });

  it.each([
    ["when the stream attaches anew", (log: FakeLog) => log.attach()],
    ["by a press", (_: FakeLog, feed: RecorderFeed) => feed.retry()],
  ])("is tried at once %s, and what is here stays meanwhile", async (_, again) => {
    const { log, feed, works } = await failing();
    log.emit(event(12), true);
    log.emit(event(14));
    await vi.advanceTimersByTimeAsync(200_000);
    const shown: unknown[] = [];
    feed.subscribe(() => shown.push(feed.getState().recording !== null));
    works();
    again(log, feed);
    await vi.advanceTimersByTimeAsync(300);
    expect(seqs(feed)).toEqual([...range(1, 10), 12, 14]);
    expect(shown).not.toContain(false);
  });

  it("is tried again where nothing was read yet, says why meanwhile, and stops with the reader", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const log = new FakeLog(range(1, 10).map((seq) => event(seq)));
    let tries = 0;
    log.onRead = () => {
      tries += 1;
      return Promise.reject(new Error("Locked"));
    };
    const feed = new RecorderFeed(log.source);
    stop = feed.start();
    await vi.advanceTimersByTimeAsync(0);
    const seen = new Set<string>();
    feed.subscribe(() => seen.add(feed.getState().status));
    await vi.advanceTimersByTimeAsync(3500);
    expect(tries).toBe(3);
    expect([...seen]).toEqual(["failed"]);
    stop();
    log.attach();
    await vi.advanceTimersByTimeAsync(100_000);
    expect(tries).toBe(3);

    stop = feed.start();
    await vi.advanceTimersByTimeAsync(0);
    log.onRead = () => {};
    log.attach();
    await vi.advanceTimersByTimeAsync(10);
    expect(feed.getState()).toMatchObject({ status: "ready", error: null });
    expect(seqs(feed)).toEqual(range(1, 10));
    expect(log.listening).toEqual([1, 1]);
  });
});

describe("failing and stopping", () => {
  it("fails when the log cannot be read, stops listening, and starts over on retry", async () => {
    const log = new FakeLog(range(1, 10).map((seq) => event(seq)));
    log.onRead = () => Promise.reject(new Error("Locked"));
    const feed = await follow(log);
    expect(feed.getState()).toMatchObject({ status: "failed", error: "Locked", recording: null });
    expect(log.listening).toEqual([0, 1]);
    log.onRead = () => {};
    feed.retry();
    expect(feed.getState()).toMatchObject({ status: "loading", error: null });
    await settle();
    expect(seqs(feed)).toEqual(range(1, 10));
  });

  it("publishes nothing after it was stopped", async () => {
    const log = new FakeLog(range(1, 10).map((seq) => event(seq)));
    const feed = await follow(log);
    const changed = vi.fn();
    const off = feed.subscribe(changed);
    stop();
    log.emit(event(11));
    await settle();
    expect(changed).not.toHaveBeenCalled();
    expect(log.listening).toEqual([0, 0]);
    off();
  });

  it("drops the first run when it is started again", async () => {
    const log = new FakeLog(range(1, 10).map((seq) => event(seq)));
    const feed = new RecorderFeed(log.source);
    feed.start();
    stop = feed.start();
    await settle();
    expect(log.listening).toEqual([1, 1]);
    expect(seqs(feed)).toEqual(range(1, 10));
  });
});

describe("reachOf", () => {
  const reach = (feed: RecorderFeed) => {
    const { recording } = feed.getState();
    return recording === null ? null : reachOf(recording);
  };

  it("goes on with what is heard and never recorded, and waits for what a jump may hide", async () => {
    const log = new FakeLog(range(1, 10).map((seq) => event(seq)));
    const feed = await follow(log);
    expect(reach(feed)).toEqual({ to: 10, isBehind: false });
    log.emit(tick(11));
    log.emit(tick(12));
    expect(reach(feed)).toEqual({ to: 12, isBehind: false });

    // Nothing recorded was lost here, and only the log can tell.
    const { recording: before } = feed.getState();
    const answer = Promise.withResolvers<void>();
    log.onRead = () => answer.promise;
    log.emit(tick(20));
    expect(reach(feed)).toEqual({ to: 12, isBehind: true });
    await settle();
    expect(reach(feed)).toEqual({ to: 12, isBehind: true });
    answer.resolve();
    await settle();
    expect(reach(feed)).toEqual({ to: 20, isBehind: false });
    // One that is no longer out does not go on.
    expect(before === null ? null : reachOf(before)).toBeNull();
  });

  it("is behind with every recorded event until a recording has it", async () => {
    const log = new FakeLog(range(1, 10).map((seq) => event(seq)));
    const feed = await follow(log);
    log.emit(event(11));
    log.emit(tick(12));
    expect(reach(feed)).toEqual({ to: 10, isBehind: true });
    await settle();
    expect(reach(feed)).toEqual({ to: 12, isBehind: false });
    expect(seqs(feed)?.at(-1)).toBe(11);
  });

  it("has judged only what it took when more arrives while a recording is made", async () => {
    const log = new FakeLog(range(1, 10).map((seq) => event(seq)));
    const feed = await follow(log);
    // A jump has it read, and that waits.
    const answer = Promise.withResolvers<void>();
    log.onRead = () => answer.promise;
    log.emit(event(12));
    await settle();
    const seen: unknown[] = [];
    feed.subscribe(() => seen.push(reach(feed)));
    log.emit(event(13));
    log.emit(event(14));
    answer.resolve();
    await settle();
    expect(seen).toEqual([
      { to: 12, isBehind: true },
      { to: 14, isBehind: false },
    ]);
  });

  it("has judged what it could not read, which its recording says it lacks", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const log = new FakeLog(range(1, 10).map((seq) => event(seq)));
    const feed = await follow(log);
    log.onRead = () => Promise.reject("Event Log: disk I/O error");
    log.emit(event(11), true);
    log.emit(tick(12));
    await settle();
    expect(reach(feed)).toEqual({ to: 12, isBehind: false });
    expect(feed.getState().recording?.tears).toHaveLength(1);
  });

  it("is behind no more once its feed has failed, which reads nothing after that", async () => {
    const log = new FakeLog(range(1, 10).map((seq) => event(seq)));
    const feed = await follow(log);
    const off = feed.subscribe(() => {
      off();
      log.emit(event(12));
      throw new Error("A Reader Broke");
    });
    log.emit(event(11));
    await settle();
    expect(feed.getState()).toMatchObject({ status: "failed", error: "A Reader Broke" });
    expect(reach(feed)).toEqual({ to: 11, isBehind: false });
  });

  it("is not known of a recording that no feed made", () => {
    expect(reachOf(foldLog([event(1)]))).toBeNull();
  });
});

describe("appLog", () => {
  it("pages events_since and tells a full page from the last one", async () => {
    vi.mocked(invoke).mockResolvedValueOnce([event(3), event(5)]);
    expect(await appLog.read(2, 2)).toEqual({ events: [event(3), event(5)], through: 5 });
    expect(invoke).toHaveBeenLastCalledWith("events_since", { afterSeq: 2, limit: 2 });
    vi.mocked(invoke).mockResolvedValueOnce([event(9)]);
    expect(await appLog.read(5, 2)).toEqual({ events: [event(9)], through: null });
  });

  it("skips a row it cannot read without taking the page for the last", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(invoke).mockResolvedValueOnce([event(3), { seq: 5, type: 7 }]);
    expect(await appLog.read(2, 2)).toEqual({ events: [event(3)], through: 5 });
    expect(error).toHaveBeenCalledOnce();
  });

  it("rejects an answer that is not a page", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(undefined);
    await expect(appLog.read(0, 1)).rejects.toThrow();
  });

  it("hears every event of the bus and starts at its cursor", async () => {
    const heard = vi.fn();
    const channels = new Map<string, (raw: unknown) => void>();
    vi.mocked(listen).mockImplementation(async (channel, handler) => {
      channels.set(channel, (raw) => Reflect.apply(handler, undefined, [raw]));
      return () => {};
    });
    const disconnect = await connectEventBus();
    const off = appLog.subscribe(heard);
    channels.get(EVENT_CHANNEL)?.(tick(41));
    expect(heard).toHaveBeenCalledWith(tick(41));
    expect(appLog.head()).toBe(41);
    off();
    disconnect();
    resetEventBus();
  });
});

describe("isPersisted", () => {
  it("leaves out exactly the types the engine does not persist", () => {
    const engine = rustSource("orchestration/engine.rs");
    const body = /pub fn is_persistent[\s\S]*?\n\}/.exec(engine)?.[0] ?? "";
    const never = body.slice(0, body.indexOf("=> false")).matchAll(/SwarmEvent::(\w+)\(_\)/g);
    const types = never
      .map(([, name = ""]) => name.replaceAll(/(?<!^)([A-Z])/g, "_$1").toLowerCase())
      .toArray();
    expect(types).toHaveLength(4);
    for (const type of types) expect(isPersisted(event(1, type)), type).toBe(false);
    expect(body).toContain("p.source.is_machine_issued()");
  });

  it.each([
    ["terminal", false],
    ["tool", true],
    ["automation", true],
  ])("keeps typed input by its source: %s", (source, kept) => {
    const input = { ...event(1, "worker_input"), payload: { workerId: A, source } };
    expect(isPersisted(input)).toBe(kept);
  });
});
