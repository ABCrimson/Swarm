// What the log says since it records messages, starts and answers: the fold
// takes each from its own event, and infers only for a log without them.

import { describe, expect, it } from "vitest";
import type { DomainEvent } from "#lib/event-bus";
import { asOf } from "#lib/recorder/as-of";
import { chain, momentAt } from "#lib/recorder/chain";
import { answered, digest, needs } from "#lib/recorder/digest";
import { markOf } from "#lib/recorder/marks";
import { foldLog, isWaiting, LogFold } from "#lib/recorder/recording";
import { answerWords, spoken, stateLine, tell } from "#lib/recorder/words";
import { recordedNight } from "#test/recorded-night";

const A = "00000000-0000-4000-8000-00000000000a";
const MINUTE = 60_000;

type Row = readonly [type: string, payload?: object, causeSeq?: number];
/** One seq and one second apart. */
function log(...rows: readonly Row[]): DomainEvent[] {
  return rows.map(([type, payload, causeSeq], i) => ({
    seq: i + 1,
    ts: (i + 1) * 1000,
    type,
    payload: { workerId: A, ...payload },
    ...(causeSeq !== undefined && { causeSeq }),
  }));
}
const sent = (requestId: string, more: object = {}): Row => [
  "agent_turn_requested",
  { requestId, ...more },
];
const began = (turnId: string, requestId: string, cause: number): Row => [
  "agent_turn_dispatched",
  { turnId, requestId },
  cause,
];
const call = (id: string, cause: number, input: object = {}): Row => [
  "agent_tool_call",
  { turnId: "t", toolUseId: id, name: "Bash", input },
  cause,
];
const result = (id: string, cause: number, content = "", isError = false): Row => [
  "agent_tool_result",
  { turnId: "t", toolUseId: id, isError, content },
  cause,
];
const ask = (cause: number, more: object = {}): Row => [
  "agent_permission_request",
  { turnId: "t", requestId: "r", tool: "Bash", input: {}, ...more },
  cause,
];
const resolved = (by: string, more: object = {}): Row => [
  "agent_permission_resolved",
  { turnId: "t", requestId: "r", by, ...more },
];
const settled = (turnId: string, requestId: string, cause: number, more: object = {}): Row => [
  "agent_turn_settled",
  { turnId, requestId, status: "ok", durationMs: 0, ...more },
  cause,
];

describe("an old log", () => {
  it("an old log folds as before", () => {
    const { prompts, turns, requests, lanes, moments } = foldLog(recordedNight().events);
    expect(prompts.size).toBe(0);
    expect([...turns.values()].filter((turn) => turn.prompt !== null || turn.cancelled)).toEqual(
      [],
    );
    expect([...requests.values()].filter(({ by, note }) => by !== null || note !== null)).toEqual(
      [],
    );
    expect([...lanes.values()].flatMap((lane) => lane.prompts)).toEqual([]);
    expect(moments.filter(({ kind }) => kind === "unsent" || kind === "other")).toEqual([]);
  });
});

describe("words a turn's end cut off", () => {
  it("are said once, and say that they were cut", () => {
    const { turns } = foldLog(
      log(
        sent("a"),
        began("t", "a", 1),
        ["agent_block", { turnId: "t", blockIndex: 0, kind: "text", content: { text: "All." } }],
        [
          "agent_block",
          {
            turnId: "t",
            blockIndex: 1,
            kind: "thinking",
            content: { thinking: "Hm" },
            partial: true,
          },
        ],
        [
          "agent_block",
          { turnId: "t", blockIndex: 2, kind: "text", content: { text: "Hal" }, partial: true },
        ],
        settled("t", "a", 1, { status: "error", cancelled: true }),
      ),
    );
    expect(turns.get("t")?.said).toEqual([
      { seq: 3, text: "All." },
      { seq: 5, text: "Hal", partial: true },
    ]);
  });
});

describe("a message", () => {
  it("waits, starts its turn, and leaves no mark of its own", () => {
    const rows = log(
      sent("a", { prompt: "Hello", promptBytes: 5 }),
      sent("b"),
      began("t", "a", 1),
      call("c", 1),
      settled("t", "a", 1, { durationMs: 60_000 }),
    );
    const early = foldLog(rows.slice(0, 2));
    expect(early.lanes.get(A)?.prompts.map(({ state }) => state)).toEqual(["waiting", "waiting"]);
    const { prompts, turns, moments } = foldLog(rows);
    expect(prompts.get(1)).toMatchObject({ state: "started", turn: "t", text: "Hello", bytes: 5 });
    expect(prompts.get(2)).toMatchObject({ state: "waiting", turn: null, text: null, bytes: null });
    // Its start is the recorded one, whatever length its settlement gives.
    expect(turns.get("t")).toMatchObject({ start: 3000, startKnown: true, prompt: 1, end: 5000 });
    expect(moments.map(({ kind }) => kind)).toEqual(["finished"]);
  });

  it("keeps its turn while a command of an earlier one ends", () => {
    const rows = log(
      sent("a"),
      began("t", "a", 1),
      call("c", 1),
      settled("t", "a", 1),
      sent("b"),
      began("u", "b", 5),
      result("c", 1, "Boom", true),
    );
    const { turns } = foldLog(rows);
    expect(turns.get("t")).toMatchObject({ outcome: "finished", end: 4000 });
    expect(turns.get("t")?.calls).toMatchObject([{ id: "c", failed: true, end: 7000 }]);
    expect(turns.get("u")).toMatchObject({ outcome: "open" });
    // Its end stands: what is not loaded after it may still hold a part of the next turn.
    expect(turns.get("t")?.lastSeq).toBe(4);
    // Also where that earlier turn is not loaded.
    const late = foldLog(rows.slice(4));
    expect([...late.turns.values()]).toMatchObject([{ id: "u", outcome: "open" }]);
    expect(foldLog(rows.slice(6)).turns.size).toBe(0);
  });

  it("can join a turn that Codex began by itself, which ends for both", () => {
    const { prompts, turns } = foldLog(
      log(
        ["agent_turn_dispatched", { turnId: "g" }],
        ["agent_block", { turnId: "g", blockIndex: 0, kind: "text", content: { text: "x" } }],
        sent("a"),
        began("g", "a", 3),
        settled("g", "a", 3, { status: "error", error: "Boom" }),
        ["agent_turn_dispatched", { turnId: "h" }],
        ["agent_turn_settled", { turnId: "h", status: "ok", durationMs: 9 }],
      ),
    );
    expect(turns.get("g")).toMatchObject({ start: 1000, prompt: 3, outcome: "failed" });
    expect(prompts.get(3)).toMatchObject({ state: "started", turn: "g" });
    expect(turns.get("h")).toMatchObject({ start: 6000, prompt: null, outcome: "finished" });
  });

  it("that ends without a start is no turn, and is no sign that its agent lives", () => {
    const stop = { status: "error", error: "The Worker Was Killed", cancelled: true };
    const rows = log(
      ["worker_spawned", { name: "A" }],
      sent("a"),
      ["agent_session_exited", { exitCode: 0 }],
      ["worker_killed"],
      settled("fresh", "a", 2, stop),
    );
    const { prompts, turns, lanes, moments } = foldLog(rows);
    expect(prompts.get(2)).toMatchObject({
      state: "unsent",
      end: 5000,
      endSeq: 5,
      cancelled: true,
      error: "The Worker Was Killed",
    });
    expect(turns.size).toBe(0);
    expect(lanes.get(A)?.ends).toHaveLength(1);
    expect(lanes.get(A)?.heard).toEqual([1, 3]);
    expect(moments.at(-1)).toMatchObject({ kind: "unsent", prompt: 2, cause: 2 });
  });

  it("whose settlement alone is loaded is a turn: its start may lie before", () => {
    const { turns } = foldLog(log(settled("t", "a", 1)));
    expect(turns.get("t")).toMatchObject({ outcome: "finished", prompt: 1 });
    const [first, last] = log(sent("a"), settled("t", "a", 1));
    if (first === undefined || last === undefined) throw new Error("two rows");
    const fold = new LogFold();
    fold.append([first]);
    fold.append([last], true);
    expect(fold.snapshot().turns.has("t")).toBe(true);
  });

  it("a request whose session is gone is not waiting", () => {
    for (const end of ["agent_session_exited", "worker_killed"]) {
      const { prompts } = foldLog(log(sent("a"), [end]));
      expect(prompts.get(1)?.state, end).toBe("lost");
    }
    // An agent takes its messages in order, so one it passed over has lost its end.
    const { prompts } = foldLog(log(sent("a"), sent("b"), began("t", "b", 2)));
    expect([...prompts.values()].map(({ state }) => state)).toEqual(["lost", "started"]);
    // Whichever row first names the later one, and not the ending of one that never ran.
    const no = { status: "error", error: "No" };
    for (const [row, states] of [
      [call("c", 2), ["lost", "started"]],
      [settled("t", "b", 2), ["lost", "started"]],
      [settled("f", "b", 2, no), ["waiting", "unsent"]],
    ] as const) {
      const { prompts: read } = foldLog(log(sent("a"), sent("b"), row));
      expect([...read.values()].map(({ state }) => state)).toEqual(states);
    }
  });

  it("whose settle tells of work ran, though the log lost the rest of its turn", () => {
    for (const more of [
      {},
      { status: "error", durationMs: 7 },
      { status: "error", costUsd: 0 },
      { status: "error", numTurns: 1 },
    ]) {
      const { prompts, turns } = foldLog(log(sent("a"), settled("t", "a", 1, more)));
      expect(prompts.get(1)).toMatchObject({ state: "started", turn: "t" });
      expect(turns.get("t")).toMatchObject({ prompt: 1 });
    }
  });

  it("has an agent that runs on where the shell exited, though only a result says so", () => {
    const shell: Row = ["worker_state", { state: "error" }];
    expect(foldLog(log(shell)).lanes.get(A)?.ends).toHaveLength(1);
    expect(foldLog(log(shell, result("c", 1))).lanes.get(A)?.ends).toEqual([]);
  });

  it("waits no more once a part of the log after it is not loaded, until its turn is heard of", () => {
    const [first, last, step] = log(
      sent("a"),
      ["worker_state_changed", { state: "idle" }],
      call("c", 1),
    );
    if (first === undefined || last === undefined || step === undefined) throw new Error("rows");
    const fold = new LogFold();
    fold.append([first]);
    fold.append([last], true);
    expect(fold.snapshot().prompts.get(1)?.state).toBe("lost");
    fold.append([step]);
    expect(fold.snapshot().prompts.get(1)).toMatchObject({ state: "started", turn: "t" });
  });

  it("waits no more while the newest part of the log is missing, and waits again after that", () => {
    const fold = new LogFold();
    fold.append(log(sent("a")));
    const state = (torn: boolean) => {
      const { prompts, lanes } = fold.snapshot(9000, { torn });
      return [prompts.get(1)?.state, lanes.get(A)?.prompts[0]?.state];
    };
    expect(state(true)).toEqual(["lost", "lost"]);
    expect(state(false)).toEqual(["waiting", "waiting"]);
  });

  it("is lost at once where its agent had exited, unless a new one may have started", () => {
    const exited: Row = ["agent_session_exited", { exitCode: 1 }];
    const started: Row = ["agent_session_started", { provider: "codex", sessionKey: "s" }];
    const state = (...rows: readonly Row[]) =>
      foldLog(log(...rows)).prompts.get(rows.length)?.state;
    expect(state(started, exited, sent("a"))).toBe("lost");
    expect(state(started, exited, started, sent("a"))).toBe("waiting");
    const [first, last, message] = log(started, exited, sent("a"));
    if (first === undefined || last === undefined || message === undefined) throw new Error("rows");
    const fold = new LogFold();
    fold.append([first, last]);
    fold.append([message], true);
    expect(fold.snapshot().prompts.get(3)?.state).toBe("waiting");
    // Its recorded end stands over what was inferred.
    const refused = settled("f", "a", 3, { status: "error", error: "No" });
    const { prompts } = foldLog(log(started, exited, sent("a"), refused));
    expect(prompts.get(3)).toMatchObject({ state: "unsent", error: "No" });
  });

  it("that was never sent is counted apart from the turns, and needs nobody", () => {
    const recording = foldLog(
      log(sent("a"), settled("f", "a", 1, { status: "error", error: "No" })),
    );
    expect(digest(recording, 0).unsent.map(({ kind }) => kind)).toEqual(["unsent"]);
    expect(digest(recording, 0).unfinished).toEqual([]);
    expect(needs(recording)).toMatchObject({ waiting: [], others: [], unanswered: false });
  });

  it("without an id, or a start without its turn, is a plain mark", () => {
    const { prompts, moments, turns } = foldLog(
      log(["agent_turn_requested"], ["agent_turn_dispatched", { requestId: "a" }]),
    );
    expect([prompts.size, turns.size]).toEqual([0, 0]);
    expect(moments.map(({ kind }) => kind)).toEqual(["other", "other"]);
  });

  it("does not list what its turn did a second time", () => {
    const steps = Array.from({ length: 5000 }, (_, i) => call(`c${i}`, 1));
    const { effects, turns } = foldLog(log(sent("a"), began("t", "a", 1), ...steps));
    expect(turns.get("t")?.calls).toHaveLength(5000);
    expect(effects.size).toBe(0);
  });
});

describe("a stop", () => {
  it("is told by the log, and a process that died is still told apart", () => {
    const outcome = (more: object) =>
      foldLog(log(sent("a"), began("t", "a", 1), settled("t", "a", 1, more))).turns.get("t");
    expect(outcome({ cancelled: true })).toMatchObject({ outcome: "interrupted", cancelled: true });
    expect(outcome({ status: "error", error: "In Other Words", cancelled: true })?.outcome).toBe(
      "interrupted",
    );
    expect(outcome({ status: "error", error: "Turn Cancelled" })?.outcome).toBe("interrupted");
    const died = { status: "error", error: "Process Exited Without A Receipt (x)" };
    expect(outcome(died)?.outcome).toBe("cut");
    expect(outcome({ ...died, cancelled: true })?.outcome).toBe("cut");
    const closed = { status: "error", error: "The App Closed Before This Turn Ended" };
    expect(outcome(closed)?.outcome).toBe("cut");
    expect(outcome({ ...closed, cancelled: true })?.outcome).toBe("cut");
  });

  it("needs nobody, though its process had to be ended", () => {
    const died = { status: "error", error: "Process Exited Without A Receipt (x)" };
    const kinds = (more: object) =>
      needs(
        foldLog(log(sent("a"), began("t", "a", 1), settled("t", "a", 1, { ...died, ...more }))),
      ).others.map(({ kind }) => kind);
    expect(kinds({})).toEqual(["turnFailed"]);
    expect(kinds({ cancelled: true })).toEqual([]);
  });
});

describe("what a person stopped", () => {
  const present = { now: 0, waiting: new Set<number>() };
  const told = (events: readonly DomainEvent[]) => {
    const recording = foldLog(events);
    return recording.moments.map((moment) => {
      const { label, glyph } = markOf(recording, moment, present);
      return [spoken(tell(recording, moment)), label, glyph.tone];
    });
  };
  const died = { status: "error", error: "Process Exited Without A Receipt (Stderr: x)" };
  const turn = [sent("a"), began("t", "a", 1)];

  it("is told as stopped, calmly and without the error behind it", () => {
    const stopped = ["Turn Stopped", "Stopped", "still"];
    for (const more of [{ status: "error", error: "Turn Cancelled" }, died]) {
      expect(told(log(...turn, settled("t", "a", 1, { ...more, cancelled: true })))).toEqual([
        stopped,
      ]);
    }
  });

  it("is not what a failure, a crash or an older log's stop is told as", () => {
    const one = (more: object) => told(log(...turn, settled("t", "a", 1, more)));
    expect(one({ status: "error", error: "Boom" })).toEqual([
      ["Turn Failed Boom", "Turn Failed", "fail"],
    ]);
    expect(one(died)).toEqual([["Turn Cut Off With Its Process", "Cut Off", "still"]]);
    expect(one({ status: "error", error: "Turn Cancelled" })).toEqual([
      ["Turn Interrupted", "Interrupted", "still"],
    ]);
  });

  it("of its messages was never a failure to send them", () => {
    const end = (more: object) =>
      told(log(sent("a"), settled("f", "a", 1, { status: "error", error: "Rejected", ...more })));
    expect(end({ cancelled: true })).toEqual([
      ["Was Stopped Before It Got A Message", "Message Not Sent", "still"],
    ]);
    expect(end({})).toEqual([["Did Not Get A Message Rejected", "Message Not Sent", "fail"]]);
  });

  it("is its session too, where its shell was gone before: it did not stop by itself", () => {
    const rows = (more: object) =>
      log(
        ["worker_spawned", { name: "Desk" }],
        ["agent_session_started", { provider: "codex", sessionKey: "s" }],
        sent("a"),
        began("t", "a", 3),
        ["worker_state", { state: "error" }],
        settled("t", "a", 3, { ...died, ...more }),
        ["agent_session_exited", { exitCode: 0 }],
      );
    expect(told(rows({ cancelled: true })).at(-1)).toEqual([
      "Its Agent Was Stopped",
      "Stopped",
      "still",
    ]);
    expect(needs(foldLog(rows({ cancelled: true }))).others).toEqual([]);
    expect(told(rows({})).at(-1)).toEqual(["Stopped By Itself", "Exited", "fail"]);
    expect(needs(foldLog(rows({}))).others.map(({ kind }) => kind)).toEqual(["exited"]);
  });

  it("is said of its session and of the question that was open in it", () => {
    const rows = (more: object) =>
      log(
        ["worker_spawned", { name: "Desk" }],
        ["agent_session_started", { provider: "codex", sessionKey: "s" }],
        sent("a"),
        began("t", "a", 3),
        ask(3),
        resolved("session_closed"),
        settled("t", "a", 3, { ...died, ...more }),
        ["agent_session_exited", { exitCode: 0 }],
      );
    const says = (more: object) => {
      const recording = foldLog(rows(more));
      const [lane] = asOf(recording, { at: recording.to }).lanes;
      const request = recording.requests.get(5);
      if (lane === undefined || request === undefined) throw new Error("not folded");
      return [
        spoken(stateLine(recording, lane, recording.to)).replace(/ At .*/, ""),
        answerWords(recording, request, false),
      ];
    };
    expect(says({ cancelled: true })).toEqual([
      "Agent Stopped",
      "The Session Was Stopped Before Anybody Answered",
    ]);
    expect(says({})).toEqual(["Agent Exited", "The Agent's Process Ended Before Anybody Answered"]);
  });
});

it("says that nobody knows what became of a message whose ending is lost", () => {
  const recording = foldLog(log(sent("a"), ["agent_session_exited", { exitCode: 1 }]));
  const moment = momentAt(recording, 1);
  if (moment === null) throw new Error("not loaded");
  expect(tell(recording, moment).words).toBe("Was Sent A Message, What Became Of It Is Not Known");
});

describe("a question", () => {
  const upTo = (...rows: readonly Row[]) =>
    foldLog(log(sent("a"), began("t", "a", 1), call("c", 1), ask(1), ...rows));

  it.each([
    ["user", { decision: "allow" }, "allowed", "You Allowed It After 1 s"],
    [
      "user",
      { decision: "deny", note: "Not Today" },
      "denied",
      "You Denied It After 1 s: Not Today",
    ],
    [
      "user",
      { decision: "deny", note: "Not\u202e Now.\nUse The Copy" },
      "denied",
      "You Denied It After 1 s: Not\\u202E Now.\nUse The Copy",
    ],
    ["timeout", {}, "timedOut", "Nobody Answered, So It Was Denied After 1 s"],
    ["turn_cancelled", {}, "abandoned", "The Turn Was Stopped Before Anybody Answered"],
    ["provider", {}, "abandoned", "The Agent Withdrew It After 1 s"],
    ["turn_ended", {}, "abandoned", "The Turn Ended Before Anybody Answered"],
    ["session_closed", {}, "abandoned", "The Agent's Process Ended Before Anybody Answered"],
  ])("ends as the log says: %s %j", (by, more, outcome, words) => {
    const recording = upTo(resolved(by, more));
    const request = recording.requests.get(4);
    if (request === undefined) throw new Error("asked at 4");
    expect(request).toMatchObject({ outcome, by, end: 5000, endSeq: 5 });
    expect(request.answeredAt).toBe(by === "user" ? 5000 : null);
    expect(isWaiting(request, 5, 5000)).toBe(false);
    // Its turn was heard of when it ended.
    expect(recording.turns.get("t")).toMatchObject({ outcome: "open", last: 5000, lastSeq: 5 });
    expect(answerWords(recording, request, false)).toBe(words);
    expect(recording.moments.map(({ kind }) => kind)).toEqual(["asked"]);
  });

  it("keeps its recorded end when the result of its call comes an hour later", () => {
    const recording = upTo(resolved("user", { decision: "allow" }), result("c", 1, "boom", true));
    expect(recording.requests.get(4)).toMatchObject({ outcome: "allowed", endSeq: 5 });
    expect(recording.turns.get("t")).toMatchObject({ last: 6000 });
  });

  it("is found by its turn too, because an id is used again in the next one", () => {
    const again = (turnId: string): Row => [
      "agent_permission_request",
      { turnId, requestId: "0", tool: "commandExecution", input: {} },
    ];
    const end = (turnId: string, decision: string): Row => [
      "agent_permission_resolved",
      { turnId, requestId: "0", by: "user", decision },
    ];
    const { requests } = foldLog(
      log(again("t"), end("t", "deny"), settled("t", "a", 1), again("u"), end("u", "allow")),
    );
    expect([...requests.values()].map(({ outcome }) => outcome)).toEqual(["denied", "allowed"]);
    // The older of two open ones ends, and the newer waits.
    const open = foldLog(log(again("t"), again("u"), end("t", "deny"))).requests;
    expect([...open.values()].map(({ outcome }) => outcome)).toEqual(["denied", "waiting"]);
  });

  it("is found again by its turn when that is heard of after its end", () => {
    const { requests, turns } = foldLog(
      log(
        ask(1, { tool: "commandExecution", input: { threadId: "own", turnId: "t" } }),
        resolved("user", { decision: "allow" }),
        call("c", 1),
      ),
    );
    expect(turns.get("t")?.requests).toEqual([1]);
    expect(requests.get(1)).toMatchObject({ turn: "t", subagent: null, outcome: "allowed" });
  });

  it("whose own row comes after its turn's is told by its row", () => {
    const { requests } = upTo(settled("t", "a", 1), resolved("user", { decision: "deny" }));
    expect(requests.get(4)).toMatchObject({ outcome: "denied", by: "user", endSeq: 6 });
  });

  it("is still open after a row that does not say how it ended, which is a plain mark", () => {
    for (const row of [
      resolved("moon"),
      resolved("user"),
      resolved("user", { decision: "maybe" }),
    ]) {
      const { requests, moments } = upTo(row);
      expect(requests.get(4)).toMatchObject({ outcome: "waiting", by: null, endSeq: null });
      expect(moments.map(({ kind }) => kind)).toEqual(["asked", "other"]);
    }
    // One whose request is not loaded is understood.
    expect(foldLog(log(resolved("timeout"))).moments).toEqual([]);
  });

  it("is not told otherwise by a chat that knows less", () => {
    const recording = upTo(resolved("timeout"));
    expect(answered(recording, [new Map([[4, null]]), new Map([[4, 9000]])])).toBe(recording);
  });

  it("waits until the time the log gives, and for good where it gives none and no adapter ends it", () => {
    const expires = (more: object) => foldLog(log(ask(1, more))).requests.get(1)?.expires;
    expect(expires({ expiresAtMs: 77 })).toBe(77);
    expect(expires({})).toBe(1000 + 10 * MINUTE);
    expect(expires({ tool: "commandExecution" })).toBeNull();
  });

  it("of a sub-agent ends when it ends, not with its worker's turn", () => {
    const own: Row = ["agent_session_started", { provider: "codex", sessionKey: "own" }];
    const child = {
      turnId: "child",
      tool: "commandExecution",
      input: { threadId: "other", turnId: "child" },
    };
    const rows = log(
      own,
      sent("a"),
      began("t", "a", 2),
      ["agent_permission_request", { requestId: "r", ...child }],
      settled("t", "a", 2),
      [
        "agent_permission_resolved",
        { turnId: "child", requestId: "r", by: "user", decision: "allow" },
      ],
    );
    // The turn is done, and its sub-agent still waits.
    const waiting = foldLog(rows.slice(0, 5));
    expect(waiting.requests.get(4)).toMatchObject({ outcome: "waiting", endSeq: null });
    // A log without starts has no row for the question's end either.
    const old = log(
      own,
      ["agent_permission_request", { requestId: "r", ...child }],
      ["agent_turn_settled", { turnId: "t", status: "ok", durationMs: 0 }],
    );
    expect(foldLog(old).requests.get(2)?.outcome).toBe("unanswered");
    const recording = foldLog(rows);
    expect(recording.requests.get(4)).toMatchObject({
      outcome: "allowed",
      end: 6000,
      outlived: false,
    });
    expect(recording.turns.get("t")).toMatchObject({ last: 5000 });
    expect(needs(recording).unanswered).toBe(false);
  });
});

describe("the call that a question is about", () => {
  const held = (...rows: readonly Row[]) =>
    [...foldLog(log(sent("a"), began("t", "a", 1), ...rows)).requests.values()].map(
      (request) => request.call,
    );

  it("is the one it names, also where an earlier one asks for the same", () => {
    const twice = [call("c1", 1), call("c2", 1)];
    expect(held(...twice, ask(1, { toolUseId: "c2" }))).toEqual(["c2"]);
    // A row of an older build names none, and gets the first that is alike.
    expect(held(...twice, ask(1))).toEqual(["c1"]);
    expect(held(ask(1, { toolUseId: "c2" }), ...twice)).toEqual(["c2"]);
  });

  it("is none where it names one that is not recorded, as a sub-agent's", () => {
    expect(held(call("c1", 1), ask(1, { toolUseId: "of-a-sub-agent" }), call("c2", 1))).toEqual([
      null,
    ]);
  });
});

describe("folding in pieces", () => {
  const rows = log(
    sent("a", { prompt: "Hello", promptBytes: 5 }),
    sent("b"),
    sent("c"),
    began("t", "b", 2),
    ask(2),
    resolved("user", { decision: "deny", note: "No" }),
    settled("t", "b", 2),
    settled("f", "c", 3, { status: "error", error: "No", cancelled: true }),
  );
  const plain = (fold: LogFold) => ({ ...fold.snapshot(), log: null });
  const whole = new LogFold();
  whole.append(rows);

  it("gives the same recording one event at a time, and with the older part last", () => {
    const grown = new LogFold();
    for (const row of rows) {
      grown.append([row]);
      grown.snapshot();
    }
    expect(plain(grown)).toEqual(plain(whole));
    expect([...grown.snapshot().prompts.values()].map(({ state }) => state)).toEqual([
      "lost",
      "started",
      "unsent",
    ]);
    for (const cut of rows.keys()) {
      const late = new LogFold();
      late.append(rows.slice(cut));
      for (const _ of late.prepend(rows.slice(0, cut), 3));
      expect(plain(late), String(cut)).toEqual(plain(whole));
    }
  });
});

describe("the chain of causes", () => {
  const rows = log(
    sent("a", { prompt: "Fix It\u202E" }),
    began("t", "a", 1),
    call("c", 1, { command: "ls" }),
    ask(1, { input: { command: "ls" } }),
    resolved("user", { decision: "allow" }),
    result("c", 1),
    settled("t", "a", 1),
  );
  const chainAt = (events: readonly DomainEvent[], seq: number) => {
    const recording = foldLog(events);
    const moment = momentAt(recording, seq);
    if (moment === null) throw new Error("not loaded");
    const { before, after, missing } = chain(recording, moment);
    return {
      before: before.map((step) => `${step.moment.kind} by ${step.link}`),
      after: after.map((step) => `${step.moment.kind} by ${step.link}`),
      missing,
    };
  };

  it("leads from what a turn did, through its start, to the message", () => {
    expect(chainAt(rows, 7).before).toEqual(["sent by recordedCause", "running by sameTurn"]);
    expect(chainAt(rows, 4)).toEqual({
      before: ["sent by recordedCause", "running by sameTurn", "called by sameCall"],
      after: ["result by sameCall", "finished by sameTurn"],
      missing: null,
    });
    expect(chainAt(rows, 1).after).toEqual(["running by recordedCause"]);
  });

  it("keeps two calls of one id apart: each has its own question, result and words", () => {
    const asked = (command: string) =>
      ask(1, { requestId: command, tool: "commandExecution", input: { itemId: "c", command } });
    const twice = log(
      sent("a"),
      began("t", "a", 1),
      call("c", 1, { command: "first" }),
      asked("first"),
      resolved("user", { requestId: "first", decision: "allow" }),
      result("c", 1, "", true),
      call("c", 1, { command: "second" }),
      asked("second"),
      resolved("user", { requestId: "second", decision: "allow" }),
      result("c", 1),
      settled("t", "a", 1),
    );
    const recording = foldLog(twice);
    for (const [at, command] of [
      [3, "first"],
      [7, "second"],
    ] as const) {
      const moments = [at, at + 1, at + 3].map((seq) => momentAt(recording, seq));
      const [called, question, came] = moments;
      if (!called || !question || !came) throw new Error("not loaded");
      expect(tell(recording, called).quote).toBe(command);
      expect(tell(recording, came).quote).toBe(command);
      const near = (moment: typeof called) => {
        const { before, after } = chain(recording, moment);
        return [...before, ...after].flatMap(({ link, moment: { seq } }) =>
          link === "sameCall" ? [seq] : [],
        );
      };
      expect(near(called)).toEqual([at + 3]);
      expect(near(question)).toEqual([at, at + 3]);
      expect(near(came)).toEqual([at]);
    }
  });

  it("sends out no subagent by a later call that has its id", () => {
    const agent = (id: string): Row => [
      "agent_tool_call",
      { turnId: "t", toolUseId: id, name: "Agent", input: {} },
      1,
    ];
    const events = log(
      sent("a"),
      began("t", "a", 1),
      agent("c"),
      result("c", 1),
      call("c", 1),
      agent("d"),
      result("c", 1),
    );
    const { moments } = foldLog(events);
    expect(moments.filter(({ kind }) => kind === "subagents").map(({ seq }) => seq)).toEqual([
      3, 6,
    ]);
    expect(chainAt(events, 3).after).toEqual(["result by sameCall"]);
  });

  it("leads from a message that was never sent to its end, and back", () => {
    const refused = log(sent("a"), settled("f", "a", 1, { status: "error", error: "No" }));
    expect(chainAt(refused, 1).after).toEqual(["unsent by recordedCause"]);
    expect(chainAt(refused, 2).before).toEqual(["sent by recordedCause"]);
  });

  it("names the message as missing where it is not loaded", () => {
    expect(chainAt(rows.slice(1), 7)).toMatchObject({
      before: ["running by sameTurn"],
      missing: 1,
    });
  });

  it("tells the message with its text spelled, and a refused one with its reason", () => {
    const recording = foldLog(
      log(
        sent("a", { prompt: "Fix It\u202E" }),
        settled("f", "a", 1, { status: "error", error: "No" }),
      ),
    );
    const message = momentAt(recording, 1);
    const refused = momentAt(recording, 2);
    if (message === null || refused === null) throw new Error("not loaded");
    expect(tell(recording, message)).toMatchObject({
      words: "Was Sent A Message",
      quote: "Fix It\\u202E",
    });
    expect(tell(recording, refused)).toMatchObject({ words: "Did Not Get A Message", quote: "No" });
    expect(markOf(recording, refused, { now: 0, waiting: new Set() }).label).toBe(
      "Message Not Sent",
    );
  });
});
