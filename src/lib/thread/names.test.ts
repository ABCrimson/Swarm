// Which rows ask the log for their name, and when: in view, one at a time, the newest first.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FeedState } from "#lib/recorder/feed";
import { foldLog } from "#lib/recorder/recording";
import { installIntersectionObserver, setIntersecting } from "#test/intersection-observer";

const invoke = vi.hoisted(() => vi.fn());
vi.mock(import("#lib/tauri"), async (original) => ({ ...(await original()), invoke }));
const feed = vi.hoisted(() => {
  const heard = new Set<() => void>();
  return {
    state: null as FeedState | null,
    heard,
    getState: () => feed.state,
    subscribe: (listener: () => void) => {
      heard.add(listener);
      return () => heard.delete(listener);
    },
  };
});
vi.mock(import("#lib/recorder/feed"), async (original) => ({
  ...(await original()),
  feedOf: () => feed as never,
}));
const attached = vi.hoisted(() => new Set<() => void>());
vi.mock(import("#lib/event-bus"), async (original) => ({
  ...(await original()),
  onAttached: (handler) => {
    attached.add(handler);
    handler();
    return () => attached.delete(handler);
  },
}));

const READY: FeedState = {
  status: "ready",
  error: null,
  recording: foldLog([]),
  earlier: { seq: 1, at: 1 },
  loadingEarlier: false,
  earlierError: null,
};
const says = (state: Partial<FeedState>): void => {
  feed.state = { ...READY, ...state };
  for (const listener of feed.heard) listener();
};
const spawned = (workerId: string, name?: string) => ({
  events: [{ seq: 1, ts: 1, type: "worker_spawned", payload: { workerId, name } }],
  nextBefore: null,
  asOfSeq: 9,
});

/** The module anew, as each window has it, and the names that it brought. */
async function open() {
  vi.resetModules();
  const { lookForName } = await import("#lib/thread/names");
  const { useBeginnings } = await import("#store/beginnings");
  const row = (id: string, seq = 1) => {
    const line = document.createElement("li");
    const leaves = new AbortController();
    lookForName(id, line, seq, leaves.signal);
    return { line, leave: () => leaves.abort() };
  };
  const name = (id: string) => useBeginnings.getState().threads.get(id)?.name;
  return { row, name };
}
const wait = (ms = 50) => vi.advanceTimersByTimeAsync(ms);
const asked = () => invoke.mock.calls.map(([, args]) => args.workerId);

describe("lookForName", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("requestIdleCallback", undefined);
    installIntersectionObserver({ intersecting: true });
    attached.clear();
    feed.heard.clear();
    feed.state = READY;
    invoke.mockReset();
    invoke.mockImplementation(async (_, { workerId }) => spawned(workerId, `Name Of ${workerId}`));
  });

  it("asks one at a time, the newest first, for the start alone", async () => {
    const { row, name } = await open();
    const answers = new Map<string, () => void>();
    invoke.mockImplementation(async (_, { workerId }) => {
      await new Promise<void>((answer) => answers.set(workerId, answer));
      return spawned(workerId, `Name Of ${workerId}`);
    });
    row("old", 3);
    row("new", 9);
    row("mid", 5);
    expect(invoke).not.toHaveBeenCalled();
    await wait();
    expect(invoke.mock.calls).toEqual([
      ["worker_events", { workerId: "new", types: ["worker_spawned"] }],
    ]);
    await wait(5000);
    expect(asked()).toEqual(["new"]);
    answers.get("new")?.();
    await wait();
    expect(name("new")).toBe("Name Of new");
    expect(asked()).toEqual(["new", "mid"]);
    answers.get("mid")?.();
    await wait();
    expect(asked()).toEqual(["new", "mid", "old"]);
  });

  it("asks for a row when it comes into view, and never for one that left before that", async () => {
    installIntersectionObserver({ intersecting: false });
    const { row } = await open();
    const seen = row("seen");
    const gone = row("gone");
    row("below");
    await wait();
    expect(invoke).not.toHaveBeenCalled();
    setIntersecting(true, gone.line);
    gone.leave();
    setIntersecting(true, seen.line);
    await wait();
    expect(asked()).toEqual(["seen"]);
  });

  it("asks never again after an answer, also one without a name", async () => {
    invoke.mockImplementation(async (_, { workerId }) => spawned(workerId));
    const { row, name } = await open();
    const { leave, line } = row("plain");
    await wait();
    setIntersecting(false, line);
    setIntersecting(true, line);
    leave();
    row("plain", 7);
    for (const handler of attached) handler();
    await wait();
    expect(asked()).toEqual(["plain"]);
    expect(name("plain")).toBeUndefined();
  });

  it.each<[string, Partial<FeedState>]>([
    ["reads its newest events", { status: "loading", recording: null }],
    ["reads earlier ones", { loadingEarlier: true }],
    [
      "tries again what it could not read",
      {
        recording: {
          ...foldLog([]),
          tears: [{ from: 1, to: 2, fromSeq: 1, toSeq: 2 }],
        },
      },
    ],
  ])("waits while the shared log %s, which may bring the name", async (_, state) => {
    feed.state = { ...READY, ...state };
    const { row } = await open();
    const { leave } = row("named meanwhile");
    row("still without");
    await wait(5000);
    expect(invoke).not.toHaveBeenCalled();
    leave();
    says({});
    await wait();
    expect(asked()).toEqual(["still without"]);
  });

  it("asks a server that does not know the command once and no more", async () => {
    invoke.mockRejectedValue('Unknown Command: "worker_events".');
    const { row } = await open();
    row("a");
    row("b");
    await wait();
    row("c");
    for (const handler of attached) handler();
    await wait();
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("stops after a read that failed until the stream attaches anew", async () => {
    const complain = vi.spyOn(console, "error").mockImplementation(() => {});
    invoke.mockRejectedValueOnce("Connection Lost");
    const { row, name } = await open();
    row("a", 2);
    row("b", 1);
    await wait();
    row("c", 3);
    await wait(100_000);
    expect(asked()).toEqual(["a"]);
    expect(complain).toHaveBeenCalledOnce();
    for (const handler of attached) handler();
    await wait();
    expect(asked()).toEqual(["a", "c", "a", "b"]);
    expect(name("a")).toBe("Name Of a");
  });

  it("goes on where a page ran out of time, and gives up after a few", async () => {
    const page = { events: [], asOfSeq: 9 };
    invoke
      .mockResolvedValueOnce({ ...page, nextBefore: 7 })
      .mockResolvedValueOnce(spawned("a", "Found"))
      .mockResolvedValue({ ...page, nextBefore: 5 });
    const { row, name } = await open();
    row("a", 2);
    row("b", 1);
    await wait();
    expect(name("a")).toBe("Found");
    expect(invoke.mock.calls[1]?.[1]).toMatchObject({ workerId: "a", beforeSeq: 7 });
    expect(asked().filter((id) => id === "b")).toHaveLength(3);
  });

  it("asks for no more than 200 in the life of a window", async () => {
    const { row } = await open();
    for (let i = 0; i < 250; i++) row(`t${i}`, i);
    await wait(1000);
    expect(new Set(asked()).size).toBe(200);
    expect(invoke).toHaveBeenCalledTimes(200);
  });
});
