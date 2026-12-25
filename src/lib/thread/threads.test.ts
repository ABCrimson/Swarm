import { describe, expect, it } from "vitest";
import {
  NO_FACTS,
  railOrder,
  sectionOf,
  type ThreadFacts,
  type ThreadSources,
  threadsOf,
} from "#lib/thread/threads";
import type { Worker } from "#store/types";
import { NOW, THREADS, threadRecording } from "#test/threads-fixture";

const recording = threadRecording();
const workers = new Map<string, Worker>(
  Object.values(THREADS)
    .filter(({ alive }) => alive)
    .map(({ id }) => [id, { id, state: "running", startedAt: "2026-12-24T12:00:00Z" }]),
);
const facts = new Map<string, ThreadFacts>(
  Object.values(THREADS).map(({ id, seenAt }) => [
    id,
    { ...NO_FACTS, seenSeq: seenAt === null ? 0 : recording.log.seqAt(seenAt) },
  ]),
);
const sources: ThreadSources = {
  recording,
  workers,
  listed: true,
  sessions: new Map(),
  sessionsListed: false,
  facts,
  queued: new Map(),
  streamedAt: new Map(),
  answered: new Set(),
  now: NOW,
};
const rows = threadsOf(sources);
const keyOf = new Map(Object.entries(THREADS).map(([key, { id }]): [string, string] => [id, key]));

describe("threadsOf", () => {
  it("joins the log and the workers into one row a thread", () => {
    expect(rows.size).toBe(25);
    expect(rows.get(THREADS.tides.id)).toMatchObject({
      title: "Offline Tide Tables",
      titleFrom: "worker",
      kind: "agent",
      provider: "claude_code",
      model: "claude-opus-5-6",
      tier: null,
      open: null,
      repoRoot: "/home/dev/src/almanac",
      baseCommit: "31aec663836a56f68c43fb5304371088879c31f7",
      parent: null,
      children: [],
    });
  });

  it("says a thread has ended only when somebody has said so", () => {
    expect(rows.get(THREADS.once.id)?.open).toBe(false);
    const early = threadsOf({ ...sources, listed: false });
    expect(early.get(THREADS.once.id)?.open).toBe(null);
    const silent = threadsOf({ ...sources, sessionsListed: true });
    expect(silent.get(THREADS.tides.id)?.open).toBe(false);
  });

  it("closes a thread whose agent is over while its shell still runs", () => {
    const { id } = THREADS.hebrew;
    const over = {
      seq: 500_000,
      ts: NOW,
      type: "agent_session_exited",
      payload: { workerId: id, exitCode: 0, signal: null },
    } as const;
    const after = threadsOf({ ...sources, recording: threadRecording([over]) });
    expect(after.get(id)?.open).toBe(false);
  });

  it("lists a live worker that the loaded log does not name", () => {
    const id = "0f4d3c2b-1a09-4877-a665-544332211000";
    const worker: Worker = { id, state: "running", startedAt: "2026-12-24T12:00:00Z" };
    const row = threadsOf({ ...sources, workers: new Map([...workers, [id, worker]]) }).get(id);
    expect(row).toMatchObject({ title: "0f4d3c2b", titleFrom: "id", kind: "unknown", open: null });
    expect(row?.status.kind).toBe("new");
  });

  it("keeps a row that says the same, and the map when every row does", () => {
    expect(threadsOf({ ...sources, now: NOW + 1000 }, rows)).toBe(rows);
    const { id } = THREADS.hebrew;
    const settled = new Map(facts).set(id, { ...NO_FACTS, settledAt: NOW });
    const next = threadsOf({ ...sources, facts: settled }, rows);
    expect(next).not.toBe(rows);
    expect(next.get(THREADS.tides.id)).toBe(rows.get(THREADS.tides.id));
    expect(next.get(id)).not.toBe(rows.get(id));
  });
});

describe("railOrder", () => {
  const keys = (ids: readonly string[] | undefined) => ids?.map((id) => keyOf.get(id));

  it("puts who needs you first, the one whose time runs out before the one that waits", () => {
    expect(keys(railOrder(rows, []).get("needs_you"))).toEqual([
      "backfill",
      "search-index",
      "loader",
      "stations",
    ]);
  });

  it("keeps the order on screen when a row is heard of again", () => {
    const held = [THREADS["search-index"].id, THREADS.backfill.id];
    expect(keys(railOrder(rows, held).get("needs_you"))).toEqual([
      "loader",
      "stations",
      "search-index",
      "backfill",
    ]);
  });

  it("names every section, in the order of the rail", () => {
    expect([...railOrder(new Map(), []).keys()]).toEqual([
      "needs_you",
      "working",
      "finished",
      "quiet",
      "settled",
    ]);
  });

  it("puts a settled thread away, whatever it did", () => {
    const row = rows.get(THREADS.loader.id);
    if (row === undefined) throw new Error("The fixture has no loader");
    expect(sectionOf(row)).toBe("needs_you");
    expect(sectionOf({ ...row, facts: { ...NO_FACTS, settledAt: NOW } })).toBe("settled");
  });
});
