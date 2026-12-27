// A thread whose beginning the shared log lacks: what its own read learned of it stands in the
// list, and gives way to whatever is newer.

import { describe, expect, it } from "vitest";
import type { DomainEvent } from "#lib/event-bus";
import { foldLog, type Recording } from "#lib/recorder/recording";
import { type Beginning, beginningOf, modelOf } from "#lib/thread/beginning";
import { projectOf } from "#lib/thread/rail";
import { NO_FACTS, type ThreadRow, type ThreadSources, threadsOf } from "#lib/thread/threads";
import type { Worker } from "#store/types";

const ME = "963cca9c-9f1a-42e5-9b7e-6742c0c103ed";
const PARENT = "67680114-2e46-460b-ab6c-46e0bc102c25";
const T0 = 1_798_100_000_000;

function event(seq: number, type: string, payload: object = {}, more: object = {}): DomainEvent {
  return { seq, ts: T0 + seq * 1000, type, payload: { workerId: ME, ...payload }, ...more };
}
const spawned = event(1, "worker_spawned", { name: "Old Tides" }, { originWorker: PARENT });
const worktree = event(2, "worktree_created", {
  worktreePath: "/trees/old-tides",
  branch: "swarm/old-tides",
  repoRoot: "/src/tides",
  baseCommit: "31aec66",
});
const started = (seq: number, model: string, trustTier = "standard"): DomainEvent =>
  event(seq, "agent_session_started", { provider: "claude_code", model, trustTier, cwd: "/cwd" });
const turn = (seq: number, turnId: string): DomainEvent =>
  event(seq, "agent_turn_settled", { turnId, status: "ok", durationMs: 1 });
const moved = (seq: number, from: string, to: string, turnId?: string): DomainEvent =>
  event(seq, "agent_model_changed", {
    from,
    to,
    ...(turnId === undefined ? {} : { turnId, scope: "turn" }),
  });
const killed = event(900, "worker_killed");
const other = event(899, "worker_spawned", { workerId: PARENT, name: "Parent" });

/** What the thread's own read of `events` learned, after what it knew. */
function learned(events: readonly DomainEvent[], kept?: Beginning): Beginning {
  const lane = foldLog(events).lanes.get(ME) ?? null;
  return beginningOf(lane, events[0]?.originWorker ?? null, kept);
}
const OLD = [spawned, worktree, started(3, "claude-sonnet-5"), turn(5, "t1")];

/** The row of the thread, whose own read learned `begun`, where the shared log holds only `shared`. */
function rowIn(
  shared: readonly DomainEvent[],
  begun: Beginning | null,
  more: Partial<ThreadSources> = {},
): ThreadRow {
  const recording: Recording = {
    ...foldLog([...shared, other].sort((a, b) => a.seq - b.seq)),
    earlier: true,
  };
  const rows = threadsOf({
    recording,
    workers: new Map(),
    listed: true,
    sessions: new Map(),
    sessionsListed: false,
    facts: new Map(),
    begun: begun === null ? new Map() : new Map([[ME, begun]]),
    queued: new Map(),
    running: new Map(),
    streamedAt: new Map(),
    answered: new Map(),
    openInChats: new Set(),
    now: T0 + 1e6,
    ...more,
  });
  const row = rows.get(ME);
  if (row === undefined) throw new Error("the list has the thread");
  return row;
}

/** An agent that was started in the home folder: no folder was named for it. */
const atHome = event(3, "agent_session_started", {
  provider: "codex",
  model: "gpt-5.6",
  cwd: "/home/ada",
  inHome: true,
});

const CAPABILITIES = {
  partialDeltas: true,
  resume: true,
  nativeCost: false,
  permissionModes: ["standard"],
  cancelGranularity: "graceful" as const,
  interruptMidturn: true,
  worktreeAware: true,
  interactivePermissions: true,
};

describe("a thread in the home folder", () => {
  const home = { worktreePath: "/home/ada", inHome: true };

  it("says where it stands, and has no project, whoever tells of its start", () => {
    const row = rowIn([spawned, atHome], null);
    expect(row).toMatchObject(home);
    expect(projectOf(row)).toBeNull();
    expect(rowIn([killed], learned([spawned, atHome]))).toMatchObject(home);
    expect(rowIn([killed, turn(905, "t2")], learned([spawned, atHome]))).toMatchObject(home);
  });

  it("is told by the live session where the log that has its start is not here", () => {
    const session = {
      workerId: ME,
      provider: "codex" as const,
      sessionKey: "k",
      model: "gpt-5.6",
      cwd: "/home/ada",
      inHome: true,
      capabilities: CAPABILITIES,
    };
    const live = { listed: false, sessions: new Map([[ME, session]]) };
    expect(rowIn([turn(905, "t2")], null, live)).toMatchObject(home);
    const named = new Map([[ME, { ...session, cwd: "/src/tides", inHome: undefined }]]);
    const row = rowIn([turn(905, "t2")], null, { ...live, sessions: named });
    expect(row).toMatchObject({ worktreePath: "/src/tides", inHome: false });
    expect(projectOf(row)).toBe("/src/tides");
  });
});

describe("a thread whose beginning only its own read has", () => {
  it("is called and placed by it once nobody else tells of its worker", () => {
    expect(rowIn([killed], null)).toMatchObject({ title: "Older Thread", titleFrom: "log" });
    // What it was asked tells it from others until its name is read.
    const prompt = "\nMend the table\nof the tides";
    const asked = event(890, "agent_turn_requested", { requestId: "r9", prompt });
    const words = { title: "Mend the table", titleFrom: "log" };
    expect(rowIn([asked, killed], null)).toMatchObject(words);
    // A log that is here from its first event on has no name for it.
    const recording = foldLog([asked, killed]);
    expect(rowIn([], null, { recording })).toMatchObject({ ...words, titleFrom: "nothing" });
    expect(rowIn([killed], learned(OLD))).toMatchObject({
      title: "Old Tides",
      titleFrom: "worker",
      kind: "agent",
      provider: "claude_code",
      model: "claude-sonnet-5",
      tier: "standard",
      worktreePath: "/trees/old-tides",
      branch: "swarm/old-tides",
      repoRoot: "/src/tides",
      baseCommit: "31aec66",
      parent: PARENT,
      open: false,
    });
  });

  it("stands under the thread that started it, also when the loaded log and the list have nothing of it", () => {
    const recording = { ...foldLog([other, killed]), earlier: true };
    const all: ThreadSources = {
      recording,
      workers: new Map(),
      listed: true,
      sessions: new Map(),
      sessionsListed: false,
      facts: new Map(),
      begun: new Map([[ME, learned(OLD)]]),
      queued: new Map(),
      running: new Map(),
      streamedAt: new Map(),
      answered: new Map(),
      openInChats: new Set(),
      now: T0 + 1e6,
    };
    expect(threadsOf(all).get(PARENT)?.children).toEqual([ME]);
    const without = threadsOf({ ...all, recording: { ...foldLog([other]), earlier: true } });
    expect([...without.keys()]).toEqual([PARENT, ME]);
    expect(without.get(PARENT)?.children).toEqual([ME]);
  });

  it("says of its state only what the shared log says", () => {
    const late = event(898, "agent_block", { turnId: "t2", blockIndex: 0, kind: "text" });
    for (const shared of [[killed], [late], []]) {
      const list = { workers: new Map<string, Worker>([[ME, workerOf()]]) };
      const { status, unheard, open, lastSeq, lastAt } = rowIn(shared, null, list);
      expect(rowIn(shared, learned(OLD), list)).toMatchObject({
        status,
        unheard,
        open,
        lastSeq,
        lastAt,
      });
    }
  });

  it("gives way to a person's title, to the worker and to its live session", () => {
    const row = rowIn([killed], learned(OLD), {
      facts: new Map([[ME, { ...NO_FACTS, title: "Mine" }]]),
      workers: new Map([[ME, { ...workerOf(), name: "Now", branch: "now", repoRoot: "/now" }]]),
      sessions: new Map([
        [
          ME,
          {
            workerId: ME,
            provider: "codex",
            sessionKey: "k",
            model: "gpt-6-astra",
            cwd: "/w",
            trustTier: "write_enabled",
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
          },
        ],
      ]),
    });
    expect(row).toMatchObject({
      title: "Mine",
      titleFrom: "person",
      provider: "codex",
      model: "gpt-6-astra",
      tier: "write_enabled",
      branch: "now",
      repoRoot: "/now",
    });
  });

  it("is called what the list calls its worker, whatever its beginning said", () => {
    const list = { workers: new Map<string, Worker>([[ME, { ...workerOf(), name: "Now" }]]) };
    expect(rowIn([killed], learned(OLD), list)).toMatchObject({
      title: "Now",
      titleFrom: "worker",
    });
  });

  it("gives way to a later model and a later start", () => {
    const begun = learned(OLD);
    expect(rowIn([moved(800, "claude-sonnet-5", "claude-opus-5-6")], begun).model).toBe(
      "claude-opus-5-6",
    );
    expect(rowIn([started(800, "claude-opus-5-6", "read_only")], begun)).toMatchObject({
      model: "claude-opus-5-6",
      tier: "read_only",
      // The folder that an agent was started in is not the thread's worktree.
      worktreePath: "/trees/old-tides",
    });
    // The shared log lacks the last one of three, which the thread's own read has.
    const all = [...OLD, moved(6, "claude-sonnet-5", "m1"), moved(700, "m1", "m2")];
    expect(rowIn([moved(6, "claude-sonnet-5", "m1")], learned(all)).model).toBe("m2");
  });

  it("answers with the model of one turn in that turn alone", () => {
    const begun = learned([...OLD, moved(6, "claude-sonnet-5", "once", "t2"), turn(7, "t2")]);
    expect(rowIn([killed], begun).model).toBe("once");
    expect(rowIn([turn(800, "t3")], begun).model).toBe("claude-sonnet-5");
    // Its beginning told of the lasting one, which the shared log has no word of.
    const nameless = event(800, "agent_model_changed", { to: "x", turnId: "t3", scope: "turn" });
    expect(rowIn([nameless], begun).model).toBe("x");
    expect(rowIn([nameless, turn(801, "t4")], begun).model).toBe("claude-sonnet-5");
  });

  it("is told as a plain terminal, until something says that an agent runs in it", () => {
    const begun = learned([spawned, worktree]);
    const list = { workers: new Map<string, Worker>([[ME, workerOf()]]) };
    expect(rowIn([], null, list).kind).toBe("unknown");
    expect(rowIn([], begun, list).kind).toBe("terminal");
    expect(rowIn([event(800, "worker_input", { preview: "ls" })], begun, list).kind).toBe(
      "terminal",
    );
    expect(rowIn([started(800, "claude-sonnet-5")], begun, list).kind).toBe("agent");
    expect(rowIn([event(800, "agent_turn_requested", { requestId: "r" })], begun).kind).toBe(
      "agent",
    );
  });

  it("loses nothing to a later read that has less of it, and stays as small", () => {
    const once = [moved(6, "claude-sonnet-5", "once", "t2"), turn(7, "t2")];
    const whole = learned([...OLD, ...once]);
    const less = learned(once, whole);
    expect({ ...less, models: modelOf(less) }).toEqual({ ...whole, models: "once" });
    const many = Array.from({ length: 50 }, (_, i) => moved(10 + i, `m${i}`, `m${i + 1}`));
    expect(learned([...OLD, ...many], whole).models).toHaveLength(1);
  });
});

function workerOf(): Worker {
  return { id: ME, state: "running", startedAt: "2026-12-24T12:00:00Z" };
}
