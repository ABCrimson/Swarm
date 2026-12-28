// What the recorder may say of a log it has not read all of. Each sentence is
// held against four kinds of log: one loaded in part, one with a gap that
// could not be read, one whose reader was away before the loaded part, and one
// whose agents died, in each order. `Brief.test.tsx` holds the page's own
// sentences against the same.

import { describe, expect, it } from "vitest";
import type { DomainEvent } from "#lib/event-bus";
import { asOf } from "#lib/recorder/as-of";
import { clock, day } from "#lib/recorder/clock";
import { countWords, Deck } from "#lib/recorder/deck";
import { digest, needs } from "#lib/recorder/digest";
import { markOf } from "#lib/recorder/marks";
import { LogFold, partlyLoaded, type Recording } from "#lib/recorder/recording";
import {
  answerWords,
  calmWords,
  costOf,
  needLine,
  runsOn,
  spoken,
  stateLine,
  tell,
} from "#lib/recorder/words";

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const MINUTE = 60_000;
const START = new Date(2026, 11, 24, 22).getTime();

type Row = readonly [type: string, payload?: object];
const spawned: Row = ["worker_spawned", { name: "Probe" }];
const session: Row = [
  "agent_session_started",
  { provider: "claude_code", sessionKey: "s", capabilities: { nativeCost: true } },
];
const codex: Row = [
  "agent_session_started",
  { provider: "codex", sessionKey: "own", capabilities: { nativeCost: false } },
];
const childAsk: Row = [
  "agent_permission_request",
  {
    turnId: "child-turn",
    requestId: "r",
    tool: "commandExecution",
    input: { threadId: "child", turnId: "child-turn", itemId: "i", command: "ls" },
  },
];
const call: Row = ["agent_tool_call", { turnId: "t", toolUseId: "c", name: "Bash", input: {} }];
const ask: Row = [
  "agent_permission_request",
  { turnId: "t", requestId: "r", tool: "commandExecution", input: { command: "ls" } },
];
const settled = (more: object = {}): Row => [
  "agent_turn_settled",
  { turnId: "t", status: "ok", costUsd: 2, durationMs: 900, ...more },
];
const failed = settled({ status: "error", error: "Boom" });
const limited = settled({ status: "error", error: "You've hit your session limit · resets 3pm" });
const died = settled({
  status: "error",
  error: "Process Exited Without A Receipt (x)",
  costUsd: null,
  durationMs: 0,
});
const shell: Row = ["worker_state", { state: "error" }];
const agent: Row = ["agent_session_exited", { exitCode: 1 }];
const typed: Row = ["worker_input", { preview: "ls" }];
const message: Row = ["agent_turn_requested", { requestId: "q" }];

/** What a log lacks: what came `before` its rows, what lay `within` them after so many, or what came `after` them. */
interface Lack {
  readonly before?: boolean;
  readonly within?: number;
  readonly after?: boolean;
}
const ALL: Lack = {};

/** The rows a minute apart, read 3 minutes after the last. */
function read(rows: readonly Row[], { before = false, within, after = false }: Lack): Recording {
  const events = rows.map(
    ([type, payload], i): DomainEvent => ({
      seq: (i + 1) * 10,
      ts: START + i * MINUTE,
      type,
      payload: { workerId: A, ...payload },
    }),
  );
  const fold = new LogFold();
  fold.append(events.slice(0, within));
  if (within !== undefined) fold.append(events.slice(within), true);
  return fold.snapshot(START + (rows.length + 2) * MINUTE, { torn: after, earlier: before });
}
const live = new Set([A]);
const calm = (recording: Recording, who: ReadonlySet<string> | null = live) =>
  calmWords(recording, needs(recording, { live: who }));
const counted = (
  recording: Recording,
  at = recording.now,
  who: ReadonlySet<string> | null = live,
) => countWords(asOf(recording, { at }, who));
function lane(recording: Recording, at = recording.now) {
  const [found] = asOf(recording, { at }, live).lanes;
  if (found === undefined) throw new Error("no lane");
  return found;
}
const state = (recording: Recording, at = recording.now, short = false) =>
  spoken(stateLine(recording, lane(recording, at), at, { short }));
const others = (recording: Recording) =>
  needs(recording, { live }).others.map((need) => needLine(recording, need, recording.now));

const FROM = `${day(START)}, ${clock(START)}`;
const NO_REQUEST = `No Request Since ${FROM} Is Waiting On You; Earlier Ones Are Not Loaded`;
const NO_LOADED = "No Loaded Request Is Waiting On You; Part Of The Log Could Not Be Read";
const NOTHING = "Nothing Is Waiting On You";
const NOT_KNOWN = "Nothing Is Known To Be Waiting On You";

describe("that nothing waits", () => {
  const whole = [spawned, session, call, settled()];
  it.each<[string, readonly Row[], Lack, string, string]>([
    ["a whole log", whole, ALL, NOTHING, "Nobody Waiting, 0 Working"],
    ["a start that is loaded", whole, { before: true }, NOTHING, "Nobody Waiting, 0 Working"],
    [
      "a start that is not",
      [typed],
      { before: true },
      NO_REQUEST,
      "As Loaded: None Waiting, 0 Working",
    ],
    ["a gap at the end", whole, { after: true }, NO_LOADED, "As Loaded: None Waiting, 0 Working"],
    ["a gap it was heard after", whole, { within: 2 }, NOTHING, "Nobody Waiting, 0 Working"],
    [
      "a gap only its shell was heard after",
      [...whole, typed],
      { within: 4 },
      NO_LOADED,
      "As Loaded: None Waiting, 0 Working",
    ],
    [
      "both",
      [typed, typed],
      { before: true, within: 1 },
      NO_LOADED,
      "As Loaded: None Waiting, 0 Working",
    ],
    [
      "a worker at work whose start is not",
      [call],
      { before: true },
      NO_REQUEST,
      "As Loaded: None Waiting, 1 Working",
    ],
    [
      "a gap a Codex worker went on after",
      [spawned, codex, call, call],
      { within: 3 },
      NO_LOADED,
      "As Loaded: None Waiting, 1 Working",
    ],
    [
      "a gap a Codex worker's turn ended after",
      [spawned, codex, call, settled()],
      { within: 3 },
      NO_LOADED,
      "As Loaded: None Waiting, 0 Working",
    ],
    [
      "a gap an agent of an unknown provider went on after",
      [spawned, call],
      { within: 1 },
      NO_LOADED,
      "As Loaded: None Waiting, 1 Working",
    ],
    [
      "a gap a Claude Code worker went on after",
      [spawned, session, call, call],
      { within: 3 },
      NO_LOADED,
      "As Loaded: None Waiting, 1 Working",
    ],
    [
      "a gap the agent's end was read after",
      [spawned, codex, call, agent],
      { within: 3 },
      NOTHING,
      "Nobody Waiting, 0 Working",
    ],
    [
      "a worker of which only its shell's exit is",
      [shell],
      { before: true },
      NO_REQUEST,
      "As Loaded: None Waiting, 0 Working",
    ],
    [
      "a gap a worker's shell exited after",
      [spawned, shell],
      { within: 1 },
      NO_LOADED,
      "As Loaded: None Waiting, 0 Working",
    ],
    ["a plain terminal that exited", [spawned, shell], ALL, NOTHING, "Nobody Waiting, 0 Working"],
    [
      "a gap before the worker began",
      [["session_created", { workerId: B }], spawned, codex, call],
      { within: 1 },
      NOTHING,
      "Nobody Waiting, 1 Working",
    ],
    [
      "a sub-agent's question without an answer",
      [spawned, codex, call, childAsk, settled()],
      ALL,
      NOT_KNOWN,
      "None Known Waiting, 0 Working",
    ],
    [
      "the same, in the worker's next turn",
      [spawned, codex, call, childAsk, settled(), ["agent_tool_call", { turnId: "u" }]],
      ALL,
      NOT_KNOWN,
      "None Known Waiting, 1 Working",
    ],
    [
      "the same, with the agent gone",
      [spawned, codex, call, childAsk, settled(), agent],
      ALL,
      NOTHING,
      "Nobody Waiting, 0 Working",
    ],
  ])("is said as far as it is known: %s", (_, rows, lack, brief, counts) => {
    const recording = read(rows, lack);
    expect(calm(recording)).toBe(brief);
    expect(counted(recording)).toBe(counts);
  });

  it("is said of a gap that a Claude Code request in it cannot have outlasted", () => {
    const rows = [spawned, session, call, ...Array.from({ length: 12 }, () => call)];
    const recording = read(rows, { within: 3 });
    // Ten minutes after the gap its adapter has denied whatever was asked in it.
    expect(counted(recording, START + 12 * MINUTE)).toBe("As Loaded: None Waiting, 1 Working");
    expect(counted(recording, START + 13 * MINUTE)).toBe("Nobody Waiting, 1 Working");
  });

  it("is said flatly of a playhead that comes before what is not known", () => {
    // Before the gap, and before the end of the turn a sub-agent asked in.
    const torn = read([spawned, codex, call, call], { within: 3 });
    expect(counted(torn, START + 2 * MINUTE)).toBe("Nobody Waiting, 1 Working");
    const asked = read([spawned, codex, call, childAsk, settled()], ALL);
    expect(counted(asked, START + 3 * MINUTE - 1)).toBe("Nobody Waiting, 1 Working");
  });

  it("is not kept open by a worker that is gone, whose sub-agent asked", () => {
    const recording = read([spawned, codex, call, childAsk, settled()], ALL);
    expect(calm(recording, new Set())).toBe(NOTHING);
    // While it was there, nobody knew either.
    expect(counted(recording, START + 4 * MINUTE - 1, new Set())).toBe(
      "1 Waiting On You, 0 Working",
    );
    const later = read([spawned, codex, call, childAsk, settled(), typed], ALL);
    expect(counted(later, START + 4.5 * MINUTE, new Set())).toBe("None Known Waiting, 0 Working");
  });

  it("is not said of a worker that no loaded event names", () => {
    const both = new Set([A, B]);
    expect(calm(read(whole, { before: true }), both)).toBe(NO_REQUEST);
    expect(calm(read(whole, { before: true }), null)).toBe(NO_REQUEST);
    expect(
      countWords(asOf(read(whole, { before: true }), { at: START + 5 * MINUTE }, both)),
    ).toMatch(/^As Loaded: /);
    expect(calm(read(whole, { within: 2 }), both)).toBe(NO_LOADED);
    // A worker without an event in a whole log has done nothing yet.
    expect(calm(read(whole, ALL), both)).toBe(NOTHING);
    // One that is gone leaves nothing to ask.
    expect(calm(read([typed], { before: true }), new Set())).toBe(NOTHING);
  });
});

describe("a request", () => {
  it("still waits in a whole log, and was waiting where the log breaks off", () => {
    const rows = [spawned, session, ask];
    const whole = read(rows, ALL);
    const torn = read(rows, { after: true });
    expect(state(whole)).toBe("Waiting On You 3 min");
    expect(state(torn)).toBe(`Asked You At ${clock(START + 2 * MINUTE)}`);
    expect(state(torn, torn.now, true)).toBe(`Asked ${clock(START + 2 * MINUTE)}`);
    const labelOf = (recording: Recording) => {
      const moment = recording.moments.find(({ kind }) => kind === "asked");
      const present = { now: recording.now, waiting: new Set([30]) };
      return moment && markOf(recording, moment, present).label;
    };
    expect([labelOf(whole), labelOf(torn)]).toEqual(["Waiting On You 3 min", "Asked You"]);
  });

  it.each<[string, readonly Row[], Lack, RegExp]>([
    ["open", [ask], ALL, /^No Answer Is Recorded Yet$/],
    ["open before a gap", [ask], { after: true }, /^No Answer Is Loaded; /],
    ["given up", [ask, settled()], ALL, /^The Turn Ended Before An Answer Was Recorded$/],
    ["given up across a gap", [ask, settled()], { within: 1 }, /^No Answer Is Loaded; /],
  ])("has an answer said as far as it is known: %s", (_, rows, lack, words) => {
    const recording = read(rows, lack);
    const [request] = recording.requests.values();
    if (request === undefined) throw new Error("no request");
    expect(answerWords(recording, request, request.end === null)).toMatch(words);
  });
});

describe("a message that nothing has answered", () => {
  const done = [spawned, session, call, settled()];
  it.each<[string, readonly Row[], Lack]>([
    ["a whole log", done, ALL],
    ["a log loaded in part", [typed], { before: true }],
    ["a gap before it", done, { within: 4 }],
    ["a gap in the middle", done, { within: 2 }],
    ["a gap after it", done, { after: true }],
    ["an agent that died", [spawned, session, call, died, agent], ALL],
    ["an agent that died, then its shell", [spawned, session, call, died, agent, shell], ALL],
    ["a shell that exited, then its agent", [spawned, session, call, shell, died, agent], ALL],
    ["a worker that was killed", [spawned, session, call, ["worker_killed"]], ALL],
  ])("is no work, and nothing that waits on you: %s", (_, rows, lack) => {
    // Typing into its shell is done to a worker too, and no sign that its agent lives.
    const [without, recording] = [read([...rows, typed], lack), read([...rows, message], lack)];
    expect(recording.prompts.size).toBe(1);
    expect(state(recording)).not.toMatch(/Working|Waiting/);
    expect(counted(recording)).toMatch(/(None|Nobody) Waiting, 0 Working$/);
    expect(needs(recording, { live }).waiting).toEqual([]);
    expect(calm(recording)).toBe(calm(without));
    expect(others(recording)).toEqual(others(without));
  });

  it("is of an agent, whose start need not be loaded", () => {
    expect(runsOn(lane(read([spawned, message], ALL)).lane)).toBe("An Unnamed Agent");
  });
});

describe("how a worker stands", () => {
  const time = (minute: number) => clock(START + minute * MINUTE);
  it.each<[string, readonly Row[], Lack, string]>([
    ["finished", [spawned, session, call, settled()], ALL, "Idle 3 min"],
    [
      "finished before a gap",
      [spawned, call, settled()],
      { after: true },
      `Not Loaded Since ${time(2)}`,
    ],
    ["mid-turn before a gap", [spawned, call], { after: true }, `Not Loaded Since ${time(1)}`],
    // A call that began before the gap may be over, and one behind it may wait for one that is not loaded.
    ["mid-turn on both sides of one", [spawned, call, call], { within: 2 }, "Working 4 min"],
    [
      "nothing but its start before a gap",
      [spawned],
      { after: true },
      `Not Loaded Since ${time(0)}`,
    ],
    ["only its shell heard, its start not loaded", [typed], { before: true }, "Not Loaded"],
    [
      "heard, its start and turns not loaded",
      [["bus_message"]],
      { before: true },
      `Last Heard ${time(0)}`,
    ],
    ["killed before a gap", [spawned, ["worker_killed"]], { after: true }, `Killed At ${time(1)}`],
    ["its agent gone", [spawned, session, call, died, agent], ALL, `Agent Exited At ${time(4)}`],
    [
      "its agent gone, then its shell",
      [spawned, session, agent, shell],
      ALL,
      `Exited At ${time(3)}`,
    ],
    [
      "its shell gone, then its agent",
      [spawned, session, shell, agent],
      ALL,
      `Exited At ${time(3)}`,
    ],
    [
      "its shell gone, its agent not",
      [spawned, session, call, settled(), shell],
      ALL,
      "Idle 4 min",
    ],
    [
      "its shell gone, its start not loaded",
      [shell],
      { before: true },
      `Its Shell Exited At ${time(0)}`,
    ],
  ])("is said as far as it is known: %s", (_, rows, lack, words) => {
    expect(state(read(rows, lack))).toBe(words);
  });

  it("is not known inside a gap, whatever is known after it", () => {
    const recording = read([spawned, call, settled(), typed, settled({ turnId: "u" })], {
      within: 3,
    });
    expect(state(recording, START + 2.5 * MINUTE)).toBe(`Not Loaded Since ${time(2)}`);
    expect(counted(recording, START + 2.5 * MINUTE)).toMatch(/^As Loaded: /);
    expect(state(recording)).toBe("Idle 3 min");
  });

  it("does not say that a turn finished which did not, or that one was", () => {
    const now = (...rows: Row[]) => {
      const recording = read(rows, ALL);
      return state(recording, recording.to);
    };
    expect(now(spawned)).toBe("Terminal Open");
    expect(now(spawned, session)).toBe("Idle 1 min");
    expect(now(session)).toBe("Just Started");
    expect(now(spawned, call, settled())).toBe("Just Finished");
    expect(now(spawned, call, failed)).toBe("Just Stopped");
  });

  it("does not name a program that nothing loaded names", () => {
    const [known, unknown] = [read([spawned], ALL), read([spawned], { after: true })];
    expect(runsOn(lane(known).lane)).toBe("Plain Terminal");
    expect(runsOn(lane(unknown).lane)).toBe("What It Runs Is Not Loaded");
    const start = ({ moments: [moment] }: Recording) => moment;
    for (const [recording, words] of [
      [known, "Started As A Plain Terminal"],
      [unknown, "Started"],
    ] as const) {
      const moment = start(recording);
      expect(moment && tell(recording, moment).words).toBe(words);
    }
  });
});

describe("what a worker needs", () => {
  const cut = "Probe Lost Its Agent Mid-Turn";
  const gone = "Probe Stopped By Itself";
  it.each<[string, readonly Row[], Lack, readonly string[]]>([
    ["a failed turn", [spawned, call, failed], ALL, ["Probe Stopped At A Failed Turn"]],
    ["a limit", [spawned, call, limited], ALL, ["Probe Stopped At A Limit"]],
    [
      "then a gap",
      [spawned, call, failed],
      { after: true },
      ["Probe Stopped At A Failed Turn, Then Not Loaded"],
    ],
    ["agent died, settled", [spawned, session, call, died, agent], ALL, [cut]],
    ["agent died, not settled", [spawned, session, call, agent], ALL, [cut]],
    ["agent, then shell", [spawned, session, call, died, agent, shell], ALL, [gone]],
    ["shell, then agent", [spawned, session, call, shell, died, agent], ALL, [gone]],
    ["shell, then agent between turns", [spawned, session, shell, agent], ALL, [gone]],
    ["only the shell", [spawned, session, shell], ALL, []],
    [
      "only the shell, its start not loaded",
      [shell],
      { before: true },
      ["Thread 00000000's Shell Exited"],
    ],
    ["killed", [spawned, session, call, ["worker_killed"]], ALL, []],
  ])("is said once, and as it was: %s", (_, rows, lack, words) => {
    expect(others(read(rows, lack))).toEqual(words);
  });

  it("is not silence where the log breaks off", () => {
    const rows = [spawned, call];
    const later = (lack: { torn?: true }) => {
      const fold = new LogFold();
      fold.append(
        rows.map(([type, payload], i) => ({
          seq: i + 1,
          ts: START,
          type,
          payload: { workerId: A, ...payload },
        })),
      );
      return fold.snapshot(START + 60 * MINUTE, lack);
    };
    expect(others(later({}))).toEqual(["Probe Went Silent Mid-Turn"]);
    expect(others(later({ torn: true }))).toEqual([]);
  });
});

describe("sums", () => {
  const paid = [spawned, session, call, settled()];
  it.each<[string, readonly Row[], Lack, string | null]>([
    ["a whole log", paid, ALL, "$2.00"],
    ["its start loaded", paid, { before: true }, "$2.00"],
    ["its start not loaded", [call, settled()], { before: true }, "$2.00+"],
    ["a gap", paid, { within: 2 }, "$2.00+"],
    ["no cost given", [spawned, session, call, died], ALL, null],
  ])("of a worker are the least it cost where some is not loaded: %s", (_, rows, lack, words) => {
    expect(costOf(lane(read(rows, lack)))).toBe(words);
  });

  it("of an interval name only who gave a cost", () => {
    const sum = (rows: readonly Row[], lack: Lack = ALL) => digest(read(rows, lack), START);
    expect(sum(paid)).toMatchObject({ dollars: 2, priced: ["claude_code"], uncosted: 0 });
    expect(sum([spawned, session, call, died])).toMatchObject({ priced: [], uncosted: 1 });
    expect(sum([call, settled()])).toMatchObject({ dollars: 2, priced: [null], uncosted: 0 });
    expect(sum(paid)).toMatchObject({ torn: false, endless: false });
    expect(sum(paid, { within: 2 }).torn).toBe(true);
    expect(sum([spawned, ["agent_turn_started"]]).endless).toBe(true);
  });

  it("of a turn say when some of it is not loaded", () => {
    const partly = (rows: readonly Row[], lack: Lack) => {
      const recording = read(rows, lack);
      const turn = recording.turns.get("t");
      if (turn === undefined) throw new Error("no turn");
      return partlyLoaded(recording, turn);
    };
    expect(partly([spawned, call, settled()], { before: true })).toBe(false);
    expect(partly([call, settled()], { before: true })).toBe(true);
    expect(partly([spawned, call, settled()], { within: 2 })).toBe(true);
    // Its length says that it began after the gap.
    expect(partly([spawned, typed, call, settled({ durationMs: 60_000 })], { within: 1 })).toBe(
      false,
    );
    expect(partly([spawned, call, settled(), typed], { within: 3 })).toBe(false);
  });
});

describe("the live region", () => {
  const said = (lack: Lack, press: (deck: Deck) => void) => {
    const recording = read([spawned, session, call, settled()], lack);
    const deck = new Deck({ recording, now: recording.now, live, left: null }, { from: null });
    press(deck);
    deck.rest();
    return deck.store.getState().said;
  };
  it.each<[string, (deck: Deck) => void, string, string]>([
    [
      "show all",
      (deck) => deck.showAll(),
      "All Of The Recording Is In View",
      "All That Is Loaded Is In View",
    ],
    [
      "squeeze",
      (deck) => deck.stretchStep(-1),
      "All Of The Recording Is In View",
      "All That Is Loaded Is In View",
    ],
    [
      "back",
      (deck) => {
        deck.home();
        deck.step(-1);
        deck.step(-1);
      },
      "No Earlier Mark",
      "No Earlier Mark Is Loaded",
    ],
  ])("does not call the loaded part the recording: %s", (_, press, whole, part) => {
    expect(said(ALL, press)).toBe(whole);
    expect(said({ before: true }, press)).toBe(part);
  });

  it("says that there may be later marks where the log breaks off", () => {
    expect(said(ALL, (deck) => deck.step(1))).toBe("No Later Mark");
    expect(said({ after: true }, (deck) => deck.step(1))).toBe("No Later Mark Is Loaded");
  });

  it("says at every playhead what the counts are of", () => {
    expect(said(ALL, (deck) => deck.end())).toMatch(/\. Nobody Waiting, 0 Working$/);
    expect(said({ after: true }, (deck) => deck.end())).toMatch(
      /\. As Loaded: None Waiting, 0 Working$/,
    );
  });
});
