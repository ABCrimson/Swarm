import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { cloneElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Why } from "#components/panel/Why";
import type { CausalityWalkResult } from "#lib/causality-walk";
import type { DomainEvent } from "#lib/event-bus";
import { foldLog, LogFold, type Recording } from "#lib/recorder/recording";
import { NO_FACTS, type ThreadRow } from "#lib/thread/threads";
import { turnsOf } from "#lib/thread/turns";
import { loseServer, serverIsBack } from "#test/server-link";

const walked = vi.hoisted(() => ({
  result: null as CausalityWalkResult | null,
  asked: vi.fn<(seq: number | null, attempt?: number) => void>(),
}));
vi.mock("#hooks/useCauses", () => ({
  useCauses: (_: unknown, seq: number | null, attempt?: number) => {
    walked.asked(seq, attempt);
    return walked.result;
  },
}));

const ID = "00000000-0000-4000-8000-00000000000a";
const OTHER = "00000000-0000-4000-8000-00000000000b";
const thread: ThreadRow = {
  id: ID,
  title: "Tides",
  titleFrom: "worker",
  kind: "agent",
  status: { kind: "idle", since: 0 },
  unheard: false,
  family: "idle",
  parent: null,
  children: [],
  repoRoot: null,
  worktreePath: null,
  inHome: false,
  branch: null,
  baseCommit: null,
  provider: "claude_code",
  model: null,
  tier: null,
  open: true,
  lastSeq: 0,
  lastAt: 0,
  facts: NO_FACTS,
};
type Row = readonly [type: string, payload: object, causeSeq?: number];
const logOf = (first: number, ...rows: readonly Row[]) =>
  foldLog(
    rows.map(
      ([type, payload, causeSeq], index): DomainEvent => ({
        seq: first + index,
        ts: (index + 1) * 1000,
        type,
        payload: { workerId: ID, ...payload },
        ...(causeSeq !== undefined && { causeSeq }),
      }),
    ),
    60_000,
  );
const call = (command: string): object => ({
  turnId: "t",
  toolUseId: "c",
  name: "Bash",
  input: { command },
});
const turn = (command = "pnpm test") =>
  logOf(
    1,
    [
      "agent_block",
      { turnId: "t", kind: "text", content: { type: "text", text: "I **run** the tests." } },
    ],
    ["agent_tool_call", call(command)],
    ["agent_tool_result", { turnId: "t", toolUseId: "c", isError: false, content: "ok" }],
    ["agent_turn_settled", { turnId: "t", status: "ok" }],
  );
const onGo = vi.fn();
type Log = Parameters<typeof Why>[0]["log"];
const loadEarlier = vi.fn();
const retry = vi.fn();
const READ: Log = {
  earlier: false,
  loadingEarlier: false,
  earlierError: null,
  loadEarlier,
  error: null,
  closing: false,
  retry,
};
const loadEvents = vi.fn();
const swarmOf = (recording: Recording | null): Parameters<typeof Why>[0]["swarm"] => ({
  state: {
    status: recording === null ? "loading" : "ready",
    error: null,
    recording,
    earlier: recording?.earlier ? { seq: 1, at: 1 } : null,
    loadingEarlier: false,
    earlierError: null,
  },
  retry,
  loadEarlier: loadEvents,
});
const why = (
  recording: Recording | null,
  seq: number | null,
  log: Partial<Log> = {},
  shared = recording,
) => (
  <Why
    {...{ thread, seq, recording, onGo }}
    rows={new Map([[ID, thread]])}
    swarm={swarmOf(shared)}
    log={{ ...READ, ...log }}
    turns={recording === null ? [] : turnsOf(recording, ID, null)}
  />
);
const show = (...of: Parameters<typeof why>) => render(why(...of));
const led = () => screen.getAllByRole("list")[0] ?? document.body;

beforeEach(() => {
  vi.resetAllMocks();
  walked.result = null;
});

describe("Why", () => {
  it("says how to begin while nothing is selected, and not that there is nothing", () => {
    show(turn(), null);
    expect(screen.getByText("Nothing Selected.")).toBeVisible();
    expect(screen.queryByRole("list")).toBeNull();
  });

  it("offers the request of the same turn where no cause was recorded, and says so", async () => {
    show(turn(), 2);
    const [request, step] = within(led()).getAllByRole("listitem");
    expect(request).toHaveTextContent(/^RequestMessage Not RecordedSame Turn$/);
    expect(step).toHaveTextContent(/^Step.*Ran pnpm test$/);
    expect(within(led()).getByRole("button", { current: true })).toHaveTextContent("Ran pnpm test");
    // Said once: the entry says what is missing.
    expect(screen.getAllByText(/Not Recorded/)).toHaveLength(1);
    // It has no row and no mark, so there is nothing to select.
    expect(within(led()).queryByRole("button", { name: /^Request/ })).toBeNull();
  });

  it("leads to the message, where one was recorded", async () => {
    const recording = logOf(
      1,
      ["agent_turn_requested", { requestId: "r", prompt: "Check The Tides", promptBytes: 15 }],
      ["agent_turn_dispatched", { turnId: "t", requestId: "r" }, 1],
      ["agent_tool_call", call("pnpm test")],
    );
    show(recording, 3);
    expect(screen.queryByText(/^Cause Not Recorded\. /)).toBeNull();
    await userEvent.setup().click(within(led()).getByRole("button", { name: /^Request.*Tides/ }));
    expect(onGo).toHaveBeenCalledExactlyOnceWith(ID, 1);
  });

  it("shows what was said just before, what followed, and the event as it is in the log", async () => {
    show(turn(), 2);
    expect(screen.getByRole("heading", { name: "What It Said Just Before" })).toBeVisible();
    expect(screen.getByText("run")).toBeVisible();
    expect(screen.getByRole("heading", { name: "What Followed" })).toBeVisible();
    await userEvent.setup().click(screen.getByText("Event 2"));
    expect(screen.getByRole("region", { name: "The Recorded Event" })).toHaveTextContent(
      '"toolUseId": "c"',
    );
  });

  it.each([
    [null, "Reading Its Cause"],
    [{ failure: "Boom", incomplete: true }, "Its Cause Could Not Be Read."],
    [{ incomplete: true }, "Its Cause Is Not In The Log Any More."],
    [{ truncated: true }, "Its Cause Lies Before What Is Loaded."],
    [{}, "Its Cause Lies Before What Is Loaded."],
  ])("tells a cause that is not loaded from one that nobody recorded: %j", (more, words) => {
    walked.result = more && {
      rows: [],
      truncated: false,
      incomplete: false,
      failure: null,
      ...more,
    };
    show(logOf(50, ["worker_killed", {}, 7]), 50);
    expect(screen.getByText(words)).toBeVisible();
    expect(screen.queryByText(/Cause Not Recorded/)).toBeNull();
  });

  it("names the thread of an entry that is another's, and leads there", async () => {
    const recording = logOf(
      1,
      ["worker_spawned", { workerId: OTHER, name: "Parent \u202E" }],
      ["worker_spawned", { name: "Tides" }, 1],
    );
    show(recording, 2);
    const parent = within(led()).getByRole("button", { name: /Parent .*, Start/ });
    expect(parent).toHaveTextContent("Parent \\u202E, Start");
    await userEvent.setup().click(parent);
    expect(onGo).toHaveBeenCalledExactlyOnceWith(OTHER, 1);
  });

  it("calls another thread what the list calls it, where the log that is here has no name for it", () => {
    const recording = logOf(
      1,
      ["agent_tool_call", { ...call("ls"), workerId: OTHER }],
      ["worker_spawned", { name: "Tides" }, 1],
    );
    const { rerender } = show(recording, 2);
    expect(within(led()).getByRole("button", { name: /, Step/ })).toHaveTextContent(
      /^Worker 00000000, Step/,
    );
    const other = { ...thread, id: OTHER, title: "Name The Buoys \u202E" };
    const rows = new Map([
      [ID, thread],
      [OTHER, other],
    ]);
    rerender(cloneElement(why(recording, 2), { rows }));
    expect(within(led()).getByRole("button", { name: /, Step/ })).toHaveTextContent(
      /^Name The Buoys \\u202E, Step/,
    );
  });

  it("spells what an agent wrote", () => {
    show(turn("echo \u202Eevil"), 2);
    expect(within(led()).getByRole("button", { current: true })).toHaveTextContent("\\u202Eevil");
  });
});

/** The walk back from the cause `seq`, which found the event of `worker` there. */
const found = (seq: number, worker = ID, more: Partial<CausalityWalkResult> = {}) => ({
  rows: [{ seq, ts: seq, type: "agent_tool_call", payload: { workerId: worker } }],
  truncated: false,
  incomplete: false,
  failure: null,
  ...more,
});
/** An end whose cause is the event 7, and what is loaded begins after that. */
const caused = () => logOf(50, ["worker_killed", {}, 7]);
const press = () => screen.queryByRole("button", { name: /Read|Load|Go To/ });

describe("Why of what is not here", () => {
  it("loads earlier turns for a cause that lies before them", async () => {
    walked.result = found(7);
    const { rerender } = show(caused(), 50, { earlier: true });
    expect(screen.getByText("Its Cause Lies Before What Is Loaded.")).toBeVisible();
    await userEvent.setup().click(screen.getByRole("button", { name: "Load Earlier Turns" }));
    expect(loadEarlier).toHaveBeenCalledOnce();
    rerender(why(caused(), 50, { earlier: true, loadingEarlier: true }));
    expect(press()).toHaveAttribute("aria-busy", "true");
    rerender(why(caused(), 50, { earlier: true, earlierError: "Boom" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Its Cause Could Not Be Read.");
    expect(press()).toHaveTextContent("Load Earlier Turns");
    // Nothing more of the thread can be loaded: a press would do nothing.
    rerender(why(caused(), 50));
    expect(press()).toBeNull();
  });

  it("does not take what the walk could not find behind the cause for the cause", () => {
    walked.result = found(7, ID, { incomplete: true });
    const { rerender } = show(caused(), 50, { earlier: true });
    expect(screen.getByText("Its Cause Lies Before What Is Loaded.")).toBeVisible();
    walked.result = found(7, ID, { failure: "Boom" });
    rerender(why(caused(), 50, { earlier: true }));
    expect(screen.getByText("Its Cause Lies Before What Is Loaded.")).toBeVisible();
  });

  it("leads to the other thread that a cause lies in, which no page of this one brings", async () => {
    walked.result = found(7, OTHER);
    show(caused(), 50, { earlier: true });
    expect(screen.getByText("Its Cause Lies In Another Thread.")).toBeVisible();
    await userEvent.setup().click(screen.getByRole("button", { name: "Go To Its Cause" }));
    expect(onGo).toHaveBeenCalledExactlyOnceWith(OTHER, 7);
    expect(loadEarlier).not.toHaveBeenCalled();
  });

  it("reads a cause again that could not be read, and keeps its button meanwhile", async () => {
    walked.result = { rows: [], truncated: false, incomplete: false, failure: "Boom" };
    show(caused(), 50, { earlier: true });
    const button = screen.getByRole("button", { name: "Read It Again" });
    walked.result = null;
    await userEvent.setup().click(button);
    expect(walked.asked).toHaveBeenLastCalledWith(7, 1);
    expect(screen.getByText("Reading Its Cause")).toBeVisible();
    expect(button).toBeVisible();
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button).toHaveFocus();
  });

  it("waits for a part between that is being read, and offers to read it again after that failed", async () => {
    const log = new LogFold();
    const [first, last] = [...logOf(5, ["worker_spawned", {}]).log, ...caused().log];
    if (first === undefined || last === undefined) throw new Error("two events");
    log.append([first]);
    log.append([last], true);
    const torn = log.snapshot(60_000);
    walked.result = found(7);
    const { rerender } = show(torn, 50, { closing: true });
    expect(screen.getByText("Reading Its Cause")).toBeVisible();
    expect(press()).toBeNull();
    rerender(why(torn, 50));
    expect(screen.getByRole("alert")).toHaveTextContent("Its Cause Could Not Be Read.");
    await userEvent.setup().click(screen.getByRole("button", { name: "Read It Again" }));
    expect(retry).toHaveBeenCalledOnce();
  });

  it("offers nothing where nothing helps: never recorded, gone from the log, the server away", () => {
    show(logOf(1, ["worker_killed", {}]), 1, { earlier: true, earlierError: "Boom" });
    expect(screen.getByText("Cause Not Recorded. The Chain Starts Here.")).toBeVisible();
    expect(press()).toBeNull();
    walked.result = { rows: [], truncated: false, incomplete: true, failure: null };
    show(caused(), 50, { earlier: true });
    expect(screen.getByText("Its Cause Is Not In The Log Any More.")).toBeVisible();
    expect(press()).toBeNull();
  });

  it("says that the server is away in place of all that only it can bring, and asks again when it is back", () => {
    walked.result = { rows: [], truncated: false, incomplete: false, failure: "Lost" };
    show(caused(), 50, { earlier: true, earlierError: "Lost" });
    expect(press()).toBeVisible();
    loseServer(1);
    expect(screen.getByText("Its Cause Is Not Loaded, And The Server Is Away.")).toBeVisible();
    expect(screen.queryByText(/Could Not Be Read|Lies Before/)).toBeNull();
    expect(press()).toBeNull();
    expect(walked.asked).toHaveBeenLastCalledWith(null, 0);
    serverIsBack();
    expect(walked.asked).toHaveBeenLastCalledWith(7, 0);
  });

  it("does not say that nothing was recorded of a turn whose beginning is not loaded", () => {
    const part = { ...turn(), earlier: true };
    const { rerender } = show(part, 2, { earlier: true });
    expect(screen.getByText("What Came Before Is Not Loaded.")).toBeVisible();
    expect(press()).toHaveTextContent("Load Earlier Turns");
    expect(within(led()).getByText("Message Not Loaded")).toBeVisible();
    rerender(why(part, 2, { earlier: true, earlierError: "Boom" }));
    expect(screen.getByRole("alert")).toHaveTextContent("What Came Before Could Not Be Read.");
    loseServer(1);
    expect(
      screen.getByText("What Came Before Is Not Loaded, And The Server Is Away."),
    ).toBeVisible();
    expect(press()).toBeNull();
    expect(screen.queryByText(/^Cause Not Recorded\. /)).toBeNull();
  });

  it("calls a message that the log names and does not hold here not loaded", () => {
    show(logOf(50, ["agent_tool_call", call("ls"), 7]), 50, { earlier: true });
    expect(within(led()).getByText("Message Not Loaded")).toBeVisible();
    expect(screen.queryByText(/Not Recorded\./)).toBeNull();
  });

  it("says of the selected event itself why it is not here", async () => {
    const user = userEvent.setup();
    const { rerender } = show(null, 9);
    expect(screen.getByText("Reading This Event")).toBeVisible();
    rerender(why(null, 9, { error: "Boom" }));
    expect(screen.getByRole("alert")).toHaveTextContent("This Event Could Not Be Read.");
    await user.click(screen.getByRole("button", { name: "Read It Again" }));
    expect(retry).toHaveBeenCalledOnce();
    rerender(why(caused(), 9, { earlier: true }));
    expect(screen.getByText("This Event Is Not In What Is Loaded.")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Load Earlier Turns" }));
    expect(loadEarlier).toHaveBeenCalledOnce();
    rerender(why(caused(), 99, { earlier: true }));
    expect(screen.getByText("This Event Is Not In What Is Loaded.")).toBeVisible();
    expect(press()).toBeNull();
    loseServer(1);
    expect(screen.getByText("This Event Is Not Loaded, And The Server Is Away.")).toBeVisible();
  });

  it("does not say that no cause was recorded of an event that only shares its call, and names one", () => {
    const recording = logOf(
      1,
      ["agent_turn_requested", { requestId: "r", prompt: "Go", promptBytes: 2 }],
      ["agent_turn_dispatched", { turnId: "t", requestId: "r" }, 1],
      ["agent_tool_call", call("ls"), 1],
      ["agent_tool_result", { turnId: "t", toolUseId: "c", isError: false, content: "" }, 1],
    );
    show(recording, 4);
    expect(within(led()).getByText("Same Call")).toBeVisible();
    expect(screen.queryByText(/Cause Not Recorded/)).toBeNull();
  });
});

describe("the words of an entry of Why", () => {
  const asked: Row = ["agent_turn_requested", { requestId: "r", prompt: "Go", promptBytes: 2 }];
  const begun: Row = ["agent_turn_dispatched", { turnId: "t", requestId: "r" }, 1];
  const result = (more: object = {}): Row => [
    "agent_tool_result",
    { turnId: "t", toolUseId: "c", isError: false, content: "ok", ...more },
    1,
  ];
  const ended: Row = ["agent_turn_settled", { turnId: "t", status: "ok", durationMs: 9000 }, 1];
  const list = (heading: string) => {
    const next = screen.getByRole("heading", { name: heading }).nextElementSibling;
    if (!(next instanceof HTMLElement)) throw new Error("No list");
    return within(next)
      .getAllByRole("listitem")
      .map(({ textContent }) => textContent.replace(/\d\d:\d\d:\d\d/, " "));
  };

  it.each([
    [{}, "Result Done In 1 s", "Step Ran pnpm test"],
    [{ isError: true, content: "exit 1" }, "Result Failed", "Step Ran pnpm test, Failed"],
  ])(
    "say only what came of the step that is selected, and all of it alone: %j",
    (more, came, did) => {
      const recording = logOf(
        1,
        asked,
        begun,
        ["agent_tool_call", call("pnpm test"), 1],
        result(more),
        ended,
      );
      const { rerender } = show(recording, 3);
      expect(list("What Followed")).toEqual([came]);
      rerender(why(recording, 4));
      expect(list("What Led To This")).toEqual([
        expect.stringMatching(/^Request Go/),
        `${did}Same Call`,
        did.replace("Step", "Result"),
      ]);
      rerender(why(recording, 1));
      expect(list("What Followed").at(-1)).toBe("Turn End Finished A Turn In 3 s");
    },
  );

  it("give no time to a request whose turn is not here from its beginning", () => {
    const part = { ...logOf(20, ["agent_tool_call", call("ls")], result()), earlier: true };
    show(part, 20, { earlier: true });
    const [request, step] = within(led()).getAllByRole("listitem");
    expect(request).toHaveTextContent(/^RequestMessage Not Loaded/);
    expect(request?.querySelector("time")).toBeNull();
    expect(step?.querySelector("time")).not.toBeNull();
  });

  it("say the day of an event of another day", () => {
    const recording = foldLog(
      [
        { seq: 1, ts: 1000, type: "worker_spawned", payload: { workerId: ID, name: "Tides" } },
        {
          seq: 2,
          ts: 3 * 86_400_000,
          type: "worker_killed",
          payload: { workerId: ID },
          causeSeq: 1,
        },
      ],
      3 * 86_400_000,
    );
    show(recording, 2);
    const [start, stop] = within(led()).getAllByRole("listitem");
    expect(start?.querySelector("time")).toHaveTextContent(/^[A-Z][a-z]{2} \d+, \d\d:\d\d:\d\d$/);
    expect(stop?.querySelector("time")).toHaveTextContent(/^\d\d:\d\d:\d\d$/);
  });

  it("claim of nothing that it runs while the server is away", () => {
    show(logOf(1, asked, begun, ["agent_tool_call", call("sleep 9"), 1]), 3);
    const here = () => within(led()).getByRole("button", { current: true });
    expect(here()).toHaveTextContent(/Running sleep 9$/);
    loseServer(1);
    expect(here()).toHaveTextContent(/Began sleep 9$/);
  });

  it("are for the call of another thread those that it has there", () => {
    const start = { toolUseId: "p", name: "mcp__swarm__spawn_worker", input: { title: "Tides" } };
    const recording = logOf(
      1,
      ["worker_spawned", { workerId: OTHER, name: "Parent" }],
      ["agent_tool_call", { workerId: OTHER, turnId: "o", ...start }],
      ["worker_spawned", { name: "Tides" }, 2],
      ["agent_tool_result", { workerId: OTHER, turnId: "o", toolUseId: "p", isError: false }],
    );
    show(recording, 3);
    expect(within(led()).getByRole("button", { name: /Parent, Step/ })).toHaveTextContent(
      /Started Tides$/,
    );
  });
});

it("says before an event only what was said before it", () => {
  const say = (text: string): Row => [
    "agent_block",
    { turnId: "t", kind: "text", content: { type: "text", text } },
  ];
  show(logOf(1, say("First words."), ["agent_tool_call", call("ls")], say("Last words.")), 2);
  expect(screen.getByText("First words.")).toBeVisible();
  expect(screen.queryByText("Last words.")).toBeNull();
});

describe("What Followed in a thread that read itself", () => {
  const step = { turnId: "t", toolUseId: "c", name: "mcp__swarm__spawn_worker", input: {} };
  const own = logOf(
    5,
    ["agent_tool_call", step],
    ["agent_tool_result", { turnId: "t", toolUseId: "c", isError: false }],
  );
  const child = (earlier: boolean): Recording => ({
    ...logOf(8, ["worker_spawned", { workerId: OTHER, name: "Child 1" }, 5]),
    earlier,
  });
  const missing = /^Part Of The Log Is Not Loaded, And What Other Threads Did Because Of It/;

  it("has the start of the child that only the log of all threads holds, by its name", async () => {
    show(own, 5, {}, child(false));
    const start = screen.getByRole("button", { name: /^Child 1, Start/ });
    await userEvent.setup().click(start);
    expect(onGo).toHaveBeenCalledExactlyOnceWith(OTHER, 8);
    expect(screen.queryByText(missing)).toBeNull();
  });

  it("says that more may have followed where that log is not here from the event on", async () => {
    const { rerender } = show(own, 5, {}, child(true));
    expect(screen.getByText(missing)).toBeVisible();
    await userEvent.setup().click(screen.getByRole("button", { name: "Load Earlier Events" }));
    expect(loadEvents).toHaveBeenCalledOnce();
    // Its result reaches no other thread, nor does a command.
    rerender(why(own, 6, {}, child(true)));
    expect(screen.queryByText(missing)).toBeNull();
    rerender(why(logOf(5, ["agent_tool_call", call("ls")]), 5, {}, child(true)));
    expect(screen.queryByText(missing)).toBeNull();
  });
});
