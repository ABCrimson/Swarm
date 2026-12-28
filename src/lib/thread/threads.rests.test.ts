import { describe, expect, it } from "vitest";
import type { DomainEvent } from "#lib/event-bus";
import { foldLog } from "#lib/recorder/recording";
import { NO_FACTS, restsOn, type ThreadSources, threadsOf } from "#lib/thread/threads";

const ID = "00000000-0000-4000-8000-00000000000a";
const PARENT = "00000000-0000-4000-8000-00000000000b";
type Row = readonly [type: string, payload?: object, causeSeq?: number, originWorker?: string];

const started: readonly Row[] = [
  ["worker_spawned", { name: "Child" }, 1, PARENT],
  ["worktree_created", { branch: "b" }],
  ["agent_session_started", { provider: "codex", sessionKey: "k" }],
];
const asked: Row = ["agent_turn_requested", { requestId: "r", prompt: "Go", promptBytes: 2 }];
const begun: Row = ["agent_turn_dispatched", { turnId: "t", requestId: "r" }, 4];
const settled: Row = ["agent_turn_settled", { turnId: "t", status: "ok", durationMs: 5 }];
const exited: Row = ["agent_session_exited", { exitCode: 0 }];
const shellGone: Row = ["worker_state", { state: "error" }];
const killed: Row = ["worker_killed", {}, 1, PARENT];

/** What the row of a thread with these events rests on: the type of that event. */
function rests(
  rows: readonly Row[],
  {
    alive = true,
    seen = true,
    ...more
  }: Partial<ThreadSources> & {
    readonly alive?: boolean;
    readonly seen?: boolean;
  } = {},
): string | null {
  const events = rows.map(
    ([type, payload, causeSeq, originWorker], index): DomainEvent => ({
      seq: index + 1,
      ts: (index + 1) * 10,
      type,
      payload: { workerId: ID, ...payload },
      ...(causeSeq !== undefined && { causeSeq }),
      ...(originWorker !== undefined && { originWorker }),
    }),
  );
  const recording = foldLog(events, 1000);
  const row = threadsOf({
    recording,
    workers: new Map(
      alive ? [[ID, { id: ID, state: "running", startedAt: "2026-12-24T12:00:00Z" }]] : [],
    ),
    listed: true,
    sessions: new Map(),
    sessionsListed: false,
    facts: new Map([[ID, { ...NO_FACTS, seenSeq: seen ? events.length : 0 }]]),
    begun: new Map(),
    queued: new Map(),
    running: new Map(),
    streamedAt: new Map(),
    answered: new Map(),
    openInChats: new Set(),
    now: 1000,
    ...more,
  }).get(ID);
  if (row === undefined) throw new Error("No row");
  const seq = restsOn(row, recording);
  return seq === null ? null : (recording.log.find(seq)?.type ?? "Not In The Log");
}

describe("restsOn", () => {
  it.each<[string, readonly Row[], string]>([
    ["started and without a turn", started, "worker_spawned"],
    ["with a message that waits", [...started, asked], "agent_turn_requested"],
    ["that works", [...started, asked, begun], "agent_turn_requested"],
    ["that rests", [...started, asked, begun, settled], "agent_turn_settled"],
    ["stopped before its first turn", [...started, exited, killed], "worker_killed"],
    // Its process goes first, and that settles the turn.
    [
      "stopped in its turn",
      [
        ...started,
        asked,
        begun,
        [
          "agent_turn_settled",
          {
            turnId: "t",
            status: "error",
            error: "Process Exited Without A Receipt",
            cancelled: true,
          },
        ],
        exited,
        killed,
      ],
      "agent_turn_settled",
    ],
    [
      "stopped while it ran, with no end of it",
      [...started, asked, begun, killed],
      "worker_killed",
    ],
    [
      "stopped while it rested",
      [...started, asked, begun, settled, exited, killed],
      "worker_killed",
    ],
    [
      "whose agent and shell are gone",
      [...started, asked, begun, settled, exited, shellGone],
      "agent_turn_settled",
    ],
    ["that ended without a turn", [...started, exited, shellGone], "worker_state"],
  ])("is what tells of the state of a thread %s", (_, rows, type) => {
    expect(rests(rows)).toBe(type);
  });

  it("is the start of a thread that the server lost, and of which no end was recorded", () => {
    expect(rests([...started, exited], { alive: false })).toBe("worker_spawned");
  });

  it("is nothing where the log holds nothing of what the thread does now", () => {
    const running = new Map([[ID, { turn: "next", since: 900 }]]);
    expect(rests([...started, asked, begun, settled], { running })).toBeNull();
    expect(rests([...started.slice(1)])).toBeNull();
  });
});
