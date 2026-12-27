import { describe, expect, it } from "vitest";
import type { DomainEvent } from "#lib/event-bus";
import { foldLog, LogFold, SILENT_AFTER_MS } from "#lib/recorder/recording";
import type { LiveSession } from "#lib/thread/live";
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
  begun: new Map(),
  queued: new Map(),
  running: new Map(),
  streamedAt: new Map(),
  answered: new Map(),
  openInChats: new Set(),
  now: NOW,
};
const rows = threadsOf(sources);

/** The live session of a thread, with a question that only the server's list holds. */
function sessionOf(workerId: string): LiveSession {
  return {
    workerId,
    provider: "codex",
    sessionKey: "key",
    model: "gpt-6-astra",
    cwd: "/w",
    capabilities: {
      partialDeltas: true,
      resume: true,
      nativeCost: false,
      permissionModes: [],
      cancelGranularity: "graceful",
      interruptMidturn: false,
      worktreeAware: true,
      interactivePermissions: true,
    },
    trustTier: "standard",
    openPermissions: [
      {
        requestId: "7",
        seq: 1_000_000,
        turnId: "t",
        tool: "commandExecution",
        input: { command: "pnpm migrate" },
        inputTruncated: false,
        askedAtMs: NOW,
      },
    ],
  };
}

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
      tier: "write_enabled",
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
    // The receipt of a message that came too late is no life of it.
    const error = "No Live Session For This Worker: gone";
    const receipt = {
      ...over,
      seq: 500_001,
      type: "agent_turn_settled",
      payload: { workerId: id, turnId: "late", status: "error", durationMs: 0, error },
    };
    const late = threadsOf({ ...sources, recording: threadRecording([over, receipt]) });
    expect(late.get(id)?.open).toBe(false);
    // Another agent in the same worker opens it again.
    const again = {
      ...over,
      seq: 500_001,
      type: "agent_session_started",
      payload: { ...sessionOf(id) },
    };
    const next = threadsOf({ ...sources, recording: threadRecording([over, again]) });
    expect(next.get(id)?.open).toBe(null);
  });

  it("lists a live worker that the loaded log does not name", () => {
    const id = "0f4d3c2b-1a09-4877-a665-544332211000";
    const worker: Worker = { id, state: "running", startedAt: "2026-12-24T12:00:00Z" };
    const row = threadsOf({ ...sources, workers: new Map([...workers, [id, worker]]) }).get(id);
    expect(row).toMatchObject({
      title: "Unnamed Thread",
      titleFrom: "nothing",
      kind: "unknown",
      open: null,
    });
    expect(row?.status.kind).toBe("new");
  });

  it("takes from the live session what it knows better than the log", () => {
    const { id } = THREADS.fresh;
    expect(rows.get(id)).toMatchObject({ kind: "agent", open: null });
    const sessions = new Map([[id, sessionOf(id)]]);
    expect(threadsOf({ ...sources, sessions }).get(id)).toMatchObject({
      kind: "agent",
      provider: "codex",
      model: "gpt-6-astra",
      tier: "standard",
      open: true,
      status: { kind: "needs_you", request: { seq: 1_000_000 } },
    });
    // A live worker that the log does not name is an agent once it has a session.
    const unknown = threadsOf({ ...sources, recording: null, sessions }).get(id);
    expect(unknown).toMatchObject({ kind: "agent", open: true });
  });

  it("knows from the log what an agent may do unasked, before a list names its session", () => {
    const { id } = THREADS.fresh;
    const started = (seq: number, trustTier?: string) => ({
      seq,
      ts: NOW,
      type: "agent_session_started",
      payload: { ...sessionOf(id), trustTier },
    });
    const tier = (...events: readonly DomainEvent[]) =>
      threadsOf({ ...sources, recording: threadRecording(events) }).get(id)?.tier;
    expect(tier(started(1_000_001, "restricted"))).toBe("restricted");
    // An older build started the last one, and did not say.
    expect(tier(started(1_000_001, "restricted"), started(1_000_002))).toBeNull();
  });

  it("counts the messages that wait, also those of another window", () => {
    const { id } = THREADS.fresh;
    const sent = (seq: number) => ({
      seq,
      ts: NOW + seq - 1_000_000,
      type: "agent_turn_requested",
      payload: { workerId: id, requestId: `r${seq}` },
    });
    const logged = threadRecording([sent(1_000_001), sent(1_000_002)]);
    const status = (more: Partial<ThreadSources>) =>
      threadsOf({ ...sources, recording: logged, ...more }).get(id)?.status;
    expect(status({})).toEqual({ kind: "queued", count: 2, since: NOW + 1 });
    // One was sent here, and is not in what is read yet.
    const queued = new Map([[id, { count: 3, since: NOW + 2 }]]);
    expect(status({ queued })).toEqual({ kind: "queued", count: 3, since: NOW + 1 });
    // A daemon that died left no ending.
    expect(status({ workers: new Map() })?.kind).not.toBe("queued");
  });

  it("hears what the log does not: the text on its way, an answer, a message that waits", () => {
    const kind = (id: string, more: Partial<ThreadSources>) =>
      threadsOf({ ...sources, ...more }).get(id)?.status.kind;
    const { tides, backfill, hebrew } = THREADS;
    const now = NOW + 2 * SILENT_AFTER_MS;
    expect(kind(tides.id, { now })).toBe("silent");
    expect(kind(tides.id, { now, streamedAt: new Map([[tides.id, now]]) })).toBe("working");
    const seq = recording.lanes.get(backfill.id)?.requests.at(-1)?.seq ?? 0;
    expect(kind(backfill.id, { answered: new Map([[seq, NOW]]) })).toBe("working");
    // The moment Claude Code denies it by itself.
    const late = 1_798_117_509_647;
    expect(kind(backfill.id, { now: late })).toBe("working");
    expect(kind(backfill.id, { now: late, openInChats: new Set([seq]) })).toBe("needs_you");
    const queued = new Map([[hebrew.id, { count: 1, since: NOW }]]);
    expect(kind(hebrew.id, { queued })).toBe("queued");
  });

  it("puts a person's title before the worker's, and the worker's own branch before the log's", () => {
    const { id } = THREADS.tides;
    const named = new Map(facts).set(id, { ...NO_FACTS, title: "Tides" });
    expect(threadsOf({ ...sources, facts: named }).get(id)).toMatchObject({
      title: "Tides",
      titleFrom: "person",
    });
    const worker: Worker = {
      id,
      state: "running",
      startedAt: "2026-12-24T12:00:00Z",
      branch: "swarm/other",
      worktreePath: "/w/other",
    };
    expect(threadsOf({ ...sources, workers: new Map([[id, worker]]) }).get(id)).toMatchObject({
      branch: "swarm/other",
      worktreePath: "/w/other",
    });
  });

  it("knows where the tree of a thread came from, also when the loaded log begins after that", () => {
    const { id } = THREADS.tides;
    const worker: Worker = {
      id,
      state: "running",
      startedAt: "2026-12-24T12:00:00Z",
      repoRoot: "/home/dev/src/tides",
      baseCommit: "deadbeef",
    };
    const listed = { ...sources, recording: foldLog([], NOW), workers: new Map([[id, worker]]) };
    expect(threadsOf(listed).get(id)).toMatchObject({
      repoRoot: "/home/dev/src/tides",
      baseCommit: "deadbeef",
    });
  });

  it("knows the newest thing heard of a thread", () => {
    const { id } = THREADS.tides;
    expect(rows.get(id)?.lastSeq).toBe(recording.lanes.get(id)?.heard.at(-1));
    expect(rows.get(id)?.lastSeq).toBeGreaterThan(recording.lanes.get(id)?.spawn ?? 0);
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

  it("keeps the row of a question that only the server's list holds, until it is another", () => {
    const { id } = THREADS.hebrew;
    const session = sessionOf(id);
    const listing = (one: LiveSession) => ({ ...sources, sessions: new Map([[id, one]]) });
    const asks = threadsOf(listing(session));
    expect(asks.get(id)?.status.kind).toBe("needs_you");
    expect(threadsOf(listing(session), asks)).toBe(asks);
    const [first] = session.openPermissions ?? [];
    if (first === undefined) throw new Error("The session asks nothing");
    const other = { ...session, openPermissions: [{ ...first, seq: 1_000_001 }] };
    expect(threadsOf(listing(other), asks)).not.toBe(asks);
  });

  it("is another map when a thread is gone, though every row left says the same", () => {
    const fewer = { ...sources, recording: null, workers: new Map([...workers].slice(1)) };
    const all = threadsOf({ ...sources, recording: null });
    const left = threadsOf(fewer, all);
    expect(left.size).toBe(all.size - 1);
  });
});

describe("a part of the log that could not be read", () => {
  const W = "w-1";
  const event = (seq: number, type: string, payload: object): DomainEvent => ({
    seq,
    ts: seq * 1000,
    type,
    payload: { workerId: W, ...payload },
  });
  const spawned = event(1, "worker_spawned", { name: "Tides" });
  const ls = { toolUseId: "c1", name: "Bash", input: { command: "ls" } };
  const called = event(2, "agent_tool_call", { turnId: "T1", ...ls });
  const settled = event(3, "agent_turn_settled", { turnId: "T1", status: "ok", durationMs: 1000 });
  const asked = event(3, "agent_permission_request", {
    turnId: "T1",
    requestId: "0",
    tool: "commandExecution",
    input: { itemId: "c9", threadId: "own", command: "ls" },
  });
  const live: Worker = { id: W, state: "running", startedAt: "2026-12-24T12:00:00Z" };
  const now = 10_000;
  function rowAfter(events: readonly DomainEvent[], torn: boolean, more?: Partial<ThreadSources>) {
    const fold = new LogFold();
    fold.append(events);
    const row = threadsOf({
      ...sources,
      recording: fold.snapshot(now, { torn }),
      workers: new Map([[W, live]]),
      facts: new Map([[W, { ...NO_FACTS, seenSeq: 3 }]]),
      now,
      ...more,
    }).get(W);
    if (row === undefined) throw new Error("No row");
    return row;
  }

  it.each([
    ["new", [spawned]],
    ["idle", [spawned, called, settled]],
    ["working", [spawned, called]],
  ])("leaves open whether a thread is still %s", (kind, events) => {
    const known = rowAfter(events, false);
    expect(known).toMatchObject({ status: { kind }, unheard: false });
    const row = rowAfter(events, true);
    expect(row).toMatchObject({ status: { kind }, unheard: true });
    expect(sectionOf(row)).toBe("quiet");
  });

  it("does not hide a question, a result nobody saw, or an end that is known", () => {
    expect(rowAfter([spawned, called, asked], true)).toMatchObject({
      status: { kind: "needs_you" },
      unheard: false,
    });
    expect(rowAfter([spawned, called, settled], true, { facts: new Map() })).toMatchObject({
      status: { kind: "finished" },
      unheard: false,
    });
    const gone = rowAfter([spawned, called, settled], true, { workers: new Map() });
    expect(gone).toMatchObject({ status: { kind: "ended" }, unheard: false });
  });

  it("says nothing of a thread that was heard since, by the log or by its text", () => {
    const fold = new LogFold();
    fold.append([spawned]);
    fold.append([{ ...called, seq: 9 }], true);
    const since = { recording: fold.snapshot(now) };
    expect(rowAfter([], false, since)).toMatchObject({ unheard: false });
    expect(rowAfter([spawned, called], true, { streamedAt: new Map([[W, now]]) }).unheard).toBe(
      false,
    );
  });

  it("holds the start of a live worker that the loaded part does not name", () => {
    const fold = new LogFold();
    fold.append([{ ...spawned, payload: { workerId: "w-2", name: "Other" } }]);
    const whole = fold.snapshot(now);
    expect(rowAfter([], false, { recording: whole }).unheard).toBe(false);
    const cut = fold.snapshot(now, { earlier: true });
    expect(rowAfter([], false, { recording: cut })).toMatchObject({
      status: { kind: "new" },
      unheard: true,
    });
  });
});

it("cannot write to a worker whose shell has exited, though the list still has it", () => {
  const id = "w-1";
  const [spawn, exit] = [
    { seq: 1, ts: 1, type: "worker_spawned", payload: { workerId: id, name: "Shell" } },
    { seq: 2, ts: 2, type: "worker_state", payload: { workerId: id, state: "error" } },
  ];
  const live: Worker = { id, state: "running", startedAt: "2026-12-24T12:00:00Z" };
  const row = (events: DomainEvent[]) =>
    threadsOf({ ...sources, recording: foldLog(events, 10), workers: new Map([[id, live]]) });
  expect(row([spawn]).get(id)?.open).toBe(null);
  expect(row([spawn, exit]).get(id)).toMatchObject({ open: false, status: { kind: "ended" } });
});

describe("railOrder", () => {
  const keys = (ids: readonly string[] | undefined) => ids?.map((id) => keyOf.get(id));

  it("puts the one whose time runs out before a newer one that waits, and else the newest first", () => {
    const [timed, waits] = [rows.get(THREADS.backfill.id), rows.get(THREADS["search-index"].id)];
    if (timed === undefined || waits === undefined) throw new Error("Nobody asks");
    const older = new Map([
      [waits.id, waits],
      [timed.id, { ...timed, lastAt: waits.lastAt - 1 }],
    ]);
    expect(keys(railOrder(older, []).get("needs_you"))).toEqual(["backfill", "search-index"]);
    const finished = railOrder(rows, []).get("finished") ?? [];
    const times = finished.map((id) => rows.get(id)?.lastAt ?? 0);
    expect(times.length).toBeGreaterThan(2);
    expect(times).toEqual(times.toSorted((a, b) => b - a));
  });

  it("puts a question before a failure, and a failure before a limit", () => {
    expect(keys(railOrder(rows, []).get("needs_you"))).toEqual([
      "backfill",
      "search-index",
      // It waits for the first.
      "columnar",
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
      "columnar",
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

  it("puts a settled thread away until it works, asks or ends a turn again", () => {
    const section = (key: keyof typeof THREADS, settledAt: number) => {
      const row = rows.get(THREADS[key].id);
      if (row === undefined) throw new Error(`The fixture has no ${key}`);
      return sectionOf({ ...row, facts: { ...NO_FACTS, settledAt } });
    };
    // How a turn ended is put away with it, and one that ends later is not.
    for (const [key, home] of [
      ["loader", "needs_you"],
      ["stations", "needs_you"],
      ["plans", "finished"],
    ] as const) {
      const { since } = rows.get(THREADS[key].id)?.status ?? { since: 0 };
      expect(section(key, since)).toBe("settled");
      expect(section(key, since - 1)).toBe(home);
    }
    expect(section("hebrew", 1)).toBe("settled");
    // One that works or asks cannot be put away.
    expect(section("backfill", NOW)).toBe("needs_you");
    expect(section("tides", NOW)).toBe("working");
  });
});
