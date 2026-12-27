// What the log's own words of a start, a message and a wait say in the list of threads.

import { describe, expect, it } from "vitest";
import type { DomainEvent } from "#lib/event-bus";
import { foldLog, LogFold } from "#lib/recorder/recording";
import {
  NO_FACTS,
  needing,
  railOrder,
  sectionOf,
  type ThreadRow,
  type ThreadSources,
  threadsOf,
} from "#lib/thread/threads";
import type { Worker } from "#store/types";
import { NOW, THREADS, threadEvents, threadRecording } from "#test/threads-fixture";

const recording = threadRecording();
const running = (ids: readonly string[]) =>
  new Map<string, Worker>(
    ids.map((id) => [id, { id, state: "running", startedAt: "2026-12-24T12:00:00Z" }]),
  );
const sources: ThreadSources = {
  recording,
  workers: running(Object.values(THREADS).flatMap(({ id, alive }) => (alive ? [id] : []))),
  listed: true,
  sessions: new Map(),
  sessionsListed: false,
  facts: new Map(
    Object.values(THREADS).map(({ id, seenAt }) => [
      id,
      { ...NO_FACTS, seenSeq: seenAt === null ? 0 : recording.log.seqAt(seenAt) },
    ]),
  ),
  begun: new Map(),
  queued: new Map(),
  running: new Map(),
  streamedAt: new Map(),
  answered: new Map(),
  openInChats: new Set(),
  now: NOW,
};
const rows = threadsOf(sources);
function rowIn(list: ReadonlyMap<string, ThreadRow>, id: string): ThreadRow {
  const row = list.get(id);
  if (row === undefined) throw new Error(`no row ${id}`);
  return row;
}
const { columnar, compactor, backfill, writer } = THREADS;

const P = "00000000-0000-4000-8000-0000000000aa";
const C = "00000000-0000-4000-8000-0000000000bb";
type Row = readonly [worker: string, type: string, payload?: object, more?: Partial<DomainEvent>];
/** The rows of a small log of its own, all alive and one second apart. */
function small(
  log: readonly Row[],
  more: Partial<ThreadSources> = {},
): ReadonlyMap<string, ThreadRow> {
  const events = log.map(
    ([workerId, type, payload, envelope], i): DomainEvent => ({
      seq: i + 1,
      ts: (i + 1) * 1000,
      type,
      payload: { workerId, ...payload },
      ...envelope,
    }),
  );
  return threadsOf({
    ...sources,
    recording: foldLog(events, 9000),
    workers: running([P, C]),
    now: 9000,
    ...more,
  });
}

describe("the list of threads, from a log that says what happened", () => {
  it.each(Object.entries(THREADS))("reads %s as the design does", (_, { id, status }) => {
    expect(rowIn(rows, id).status.kind).toBe(status);
  });

  it("knows who started whom, and marks a parent by the most urgent of its family", () => {
    const parent = rowIn(rows, columnar.id);
    expect(parent.children).toHaveLength(4);
    expect(rowIn(rows, compactor.id).parent).toBe(columnar.id);
    expect(rowIn(rows, backfill.id).parent).toBe(columnar.id);
    // Its open call names three of the four.
    const { status } = parent;
    if (status.kind !== "waiting") throw new Error(status.kind);
    expect(status.on).toHaveLength(3);
    expect(parent.children).toEqual(expect.arrayContaining([...status.on]));
    expect(parent.family).toBe("needs_you");
    expect(sectionOf(parent)).toBe("needs_you");
    // Whoever asks comes before whoever waits for the one who asks.
    const order = railOrder(rows, []).get("needs_you") ?? [];
    expect(order.indexOf(backfill.id)).toBeLessThan(order.indexOf(columnar.id));
    // Nobody can do anything for the one who only waits, so it is not counted.
    const ids = needing(rows, railOrder(rows, [])).map(({ id }) => id);
    expect(ids).toEqual(order.filter((id) => id !== columnar.id));
  });

  it.each([
    [
      ["search-index", "loader", "stations"],
      ["backfill", "search-index", "columnar", "loader", "stations"],
    ],
    [["search-index"], ["backfill", "loader", "stations", "search-index", "columnar"]],
    // As in a list that is made anew, a failure comes after what a child asks.
    [
      ["loader", "stations"],
      ["backfill", "search-index", "columnar", "loader", "stations"],
    ],
    // On screen already, it keeps its place.
    [
      ["columnar", "search-index"],
      ["backfill", "loader", "stations", "columnar", "search-index"],
    ],
  ] as const)("a parent comes in behind whoever asks: %j on screen", (held, order) => {
    const idsOf = (keys: readonly (keyof typeof THREADS)[]) => keys.map((key) => THREADS[key].id);
    expect(railOrder(rows, idsOf(held)).get("needs_you")).toEqual(idsOf(order));
  });

  it("counts a parent that failed itself, whatever its child asks", () => {
    const list = small([
      [P, "worker_spawned", { name: "Parent" }],
      [C, "worker_spawned", { name: "Child" }, { originWorker: P }],
      [P, "agent_turn_settled", { turnId: "p", status: "error", durationMs: 1, error: "Boom" }],
      [C, "agent_permission_request", { turnId: "c", requestId: "r", tool: "Bash", input: {} }],
    ]);
    expect(rowIn(list, P)).toMatchObject({ family: "needs_you", status: { kind: "failed" } });
    expect(needing(list, railOrder(list, [])).map(({ id }) => id)).toEqual([C, P]);
  });

  it("asks nothing for a child that was put away", () => {
    const facts = new Map(sources.facts).set(backfill.id, { ...NO_FACTS, settledAt: NOW });
    expect(rowIn(threadsOf({ ...sources, facts }), columnar.id).family).toBe("working");
  });

  it("puts a family away until one of it asks, works or ends a turn after that", () => {
    const start: readonly Row[] = [
      [P, "worker_spawned", { name: "Parent" }],
      [C, "worker_spawned", { name: "Child" }, { originWorker: P }],
    ];
    const ran = (turnId: string): Row => [
      C,
      "agent_turn_settled",
      { turnId, status: "error", durationMs: 1, error: "Boom" },
    ];
    const section = (settledAt: number, ...log: readonly Row[]) => {
      const facts = new Map([[P, { ...NO_FACTS, settledAt }]]);
      return sectionOf(rowIn(small([...start, ...log], { facts }), P));
    };
    expect(section(3000, ran("t"))).toBe("settled");
    expect(section(2999, ran("t"))).toBe("needs_you");
    expect(section(9000, [C, "agent_block", { turnId: "t", kind: "text", content: "Hm" }])).toBe(
      "working",
    );
  });

  it("says what a child asks though a part of the log is missing, and nothing of one not heard of", () => {
    const events = threadEvents.filter(({ payload }) => {
      const { workerId } = payload as { readonly workerId?: unknown };
      return workerId === columnar.id || workerId === backfill.id || workerId === writer.id;
    });
    const fold = new LogFold();
    fold.append(events);
    const torn = threadsOf({ ...sources, recording: fold.snapshot(NOW, { torn: true }) });
    expect(rowIn(torn, columnar.id)).toMatchObject({ unheard: true, family: "needs_you" });
    expect(sectionOf(rowIn(torn, columnar.id))).toBe("needs_you");
    expect(rowIn(torn, writer.id).unheard).toBe(true);
    const facts = new Map(sources.facts).set(backfill.id, { ...NO_FACTS, settledAt: NOW });
    const quiet = threadsOf({ ...sources, facts, recording: fold.snapshot(NOW, { torn: true }) });
    expect(rowIn(quiet, columnar.id).family).toBe("waiting");
    expect(sectionOf(rowIn(quiet, columnar.id))).toBe("quiet");
  });

  it("needs you while a sub-agent's question is open, though its own turn is done", () => {
    const child = { turnId: "child", requestId: "r", tool: "commandExecution" };
    const rows = small([
      [P, "agent_session_started", { provider: "codex", sessionKey: "own" }],
      [P, "agent_turn_requested", { requestId: "a" }],
      [P, "agent_turn_dispatched", { turnId: "t", requestId: "a" }, { causeSeq: 2 }],
      [P, "agent_permission_request", { ...child, input: { threadId: "other", turnId: "child" } }],
      [P, "agent_turn_settled", { turnId: "t", requestId: "a", status: "ok" }, { causeSeq: 2 }],
    ]);
    expect(rowIn(rows, P).status.kind).toBe("needs_you");
  });

  it("waits only for the children that its open call names", () => {
    const start: readonly Row[] = [
      [P, "worker_spawned", { name: "Parent" }],
      [C, "worker_spawned", { name: "Child" }, { originWorker: P }],
    ];
    const call = (name: string, input: object): Row => [
      P,
      "agent_tool_call",
      { turnId: "t", toolUseId: "c", name, input },
    ];
    const kind = (...log: readonly Row[]) => rowIn(small([...start, ...log]), P).status.kind;
    expect(kind(call("mcp__swarm__wait_for_workers", { workers: ["Child"] }))).toBe("waiting");
    expect(kind(call("mcp__swarm__wait_for_workers", { workers: [C] }))).toBe("waiting");
    expect(kind(call("mcp__swarm__wait_for_workers", { workers: ["Somebody"] }))).toBe("working");
    expect(kind(call("mcp__swarm__wait_for_workers", {}))).toBe("working");
    // Nobody has a name that is none.
    expect(kind(call("mcp__swarm__wait_for_workers", { workers: [null] }))).toBe("working");
    expect(kind(call("Bash", { workers: ["Child"] }))).toBe("working");
  });

  it("keeps its rows, and the map, while they say the same", () => {
    expect(threadsOf({ ...sources, now: NOW + 1000 }, rows)).toBe(rows);
  });
});
