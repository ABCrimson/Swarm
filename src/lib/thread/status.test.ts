import { describe, expect, it } from "vitest";
import type { OpenPermission } from "#lib/agent-events";
import { type Lane, SILENT_AFTER_MS } from "#lib/recorder/recording";
import { isLogged, type LiveSession } from "#lib/thread/live";
import {
  lastHeard,
  mostUrgent,
  nextChange,
  type StatusInput,
  threadStatus,
} from "#lib/thread/status";
import { NOW, THREADS, threadRecording } from "#test/threads-fixture";

const recording = threadRecording();

function laneOf(id: string): Lane {
  const lane = recording.lanes.get(id);
  if (lane === undefined) throw new Error(`The fixture has no thread ${id}`);
  return lane;
}

function input(lane: Lane | null, more: Partial<StatusInput> = {}): StatusInput {
  return {
    lane,
    alive: true,
    session: undefined,
    answered: new Map(),
    openInChat: new Set(),
    streamedAt: null,
    queued: null,
    running: null,
    seenSeq: 0,
    waitingOn: [],
    now: NOW,
    ...more,
  };
}

const LISTED: OpenPermission = {
  requestId: "7",
  seq: 1_000_000,
  turnId: "turn-7",
  tool: "commandExecution",
  input: { command: "pnpm migrate" },
  inputTruncated: false,
  askedAtMs: NOW - 60_000,
};

/** The live session of a thread; the status reads only its worker and its open questions. */
function session(workerId: string, openPermissions?: readonly OpenPermission[]): LiveSession {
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
    openPermissions,
  };
}

describe("threadStatus", () => {
  // What waits for a child or for its turn is an input here: `threads.family.test.ts` reads all 25.
  const { columnar: _, compactor: __, ...alone } = THREADS;

  it.each(Object.entries(alone))("reads %s as the design does", (_key, thread) => {
    const { alive, seenAt, status } = thread;
    const seenSeq = seenAt === null ? 0 : recording.log.seqAt(seenAt);
    expect(threadStatus(input(laneOf(thread.id), { alive, seenSeq })).kind).toBe(status);
  });

  it("names the request, and when Claude Code denies it by itself", () => {
    expect(threadStatus(input(laneOf(THREADS.backfill.id)))).toMatchObject({
      kind: "needs_you",
      deadline: 1_798_117_509_647,
      request: { requestId: "ddc47cfe-443d-41d9-95f9-287825edc2c4", tool: "Bash" },
    });
    expect(threadStatus(input(laneOf(THREADS["search-index"].id)))).toMatchObject({
      kind: "needs_you",
      deadline: null,
      request: { requestId: "0" },
    });
  });

  it("asks nobody past the deadline, once answered here, or for a worker that is gone", () => {
    const lane = laneOf(THREADS.backfill.id);
    const seq = lane.requests.at(-1)?.seq ?? 0;
    expect(threadStatus(input(lane, { now: 1_798_117_509_647 })).kind).toBe("working");
    expect(threadStatus(input(lane, { answered: new Map([[seq, NOW]]) })).kind).toBe("working");
    expect(threadStatus(input(lane, { alive: false })).kind).toBe("silent");
  });

  it("asks what the server lists and the loaded log does not hold", () => {
    const { id } = THREADS.hebrew;
    const listed = session(id, [LISTED]);
    for (const lane of [laneOf(id), null]) {
      expect(threadStatus(input(lane, { session: listed }))).toMatchObject({
        kind: "needs_you",
        since: LISTED.askedAtMs,
        deadline: null,
        request: { seq: 1_000_000, requestId: "7", worker: id, turn: "turn-7", outcome: "waiting" },
      });
    }
    const answered = new Map([[1_000_000, NOW]]);
    expect(threadStatus(input(laneOf(id), { session: listed, answered })).kind).toBe("finished");
  });

  it("asks what the log has not acknowledged, under a name that stays and is no other question's", () => {
    const { id } = THREADS.hebrew;
    const seqOf = (more: Partial<OpenPermission> = {}): number => {
      const is = threadStatus(
        input(laneOf(id), { session: session(id, [{ ...LISTED, seq: null, ...more }]) }),
      );
      if (is.kind !== "needs_you") throw new Error("It asks nothing");
      expect(isLogged(is.request)).toBe(false);
      expect(Number.isSafeInteger(is.request.seq)).toBe(true);
      return is.request.seq;
    };
    expect(seqOf()).toBe(seqOf());
    expect(new Set([seqOf(), seqOf({ requestId: "8" }), seqOf({ turnId: "turn-8" })]).size).toBe(3);
    expect(isLogged({ seq: LISTED.seq ?? 0 })).toBe(true);
  });

  it("works for a turn that only the live session runs, whatever the log ends with", () => {
    const running = { turn: "next", since: NOW - 5000 };
    const works = { kind: "working", since: NOW - 5000, sinceKnown: true, turn: null, call: null };
    for (const name of ["hebrew", "harmonics", "loader", "stations", "fresh"] as const) {
      expect(threadStatus(input(laneOf(THREADS[name].id), { running }))).toEqual(works);
    }
    expect(threadStatus(input(null, { running }))).toEqual(works);
    // The log's own end of that turn is newer, a worker that is gone runs nothing, and a question comes first.
    const lane = laneOf(THREADS.hebrew.id);
    const over = { turn: lane.turns.at(-1)?.id ?? "", since: 0 };
    expect(threadStatus(input(lane, { running: over })).kind).toBe("finished");
    expect(threadStatus(input(lane, { running, alive: false })).kind).not.toBe("working");
    expect(threadStatus(input(laneOf(THREADS.backfill.id), { running })).kind).toBe("needs_you");
  });

  it("asks nothing that the server's list does not hold", () => {
    const { id } = THREADS.backfill;
    expect(threadStatus(input(laneOf(id), { session: session(id, []) })).kind).toBe("working");
  });

  it("asks nothing of a session that takes no answers", () => {
    const { id } = THREADS.backfill;
    const live = session(id);
    const capabilities = { ...live.capabilities, interactivePermissions: false };
    const status = threadStatus(input(laneOf(id), { session: { ...live, capabilities } }));
    expect(status.kind).toBe("working");
  });

  it("stays working while text streams, and falls silent 15 minutes after the last of it", () => {
    const lane = laneOf(THREADS.tides.id);
    const last = lane.turns.at(-1)?.last ?? 0;
    const late = last + SILENT_AFTER_MS + 1;
    expect(threadStatus(input(lane, { now: late })).kind).toBe("silent");
    expect(threadStatus(input(lane, { now: late, streamedAt: late - 1000 })).kind).toBe("working");
  });

  it("calls nothing ended before the list of workers is in", () => {
    const { id, seenAt } = THREADS.forecast;
    const seenSeq = recording.log.seqAt(seenAt);
    expect(threadStatus(input(laneOf(id), { alive: null, seenSeq })).kind).toBe("idle");
    expect(threadStatus(input(laneOf(id), { alive: false, seenSeq })).kind).toBe("ended");
    expect(threadStatus(input(null)).kind).toBe("new");
  });
});

describe("mostUrgent and nextChange", () => {
  it("puts a question before a failure and work before rest", () => {
    expect(mostUrgent(["idle", "failed", "needs_you"])).toBe("needs_you");
    expect(mostUrgent(["finished", "working"])).toBe("working");
    expect(mostUrgent([])).toBe("idle");
  });

  it("wakes for the nearest deadline, and looks again while only text keeps a turn alive", () => {
    const asks = threadStatus(input(laneOf(THREADS.backfill.id)));
    const works = threadStatus(input(laneOf(THREADS.tides.id)));
    expect(nextChange([works, asks], NOW)).toBe(1_798_117_509_647);
    const late = NOW + 2 * SILENT_AFTER_MS;
    expect(nextChange([works], late)).toBe(late + 60_000);
    expect(nextChange([threadStatus(input(null))], NOW)).toBeNull();
  });
});

describe("lastHeard", () => {
  const { tides } = THREADS;
  const working = threadStatus(input(laneOf(tides.id)));

  it("says of what ran when the server was heard last only that", () => {
    expect(working.kind).toBe("working");
    expect(lastHeard(working, null)).toBe(working);
    expect(lastHeard(working, NOW - 5_000)).toEqual({
      kind: "silent",
      since: NOW - 5_000,
      turn: "turn" in working ? working.turn : null,
    });
    // A server that this window never heard: what the log says of it is all there is.
    expect(lastHeard(working, 0)).toMatchObject({ kind: "silent", since: working.since });
  });

  it("leaves what is over as it is", () => {
    const rests = { kind: "idle", since: NOW } as const;
    expect(lastHeard(rests, NOW)).toBe(rests);
  });
});
