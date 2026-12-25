// Permission questions of Codex sub-agents. The adapter drops a sub-agent
// thread's items and turns (`is_own_thread`, `agent/codex/reader.rs`) and
// passes its approval requests on: a request then names a turn that no other
// event will name. The rows here have the shapes that reader writes.

import { describe, expect, it } from "vitest";
import type { DomainEvent } from "#lib/event-bus";
import { asOf } from "#lib/recorder/as-of";
import { needs } from "#lib/recorder/digest";
import { foldLog, LogFold } from "#lib/recorder/recording";
import { needLine, stateLine } from "#lib/recorder/words";

const WORKER = "00000000-0000-4000-8000-00000000000a";
const OWN = "019a7c00-0000-7000-8000-000000000001";
const CHILD = "019a7c00-0000-7000-8000-000000000002";
const TURN = "019a7c00-0000-7000-8000-0000000000a1";
const CHILD_TURN = "019a7c00-0000-7000-8000-0000000000b1";
const NEXT_TURN = "019a7c00-0000-7000-8000-0000000000a2";
const MINUTE = 60_000;

type Row = readonly [type: string, payload: object];
const log = (...rows: Row[]): DomainEvent[] =>
  rows.map(([type, payload], i) => ({
    seq: i + 1,
    ts: (i + 1) * 1000,
    type,
    payload: { workerId: WORKER, ...payload },
  }));

const spawned: Row = ["worker_spawned", { name: "Search Index" }];
const session: Row = [
  "agent_session_started",
  {
    provider: "codex",
    sessionKey: OWN,
    model: "gpt-5.6-codex",
    cwd: "/work",
    capabilities: { nativeCost: false },
  },
];
const call = (id = "cmd-1", turnId = TURN): Row => [
  "agent_tool_call",
  { turnId, toolUseId: id, name: "commandExecution", input: { command: "ls", cwd: "/work" } },
];
const ask = (threadId: string, turnId: string, itemId = "cmd-9"): Row => [
  "agent_permission_request",
  {
    turnId,
    requestId: "7",
    tool: "commandExecution",
    input: {
      kind: "command",
      threadId,
      turnId,
      itemId,
      startedAtMs: 1_790_201_250_000,
      reason: null,
      command: "pnpm migrate",
      cwd: "/work",
    },
    suggestedDecision: null,
    denialSubclass: null,
    message: null,
  },
];
const settled = (turnId = TURN): Row => [
  "agent_turn_settled",
  { turnId, status: "ok", error: null, costUsd: null, usage: null, durationMs: 900 },
];
/** The collaboration item of the worker's own thread, forwarded whole. */
const collab = (tool: string, status: string): Row => [
  "agent_block",
  {
    turnId: TURN,
    blockIndex: 3,
    kind: "collabAgentToolCall",
    content: {
      type: "collabAgentToolCall",
      id: "collab-1",
      tool,
      status: "completed",
      senderThreadId: OWN,
      receiverThreadIds: [CHILD],
      prompt: null,
      agentsStates: { [CHILD]: { status, message: null } },
    },
  },
];
const gone: Row = ["agent_session_exited", { exitCode: 0, signal: null }];

const waitingIn = (...rows: Row[]) => needs(foldLog(log(...rows))).waiting.length;
const stateIn = (...rows: Row[]) => {
  const recording = foldLog(log(...rows));
  const [lane] = asOf(recording, { at: recording.to }).lanes;
  if (lane === undefined) throw new Error("no lane");
  return lane;
};

describe("a question of a Codex sub-agent", () => {
  it("opens no turn of its own, and waits while the worker's turn runs", () => {
    const recording = foldLog(log(spawned, session, call(), ask(CHILD, CHILD_TURN)));
    expect([...recording.turns.keys()]).toEqual([TURN]);
    expect(recording.requests.get(4)).toMatchObject({
      outcome: "waiting",
      turn: TURN,
      subagent: CHILD,
    });
    expect(needs(recording).waiting).toHaveLength(1);
    // It waits for as long as it takes, and its worker is not silent meanwhile.
    const later = { at: recording.to + 60 * MINUTE };
    expect(needs(recording, later)).toMatchObject({ waiting: [{}], others: [] });
  });

  it("does not leave the worker waiting once its own turn has finished", () => {
    const rows = [spawned, session, call(), ask(CHILD, CHILD_TURN), settled()];
    expect(waitingIn(...rows)).toBe(0);
    expect(stateIn(...rows)).toMatchObject({ state: "idle", turn: { id: TURN } });
  });

  it("is still told when nothing says how it ended: the sub-agent can outlive that turn", () => {
    const rows = [spawned, session, call(), ask(CHILD, CHILD_TURN), settled()];
    const recording = foldLog(log(...rows));
    const { others } = needs(recording);
    expect(others.map((need) => needLine(recording, need, recording.to))).toEqual([
      "Search Index's Subagent Asked You, No Answer Is Recorded",
    ]);
    // Not of a worker that is gone, nor after the person gave it another turn.
    expect(needs(recording, { live: new Set() }).others).toEqual([]);
    expect(needs(foldLog(log(...rows, gone))).others).toEqual([]);
    expect(needs(foldLog(log(...rows, call("cmd-2", NEXT_TURN)))).others).toEqual([]);
  });

  it("waits when it is asked after the worker's own turn, until the next one ends", () => {
    const rows = [spawned, session, call(), settled(), ask(CHILD, CHILD_TURN)];
    expect(stateIn(...rows)).toMatchObject({ state: "waiting", turn: null });
    expect(waitingIn(...rows, call("cmd-2", NEXT_TURN))).toBe(1);
    expect(waitingIn(...rows, call("cmd-2", NEXT_TURN), settled(NEXT_TURN))).toBe(0);
    expect(waitingIn(...rows, gone)).toBe(0);
    expect(waitingIn(...rows, ["worker_killed", {}])).toBe(0);
  });

  it.each(["completed", "errored", "interrupted", "shutdown", "notFound"])(
    "ends with the sub-agent, which the worker's own thread reports as %s",
    (status) => {
      const rows = [spawned, session, call(), ask(CHILD, CHILD_TURN), collab("wait", status)];
      const recording = foldLog(log(...rows));
      expect(recording.requests.get(4)).toMatchObject({ outcome: "abandoned", endSeq: 5 });
      expect(needs(recording).waiting).toEqual([]);
      expect(needs(foldLog(log(...rows, settled()))).others).toEqual([]);
    },
  );

  it("ends with a sub-agent whose activity is reported, also after the worker's turn", () => {
    const activity = (kind: string): Row => [
      "agent_block",
      {
        turnId: NEXT_TURN,
        blockIndex: 0,
        kind: "subAgentActivity",
        content: { type: "subAgentActivity", id: "a", agentThreadId: CHILD, agentPath: "/a", kind },
      },
    ];
    const rows = [spawned, session, call(), ask(CHILD, CHILD_TURN)];
    expect(waitingIn(...rows, activity("interacted"))).toBe(1);
    const late = foldLog(log(...rows, settled(), activity("completed")));
    expect(late.requests.get(4)?.outcome).toBe("abandoned");
  });

  it("goes on waiting while the sub-agent is reported at work", () => {
    const rows = [spawned, session, call(), ask(CHILD, CHILD_TURN)];
    expect(waitingIn(...rows, collab("spawnAgent", "pendingInit"))).toBe(1);
    expect(waitingIn(...rows, collab("wait", "running"))).toBe(1);
  });
});

describe("a question of the worker's own thread", () => {
  it("is its turn's, and is given up with it", () => {
    const recording = foldLog(log(spawned, session, ask(OWN, TURN), settled()));
    expect(recording.requests.get(3)).toMatchObject({
      turn: TURN,
      subagent: null,
      outcome: "abandoned",
    });
    expect(needs(recording).others).toEqual([]);
  });

  it("is told from a sub-agent's by its turn when the session's start is not loaded", () => {
    const own = foldLog(log(ask(OWN, TURN, "cmd-1"), call("cmd-2"), settled()));
    expect(own.requests.get(1)).toMatchObject({ turn: TURN, subagent: null, outcome: "abandoned" });
    expect(own.moments[0]).toMatchObject({ kind: "asked", turn: TURN });
    const after = foldLog(log(call("cmd-1"), ask(OWN, TURN, "cmd-1"), settled()));
    expect(after.requests.get(2)).toMatchObject({
      subagent: null,
      call: "cmd-1",
      outcome: "abandoned",
    });
    const child = foldLog(log(ask(CHILD, CHILD_TURN), call(), settled()));
    expect(child.requests.get(1)).toMatchObject({ subagent: CHILD, outcome: "unanswered" });
    expect([...child.turns.keys()]).toEqual([TURN]);
    expect(waitingIn(ask(OWN, TURN))).toBe(1);
  });

  it("is told from a sub-agent's once its turn is heard of, when it began in a gap", () => {
    const fold = new LogFold();
    fold.append(log(call()));
    const [, , ...rest] = log(call(), call(), ask(OWN, NEXT_TURN), call("cmd-2", NEXT_TURN));
    fold.append(rest, true);
    const { requests, turns } = fold.snapshot();
    expect(requests.get(3)).toMatchObject({ turn: NEXT_TURN, subagent: null, outcome: "waiting" });
    expect(turns.get(TURN)?.outcome).toBe("lost");
  });

  it("is the same once the session's start is loaded", () => {
    const rows = log(spawned, session, call(), ask(CHILD, CHILD_TURN), settled());
    const fold = new LogFold();
    fold.append(rows.slice(3));
    fold.prepend(rows.slice(0, 3), 10).next();
    expect(fold.snapshot()).toEqual(foldLog(rows));
  });
});

describe("a worker whose sub-agent asked", () => {
  it("reads as waiting and not as silent", () => {
    const recording = foldLog(log(spawned, session, call(), ask(CHILD, CHILD_TURN)));
    const at = recording.to + 20 * MINUTE;
    const [lane] = asOf(recording, { at }).lanes;
    if (lane === undefined) throw new Error("no lane");
    expect(stateLine(recording, lane, at).words).toBe("Waiting On You 20 min");
  });
});
