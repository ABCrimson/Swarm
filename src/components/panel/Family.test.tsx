import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Family } from "#components/panel/Family";
import type { FeedState } from "#lib/recorder/feed";
import type { Recording } from "#lib/recorder/recording";
import { foldLog } from "#lib/recorder/recording";
import { NO_FACTS, type ThreadRow } from "#lib/thread/threads";
import { loseServer, serverIsBack } from "#test/server-link";
import { threadRecording } from "#test/threads-fixture";

const lookForName = vi.hoisted(() => vi.fn());
vi.mock("#lib/thread/names", () => ({ lookForName }));

const row = (id: string, more: Partial<ThreadRow> = {}): ThreadRow => ({
  id,
  title: id,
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
  provider: null,
  model: null,
  tier: null,
  open: true,
  lastSeq: 0,
  lastAt: 0,
  facts: NO_FACTS,
  ...more,
});
const whole = foldLog([], 0);
const onOpen = vi.fn();
const loadEarlier = vi.fn();
const retry = vi.fn();
const stateOf = (recording: Recording | null, more: Partial<FeedState> = {}): FeedState => ({
  status: recording === null ? "loading" : "ready",
  error: null,
  recording,
  earlier: recording?.earlier ? { seq: 1, at: 1 } : null,
  loadingEarlier: false,
  earlierError: null,
  ...more,
});
const family = (
  thread: ThreadRow,
  all: readonly ThreadRow[],
  recording: Recording | null = whole,
  more: Partial<FeedState> = {},
) => (
  <Family
    {...{ thread, onOpen }}
    swarm={{ state: stateOf(recording, more), retry, loadEarlier }}
    rows={new Map(all.map((one) => [one.id, one]))}
  />
);
const show = (...of: Parameters<typeof family>) => render(family(...of));

beforeEach(() => {
  vi.resetAllMocks();
});

describe("Family", () => {
  it("says of a thread that is alone what the log says, in one sentence", () => {
    const alone = row("Alone");
    show(alone, [alone]);
    expect(screen.getByText("No Family.")).toBeVisible();
    expect(screen.queryByRole("list")).toBeNull();
  });

  it.each([
    ["not read yet", null],
    ["not loaded whole", { ...whole, earlier: true }],
    ["torn", { ...whole, tears: [{ fromSeq: 1, toSeq: 2, at: 0 }] }],
  ])("does not say so while the log is %s", (_, recording) => {
    const alone = row("Alone");
    show(alone, [alone], recording as Recording | null);
    expect(screen.getByText("Family Not Known.")).toBeVisible();
    expect(screen.queryByText("No Family.")).toBeNull();
  });

  it("does not call a thread alone whose parent the log names and does not hold", () => {
    const orphan = row("Orphan", { parent: "Gone" });
    show(orphan, [orphan]);
    expect(screen.getByText("Family Not Known.")).toBeVisible();
  });

  it("shows parent and children as one tree, marks this thread, and opens the others", async () => {
    const child = row("Backfill \u202E", { parent: "Top" });
    const top = row("Top", { children: [child.id, "Writer"] });
    show(child, [top, child, row("Writer", { parent: "Top" })]);
    const parent = screen.getByRole("button", { name: /Top/ });
    const item = parent.closest("li") ?? document.body;
    expect(within(item).getAllByRole("listitem")).toHaveLength(2);
    expect(screen.getByRole("button", { current: true })).toHaveTextContent("Backfill \\u202E");
    await userEvent.setup().click(parent);
    expect(onOpen).toHaveBeenCalledExactlyOnceWith("Top");
  });

  it("asks for the name of one that began before the loaded log, and gives its end no time", async () => {
    const ended = { kind: "ended", since: 0 } as const;
    const old = row("Older Thread", { titleFrom: "log", status: ended, parent: "Top", lastSeq: 7 });
    const top = row("Top", { children: [old.id] });
    show(top, [top, old]);
    const line = screen.getByRole("button", { name: /Older Thread/ });
    expect(line).toHaveTextContent(/^Older ThreadEnded$/);
    await waitFor(() => expect(lookForName).toHaveBeenCalledOnce());
    const item = line.closest("li");
    expect(lookForName).toHaveBeenCalledWith(old.id, item, 7, expect.any(AbortSignal));
  });

  it("says of each what it does itself, and not what its children ask", () => {
    const [request] = threadRecording().requests.values();
    if (request === undefined) throw new Error("Nobody asks in the fixture");
    const status: ThreadRow["status"] = {
      kind: "needs_you",
      since: Date.now() - 5 * 60_000,
      request,
      deadline: null,
    };
    const child = row("Backfill", { parent: "Top", status, family: "needs_you" });
    const unread = row("Unread", { parent: "Top", unheard: true });
    const top = row("Top", { children: [child.id, unread.id], family: "needs_you" });
    show(top, [top, child, unread]);
    const line = (name: RegExp) => screen.getByRole("button", { name });
    expect(line(/Backfill/)).toHaveTextContent("Waiting 5 min For Your Answer");
    expect(within(line(/Top/)).getByRole("img", { name: "Idle" })).toBeVisible();
    expect(within(line(/Unread/)).queryByRole("img")).toBeNull();
    expect(line(/Unread/)).toHaveTextContent(/^UnreadNot Read$/);
  });
});

const part: Recording = { ...whole, earlier: true };
const press = () => screen.queryByRole("button", { name: /Read|Load/ });

describe("Family of a log that is not all here", () => {
  const alone = row("Alone");

  it("offers earlier events where they are not loaded, and says when they could not be read", async () => {
    const { rerender } = show(alone, [alone], part);
    expect(screen.getByText(/^Part Of The Log Is Not Loaded, And What Started This/)).toBeVisible();
    await userEvent.setup().click(screen.getByRole("button", { name: "Load Earlier Events" }));
    expect(loadEarlier).toHaveBeenCalledExactlyOnceWith();
    rerender(family(alone, [alone], part, { loadingEarlier: true }));
    expect(press()).toHaveAttribute("aria-busy", "true");
    rerender(family(alone, [alone], part, { earlierError: "Boom" }));
    expect(screen.getByRole("alert")).toHaveTextContent(/^Part Of The Log Could Not Be Read, /);
    expect(press()).toHaveTextContent("Load Earlier Events");
  });

  it.each([
    ["torn", { ...whole, tears: [{ fromSeq: 1, toSeq: 2, from: 0, to: 0 }] }, {}],
    ["given up", whole, { status: "failed", error: "Boom" }],
    ["given up before its first page", null, { status: "failed", error: "Boom" }],
  ] as const)("reads a log again that is %s", async (_, recording, more) => {
    show(alone, [alone], recording, more);
    expect(screen.getByRole("alert")).toHaveTextContent(/^Part Of The Log Could Not Be Read, /);
    await userEvent.setup().click(screen.getByRole("button", { name: "Read It Again" }));
    expect(retry).toHaveBeenCalledExactlyOnceWith();
  });

  it("offers nothing while the log is read or the server is away, nor where nobody was recorded", () => {
    const { rerender } = show(alone, [alone], null);
    expect(screen.getByText("The Log Is Being Read.")).toBeVisible();
    expect(press()).toBeNull();
    rerender(family(alone, [alone], part, { earlierError: "Lost" }));
    loseServer(1);
    expect(
      screen.getByText("Part Of The Log Is Not Loaded, And The Server Is Away."),
    ).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(press()).toBeNull();
    serverIsBack();
    expect(press()).toBeVisible();
    rerender(family(alone, [alone]));
    expect(screen.getByText("No Family.")).toBeVisible();
    expect(press()).toBeNull();
  });

  it("does not say that a thread is alone while the server is away, whose threads go on", () => {
    const { rerender } = show(alone, [alone]);
    expect(screen.getByText("No Family.")).toBeVisible();
    loseServer(1);
    expect(screen.getByText("Family Not Known.")).toBeVisible();
    expect(screen.queryByText("No Family.")).toBeNull();
    const words = "Nothing Is Heard Now, And The Server Is Away.";
    expect(screen.getByText(words)).toBeVisible();
    // More of a family that is drawn may have begun, too.
    const child = row("Child", { parent: "Top" });
    const top = row("Top", { children: ["Child"] });
    rerender(family(top, [top, child]));
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(screen.getByText(words)).toBeVisible();
    serverIsBack();
    expect(screen.queryByText(words)).toBeNull();
  });

  it("says when what is over was over, and not how long ago, which reads as how long it lasted", () => {
    const since = Date.now() - 4 * 60_000;
    const kids = [
      row("Ran Out", { parent: "Top", status: { kind: "ended", since } }),
      row("Was Killed", { parent: "Top", status: { kind: "stopped", since, by: null } }),
    ];
    const top = row("Top", { children: kids.map(({ id }) => id) });
    show(top, [top, ...kids]);
    const line = (name: RegExp) => screen.getByRole("button", { name }).textContent;
    expect(line(/Ran Out/)).toMatch(/Ended ([A-Z][a-z]{2} \d+, )?\d\d:\d\d$/);
    expect(line(/Was Killed/)).toMatch(/Stopped ([A-Z][a-z]{2} \d+, )?\d\d:\d\d$/);
  });

  it("says that another thread started it, though the list does not have that one", () => {
    const orphan = row("Orphan", { parent: "Gone" });
    const { rerender } = show(orphan, [orphan]);
    expect(screen.getByText(/Another Thread Started This One/)).toBeVisible();
    expect(press()).toBeNull();
    const child = row("Child", { parent: "Orphan" });
    const first = { ...orphan, children: ["Child"] };
    rerender(family(child, [first, child], part));
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(screen.getByText(/Another Thread Started The First Of These/)).toBeVisible();
    expect(screen.getByText(/And More Of It May Be In It/)).toBeVisible();
  });

  it("claims of no thread that it works or still waits while the server is away", () => {
    const now = Date.now();
    const since = now - 5 * 60_000;
    const [request] = threadRecording().requests.values();
    if (request === undefined) throw new Error("Nobody asks in the fixture");
    const working = { kind: "working", since, sinceKnown: true, turn: null, call: null } as const;
    const kids = [
      row("Works", { parent: "Top", status: working }),
      row("Begun", { parent: "Top", status: { ...working, sinceKnown: false } }),
      row("Asks", { parent: "Top", status: { kind: "needs_you", since, request, deadline: null } }),
      row("Waits", { parent: "Top", status: { kind: "queued", since, count: 1 } }),
    ];
    const top = row("Top", { children: kids.map(({ id }) => id) });
    show(top, [top, ...kids]);
    const line = (name: RegExp) => screen.getByRole("button", { name }).textContent;
    expect(line(/Works/)).toBe("WorksWorking 5 min");
    expect(line(/Begun/)).toBe("BegunWorking");
    expect(line(/Waits/)).toBe("WaitsQueued 5 min");
    loseServer(now);
    expect(line(/Works/)).toMatch(/^WorksLast Heard \d\d:\d\d$/);
    expect(
      within(screen.getByRole("button", { name: /Works/ })).getByRole("img", { name: "Silent" }),
    ).toBeVisible();
    expect(line(/Asks/)).toMatch(/^AsksWaiting For Your Answer Since \d\d:\d\d$/);
    expect(line(/Waits/)).toMatch(/^WaitsQueued Since \d\d:\d\d$/);
  });

  it("does not say what a thread does before the log is read, where only the server named it", () => {
    const child = row("Child", { parent: "Top" });
    const top = row("Top", { children: ["Child"], lastSeq: 9 });
    show(top, [top, child], null);
    expect(screen.getByRole("button", { name: /Child/ })).toHaveTextContent(/^ChildNot Read Yet$/);
    expect(screen.getByRole("button", { name: /Top/ })).toHaveTextContent(/Idle/);
  });

  it("dates what a thread did on another day", () => {
    const [turn] = threadRecording().turns.values();
    if (turn === undefined) throw new Error("The fixture has turns");
    const since = Date.now() - 9 * 86_400_000;
    const child = row("Child", { parent: "Top", status: { kind: "finished", since, turn } });
    const top = row("Top", { children: ["Child"] });
    show(top, [top, child]);
    expect(screen.getByRole("button", { name: /Child/ })).toHaveTextContent(
      /Finished [A-Z][a-z]{2} \d+, \d\d:\d\d$/,
    );
  });
});
