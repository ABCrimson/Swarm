import { beforeEach, describe, expect, it, vi } from "vitest";
import { readConfig, writeConfig } from "#lib/tauri";
import { NO_FACTS } from "#lib/thread/threads";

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
  await loadThreadFacts();
  return { load: loadThreadFacts, now: useThreadFacts.getState, ...useThreadFacts.getState() };
}
const written = () => vi.advanceTimersByTimeAsync(400);

beforeEach(() => {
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
        { [A]: { ...NO_FACTS, title: "Tides", pinned: true, changedAt: NOW + 400 } },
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
    const { update } = await openWindow();
    update(A, { pinned: true });
    await written();
    const ids = Object.keys(Object(server));
    expect(ids).toHaveLength(2000);
    expect(ids).toEqual(expect.arrayContaining([A, "row-0", "row-1", "row-2099"]));
    expect(ids).not.toContain("row-2");
  });
});
