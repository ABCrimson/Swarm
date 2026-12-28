// Whose words stand over a turn, once the log says which message each answers,
// and what the log says of how a turn, a question and a word ended.

import { describe, expect, it } from "vitest";

import type { DomainEvent } from "#lib/event-bus";
import { foldLog } from "#lib/recorder/recording";
import { type LiveTail, type ThreadTurn, turnsOf } from "#lib/thread/turns";

const A = "00000000-0000-4000-8000-00000000000a";
type Row = readonly [type: string, payload?: object, causeSeq?: number];
const log = (...rows: readonly Row[]) =>
  foldLog(
    rows.map(
      ([type, payload, causeSeq], i): DomainEvent => ({
        seq: i + 1,
        ts: (i + 1) * 1000,
        type,
        payload: { workerId: A, ...payload },
        ...(causeSeq !== undefined && { causeSeq }),
      }),
    ),
  );
const spawned: Row = ["worker_spawned", { name: "A" }];
const sent = (requestId: string, more: object = {}): Row => [
  "agent_turn_requested",
  { requestId, clientRequestId: `own-${requestId}`, ...more },
];
const began = (turnId: string, requestId: string, cause: number): Row => [
  "agent_turn_dispatched",
  { turnId, requestId },
  cause,
];
/** One that Codex begins without a message. */
const beganAlone = (turnId: string): Row => ["agent_turn_dispatched", { turnId }];
const over = (turnId: string, requestId: string, cause: number, more: object = {}): Row => [
  "agent_turn_settled",
  { turnId, requestId, status: "ok", durationMs: 0, ...more },
  cause,
];
const STOP = { status: "error", error: "The Session Was Stopped", cancelled: true };
type User = Extract<LiveTail["items"][number], { kind: "user" }>;
const mine = (id: string, more: Partial<User> = {}): User => ({
  kind: "user",
  id: `own-${id}`,
  text: `Mine ${id}`,
  failure: null,
  ...more,
});
const typed = (...ids: readonly string[]): LiveTail => ({
  items: ids.map((id) => mine(id)),
  streaming: new Map(),
});
/** What this window typed, and then a turn that the recording has not yet. */
const answeredBy = (turnId: string, ...ids: readonly string[]): LiveTail => {
  const payload = {
    workerId: A,
    turnId,
    blockIndex: 0,
    kind: "text",
    content: { type: "text", text: "On It." },
  };
  const { items, streaming } = typed(...ids);
  return { items: [...items, { kind: "block", id: "30", payload }], streaming };
};
const brief = (turns: readonly ThreadTurn[]) =>
  turns.map(({ id, number, prompt, unstarted }) => [id, number, prompt?.text ?? null, unstarted]);

describe("the words over a turn", () => {
  it("come from the log, after a reload and in another window", () => {
    const fix = { prompt: "Fix It", promptBytes: 6 };
    const recording = log(spawned, sent("a", fix), began("t", "a", 2));
    const [turn] = turnsOf(recording, A, null);
    expect(turn?.prompt).toEqual({ text: "Fix It", seq: 2, at: 2000, cutFrom: null, own: null });
    const cut = { prompt: "Fix", promptBytes: 300_000, truncated: true };
    const long = log(sent("a", cut));
    expect(turnsOf(long, A, null)[0]?.prompt?.cutFrom).toBe(300_000);
    // This window has all of it.
    expect(turnsOf(long, A, typed("a"))[0]?.prompt).toMatchObject({
      text: "Mine a",
      cutFrom: null,
    });
  });

  it("are this window's own copy where the log does not hold them, and nobody's guess", () => {
    const recording = log(spawned, sent("a"), sent("b"), began("t", "a", 2), over("t", "a", 2));
    expect(brief(turnsOf(recording, A, typed("a", "b")))).toEqual([
      ["t", 1, "Mine a", null],
      ["own-b", 2, "Mine b", "waiting"],
    ]);
    // Another window sent `a`: its words are not known here, and `b`'s do not stand in for them.
    const turns = turnsOf(recording, A, typed("b"));
    expect(brief(turns)).toEqual([
      ["t", 1, null, null],
      ["own-b", 2, "Mine b", "waiting"],
    ]);
    expect(turns[0]?.wordless).toBe("unsaved");
  });

  it("stand once whatever became of the message, because it went out with this window's id", () => {
    const first = (...rows: readonly Row[]) =>
      brief(turnsOf(log(spawned, sent("a"), ...rows), A, typed("a")));
    expect(first()).toEqual([["own-a", 1, "Mine a", "waiting"]]);
    expect(first(over("x", "a", 2, STOP))).toEqual([["own-a", null, "Mine a", "unsent"]]);
    expect(first(began("t", "a", 2))).toEqual([["t", 1, "Mine a", null]]);
  });

  it("stand once while a turn is newer than the recording", () => {
    const recording = log(spawned, sent("a"));
    expect(brief(turnsOf(recording, A, answeredBy("t", "a")))).toEqual([["t", 1, "Mine a", null]]);
  });

  it("are not those of another window's message that was taken back, before the recording knows it", () => {
    const theirs = (id: string) =>
      sent(id, { clientRequestId: `theirs-${id}`, prompt: `For ${id}` });
    const { items, streaming } = answeredBy("t");
    const payload = { workerId: A, turnId: "x", requestId: "a", ...STOP, durationMs: 0 };
    const back = { kind: "settled", id: "29", payload, unsent: true } as LiveTail["items"][number];
    const tail = { items: [back, ...items], streaming, turnBubbles: new Map([["t", ""]]) };
    const recording = log(spawned, theirs("a"), theirs("b"));
    expect(brief(turnsOf(recording, A, tail))).toEqual([
      ["a", null, "For a", "unsent"],
      ["t", 1, "For b", null],
    ]);
  });

  it("are still of a message that waits where the chat heard a turn end, and not that it was never sent", () => {
    const payload = { workerId: A, turnId: "t", requestId: "a", status: "ok", durationMs: 1 };
    const items = [{ kind: "settled", id: "3", payload } as LiveTail["items"][number]];
    const recording = log(spawned, sent("a", { prompt: "Fix It" }));
    const turns = turnsOf(recording, A, { items, streaming: new Map() });
    expect(turns.map(({ unstarted }) => unstarted)).not.toContain("unsent");
  });

  // A turn that this window began none of, as an event says it or the server's list.
  it.each(["", "listed"])(
    "are not lent to a new turn while another window's message waits before them: %j",
    (nobody) => {
      const theirs = sent("b", { clientRequestId: "theirs", prompt: "Theirs" });
      const tail = answeredBy("t", "a");
      const live = { ...tail, turnBubbles: new Map([["t", nobody]]) };
      expect(brief(turnsOf(log(spawned, theirs), A, live))).toEqual([
        ["t", 1, "Theirs", null],
        ["own-a", 2, "Mine a", "waiting"],
      ]);
    },
  );

  it.each(["", "listed"])(
    "are not lent to a turn that is known to answer none of them: %j",
    (nobody) => {
      const live = { ...answeredBy("t", "a"), turnBubbles: new Map([["t", nobody]]) };
      expect(brief(turnsOf(log(spawned, sent("a")), A, live))).toEqual([
        ["t", 1, null, null],
        ["own-a", 2, "Mine a", "waiting"],
      ]);
    },
  );

  it("stand at once over a turn of which only the start was heard", () => {
    const live = { ...typed("a"), currentTurnId: "t", turnBubbles: new Map([["t", "own-a"]]) };
    expect(brief(turnsOf(log(spawned, sent("a")), A, live))).toEqual([["t", 1, "Mine a", null]]);
  });

  it("of a message that was never sent say so, and it is not counted as a turn", () => {
    const recording = log(
      spawned,
      sent("a"),
      over("x", "a", 2, STOP),
      sent("b"),
      began("t", "b", 4),
    );
    const turns = turnsOf(recording, A, null);
    expect(brief(turns)).toEqual([
      ["a", null, null, "unsent"],
      ["t", 1, null, null],
    ]);
    expect(turns[0]?.turn).toMatchObject({ error: "The Session Was Stopped", cancelled: true });
    expect(turns[0]?.items).toEqual([]);
  });

  it("make no turn of the end of a message that never ran, before the log has it", () => {
    const payload = { workerId: A, turnId: "x", requestId: "a", durationMs: 0, ...STOP } as const;
    const items: LiveTail["items"] = [
      mine("a", { requestId: "a", failure: "unsent" }),
      { kind: "settled", id: "3", payload: { ...payload, status: "error" }, unsent: true },
    ];
    const tail = { items, streaming: new Map() };
    expect(brief(turnsOf(log(spawned, sent("a")), A, tail))).toEqual([
      ["own-a", null, "Mine a", "unsent"],
    ]);
    expect(brief(turnsOf(log(spawned), A, tail))).toEqual([["own-a", null, "Mine a", "unsent"]]);
  });

  it("say of a message that got no answer that nobody knows what became of it", () => {
    const items = [mine("a", { failure: "unknown" })];
    const tail: LiveTail = { items, streaming: new Map() };
    expect(brief(turnsOf(log(spawned), A, tail))).toEqual([["own-a", null, "Mine a", "lost"]]);
    // The log had it all the same.
    const recording = log(spawned, sent("a"), began("t", "a", 2));
    expect(brief(turnsOf(recording, A, tail))).toEqual([["t", 1, "Mine a", null]]);
  });

  it("say why there are none", () => {
    const why = (...rows: readonly Row[]) => turnsOf(log(...rows), A, null)[0]?.wordless;
    const says: Row = ["agent_block", { turnId: "t", kind: "text", content: { text: "Hm." } }];
    expect(why(spawned, says)).toBe("unsaved");
    expect(why(spawned, sent("a"), began("t", "a", 2))).toBe("unsaved");
    expect(why(began("t", "a", 7))).toBe("unloaded");
    // Codex began it.
    expect(why(spawned, beganAlone("t"))).toBe("nobody");
    expect(why(spawned, sent("a", { prompt: "Go" }), began("t", "a", 2))).toBeNull();
  });

  it("keep their identity while nothing about them changes", () => {
    const rows = [spawned, sent("a"), over("x", "a", 2, STOP), sent("b", { prompt: "Go" })];
    const before = turnsOf(log(...rows), A, null);
    expect(brief(before)).toEqual([
      ["a", null, null, "unsent"],
      ["b", 1, "Go", "waiting"],
    ]);
    expect(turnsOf(log(...rows), A, null, before)).toBe(before);
  });
});

describe("what the log says of an end", () => {
  const COMMAND = { command: "rm -r build" };
  const calls = (id: string): Row => [
    "agent_tool_call",
    { turnId: "t", toolUseId: id, name: "Bash", input: COMMAND },
  ];
  const back = (id: string, content = "", isError = false): Row => [
    "agent_tool_result",
    { turnId: "t", toolUseId: id, isError, content },
  ];
  const asks = (requestId: string, toolUseId: string): Row => [
    "agent_permission_request",
    { turnId: "t", requestId, tool: "Bash", input: COMMAND, toolUseId },
  ];
  const ends = (requestId: string, by: string, more: object = {}): Row => [
    "agent_permission_resolved",
    { turnId: "t", requestId, by, ...more },
  ];
  const settles = (more: object = {}): Row => [
    "agent_turn_settled",
    { turnId: "t", status: "ok", durationMs: 9, ...more },
  ];
  const itemsOf = (rows: readonly Row[], tail: LiveTail | null = null) =>
    (turnsOf(log(spawned, beganAlone("t"), ...rows), A, tail)[0]?.items ?? []).map((item) =>
      item.kind === "step"
        ? [item.call.id, item.ran]
        : item.kind === "ask"
          ? [item.request.outcome, item.untold]
          : [item.kind, "cut" in item ? item.cut : undefined],
    );

  it.each([
    ["user", { decision: "allow" }, true, "allowed"],
    ["user", { decision: "deny" }, false, "denied"],
    ["timeout", {}, false, "timedOut"],
    ["turn_cancelled", {}, false, "abandoned"],
    ["turn_ended", {}, false, "abandoned"],
    ["session_closed", {}, false, "abandoned"],
  ] as const)("a question that %s %j ended: whether its call ran is %s", (by, more, ran, how) => {
    const rows = [calls("c"), asks("q", "c"), ends("q", by, more), settles(STOP)];
    expect(itemsOf(rows)).toEqual([
      ["c", ran],
      [how, false],
    ]);
  });

  it("leaves what a withdrawn question came to, to the result of its call", () => {
    const rows = [calls("c"), asks("q", "c"), ends("q", "provider")];
    expect(itemsOf([...rows, settles()])).toEqual([["abandoned", true]]);
    expect(itemsOf([...rows, back("c", "ok"), settles()])).toEqual([
      ["c", true],
      ["abandoned", false],
    ]);
  });

  it("believes a result that says its call never ran, though that was allowed", () => {
    const words = "[Tool call not run: the turn was stopped before this call ran]";
    const rows = [calls("c"), asks("q", "c"), ends("q", "user", { decision: "allow" })];
    expect(itemsOf([...rows, back("c", words, true), settles(STOP)])).toEqual([
      ["c", false],
      ["allowed", false],
    ]);
  });

  it("runs a call from the moment that another window allowed it", () => {
    const rows = [calls("c"), asks("q", "c")];
    expect(itemsOf(rows)).toEqual([["waiting", false]]);
    expect(itemsOf([...rows, ends("q", "user", { decision: "allow" })])).toEqual([
      ["c", true],
      ["allowed", false],
    ]);
  });

  it("tells two calls with the same words apart by the call that each question names", () => {
    const allow = ends("q", "user", { decision: "allow" });
    const rows = [calls("c"), calls("d"), asks("q", "d"), asks("r", "c"), allow];
    expect(itemsOf([...rows, back("d", "ok")]).filter(([id]) => id === "c" || id === "d")).toEqual([
      ["d", true],
    ]);
  });

  it("shows words that a stop cut short as cut, once, and not beside their stream", () => {
    const said = (kind: string, content: object): Row => [
      "agent_block",
      { turnId: "t", blockIndex: 0, kind, content, partial: true },
    ];
    const rows = [
      said("thinking", { type: "thinking", thinking: "Hm" }),
      said("text", { type: "text", text: "The Tab" }),
      settles(STOP),
    ];
    const whole = [
      ["think", true],
      ["say", true],
    ];
    expect(itemsOf(rows)).toEqual(whole);
    const block = { turnId: "t", kind: "text", text: "The Tab" };
    const tail: LiveTail = { items: [], streaming: new Map([["t:1", block]]) };
    expect(itemsOf(rows, tail)).toEqual(whole);
  });

  it("shows cut words as cut before the log does", () => {
    const content = { type: "text", text: "The Tab" };
    const payload = { workerId: A, turnId: "t", blockIndex: 0, kind: "text", content };
    const row = { kind: "block", id: "30", payload: { ...payload, partial: true } } as const;
    const tail: LiveTail = { items: [row], streaming: new Map() };
    expect(itemsOf([], tail)).toEqual([["say", true]]);
  });

  it("adds a result that comes after the end to its step", () => {
    const rows = [calls("c"), settles()];
    const recording = (...more: readonly Row[]) => log(spawned, beganAlone("t"), ...rows, ...more);
    const before = turnsOf(recording(), A, null);
    const [turn] = turnsOf(recording(back("c", "Done")), A, null, before);
    const [step] = turn?.items ?? [];
    if (step?.kind !== "step") throw new Error("The turn has no step");
    expect(step.call.end).not.toBeNull();
    expect(step.result()).toBe("Done");
  });

  it("does not make a turn, or give a message, to a result whose call was not heard", () => {
    const payload = { workerId: A, turnId: "old", toolUseId: "c", name: "Unknown Tool", input: {} };
    const result = { workerId: A, turnId: "old", toolUseId: "c", isError: false, content: "" };
    const row = { kind: "tool_call", id: "30", payload, result, isResultOnly: true } as const;
    const tail: LiveTail = { items: [mine("a"), row], streaming: new Map() };
    expect(brief(turnsOf(log(spawned), A, tail))).toEqual([["own-a", 1, "Mine a", "waiting"]]);
  });
});
