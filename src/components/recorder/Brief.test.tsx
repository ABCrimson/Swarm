// What the page says of a log it has not read all of: the brief, the totals,
// the columns under the strip and the list, over a log loaded in part, one
// with a gap that could not be read, one whose reader was away before the
// loaded part, and one whose agents died. `claims.test.ts` holds the sentences
// about one worker against the same logs.

import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Brief } from "#components/recorder/Brief";
import { Desk } from "#components/recorder/Desk";
import { ListView } from "#components/recorder/ListView";
import type { DomainEvent } from "#lib/event-bus";
import type { Absence } from "#lib/recorder/absence";
import { clock, day } from "#lib/recorder/clock";
import { Deck } from "#lib/recorder/deck";
import { LogFold, type Recording } from "#lib/recorder/recording";

const MINUTE = 60_000;
const START = new Date(2026, 11, 24, 12).getTime();
const IDS = {
  a: "00000000-0000-4000-8000-00000000000a",
  b: "00000000-0000-4000-8000-00000000000b",
};

type Row = readonly [worker: keyof typeof IDS, type: string, payload?: object];
const spawned = (worker: keyof typeof IDS, name = "Probe"): Row => [
  worker,
  "worker_spawned",
  { name },
];
const session = (provider = "claude_code"): Row => [
  "a",
  "agent_session_started",
  { provider, sessionKey: "s", capabilities: { nativeCost: provider === "claude_code" } },
];
const ask = (worker: keyof typeof IDS = "a"): Row => [
  worker,
  "agent_permission_request",
  { turnId: worker, requestId: "r", tool: "commandExecution", input: { command: "ls" } },
];
const call: Row = [
  "a",
  "agent_tool_call",
  { turnId: "a", toolUseId: "c", name: "Bash", input: {} },
];
const settled = (more: object = {}): Row => [
  "a",
  "agent_turn_settled",
  { turnId: "a", status: "ok", costUsd: 2, durationMs: 900, ...more },
];
const died = settled({
  status: "error",
  error: "Process Exited Without A Receipt (x)",
  costUsd: null,
  durationMs: 0,
});

interface Lack {
  readonly before?: boolean;
  readonly within?: number;
  readonly after?: boolean;
}

/** The rows a minute apart, read 3 minutes after the last. */
function read(rows: readonly Row[], { before = false, within, after = false }: Lack = {}) {
  const events = rows.map(
    ([worker, type, payload], i): DomainEvent => ({
      seq: (i + 1) * 10,
      ts: START + i * MINUTE,
      type,
      payload: { workerId: IDS[worker], ...payload },
    }),
  );
  const fold = new LogFold();
  fold.append(events.slice(0, within));
  if (within !== undefined) fold.append(events.slice(within), true);
  return fold.snapshot(START + (rows.length + 2) * MINUTE, { torn: after, earlier: before });
}

const away = (left: number, back: number): Absence => ({
  left: START + left * MINUTE,
  back: START + back * MINUTE,
});

function deckOf(recording: Recording, absence: Absence | null = null): Deck {
  const live = new Set(Object.values(IDS));
  const left = absence?.left ?? null;
  return new Deck({ recording, now: recording.now, live, left }, { from: null });
}

/** The brief's headline and digest as one text each. */
function brief(recording: Recording, absence: Absence | null = null) {
  const { container, unmount } = render(
    <Brief
      deck={deckOf(recording, absence)}
      absence={absence}
      room={4}
      onOpenWorker={vi.fn()}
      onList={vi.fn()}
    />,
  );
  const text = (selector: string) => container.querySelector(selector)?.textContent ?? null;
  const said = {
    headline: text(".rec-headline h2") ?? text(".rec-calm"),
    ask: text(".rec-headline p"),
    digest: text(".rec-digest"),
  };
  unmount();
  return said;
}

const NOON = clock(START);
const FROM = `${day(START)}, ${NOON}`;
const both = [spawned("a"), spawned("b", "Desk")];
const turn = [...both, session(), call, settled()];

describe("the headline", () => {
  it.each<[string, readonly Row[], Lack, string, RegExp]>([
    ["one", [...both, ask()], {}, "Probe Is Waiting On You", /^For 3 min, To Run ls$/],
    [
      "one, then a gap",
      [...both, ask()],
      { after: true },
      "Probe Was Waiting On You",
      /^Since 12:02, To Run ls\. What Followed Could Not Be Read$/,
    ],
    [
      "two",
      [...both, ask("a"), ask("b")],
      {},
      "2 Workers Are Waiting On You",
      /^Probe The Longest, For 4 min/,
    ],
    [
      "two, then a gap",
      [...both, ask("a"), ask("b")],
      { after: true },
      "2 Workers Were Waiting On You",
      /^Probe The Longest.*, Since 12:02/,
    ],
    [
      "two, and more that may be older",
      [spawned("a"), ask("a"), ask("b")],
      { before: true },
      "2 Workers Are Waiting On You",
      /^Probe The Longest, For/,
    ],
  ])("says who waits as far as it is known: %s", (_, rows, lack, headline, asked) => {
    const said = brief(read(rows, lack));
    expect(said.headline).toBe(headline);
    expect(said.ask).toMatch(asked);
  });

  it("counts at least those that are loaded while another worker's past is not", () => {
    const deck = deckOf(read([spawned("a"), ask("a"), ask("b")], { before: true }));
    const { recording, present, left } = deck.store.getState();
    deck.load({
      recording,
      now: present.now,
      left,
      live: new Set([...Object.values(IDS), "00000000-0000-4000-8000-00000000000c"]),
    });
    render(<Brief deck={deck} absence={null} room={4} onOpenWorker={vi.fn()} onList={vi.fn()} />);
    const headline = screen.getByRole("heading", { name: "At Least 2 Workers Are Waiting On You" });
    expect(headline.nextElementSibling).toHaveTextContent(/^Probe The Longest Of These, /);
  });

  it("names a sub-agent, and is not calm about one that no answer is recorded for", () => {
    const start: Row = [
      "a",
      "agent_session_started",
      { provider: "codex", sessionKey: "own", capabilities: { nativeCost: false } },
    ];
    const asked: Row = [
      "a",
      "agent_permission_request",
      {
        turnId: "child-turn",
        requestId: "r",
        tool: "commandExecution",
        input: { threadId: "child", turnId: "child-turn", itemId: "i", command: "ls" },
      },
    ];
    const rows = [...both, start, call, asked];
    expect(brief(read(rows)).headline).toBe("Probe's Subagent Is Waiting On You");
    expect(brief(read([...rows, settled({ costUsd: null })])).headline).toBe(
      "Nothing Is Known To Be Waiting On You",
    );
  });
});

describe("the digest", () => {
  it.each<[string, readonly Row[], Lack, Absence | null, string]>([
    ["a whole log", turn, {}, null, `Since ${FROM}. 1 Turn Finished. Claude Code Cost $2.00.`],
    [
      "loaded in part",
      turn,
      { before: true },
      null,
      `Since ${FROM}, Where The Loaded History Begins. 1 Turn Finished. Claude Code Cost $2.00.`,
    ],
    [
      "a gap",
      turn,
      { within: 3 },
      null,
      `Since ${FROM}. Part Of It Could Not Be Read: 1 Turn Finished. Claude Code Cost $2.00.`,
    ],
    [
      "a gap, and no end that is known",
      [...both, session()],
      { after: true },
      null,
      `Since ${FROM}. Part Of It Could Not Be Read: No Turn Is Known To Have Ended. `,
    ],
    ["no turn", both, {}, null, `Since ${FROM}. No Turn Ended. `],
    [
      "a chat, whose turns have no end",
      [...both, ["b", "agent_turn_started"]],
      {},
      null,
      `Since ${FROM}. No Turn Is Known To Have Ended. `,
    ],
    [
      "an agent that died",
      [...both, session(), call, died, ["a", "agent_session_exited"]],
      {},
      null,
      `Since ${FROM}. 1 Turn Did Not Finish. 1 Turn Gave No Cost.`,
    ],
    [
      "no price",
      [...both, session("codex"), call, settled({ costUsd: null })],
      {},
      null,
      `Since ${FROM}. 1 Turn Finished. Codex Reports No Price.`,
    ],
    [
      "no session start",
      [...both, call, settled()],
      {},
      null,
      `Since ${FROM}. 1 Turn Finished. Agents Cost $2.00.`,
    ],
    [
      "away, all of it loaded",
      turn,
      {},
      away(1, 6),
      "You Were Away 5 min. 1 Turn Finished. Claude Code Cost $2.00.",
    ],
    [
      "away from before what is loaded",
      turn,
      { before: true },
      away(-10, 6),
      `You Were Away 16 min. Of That Only What Came After ${FROM} Is Loaded: 1 Turn Finished. Claude Code Cost $2.00.`,
    ],
    [
      "away before what is loaded",
      turn,
      { before: true },
      away(-20, -10),
      "You Were Away 10 min. Nothing Of That Is Loaded.",
    ],
    [
      "away before the first event",
      turn,
      {},
      away(-20, -10),
      "You Were Away 10 min. Nothing Was Recorded.",
    ],
    [
      "away after the last event",
      turn,
      {},
      away(5, 6),
      "You Were Away 1 min. Nothing Was Recorded.",
    ],
    [
      "away in a gap",
      turn,
      { after: true },
      away(5, 6),
      "You Were Away 1 min. What Was Recorded Then Could Not Be Read.",
    ],
  ])("says what it covers: %s", (_, rows, lack, absence, words) => {
    expect(brief(read(rows, lack), absence).digest).toBe(words);
  });
});

/** The sections under the strip, at the playhead's own time. */
function desk(recording: Recording, at = recording.now) {
  const deck = deckOf(recording);
  deck.goTo(at);
  const source = {
    read: async () => ({ events: [], through: null }),
    subscribe: () => () => undefined,
    head: () => 0,
  };
  const { container, unmount } = render(
    <Desk
      deck={deck}
      source={source}
      wide
      detailsRef={{ current: null }}
      onOpenWorker={vi.fn()}
      onDone={vi.fn()}
    />,
  );
  const lines = (selector: string) =>
    Array.from(
      container.querySelectorAll(`${selector} > :is(h2, p, strong)`),
      (el) => el.textContent,
    );
  const said = {
    totals: lines(".rec-totals"),
    before: lines(".rec-moment").slice(1),
    files: lines(".rec-files").slice(1),
  };
  unmount();
  return said;
}

describe("the totals", () => {
  it.each<[string, readonly Row[], Lack, readonly string[]]>([
    ["a whole log", turn, {}, ["Spent On Claude Code By 12:07", "$2.00", "0 Files Written"]],
    [
      "loaded in part",
      turn,
      { before: true },
      ["Spent On Claude Code From 12:00 To 12:07", "$2.00", "0 Files Written Since Then"],
    ],
    [
      "a gap",
      turn,
      { within: 3 },
      [
        "Spent On Claude Code By 12:07",
        "$2.00",
        "0 Files Written",
        "Without What Could Not Be Read",
      ],
    ],
    [
      "an agent that died before it gave a cost",
      [...both, session(), call, died],
      {},
      ["No Cost Recorded By 12:07", "0 Files Written"],
    ],
    [
      "the same, loaded in part",
      [...both, session(), call, died],
      { before: true },
      ["No Cost Loaded By 12:07", "0 Files Written Since 12:00"],
    ],
    [
      "one with a price and one whose start is not loaded",
      [...turn, ["b", "agent_turn_settled", { turnId: "b", status: "ok", costUsd: 1 }]],
      {},
      ["Spent On Claude Code And Other Agents By 12:08", "$3.00", "0 Files Written"],
    ],
  ])("say what they are of: %s", (_, rows, lack, totals) => {
    expect(desk(read(rows, lack)).totals).toEqual(totals);
  });
});

describe("an empty column", () => {
  it.each<[string, Lack, number, readonly string[], readonly string[]]>([
    ["a whole log", {}, 0, [], ["None Yet"]],
    ["loaded in part", { before: true }, 0, [], ["None Loaded"]],
    [
      "after a gap",
      { after: true },
      7,
      ["What Came Right Before This Could Not Be Read"],
      ["None Loaded"],
    ],
  ])("is not said to be empty where it is not known: %s", (_, lack, minute, before, files) => {
    const said = desk(read(turn, lack), START + minute * MINUTE);
    expect(said.before).toEqual(before);
    expect(said.files).toEqual(files);
  });

  it("says what is recorded or loaded before a playhead without marks", () => {
    // A session's start is no mark.
    expect(desk(read([session(), call])).before).toEqual(["Nothing Is Recorded Before This"]);
    expect(desk(read([session(), call], { before: true })).before).toEqual([
      "Nothing Is Loaded Before This",
    ]);
  });
});

describe("the list", () => {
  it.each<[string, Lack, string]>([
    ["a whole log", {}, "Every Mark Of The Recording"],
    ["loaded in part", { before: true }, "Every Loaded Mark Of The Recording"],
    ["a gap", { within: 2 }, "Every Loaded Mark Of The Recording"],
  ])("says what its rows are: %s", (_, lack, words) => {
    // jsdom lays nothing out, so it has nothing to scroll.
    Element.prototype.scrollIntoView ??= () => undefined;
    render(
      <ListView
        deck={deckOf(read(turn, lack))}
        ref={null}
        only={null}
        shown={1}
        onMore={vi.fn()}
        onAll={vi.fn()}
        history={null}
      />,
    );
    expect(screen.getByRole("table", { name: new RegExp(`^${words} With`) })).toBeInTheDocument();
  });
});
