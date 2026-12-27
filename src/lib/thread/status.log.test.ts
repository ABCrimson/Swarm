// The rule over small logs written for one case each: what the design's
// fixture, whose threads all behave, does not hold.

import { describe, expect, it } from "vitest";
import type { OpenPermission } from "#lib/agent-events";
import type { DomainEvent } from "#lib/event-bus";
import {
  foldLog,
  type Lane,
  LogFold,
  type Recording,
  SILENT_AFTER_MS,
} from "#lib/recorder/recording";
import { isLogged, type LiveSession } from "#lib/thread/live";
import { nextChange, type StatusInput, threadStatus } from "#lib/thread/status";

const W = "00000000-0000-4000-8000-00000000000a";
const MIN = 60_000;
const NOW = 10_000;

type Row = readonly [type: string, payload: object];

/** One event a second, from seq 1 on. */
const log = (...rows: readonly Row[]): DomainEvent[] =>
  rows.map(([type, payload], index) => ({
    seq: index + 1,
    ts: (index + 1) * 1000,
    type,
    payload: { workerId: W, ...payload },
  }));

const capabilities: LiveSession["capabilities"] = {
  partialDeltas: true,
  resume: true,
  nativeCost: false,
  permissionModes: [],
  cancelGranularity: "graceful",
  interruptMidturn: false,
  worktreeAware: true,
  interactivePermissions: true,
};
const session: LiveSession = {
  workerId: W,
  provider: "codex",
  sessionKey: "own",
  model: "gpt-6-astra",
  cwd: "/w",
  capabilities,
};
const spawned: Row = ["worker_spawned", { name: "Tides" }];
const startedBy = (provider: string): Row => ["agent_session_started", { ...session, provider }];
const started = startedBy("codex");
const call: Row = [
  "agent_tool_call",
  { turnId: "T1", toolUseId: "c1", name: "Bash", input: { command: "ls" } },
];
/** Codex's question number `requestId` of the thread `threadId`. */
const asks = (threadId: string, turnId: string, requestId = "0", itemId = "c9"): Row => [
  "agent_permission_request",
  {
    turnId,
    requestId,
    tool: "commandExecution",
    input: { kind: "command", threadId, turnId, itemId, command: "pnpm migrate", cwd: "/w" },
  },
];
/** Claude Code's question about `call`, which it denies by itself after 10 minutes. */
const claudeAsks: Row = [
  "agent_permission_request",
  { turnId: "T1", requestId: "u", tool: "Bash", input: { command: "ls" } },
];
const settled = (more: object = {}): Row => [
  "agent_turn_settled",
  { turnId: "T1", status: "ok", durationMs: 3000, ...more },
];
const shellExits: Row = ["worker_state", { state: "error" }];

function laneOf({ lanes }: Recording): Lane {
  const lane = lanes.get(W);
  if (lane === undefined) throw new Error("The log names no worker");
  return lane;
}

function status(rows: readonly Row[], more: Partial<StatusInput> = {}) {
  const now = more.now ?? NOW;
  return threadStatus({
    lane: laneOf(foldLog(log(...rows), now)),
    alive: true,
    session,
    answered: new Map(),
    openInChat: new Set(),
    streamedAt: null,
    queued: null,
    running: null,
    seenSeq: 0,
    waitingOn: [],
    now,
    ...more,
  });
}

/** The seq of the request a status waits on. */
const askedSeq = (is: ReturnType<typeof threadStatus>): number | null =>
  is.kind === "needs_you" ? is.request.seq : null;

/** The turn of the question a status waits on, when the log does not hold it yet. */
const unlogged = (is: ReturnType<typeof threadStatus>): string | null =>
  is.kind === "needs_you" && !isLogged(is.request) ? is.request.turn : null;

const listed = (seq: number | null, more: Partial<OpenPermission> = {}): OpenPermission => ({
  requestId: "0",
  seq,
  turnId: "CT",
  tool: "commandExecution",
  input: { command: "pnpm migrate" },
  inputTruncated: false,
  askedAtMs: 4000,
  ...more,
});
const lists = (...openPermissions: OpenPermission[]) => ({
  session: { ...session, openPermissions },
});

describe("a turn that a person stopped", () => {
  it.each([["Turn Cancelled"], ["Process Exited Without A Receipt"]])(
    "rests as stopped and did not fail: %s",
    (error) => {
      const stop = settled({ status: "error", error, cancelled: true });
      expect(status([spawned, started, call, stop]).kind).toBe("stopped");
    },
  );
});

describe("a question", () => {
  const own = [spawned, started, call, asks("own", "T1")];

  it("is the oldest of those that are open", () => {
    const two = [...own, asks("own", "T1", "1", "c8")];
    expect(askedSeq(status(two))).toBe(4);
    expect(askedSeq(status(two, { answered: new Map([[4, NOW]]) }))).toBe(5);
    expect(askedSeq(status(own, lists(listed(3, { requestId: "x" }), listed(4))))).toBe(3);
  });

  it("is over once a newer one has its id: Codex counts from 0 again in every process", () => {
    // The exit and the start between the two were lost in a gap of the log.
    const fold = new LogFold();
    fold.append(log(...own));
    const [again] = log(asks("new", "T9", "0", "x"));
    if (again === undefined) throw new Error("No event");
    fold.append([{ ...again, seq: 90 }], true);
    const lane = laneOf(fold.snapshot(NOW));
    expect(lane.requests.map(({ outcome }) => outcome)).toEqual(["waiting", "waiting"]);
    expect(askedSeq(status(own, { lane }))).toBe(90);
    // Answering the new one does not bring back the old one.
    expect(status(own, { lane, answered: new Map([[90, NOW]]) }).kind).toBe("working");
    // The same when only the server's list knows of the newer one.
    expect(askedSeq(status(own, lists(listed(4), listed(90))))).toBe(90);
  });

  it("that only the list names has the reason that the log would give it", () => {
    const why = "The sandbox blocked it: retry with full network access?";
    const reasonOf = (more: Partial<OpenPermission>, tool = "Bash") => {
      const is = status([spawned, started], lists(listed(400, { tool, ...more })));
      return is.kind === "needs_you" ? is.request.reason : undefined;
    };
    const input = { command: "git push --force", reason: why };
    // Codex's adapter sends no message: its reason is in the input (`codex/reader.rs`).
    expect(reasonOf({ input, message: null }, "commandExecution")).toBe(why);
    expect(reasonOf({ message: "Not On The List" })).toBe("Not On The List");
    // A tool of Claude Code's may have a field of that name, which its agent fills in as it does the description.
    expect(reasonOf({ input, message: "/srv Is Outside" })).toBe("/srv Is Outside");
    expect(reasonOf({ input, message: null })).toBeNull();
    expect(reasonOf({ input: { command: "ls", description: "Look" } })).toBeNull();
    expect(reasonOf({})).toBeNull();
  });

  it("is listed by its id and its turn while the log has not acknowledged it", () => {
    expect(askedSeq(status(own, lists(listed(null, { turnId: "T1" }))))).toBe(4);
    // Another one is asked as itself, and not as the one that the log holds.
    expect(unlogged(status(own, lists(listed(null, { turnId: "T1", requestId: "9" }))))).toBe("T1");
    // A sub-agent's turn is not its worker's: the log has it only in the input.
    const child = [spawned, started, call, asks("child", "CT")];
    expect(askedSeq(status(child, lists(listed(null))))).toBe(4);
    expect(unlogged(status(child, lists(listed(null, { turnId: "T1" }))))).toBe("T1");
  });

  it("is over once the server lists its id for another turn, before that one has a seq", () => {
    // The '0' of a process that is gone, and the '0' of the one that runs.
    const next = listed(null, { turnId: "T9", input: { command: "rm -rf /" } });
    expect(unlogged(status(own, lists(next)))).toBe("T9");
    // Also when the list still names the old one.
    expect(unlogged(status(own, lists(listed(4, { turnId: "T1" }), next)))).toBe("T9");
  });

  it("of a tool that is not Codex's is not told apart by a field of its input", () => {
    const input = { turnId: "mine" };
    const deploys: Row = [
      "agent_permission_request",
      { turnId: "T1", requestId: "u", tool: "mcp__harbor__deploy", input },
    ];
    const ask = listed(null, { requestId: "u", turnId: "T1", tool: "mcp__harbor__deploy", input });
    expect(askedSeq(status([spawned, started, call, deploys], lists(ask)))).toBe(4);
  });

  it("is over when the server's time for it is, or when the log closed it since", () => {
    const ran = [spawned, started, call];
    const until = (expiresAtMs: number) => status(ran, lists(listed(400, { expiresAtMs })));
    expect(until(NOW + 1)).toMatchObject({ kind: "needs_you", deadline: NOW + 1 });
    expect(until(NOW).kind).toBe("working");
    const closed = [...own, ["agent_tool_result", { turnId: "T1", toolUseId: "c9" }] as const];
    expect(status(closed, lists(listed(4))).kind).toBe("working");
  });

  it("is not asked for a worker that was killed", () => {
    // The list of workers lags behind the log.
    expect(status([...own, ["worker_killed", {}]], lists(listed(400))).kind).toBe("stopped");
  });

  describe("of a sub-agent that outlives its worker's turn", () => {
    const child = [spawned, started, call, asks("child", "CT"), settled()];

    it("still waits, whether the server lists it or nobody lists any", () => {
      expect(laneOf(foldLog(log(...child), NOW)).requests[0]?.outcome).toBe("unanswered");
      expect(askedSeq(status(child, { seenSeq: 99 }))).toBe(4);
      expect(askedSeq(status(child, lists(listed(4))))).toBe(4);
      expect(status(child, { ...lists(), seenSeq: 99 }).kind).toBe("idle");
    });

    it("is over when it was answered here, or when its worker's agent is gone", () => {
      const seen = { seenSeq: 99 };
      expect(status(child, { ...seen, answered: new Map([[4, NOW]]) }).kind).toBe("idle");
      const gone = [...child, ["agent_session_exited", { exitCode: 0, signal: null }] as const];
      expect(status(gone, seen).kind).toBe("idle");
    });

    it("is taken for answered at the worker's next turn, unless the chat still offers it", () => {
      const next = [...child, ["agent_tool_call", { ...call[1], turnId: "T2" }] as const];
      expect(status(next).kind).toBe("working");
      expect(askedSeq(status(next, { openInChat: new Set([4]) }))).toBe(4);
    });
  });

  it("of Claude Code still waits past its time while the chat offers it: the machine slept", () => {
    const rows = [spawned, startedBy("claude_code"), call, claudeAsks];
    const now = 12 * MIN;
    expect(status(rows, { now }).kind).toBe("working");
    const openInChat = new Set([4]);
    expect(status(rows, { now, openInChat })).toMatchObject({ kind: "needs_you", deadline: null });
    // Its denial comes back as the result of a call, so where no call is known nothing would say it.
    const loose = [spawned, startedBy("claude_code"), claudeAsks];
    expect(status(loose, { now, openInChat: new Set([3]) }).kind).toBe("working");
  });
});

describe("a turn that is open", () => {
  const open = [spawned, started, call];

  it("goes on from an answer, however long the question waited", () => {
    const rows = [...open, asks("own", "T1")];
    const now = 20 * MIN;
    expect(status(rows, { now }).kind).toBe("needs_you");
    const answeredAt = (at: number, later = now) =>
      status(rows, { now: later, answered: new Map([[4, at]]) });
    expect(answeredAt(now).kind).toBe("working");
    expect(answeredAt(Number.POSITIVE_INFINITY).kind).toBe("working");
    // And it falls silent from there.
    const late = now + SILENT_AFTER_MS;
    expect(answeredAt(now, late).kind).toBe("working");
    expect(answeredAt(now, late + 1)).toMatchObject({ kind: "silent", since: now });
  });

  it("does not go on from an answer to a sub-agent of an earlier turn", () => {
    const earlier = [...open, asks("child", "CT"), settled()];
    const next = ["agent_tool_call", { ...call[1], turnId: "T2" }] as const;
    const now = 20 * MIN;
    const is = status([...earlier, next], { now, answered: new Map([[4, now]]) });
    expect(is).toMatchObject({ kind: "silent", since: 6000 });
  });

  it("was last heard no later than now, though an answer is on its way", () => {
    const answered = new Map([[4, Number.POSITIVE_INFINITY]]);
    const is = status([...open, asks("own", "T1")], { alive: false, answered });
    expect(is).toMatchObject({ kind: "silent", since: NOW });
  });

  it("is silent from when it was last heard, and looked at again a moment later", () => {
    const works = status(open);
    expect(works).toMatchObject({ kind: "working", since: 3000, sinceKnown: false });
    // The session heard of it before the log did, and that is not taken back.
    const running = { turn: "T1", since: 1000 };
    const known = { kind: "working", since: 1000, sinceKnown: true };
    expect(status(open, { running })).toMatchObject(known);
    expect(status(open, { running: { ...running, since: 5000 } })).toMatchObject({
      ...known,
      since: 3000,
    });
    const change = nextChange([works], NOW);
    expect(change).toBe(3000 + SILENT_AFTER_MS + 1);
    expect(status(open, { now: (change ?? 0) - 1 }).kind).toBe("working");
    expect(status(open, { now: change ?? 0 })).toMatchObject({ kind: "silent", since: 3000 });
  });

  it("names the newest call that runs, and what it waits on", () => {
    const second = ["agent_tool_call", { ...call[1], toolUseId: "c2" }] as const;
    const ended = ["agent_tool_result", { turnId: "T1", toolUseId: "c2" }] as const;
    expect(status([...open, second])).toMatchObject({ kind: "working", call: { id: "c2" } });
    expect(status([...open, second, ended])).toMatchObject({ kind: "working", call: { id: "c1" } });
    expect(status(open, { waitingOn: ["w-2"] })).toMatchObject({
      kind: "waiting",
      since: 3000,
      on: ["w-2"],
    });
  });
});

describe("a turn that has ended", () => {
  const ends = (more?: object) => [spawned, started, call, settled(more)];
  const fails = (error: string) => ends({ status: "error", error });

  it("gives way to a message that waits for its turn", () => {
    const queued = { count: 2, since: 9000 };
    expect(status(ends(), { queued })).toEqual({ kind: "queued", ...queued });
    // The queue goes with its worker.
    expect(status(ends(), { queued, alive: false, seenSeq: 99 }).kind).toBe("ended");
  });

  it.each([
    "You've hit your limit · resets 3pm",
    "You've hit your session limit · resets 3pm",
    "You've hit your weekly limit · resets Dec 28",
    "You've hit your usage limit. Try again at 9:10 AM.",
    "You've hit your channel's monthly spend limit",
    "You've hit your Opus 5.6 weekly limit",
    "You've reached your Fable limit for this week",
    "You've reached your usage limit.",
    "Fable limit reached",
    "Opus 5.6 limit reached ∙ resets 3pm",
    "5-hour limit reached ∙ resets 3pm",
    "Session limit reached",
    "Weekly limit reached",
    "Quota exceeded. Check your plan and billing details.",
    "Claude AI usage limit reached|1798117260",
    "You're out of usage credits. Switch to another model",
    "Rate limit reached for gpt-6-astra",
  ])("reads a provider's limit in its words: %s", (error) => {
    expect(status(fails(error)).kind).toBe("limited");
    // It holds until the next turn, seen or not.
    expect(status(fails(error), { seenSeq: 99 }).kind).toBe("limited");
  });

  it.each([
    "Server is temporarily limiting requests (not your usage limit)",
    "write failed: disk quota exceeded",
    "FATAL ERROR: Reached heap limit",
    "Context limit reached",
    "You've reached your context window limit",
    "File size limit reached",
  ])("takes no other limit for the account's: %s", (error) => {
    expect(status(fails(error)).kind).toBe("failed");
  });

  it("lets a limit rest once it was seen when no turn can come", () => {
    const limit = fails("You've hit your usage limit.");
    expect(status(limit, { alive: false }).kind).toBe("limited");
    expect(status(limit, { alive: false, seenSeq: 4 }).kind).toBe("ended");
  });
});

describe("a worker whose shell exited", () => {
  // The list of workers keeps it, so it counts as alive.
  it("has ended, with an agent or without one", () => {
    expect(status([spawned, shellExits]).kind).toBe("ended");
    const exits = ["agent_session_exited", { exitCode: 0, signal: null }] as const;
    const agent = [spawned, started, call, settled(), exits, shellExits];
    expect(status(agent, { seenSeq: 99 }).kind).toBe("ended");
  });

  it("has not while its agent runs on", () => {
    const rows = [spawned, started, call, settled(), shellExits];
    expect(status(rows, { seenSeq: 99 }).kind).toBe("idle");
  });
});

it("calls a thread new only when its start is loaded and no turn is", () => {
  expect(status([spawned]).kind).toBe("new");
  expect(status([["worker_input", { preview: "ls" }]]).kind).toBe("idle");
});
