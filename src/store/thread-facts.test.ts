import { beforeEach, describe, expect, it, vi } from "vitest";
import { readConfig, writeConfig } from "#lib/tauri";
import { NO_FACTS } from "#lib/thread/threads";
import { installPageLocks } from "#test/page-locks";

vi.mock("#lib/tauri", async (original) => ({
  ...(await original<typeof import("#lib/tauri")>()),
  readConfig: vi.fn(),
  writeConfig: vi.fn(),
}));

const A = "aaaaaaaa-0000-4000-8000-000000000001";
const NOW = 1_798_117_260_000;

/** What the server holds under `thread_facts`. */
let server: unknown;
const rowOf = (id: string): unknown => Reflect.get(Object(server), id);

async function openWindow() {
  vi.resetModules();
  const { loadThreadFacts, useThreadFacts } = await import("#store/thread-facts");
  (await import("#lib/page-lock")).announcePage();
  await loadThreadFacts();
  return { load: loadThreadFacts, now: useThreadFacts.getState, ...useThreadFacts.getState() };
}
/** Somebody sees the window that was opened last, and is told. */
async function tell() {
  const { useThreadFacts } = await import("#store/thread-facts");
  useThreadFacts.setState({ gaveWay: new Map() });
}
const written = () => vi.advanceTimersByTimeAsync(400);
/** What the windows of this browser keep until the server takes it. */
const kept = () => Object.keys(localStorage).filter((key) => key.startsWith("swarm.facts."));
/** The server takes the next write, and its reply is lost. */
async function loseReply() {
  // Of the same modules as the window that was opened last.
  const { RpcConnectionLostError } = await import("#lib/transport");
  vi.mocked(writeConfig).mockImplementationOnce(async (_, value) => {
    server = structuredClone(value);
    throw new RpcConnectionLostError("write_config");
  });
}
const goAway = () => vi.mocked(readConfig).mockRejectedValue(new Error("No Connection"));
const comeBack = () =>
  vi.mocked(readConfig).mockImplementation(async () => structuredClone(server) as never);

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("swarm.browser", "here");
  vi.useFakeTimers({ now: NOW });
  server = null;
  vi.mocked(readConfig)
    .mockReset()
    .mockImplementation(async () => structuredClone(server) as never);
  vi.mocked(writeConfig)
    .mockReset()
    .mockImplementation(async (_, value) => {
      server = structuredClone(value);
    });
});

describe("useThreadFacts", () => {
  it("is ready with nothing when nothing was ever saved", async () => {
    const { status, facts } = await openWindow();
    expect([status, facts.size]).toEqual(["ready", 0]);
  });

  it("saves changes that come together once, under one key", async () => {
    const { update } = await openWindow();
    update(A, { title: "Tides" });
    update(A, { pinned: true });
    await written();
    expect(vi.mocked(writeConfig).mock.calls).toEqual([
      [
        "thread_facts",
        {
          [A]: {
            ...NO_FACTS,
            title: "Tides",
            pinned: true,
            namedAt: NOW,
            namedBy: "here",
            placedAt: NOW,
            placedBy: "here",
            placedAs: "Pinned",
            changedAt: NOW + 400,
          },
        },
      ],
    ]);
  });

  it("keeps what two windows changed of one thread", async () => {
    const first = await openWindow();
    const second = await openWindow();
    first.update(A, { title: "Tides" });
    await written();
    second.update(A, { settledAt: NOW });
    await written();
    expect(rowOf(A)).toMatchObject({ title: "Tides", settledAt: NOW });
    expect(second.now().facts.get(A)?.title).toBe("Tides");
    await first.load();
    expect(first.now().facts.get(A)?.settledAt).toBe(NOW);
  });

  it("undoes only what it changed, and nothing that was changed since", async () => {
    const { now, update } = await openWindow();
    update(A, { title: "Tides", pinned: true });
    const undo = update(A, { settledAt: NOW, pinned: false });
    update(A, { title: "Tide Tables" });
    undo();
    expect(now().facts.get(A)).toMatchObject({
      title: "Tide Tables",
      pinned: true,
      settledAt: null,
    });
    const late = update(A, { snoozedUntil: NOW + 1 });
    update(A, { snoozedUntil: NOW + 2 });
    late();
    expect(now().facts.get(A)?.snoozedUntil).toBe(NOW + 2);
  });

  it("moves what was seen only forward, and writes nothing when it does not move", async () => {
    const { markSeen, now } = await openWindow();
    markSeen(A, 20, NOW);
    markSeen(A, 10, NOW);
    expect(now().facts.get(A)).toMatchObject({ seenSeq: 20, seenAt: NOW });
    await written();
    markSeen(A, 20, NOW);
    await written();
    expect(writeConfig).toHaveBeenCalledTimes(1);
  });

  it("gives back what was unseen when the change that called it seen is undone", async () => {
    const { markSeen, now, update } = await openWindow();
    markSeen(A, 10, NOW);
    await written();
    const undo = update(A, { snoozedUntil: NOW + 9, seenSeq: 20 });
    await written();
    undo();
    expect(now().facts.get(A)).toMatchObject({ snoozedUntil: null, seenSeq: 10 });
    await written();
    expect(rowOf(A)).toMatchObject({ snoozedUntil: null, seenSeq: 10 });
    markSeen(A, 15, NOW);
    expect(now().facts.get(A)?.seenSeq).toBe(15);
  });

  it("keeps the undo when the thread is left before the undo was saved", async () => {
    const { markSeen, now, update } = await openWindow();
    markSeen(A, 10, NOW);
    const undo = update(A, { snoozedUntil: NOW + 9, seenSeq: 20 });
    await written();
    undo();
    markSeen(A, 15, NOW);
    await written();
    expect(rowOf(A)).toMatchObject({ snoozedUntil: null, seenSeq: 15 });
    expect(now().facts.get(A)?.seenSeq).toBe(15);
  });

  it("reads one bad row as nothing, and leaves the others and what it does not know", async () => {
    server = { [A]: { title: 7, pinned: true }, b: "?", c: { title: "Kept", colour: "blue" } };
    const { facts, update } = await openWindow();
    expect(facts.get(A)).toEqual({ ...NO_FACTS, pinned: true });
    expect(facts.get("b")).toEqual(NO_FACTS);
    update("c", { pinned: true });
    await written();
    expect(rowOf("b")).toBe("?");
    expect(rowOf("c")).toMatchObject({ title: "Kept", colour: "blue", pinned: true });
  });

  it("never writes over a value it cannot read", async () => {
    server = "from a later version";
    const { now, status, update } = await openWindow();
    expect(status).toBe("failed");
    update(A, { pinned: true });
    await written();
    expect(server).toBe("from a later version");
    expect(now().facts.get(A)?.pinned).toBe(true);
  });

  it("does not call a write lost whose reply was, and writes it once more when it is asked", async () => {
    const { load, now, update } = await openWindow();
    const { RpcConnectionLostError } = await import("#lib/transport");
    await loseReply();
    update(A, { pinned: true });
    await written();
    expect(now().status).toBe("unknown");
    // A read whose answer is lost has saved nothing, and is in no doubt.
    vi.mocked(readConfig).mockRejectedValueOnce(new RpcConnectionLostError("read_config"));
    await load();
    expect(now().status).toBe("failed");
    await load();
    expect(now().status).toBe("ready");
    expect(rowOf(A)).toMatchObject({ pinned: true });
  });

  it("keeps what the server did not take, and saves it the next time it is asked", async () => {
    const { load, now, update } = await openWindow();
    vi.mocked(writeConfig).mockRejectedValueOnce(new Error("No Connection"));
    update(A, { pinned: true });
    await written();
    expect(now()).toMatchObject({ status: "failed", error: "No Connection" });
    expect(now().facts.get(A)?.pinned).toBe(true);
    await load();
    expect(now().status).toBe("ready");
    expect(rowOf(A)).toMatchObject({ pinned: true });
  });

  it("forgets the rows nobody touched for longest, never one with a name or a pin", async () => {
    server = Object.fromEntries(
      Array.from({ length: 2100 }, (_, i) => [
        `row-${i}`,
        { ...NO_FACTS, title: i === 0 ? "Named" : null, pinned: i === 1, changedAt: i + 1 },
      ]),
    );
    // Nor one that a later version may have named in its own way.
    Object.assign(Object(server), { "row-3": { title: { text: "Named" } }, "row-4": "Named" });
    const { update } = await openWindow();
    update(A, { pinned: true });
    await written();
    const ids = Object.keys(Object(server));
    expect(ids).toHaveLength(2000);
    expect(ids).toEqual(
      expect.arrayContaining([A, "row-0", "row-1", "row-3", "row-4", "row-2099"]),
    );
    expect(ids).not.toContain("row-2");
  });

  it("leaves what it cannot read as it was, whatever else it writes there", async () => {
    const odd = { title: { text: "Tides", by: "person" }, pinned: 1, settledAt: "2026-12-26" };
    server = { [A]: { ...odd, seenSeq: 1 } };
    const { markSeen } = await openWindow();
    markSeen(A, 5, NOW);
    await written();
    expect(rowOf(A)).toEqual({ ...odd, seenSeq: 5, seenAt: NOW, changedAt: NOW + 400 });
  });

  it.each([["v9:tides|pinned"], [null], [["Tides"]]])(
    "never writes over a row that it cannot read: %j",
    async (row) => {
      server = { [A]: row, b: { title: "Kept" } };
      const { markSeen, now, update } = await openWindow();
      markSeen(A, 5, NOW);
      await written();
      expect(writeConfig).not.toHaveBeenCalled();
      update("b", { pinned: true });
      await written();
      expect(server).toMatchObject({ [A]: row, b: { title: "Kept", pinned: true } });
      expect(now()).toMatchObject({ status: "ready" });
      expect(now().facts.get(A)?.seenSeq).toBe(5);
      // It waits for a row that can be read, and does not ask for one without end.
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("reads and writes under one lock", async () => {
    const { hold } = installPageLocks();
    const { update } = await openWindow();
    const giveBack = await hold("swarm-thread-facts");
    vi.mocked(readConfig).mockClear();
    update(A, { title: "Tides" });
    await written();
    expect(readConfig).not.toHaveBeenCalled();
    server = { [A]: { title: "Theirs", pinned: true } };
    giveBack();
    await vi.advanceTimersByTimeAsync(0);
    expect(rowOf(A)).toMatchObject({ title: "Tides", pinned: true });
  });

  it("never writes over a list where it expects rows by thread", async () => {
    server = [{ title: "From a later version" }];
    const { status, update } = await openWindow();
    expect(status).toBe("failed");
    update(A, { pinned: true });
    await written();
    expect(server).toEqual([{ title: "From a later version" }]);
  });

  it("keeps and sends what is changed while a save is on its way, and nothing twice", async () => {
    const { now, update } = await openWindow();
    const taken = Promise.withResolvers<void>();
    vi.mocked(writeConfig).mockImplementationOnce(async (_, value) => {
      await taken.promise;
      server = structuredClone(value);
    });
    update(A, { title: "Tides" });
    await written();
    update(A, { pinned: true });
    taken.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(now().facts.get(A)).toMatchObject({ title: "Tides", pinned: true });
    // Another window names it before the second save.
    server = { [A]: { ...Object(rowOf(A)), title: "Theirs" } };
    await written();
    expect(rowOf(A)).toMatchObject({ title: "Theirs", pinned: true });
  });

  it("shows what was saved, and not what a slower read says that began before", async () => {
    const { load, now, update } = await openWindow();
    const slow = Promise.withResolvers<never>();
    vi.mocked(readConfig).mockImplementationOnce(() => slow.promise);
    const reading = load();
    update(A, { pinned: true });
    await written();
    slow.resolve(null as never);
    await reading;
    expect(now().facts.get(A)?.pinned).toBe(true);
    const late = Promise.withResolvers<never>();
    vi.mocked(readConfig).mockImplementationOnce(() => late.promise);
    const failing = load();
    await load();
    late.reject(new Error("No Connection"));
    await failing;
    expect(now().status).toBe("ready");
  });

  it("never sets the time of a change back, nor when a thread was seen", async () => {
    const seen = { seenSeq: 50, seenAt: NOW + 5000, changedAt: NOW + 9000 };
    const { markSeen } = await openWindow();
    server = { [A]: seen };
    markSeen(A, 20, NOW);
    await written();
    expect(rowOf(A)).toEqual(seen);
  });

  it("moves what was seen forward again once an undo was saved", async () => {
    const { markSeen, update } = await openWindow();
    markSeen(A, 10, NOW);
    await written();
    const undo = update(A, { seenSeq: 20 });
    await written();
    undo();
    await written();
    expect(rowOf(A)).toMatchObject({ seenSeq: 10 });
    server = { [A]: { ...Object(rowOf(A)), seenSeq: 30 } };
    markSeen(A, 25, NOW);
    await written();
    expect(rowOf(A)).toMatchObject({ seenSeq: 30 });
  });
});

describe("what a window changed that was closed while the server was away", () => {
  const away = new Error("No Connection");
  /** Changes a thread while the server is away, and closes. */
  const leave = async (
    change: (window: Awaited<ReturnType<typeof openWindow>>) => void,
    waits = 60_000,
  ) => {
    installPageLocks();
    const window = await openWindow();
    vi.mocked(readConfig).mockRejectedValueOnce(away);
    change(window);
    await written();
    expect(window.now()).toMatchObject({ status: "failed", keeps: true });
    expect(kept()).toHaveLength(1);
    // The lock that says that it lives goes with it.
    installPageLocks();
    await vi.advanceTimersByTimeAsync(waits);
  };

  it("is saved by the next window of this browser, once", async () => {
    await leave(({ update }) => {
      update(A, { settledAt: NOW, title: "Tides" });
      update(A, { title: "Tide Tables" });
    });
    const { load, now } = await openWindow();
    expect(rowOf(A)).toMatchObject({ settledAt: NOW, title: "Tide Tables" });
    expect(now().facts.get(A)?.settledAt).toBe(NOW);
    expect(kept()).toHaveLength(0);
    await load();
    expect(writeConfig).toHaveBeenCalledTimes(1);
  });

  it("is saved by a window that was open all the time, and waits while that cannot save either", async () => {
    installPageLocks();
    const other = await openWindow();
    await leave(({ update }) => update(A, { pinned: true }));
    vi.mocked(writeConfig).mockRejectedValueOnce(away);
    await other.load();
    expect(rowOf(A)).toBeUndefined();
    await other.load();
    expect(rowOf(A)).toMatchObject({ pinned: true });
    expect(other.now().facts.get(A)?.pinned).toBe(true);
  });

  it("is not laid over what somebody changed since, and the rest of it is saved", async () => {
    server = { [A]: { title: "Tides", later: 1 } };
    await leave(({ update }) => update(A, { title: "Mine", settledAt: NOW }));
    server = { [A]: { title: "Theirs", later: 1 } };
    const { now } = await openWindow();
    expect(rowOf(A)).toMatchObject({ title: "Theirs", settledAt: NOW, later: 1 });
    expect([...now().gaveWay]).toEqual([[A, "Renamed"]]);
  });

  it("stands where the next window is there at once: it was done now", async () => {
    await leave(({ update }) => update(A, { title: "Mine" }), 1000);
    server = { [A]: { title: "Theirs", pinned: true } };
    const { now } = await openWindow();
    expect(rowOf(A)).toMatchObject({ title: "Mine", pinned: true });
    expect(now().gaveWay.size).toBe(0);
  });

  it("is told by the next window where the one that found it is closed before somebody sees it", async () => {
    await leave(({ update }) => update(A, SETTLE));
    await elsewhere((other) => other.update(A, { pinned: true }));
    const { now } = await openWindow();
    expect([...now().gaveWay]).toEqual([[A, "Pinned"]]);
    installPageLocks();
    const next = await openWindow();
    expect([...next.now().gaveWay]).toEqual([[A, "Pinned"]]);
    await tell();
    installPageLocks();
    expect((await openWindow()).now().gaveWay.size).toBe(0);
  });

  /** What a window of another browser does meanwhile: it has a storage of its own. */
  const elsewhere = async (
    does: (window: Awaited<ReturnType<typeof openWindow>>) => unknown,
    after = 60_000,
  ): Promise<void> => {
    const ours = { ...localStorage };
    localStorage.clear();
    await vi.advanceTimersByTimeAsync(after);
    await does(await openWindow());
    await written();
    localStorage.clear();
    for (const [key, value] of Object.entries(ours)) localStorage.setItem(key, value);
  };
  const SETTLE = { settledAt: NOW, pinned: false, snoozedUntil: null };

  it("does not settle a thread that somebody pinned after that, and saves its title", async () => {
    await leave(({ update }) => {
      update(A, SETTLE);
      update(A, { title: "Tides" });
    });
    await elsewhere(({ update }) => update(A, { pinned: true, settledAt: null }));
    const { now } = await openWindow();
    const pinned = { pinned: true, settledAt: null, snoozedUntil: null, title: "Tides" };
    expect(rowOf(A)).toMatchObject(pinned);
    expect(now().facts.get(A)).toMatchObject(pinned);
    // What it was told is kept until somebody was.
    expect(kept()).toHaveLength(1);
    expect([...now().gaveWay]).toEqual([[A, "Pinned"]]);
    await tell();
    expect(kept()).toHaveLength(0);
  });

  it("does not settle a thread that somebody settled and brought back after that", async () => {
    await leave(({ update }) => update(A, SETTLE));
    await elsewhere(async ({ update }) => {
      const undo = update(A, { ...SETTLE, settledAt: NOW + 60_000 });
      await written();
      undo();
    });
    await openWindow();
    expect(rowOf(A)).toMatchObject({ pinned: false, settledAt: null, snoozedUntil: null });
  });

  it("settles a thread that somebody only read or renamed after that", async () => {
    await leave(({ update }) => update(A, SETTLE));
    await elsewhere(({ markSeen, update }) => {
      markSeen(A, 40, NOW);
      update(A, { title: "Tides" });
    });
    await openWindow();
    expect(rowOf(A)).toMatchObject({ settledAt: NOW, seenSeq: 40, title: "Tides" });
  });

  it("is read as an earlier version kept it, beside a row of that version", async () => {
    const was = { settledAt: null, pinned: true, snoozedUntil: null };
    const old = JSON.stringify({ [A]: { change: SETTLE, was } });
    server = { [A]: { ...NO_FACTS, pinned: true } };
    localStorage.setItem("swarm.facts.old", old);
    installPageLocks();
    await openWindow();
    expect(rowOf(A)).toMatchObject({ ...SETTLE, placedAt: NOW });
    // One that was changed by this version since stays.
    await elsewhere(async ({ update }) => {
      const undo = update(A, { pinned: true, settledAt: null });
      await written();
      undo();
      await written();
      update(A, { pinned: true, settledAt: null });
    });
    localStorage.setItem("swarm.facts.old", old);
    await openWindow();
    expect(rowOf(A)).toMatchObject(was);
  });

  it("is the later one of two that were closed, whichever is read first", async () => {
    for (const later of [1, 2]) {
      server = null;
      const acts = [SETTLE, { pinned: true, settledAt: null }];
      const left = acts.map((change, at) => ({
        [A]: { change: { ...change, placedAt: NOW + (at + 1 === later ? 9 : 1) }, was: {} },
      }));
      left.forEach((one, at) => {
        localStorage.setItem(`swarm.facts.${at}`, JSON.stringify(one));
      });
      installPageLocks();
      await openWindow();
      expect(rowOf(A)).toMatchObject(acts[later - 1] ?? {});
      expect(kept()).toHaveLength(0);
    }
  });

  it("gives way in a window that stayed open too, where it waited and somebody did more since", async () => {
    installPageLocks();
    const { load, now, update } = await openWindow();
    vi.mocked(readConfig).mockRejectedValueOnce(away);
    update(A, SETTLE);
    await written();
    await elsewhere((other) => other.update(A, { pinned: true, settledAt: null }));
    await load();
    expect(rowOf(A)).toMatchObject({ pinned: true, settledAt: null });
    expect(now().facts.get(A)).toMatchObject({ pinned: true, settledAt: null });
    // What is done now stands, whatever the clock of the other one said.
    server = { [A]: { ...NO_FACTS, pinned: true, placedAt: Date.now() + 60_000 } };
    update(A, SETTLE);
    await written();
    expect(rowOf(A)).toMatchObject(SETTLE);
  });

  it.each([
    ["pinned it", { pinned: true }],
    ["settled it and brought it back", {}],
  ])(
    "gives way in a window that stayed open to one who %s after that, by a clock that is behind",
    async (_, theirs) => {
      installPageLocks();
      const { load, now, update } = await openWindow();
      vi.mocked(readConfig).mockRejectedValueOnce(away);
      update(A, SETTLE);
      update(A, { title: "Tides" });
      await written();
      await vi.advanceTimersByTimeAsync(60_000);
      server = { [A]: { ...NO_FACTS, ...theirs, placedAt: NOW - 600_000 } };
      await load();
      const left = { ...NO_FACTS, ...theirs, title: "Tides", changedAt: expect.any(Number) };
      const named = { namedAt: NOW, namedBy: "here" };
      expect(rowOf(A)).toEqual({ ...left, ...named, placedAt: NOW - 600_000 });
      expect(now().facts.get(A)).toEqual(left);
    },
  );

  it("goes by what was known in a window that stayed open, also where a clock that is ahead placed the thread before", async () => {
    installPageLocks();
    const ahead = { ...NO_FACTS, pinned: true, placedAt: NOW + 600_000 };
    server = { [A]: ahead };
    const { load, update } = await openWindow();
    const settleAndWait = async () => {
      vi.mocked(readConfig).mockRejectedValueOnce(away);
      update(A, SETTLE);
      await written();
      await vi.advanceTimersByTimeAsync(60_000);
    };
    await settleAndWait();
    await load();
    expect(rowOf(A)).toMatchObject(SETTLE);
    await settleAndWait();
    server = { [A]: { ...ahead, placedAt: NOW + 700_000 } };
    await load();
    expect(rowOf(A)).toMatchObject({ pinned: true, settledAt: null });
  });

  it("gives way to what a window of an earlier version did since, which has no time", async () => {
    await leave(({ update }) => update(A, { pinned: true }));
    server = { [A]: { ...NO_FACTS, settledAt: NOW } };
    await openWindow();
    expect(rowOf(A)).toMatchObject({ pinned: false, settledAt: NOW });
  });

  it("stands in a window that stayed open where the act since is its own, whose reply was lost", async () => {
    installPageLocks();
    const { load, now, update } = await openWindow();
    await loseReply();
    update(A, { pinned: true });
    await written();
    expect(now().status).toBe("unknown");
    vi.mocked(readConfig).mockRejectedValueOnce(away);
    update(A, SETTLE);
    await written();
    await vi.advanceTimersByTimeAsync(60_000);
    await load();
    expect(rowOf(A)).toMatchObject(SETTLE);
  });

  it.each([
    ["stands", "before it", 0, SETTLE],
    ["gives way", "after it", 2000, { pinned: true, settledAt: null }],
  ])(
    "%s in a window that stayed open to what a closed one of this browser kept %s",
    async (_, __, late, stands) => {
      installPageLocks();
      const { load, update } = await openWindow();
      vi.mocked(readConfig).mockRejectedValueOnce(away);
      const change = { pinned: true, settledAt: null, placedAt: NOW + late };
      const left = { [A]: { change, was: { ...NO_FACTS, placedAt: null } } };
      localStorage.setItem("swarm.facts.closed", JSON.stringify(left));
      await vi.advanceTimersByTimeAsync(1000);
      update(A, SETTLE);
      await written();
      await vi.advanceTimersByTimeAsync(60_000);
      await load();
      expect(rowOf(A)).toMatchObject(stands);
    },
  );

  it.each([
    ["the older one", 0],
    ["the newer one", 1],
  ])(
    "is the later one of two windows that stayed open, where %s is back first",
    async (_, first) => {
      installPageLocks();
      const settles = await openWindow();
      const pins = await openWindow();
      goAway();
      settles.update(A, { ...SETTLE, title: "Tides" });
      await written();
      await vi.advanceTimersByTimeAsync(30_000);
      pins.update(A, { pinned: true, settledAt: null, title: "Tide Tables" });
      await written();
      await vi.advanceTimersByTimeAsync(30_000);
      comeBack();
      await (first === 0 ? settles : pins).load();
      await (first === 0 ? pins : settles).load();
      expect(rowOf(A)).toMatchObject({ pinned: true, settledAt: null, title: "Tide Tables" });
      // Nobody else did anything, and the person knows what they did last.
      expect([settles.now().gaveWay.size, pins.now().gaveWay.size]).toEqual([0, 0]);
    },
  );

  it("is the later one of two windows that stayed open, also within a moment", async () => {
    installPageLocks();
    const settles = await openWindow();
    const pins = await openWindow();
    goAway();
    settles.update(A, SETTLE);
    await vi.advanceTimersByTimeAsync(100);
    pins.update(A, { pinned: true, settledAt: null });
    await written();
    comeBack();
    await pins.load();
    await settles.load();
    expect(rowOf(A)).toMatchObject({ pinned: true, settledAt: null });
  });

  it("stands over the one before it, also where the clock was put back between them", async () => {
    const { update } = await openWindow();
    update(A, { pinned: true });
    await written();
    vi.setSystemTime(NOW - 3_600_000);
    update(A, SETTLE);
    await written();
    expect(rowOf(A)).toMatchObject(SETTLE);
  });

  it.each(["knew", "did not know"])(
    "stands over one of a clock that was ahead, whose time the storage lost, where the window %s it",
    async (how) => {
      const ahead = { ...NO_FACTS, pinned: true, placedAt: NOW + 3_600_000, placedBy: "here" };
      if (how === "knew") server = { [A]: ahead };
      installPageLocks();
      const { load, update } = await openWindow();
      server = { [A]: ahead };
      if (how === "knew") goAway();
      update(A, SETTLE);
      await written();
      if (how === "knew") {
        await vi.advanceTimersByTimeAsync(7_200_000);
        comeBack();
        await load();
      }
      expect(rowOf(A)).toMatchObject({ ...SETTLE, placedAt: NOW + 3_600_001 });
      // From there on the order holds.
      const other = await openWindow();
      other.update(A, { pinned: true, settledAt: null });
      await written();
      expect(rowOf(A)).toMatchObject({ pinned: true, settledAt: null });
    },
  );

  it("stands over an act before it in another window of this browser, which it never saw", async () => {
    installPageLocks();
    const settles = await openWindow();
    const pins = await openWindow();
    pins.update(A, { pinned: true });
    await written();
    goAway();
    await vi.advanceTimersByTimeAsync(600_000);
    settles.update(A, SETTLE);
    await written();
    await vi.advanceTimersByTimeAsync(60_000);
    comeBack();
    await settles.load();
    expect(rowOf(A)).toMatchObject(SETTLE);
  });

  it.each(["stays open", "is closed"])(
    "gives way as a name to one that somebody gave after it, where its window %s",
    async (how) => {
      server = { [A]: { ...NO_FACTS, title: "Tides" } };
      installPageLocks();
      let window = await openWindow();
      goAway();
      window.update(A, { title: "Older", pinned: true });
      await written();
      comeBack();
      await elsewhere(async ({ update }) => {
        update(A, { title: "Newer" });
        await written();
        // The name from before, given anew, is one too.
        if (how === "is closed") update(A, { title: "Tides" });
      });
      if (how === "is closed") {
        installPageLocks();
        window = await openWindow();
      } else await window.load();
      const title = how === "is closed" ? "Tides" : "Newer";
      expect(rowOf(A)).toMatchObject({ title, pinned: true });
      expect(window.now().facts.get(A)?.title).toBe(title);
      expect([...window.now().gaveWay]).toEqual([[A, "Renamed"]]);
    },
  );

  it("stands as a name over an earlier one of its own, whose reply was lost", async () => {
    server = { [A]: { ...NO_FACTS, title: "Tides" } };
    installPageLocks();
    const { load, update } = await openWindow();
    await loseReply();
    update(A, { title: "One" });
    await written();
    goAway();
    update(A, { title: "Two" });
    await written();
    await vi.advanceTimersByTimeAsync(60_000);
    comeBack();
    await load();
    expect(rowOf(A)).toMatchObject({ title: "Two" });
  });

  it.each([
    ["Settled", { settledAt: NOW }, { pinned: true, settledAt: null }],
    ["Snoozed", { snoozedUntil: NOW + 9e6 }, SETTLE],
    ["Pinned", { pinned: true, settledAt: null }, SETTLE],
    ["Changed", { pinned: false }, SETTLE],
  ])("is told where it gave way, with what was done elsewhere: %s", async (what, theirs, ours) => {
    installPageLocks();
    const { load, now, update } = await openWindow();
    goAway();
    update(A, ours);
    await written();
    comeBack();
    await elsewhere((other) => other.update(A, theirs));
    // The write that tells it failed: nothing is told twice, and nothing is forgotten.
    update("b", theirs);
    vi.mocked(writeConfig).mockRejectedValueOnce(away);
    await load();
    expect(now().gaveWay.size).toBe(0);
    await load();
    expect([...now().gaveWay]).toEqual([[A, what]]);
    expect(rowOf(A)).toMatchObject(theirs);
  });

  it("is told with what an earlier version did, which left no word, also under a later act that stands", async () => {
    installPageLocks();
    const { load, now, update } = await openWindow();
    goAway();
    update(A, { pinned: true });
    await vi.advanceTimersByTimeAsync(60_000);
    server = { [A]: { ...NO_FACTS, settledAt: NOW } };
    update(A, { snoozedUntil: NOW + 9e6, settledAt: null });
    comeBack();
    await load();
    expect(rowOf(A)).toMatchObject({ pinned: false, settledAt: null, snoozedUntil: NOW + 9e6 });
    expect([...now().gaveWay]).toEqual([[A, "Settled"]]);
  });

  it("is known beside the last act of each of eight other browsers, the newest first", async () => {
    installPageLocks();
    const { load, update } = await openWindow();
    for (let browser = 1; browser <= 10; browser++) {
      await elsewhere((other) => other.update(A, { pinned: browser % 2 === 0 }), 1000);
    }
    await load();
    update(A, SETTLE);
    await written();
    const { placedBy, placedOver } = Object(rowOf(A));
    expect(placedBy).toBe("here");
    expect(placedOver).toHaveLength(8);
    expect(placedOver).toMatchObject([
      { placedAs: "Pinned" },
      { placedAs: "Changed" },
      ...Array(6).fill({}),
    ]);
    const times = placedOver.map(({ placedAt }: { placedAt: number }) => placedAt);
    expect(times).toEqual(times.toSorted((a: number, b: number) => b - a));
  });

  it("is told of each thread until somebody was, also when they gave way one after the other", async () => {
    installPageLocks();
    const { load, now, update } = await openWindow();
    for (const id of [A, "b"]) {
      goAway();
      update(id, SETTLE);
      await written();
      comeBack();
      await elsewhere((other) => other.update(id, { pinned: true }));
      await load();
    }
    expect([...now().gaveWay.keys()]).toEqual([A, "b"]);
  });

  it("is not told where the other one did the same", async () => {
    installPageLocks();
    const { load, now, update } = await openWindow();
    goAway();
    update(A, { ...SETTLE, title: "Tides" });
    await written();
    comeBack();
    const theirs = { ...SETTLE, settledAt: NOW + 60_000 };
    await elsewhere((other) => other.update(A, { ...theirs, title: "Tides" }));
    await load();
    expect(rowOf(A)).toMatchObject(theirs);
    expect(now().gaveWay.size).toBe(0);
  });

  it("takes back what was undone, and is left alone while its window lives", async () => {
    server = { [A]: { title: "Tides" } };
    installPageLocks();
    const first = await openWindow();
    const undo = first.update(A, { pinned: true, title: "Mine" });
    await written();
    vi.mocked(readConfig).mockRejectedValueOnce(away);
    undo();
    await written();
    await openWindow();
    expect(rowOf(A)).toMatchObject({ pinned: true, title: "Mine" });
    installPageLocks();
    const { now } = await openWindow();
    expect(rowOf(A)).toMatchObject({ title: "Tides" });
    expect(now().facts.get(A)?.pinned).toBe(false);
  });

  it("leaves nothing to send once it is undone, also where the storage takes nothing", async () => {
    const { update } = await openWindow();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Full", "QuotaExceededError");
    });
    update(A, { pinned: true })();
    await written();
    expect(writeConfig).not.toHaveBeenCalled();
  });

  it("is told apart where the storage takes nothing", async () => {
    const { now, update } = await openWindow();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Full", "QuotaExceededError");
    });
    update(A, { pinned: true });
    expect(now().keeps).toBe(false);
    vi.mocked(Storage.prototype.setItem).mockRestore();
    await written();
    expect(now()).toMatchObject({ status: "ready", keeps: true });
  });
});

it("is one browser in every window, and gives itself a name for that", async () => {
  const names: unknown[] = [];
  for (const browser of [1, 1, 2]) {
    if (names.length === 0 || browser === 2) localStorage.clear();
    const { update } = await openWindow();
    update(A, { pinned: true });
    await written();
    names.push(Reflect.get(Object(rowOf(A)), "placedBy"));
  }
  expect(names[0]).toMatch(/^[0-9a-f]{8}$/);
  expect(names[1]).toBe(names[0]);
  expect(names[2]).not.toBe(names[0]);
});

describe("an undo", () => {
  it("changes nothing on the server when the facts could not be read", async () => {
    server = { [A]: { title: "Kept", pinned: true, seenSeq: 30 } };
    vi.mocked(readConfig).mockRejectedValueOnce(new Error("No Connection"));
    const { now, status, update } = await openWindow();
    expect(status).toBe("failed");
    update(A, { title: "X", pinned: true, settledAt: NOW })();
    expect(now().facts.get(A)).toMatchObject({ title: null, pinned: false, settledAt: null });
    await written();
    expect(server).toEqual({ [A]: { title: "Kept", pinned: true, seenSeq: 30 } });
    expect(now().facts.get(A)).toMatchObject({ title: "Kept", pinned: true });
  });

  it("sends nothing when its change was not sent, and shows what the server holds", async () => {
    const one = await openWindow();
    server = { [A]: { title: "Named" } };
    one.update(A, { title: "Oops" })();
    await written();
    expect(server).toEqual({ [A]: { title: "Named" } });
    expect(one.now().facts.get(A)?.title).toBe("Named");
    expect(writeConfig).not.toHaveBeenCalled();
  });

  it("gives back what the server held when the change was saved, readable or not", async () => {
    server = { [A]: { title: "T1" } };
    const { update } = await openWindow();
    const theirs = { title: { text: "T2" }, pinned: true };
    server = { [A]: theirs };
    const undo = update(A, { title: "T3", settledAt: NOW });
    await written();
    expect(rowOf(A)).toMatchObject({ title: "T3", settledAt: NOW });
    undo();
    await written();
    // To take it back is an act too, and has a time.
    expect(rowOf(A)).toEqual({
      ...theirs,
      namedAt: NOW + 400,
      namedBy: "here",
      placedAt: NOW + 400,
      placedBy: "here",
      placedAs: "Changed",
      changedAt: NOW + 800,
    });
  });

  it("sets what was seen back only where its change was sent", async () => {
    const { markSeen, update } = await openWindow();
    server = { [A]: { seenSeq: 30, seenAt: NOW } };
    markSeen(A, 10, NOW);
    update(A, { seenSeq: 20 })();
    await written();
    expect(rowOf(A)).toMatchObject({ seenSeq: 30 });
  });

  it("gives back one change after the other, also when both were saved at once", async () => {
    server = { [A]: { title: "Theirs" } };
    const { now, update } = await openWindow();
    const first = update(A, { title: "One" });
    const second = update(A, { title: "Two" });
    await written();
    second();
    expect(now().facts.get(A)?.title).toBe("One");
    first();
    expect(now().facts.get(A)?.title).toBe("Theirs");
    await written();
    expect(rowOf(A)).toMatchObject({ title: "Theirs" });
  });

  it("is not lost while its change is on its way", async () => {
    server = { [A]: { title: "Named", seenSeq: 3 } };
    const { now, update } = await openWindow();
    const taken = Promise.withResolvers<void>();
    vi.mocked(writeConfig).mockImplementationOnce(async (_, value) => {
      await taken.promise;
      server = structuredClone(value);
    });
    const undo = update(A, { title: "Oops", seenSeq: 9 });
    await written();
    undo();
    expect(now().facts.get(A)).toMatchObject({ title: "Named", seenSeq: 3 });
    taken.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(rowOf(A)).toMatchObject({ title: "Oops", seenSeq: 9 });
    expect(now().facts.get(A)).toMatchObject({ title: "Named", seenSeq: 3 });
    await written();
    expect(rowOf(A)).toMatchObject({ title: "Named", seenSeq: 3 });
  });

  it("leaves a name that another window gave since, and gives back the rest", async () => {
    server = { [A]: { title: "First", pinned: true } };
    const { now, update } = await openWindow();
    const undo = update(A, { title: "Mine", pinned: false });
    await written();
    server = { [A]: { ...Object(rowOf(A)), title: "Theirs" } };
    undo();
    await written();
    expect(rowOf(A)).toMatchObject({ title: "Theirs", pinned: true });
    expect(now().facts.get(A)).toMatchObject({ title: "Theirs", pinned: true });
    // Nothing of it waits to be written over a later name.
    server = { [A]: { ...Object(rowOf(A)), title: "Theirs Again" } };
    update(A, { settledAt: NOW });
    await written();
    expect(rowOf(A)).toMatchObject({ title: "Theirs Again", settledAt: NOW });
  });

  it("writes nothing when nothing of what it takes back is there any more", async () => {
    server = { [A]: { title: "First" } };
    const { now, update } = await openWindow();
    const undo = update(A, { title: "Mine" });
    await written();
    server = { [A]: { title: "Theirs", colour: "blue" } };
    vi.mocked(writeConfig).mockClear();
    undo();
    await written();
    expect(writeConfig).not.toHaveBeenCalled();
    expect(server).toEqual({ [A]: { title: "Theirs", colour: "blue" } });
    expect(now().facts.get(A)?.title).toBe("Theirs");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not stand in the way of a name that is given after it", async () => {
    server = { [A]: { title: "First" } };
    const { update } = await openWindow();
    const undo = update(A, { title: "Mine" });
    await written();
    server = { [A]: { title: "Theirs" } };
    undo();
    const again = update(A, { title: "Mine After All" });
    await written();
    expect(rowOf(A)).toMatchObject({ title: "Mine After All" });
    again();
    await written();
    // It gives back what the server held when its own change was saved.
    expect(rowOf(A)).toMatchObject({ title: "Theirs" });
  });

  it("leaves a newer name also when a change laid over it is undone first", async () => {
    server = { [A]: { title: "First" } };
    const { now, update } = await openWindow();
    const undo = update(A, { title: "Mine" });
    await written();
    undo();
    update(A, { title: "Never Sent" })();
    expect(now().facts.get(A)?.title).toBe("First");
    server = { [A]: { title: "Theirs" } };
    await written();
    expect(rowOf(A)).toMatchObject({ title: "Theirs" });
  });

  it("gives back one change after the other while the first of the two is on its way", async () => {
    server = { [A]: { title: "Theirs" } };
    const { now, update } = await openWindow();
    const first = update(A, { title: "One" });
    const second = update(A, { title: "Two" });
    await written();
    second();
    const taken = Promise.withResolvers<void>();
    vi.mocked(writeConfig).mockImplementationOnce(async (_, value) => {
      await taken.promise;
      server = structuredClone(value);
    });
    await written();
    first();
    taken.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(rowOf(A)).toMatchObject({ title: "One" });
    expect(now().facts.get(A)?.title).toBe("Theirs");
    await written();
    expect(rowOf(A)).toMatchObject({ title: "Theirs" });
  });

  it("sets what was seen back only where nobody has read further since", async () => {
    const { markSeen, now, update } = await openWindow();
    markSeen(A, 10, NOW);
    await written();
    const undo = update(A, { snoozedUntil: NOW + 9, seenSeq: 20 });
    await written();
    server = { [A]: { ...Object(rowOf(A)), seenSeq: 30 } };
    undo();
    markSeen(A, 15, NOW);
    await written();
    expect(rowOf(A)).toMatchObject({ snoozedUntil: null, seenSeq: 30 });
    expect(now().facts.get(A)?.seenSeq).toBe(30);
  });

  it.each(["stays open", "is closed"])(
    "takes back what the server took without a reply, where the window %s before it is saved",
    async (how) => {
      server = { [A]: { ...NO_FACTS, title: "Tides", pinned: true } };
      installPageLocks();
      const { load, now, update } = await openWindow();
      await loseReply();
      const undo = update(A, { settledAt: NOW, pinned: false, title: "Mine" });
      await written();
      expect(now().status).toBe("unknown");
      expect(rowOf(A)).toMatchObject({ settledAt: NOW, pinned: false, title: "Mine" });
      goAway();
      // One more try that does not reach the server leaves the doubt.
      await load();
      undo();
      const before = { settledAt: null, pinned: true, title: "Tides" };
      expect(now().facts.get(A)).toMatchObject(before);
      await written();
      await vi.advanceTimersByTimeAsync(60_000);
      comeBack();
      if (how === "is closed") {
        installPageLocks();
        await openWindow();
      } else await load();
      expect(rowOf(A)).toMatchObject(before);
      expect(kept()).toHaveLength(0);
    },
  );

  it.each([
    ["arrived", "Tides"],
    ["did not arrive, and somebody gave another name", "Theirs"],
  ])("gives back what a change was laid over, whose first write %s", async (how, before) => {
    server = { [A]: { ...NO_FACTS, title: "Tides" } };
    const { load, update } = await openWindow();
    await loseReply();
    const undo = update(A, { title: "Mine" });
    await written();
    if (how !== "arrived") server = { [A]: { ...NO_FACTS, title: "Theirs" } };
    // Within the time in which it stands.
    await load();
    expect(rowOf(A)).toMatchObject({ title: "Mine" });
    undo();
    await written();
    expect(rowOf(A)).toMatchObject({ title: before });
  });

  it("leaves what somebody did since to a thread whose change had lost its reply", async () => {
    const { load, now, update } = await openWindow();
    await loseReply();
    const undo = update(A, { settledAt: NOW });
    await written();
    goAway();
    undo();
    await written();
    server = { [A]: { ...NO_FACTS, pinned: true, placedAt: NOW, placedBy: "there" } };
    await vi.advanceTimersByTimeAsync(60_000);
    comeBack();
    await load();
    expect(rowOf(A)).toMatchObject({ pinned: true, placedBy: "there" });
    expect([...now().gaveWay]).toEqual([[A, "Pinned"]]);
  });

  it("sends nothing when the save of its change failed", async () => {
    server = { [A]: { title: "Named" } };
    const { now, update } = await openWindow();
    vi.mocked(writeConfig).mockRejectedValueOnce(new Error("No Connection"));
    const undo = update(A, { title: "Oops" });
    await written();
    server = { [A]: { title: "Named Again" } };
    undo();
    expect(kept()).toHaveLength(0);
    await written();
    expect(server).toEqual({ [A]: { title: "Named Again" } });
    expect(now()).toMatchObject({ status: "ready" });
  });
});
