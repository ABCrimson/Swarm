import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore, Provider } from "jotai";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { FeedState } from "#lib/recorder/feed";
import { foldLog } from "#lib/recorder/recording";
import { agentPermissionRespond, agentSpawn } from "#lib/tauri";
import { NO_FACTS } from "#lib/thread/threads";
import { installIntersectionObserver } from "#test/intersection-observer";
import { NOW, THREADS, threadEvents, threadRecording } from "#test/threads-fixture";
import "#test/top-layer-shim";

const recording = threadRecording();
const feed = vi.hoisted(() => ({ state: null as FeedState | null }));
vi.mock("#hooks/useRecorderFeed", () => ({ useRecorderFeed: () => feed }));
// What it reads and sends has suites of its own.
vi.mock("#lib/thread/start", () => ({ startThreads: vi.fn() }));
const invoke = vi.hoisted(() => vi.fn());
vi.mock("#lib/tauri", async (original) => ({
  ...(await original<typeof import("#lib/tauri")>()),
  invoke,
  agentPermissionRespond: vi.fn(async () => ({ applied: true })),
  agentProbe: vi.fn(async () => ({ available: true })),
  agentSendTurn: vi.fn(async () => null),
  agentSpawn: vi.fn(),
}));

const ready: FeedState = {
  status: "ready",
  error: null,
  recording,
  earlier: null,
  loadingEarlier: false,
  earlierError: null,
};
const { hebrew, backfill, "search-index": search, tides } = THREADS;
const running = [hebrew, backfill, search, tides].map(({ id }) => ({
  id,
  state: "running" as const,
  startedAt: "2026-12-24T12:00:00Z",
}));

/** The facts of a thread outlive a reset of their store, so each case has modules of its own. */
const load = async () => ({
  ...(await import("#components/command/CommandPalette")),
  ...(await import("#components/shell/ThreadShell")),
  ...(await import("#store/answers")),
  ...(await import("#store/compose")),
  ...(await import("#store/link")),
  ...(await import("#store/notices")),
  ...(await import("#store/places")),
  ...(await import("#store/thread-facts")),
  ...(await import("#store/ui")),
  ...(await import("#store/workers")),
});
let the: Awaited<ReturnType<typeof load>>;
let store: ReturnType<typeof createStore>;
const shell = () => (
  <Provider store={store}>
    <the.ThreadShell />
  </Provider>
);
const show = () => render(shell());
const open = (id: string) =>
  act(() => store.set(the.tilesAtom, { open: [{ kind: "thread", id }], focus: 0, sizes: [1] }));
const depth = () => document.querySelector("[data-frame]")?.getAttribute("data-depth");
const place = () => store.get(the.tilesAtom).open[0];
const title = () => screen.getByRole("heading", { level: 1 });
const rowOf = (id: string) => {
  const row = document.querySelector<HTMLElement>(`[data-thread="${id}"]`);
  if (row === null) throw new Error(`No row for ${id}`);
  return row;
};
const factsOf = (id: string) => the.useThreadFacts.getState().facts.get(id);

beforeEach(async () => {
  vi.useRealTimers();
  localStorage.clear();
  vi.resetModules();
  the = await load();
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  installIntersectionObserver({ intersecting: false });
  feed.state = ready;
  store = createStore();
  the.useThreadFacts.setState({ status: "ready" });
  the.useWorkerStore.setState({
    listed: true,
    workers: new Map(running.map((one) => [one.id, one])),
  });
});

describe("ThreadShell by the keyboard", () => {
  it("goes to the next thread that needs you with Ctrl+J, and puts the focus on its command", async () => {
    const user = userEvent.setup();
    show();
    await user.keyboard("{Control>}j{/Control}");
    expect(place()).toEqual({ kind: "thread", id: backfill.id });
    const tile = within(screen.getByRole("main"));
    expect(tile.getByRole("region", { name: /^The Exact Command/ })).toHaveFocus();
    await user.keyboard("{Control>}j{/Control}");
    expect(place()).not.toEqual({ kind: "thread", id: backfill.id });
  });

  it("answers nothing for a thread on screen with A, and shows its command instead", async () => {
    const user = userEvent.setup();
    show();
    open(backfill.id);
    rowOf(backfill.id).focus();
    await user.keyboard("a");
    expect(the.useAnswers.getState().answers.size).toBe(0);
    expect(document.activeElement?.closest("[data-ask]")).not.toBeNull();
  });

  it("opens the thread that a digit names, and shows the digits only once Alt was held", async () => {
    vi.useFakeTimers();
    show();
    const second = document.querySelectorAll("[data-thread]")[1]?.getAttribute("data-thread");
    fireEvent.keyDown(window, { key: "Alt", altKey: true });
    expect(document.querySelector(".row-digit")).toBeNull();
    act(() => vi.advanceTimersByTime(200));
    expect(document.querySelectorAll(".row-digit")).toHaveLength(9);
    fireEvent.keyDown(document.body, { key: "2", code: "Digit2", altKey: true });
    expect(place()).toEqual({ kind: "thread", id: second });
    fireEvent.blur(window);
    expect(document.querySelector(".row-digit")).toBeNull();
  });

  it("opens the thread beside a digit also while a title above it is being changed", async () => {
    const user = userEvent.setup();
    show();
    const [first, , third] = document.querySelectorAll<HTMLElement>("[data-thread]");
    first?.focus();
    await user.keyboard("{F2}");
    expect(screen.getByRole("textbox", { name: "Title" })).toHaveFocus();
    fireEvent.keyDown(document.body, { key: "3", code: "Digit3", altKey: true });
    expect(place()).toEqual({ kind: "thread", id: third?.dataset["thread"] });
  });

  it("types nothing into the next thread for a key that is still down", () => {
    show();
    open(hebrew.id);
    rowOf(hebrew.id).focus();
    fireEvent.keyDown(rowOf(hebrew.id), { key: "s", code: "KeyS" });
    expect(place()).toEqual({ kind: "thread", id: backfill.id });
    const box = within(screen.getByRole("main")).getByRole("textbox", { name: "Message" });
    const typed = (repeat: boolean) => fireEvent.keyDown(box, { key: "s", code: "KeyS", repeat });
    expect([typed(true), typed(true)]).toEqual([false, false]);
    // Pressed anew it is a letter, and so it stays while it is held.
    expect([typed(false), typed(true)]).toEqual([true, true]);
  });

  it("opens New Thread with Alt+N, and no key of the shell works under a dialog", async () => {
    show();
    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    document.body.append(dialog);
    fireEvent.keyDown(document.body, { key: "n", code: "KeyN", altKey: true });
    expect(place()).toEqual({ kind: "home" });
    dialog.remove();
    fireEvent.keyDown(document.body, { key: "n", code: "KeyN", altKey: true });
    expect(title()).toHaveTextContent("New Thread");
    await act(async () => {});
  });
});

describe("ThreadShell and who hears its keys", () => {
  it("leaves a key alone that a person gave to one of the app's own shortcuts", () => {
    store.set(the.keybindingsAtom, { ...store.get(the.keybindingsAtom), graphToggle: "ctrl+j" });
    show();
    expect(fireEvent.keyDown(document.body, { key: "j", ctrlKey: true })).toBe(true);
    expect(place()).toEqual({ kind: "home" });
  });

  it("says that no thread needs you, and says nothing of the kind before the log was read", async () => {
    const user = userEvent.setup();
    the.useWorkerStore.setState({ workers: new Map() });
    feed.state = { ...ready, recording: null, status: "loading" };
    const { rerender } = show();
    await user.keyboard("{Control>}j{/Control}");
    expect(screen.getByText("Who Needs You Is Not Known Yet")).toBeVisible();
    feed.state = { ...ready, recording: null };
    rerender(shell());
    await user.keyboard("{Control>}j{/Control}");
    expect(screen.getByText("No Thread Needs You")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("takes back what was typed with Ctrl+Z in a box, and not what was done to a thread", async () => {
    const user = userEvent.setup();
    show();
    open(tides.id);
    rowOf(tides.id).focus();
    await user.keyboard("p");
    const box = within(screen.getByRole("main")).getByRole("textbox", { name: "Message" });
    await user.click(box);
    expect(fireEvent.keyDown(box, { key: "z", ctrlKey: true })).toBe(true);
    expect(factsOf(tides.id)?.pinned).toBe(true);
    expect(fireEvent.keyDown(rowOf(tides.id), { key: "z", ctrlKey: true })).toBe(false);
    expect(factsOf(tides.id)?.pinned).toBe(false);
    // Nothing is left to take back: the key is the browser's again.
    expect(fireEvent.keyDown(rowOf(tides.id), { key: "z", ctrlKey: true })).toBe(true);
  });

  it("puts the focus in what is open already, also when a key asks for it anew", async () => {
    const user = userEvent.setup();
    show();
    await user.keyboard("{Alt>}n{/Alt}");
    const box = await screen.findByRole("textbox", { name: "What Should Be Done?" });
    rowOf(tides.id).focus();
    await user.keyboard("{Alt>}n{/Alt}");
    expect(box).toHaveFocus();
    open(tides.id);
    const [first] = document.querySelectorAll<HTMLElement>("[data-thread]");
    open(first?.dataset["thread"] ?? "");
    rowOf(tides.id).focus();
    fireEvent.keyDown(document.body, { key: "1", code: "Digit1", altKey: true });
    expect(document.activeElement?.closest("[data-tile]")).not.toBeNull();
  });

  it("begins a new thread in the project of the open one", async () => {
    show();
    open(hebrew.id);
    fireEvent.keyDown(document.body, { key: "n", code: "KeyN", altKey: true });
    expect(place()).toEqual({ kind: "new", project: "/home/dev/src/almanac", from: null });
    await act(async () => {});
  });
});

describe("ThreadShell and a title that is changed in the header", () => {
  const rename = async (user: ReturnType<typeof userEvent.setup>) => {
    const tile = within(screen.getByRole("main"));
    await user.click(tile.getByRole("button", { name: "Thread Menu" }));
    await user.click(screen.getByRole("menuitem", { name: "Rename" }));
    return tile.getByRole("textbox", { name: "Title" });
  };

  it("takes the title, keeps the heading for who hears the page, and gives the focus back", async () => {
    const user = userEvent.setup();
    show();
    open(tides.id);
    const field = await rename(user);
    expect(field).toHaveFocus();
    expect(title()).toHaveTextContent("Offline Tide Tables");
    await user.keyboard("Tides{Enter}");
    expect(title()).toHaveTextContent(/^Tides$/);
    const tile = within(screen.getByRole("main"));
    expect(tile.getByRole("button", { name: "Thread Menu" })).toHaveFocus();
    expect(field).not.toBeInTheDocument();
    // The Enter that took the title opens nothing with what is left of it.
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("keeps what was typed for its own thread when a key opens another", async () => {
    const user = userEvent.setup();
    show();
    open(tides.id);
    await rename(user);
    await user.keyboard("Tides");
    await user.keyboard("{Control>}j{/Control}");
    expect(place()).toEqual({ kind: "thread", id: backfill.id });
    expect(factsOf(tides.id)?.title).toBe("Tides");
    expect(factsOf(backfill.id)?.title ?? null).toBeNull();
    expect(title()).toHaveTextContent("Backfill Old Segments");
  });

  it("names no key in a menu that hangs on no row", async () => {
    const user = userEvent.setup();
    show();
    open(tides.id);
    const tile = within(screen.getByRole("main"));
    await user.click(tile.getByRole("button", { name: "Thread Menu" }));
    expect(screen.getByRole("menuitem", { name: "Settle" })).toHaveTextContent(/^Settle$/);
  });
});

describe("ThreadShell in the palette", () => {
  const withPalette = () =>
    render(
      <Provider store={store}>
        <the.ThreadShell />
        <the.CommandPalette />
      </Provider>,
    );

  it("opens a thread by its name, and takes its commands with it when it goes", async () => {
    const user = userEvent.setup();
    withPalette();
    await user.keyboard("{Control>}k{/Control}");
    await user.click(await screen.findByRole("option", { name: "Backfill Old Segments" }));
    await waitFor(() => expect(place()).toEqual({ kind: "thread", id: backfill.id }));
    cleanup();
    expect(store.get(the.shellCommandsAtom)).toBeNull();
  });

  it("does what is true when it runs, not what was true when the palette opened", async () => {
    const user = userEvent.setup();
    withPalette();
    open(hebrew.id);
    await user.keyboard("{Control>}k{/Control}");
    const settle = await screen.findByRole("option", { name: "Settle This Thread" });
    act(() => void the.useCompose.getState().enqueue(hebrew.id, "Then The Moon"));
    await user.click(settle);
    expect(await screen.findByText(/Cannot Be Settled\. A Message Is Queued$/)).toBeVisible();
    expect(factsOf(hebrew.id)?.settledAt ?? null).toBeNull();
  });

  it("turns nothing round that was done elsewhere while the palette was open", async () => {
    const user = userEvent.setup();
    withPalette();
    open(hebrew.id);
    await user.keyboard("{Control>}k{/Control}");
    const pin = await screen.findByRole("option", { name: "Pin This Thread" });
    act(() => void the.useThreadFacts.getState().update(hebrew.id, { pinned: true }));
    await user.click(pin);
    await act(async () => {});
    expect(factsOf(hebrew.id)?.pinned).toBe(true);
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("puts the focus in the box of a new thread", async () => {
    const user = userEvent.setup();
    withPalette();
    await user.keyboard("{Control>}k{/Control}");
    const commands = within(await screen.findByRole("group", { name: "Threads" }));
    await user.click(commands.getByRole("option", { name: "New Thread" }));
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "What Should Be Done?" })).toHaveFocus(),
    );
  });
});

describe("ThreadShell and what is put away", () => {
  it("settles the open thread, opens the next that needs you, and brings both back", async () => {
    const user = userEvent.setup();
    show();
    open(hebrew.id);
    rowOf(hebrew.id).focus();
    await user.keyboard("s");
    expect(factsOf(hebrew.id)?.settledAt).toBeGreaterThanOrEqual(NOW);
    expect(place()).toEqual({ kind: "thread", id: backfill.id });
    expect(screen.getByRole("button", { name: "Settled, 1" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(factsOf(hebrew.id)?.settledAt).toBeNull();
    expect(place()).toEqual({ kind: "thread", id: hebrew.id });
    expect(document.body).not.toHaveFocus();
  });

  it.each([
    ["a sleep that ran out", { snoozedUntil: NOW - 1000 }],
    ["a settling that a later turn undid", { settledAt: 1000 }],
  ])("leads on from a thread with %s as from any other", async (_, facts) => {
    const user = userEvent.setup();
    the.useThreadFacts.setState({ facts: new Map([[hebrew.id, { ...NO_FACTS, ...facts }]]) });
    show();
    open(hebrew.id);
    rowOf(hebrew.id).focus();
    await user.keyboard("s");
    expect(place()).toEqual({ kind: "thread", id: backfill.id });
  });

  it("leaves a person where they went before the undo", async () => {
    const user = userEvent.setup();
    show();
    open(hebrew.id);
    rowOf(hebrew.id).focus();
    await user.keyboard("s");
    await user.click(rowOf(tides.id));
    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(factsOf(hebrew.id)?.settledAt).toBeNull();
    expect(place()).toEqual({ kind: "thread", id: tides.id });
  });

  it("gives the focus back to the list when the line that had it goes", async () => {
    const user = userEvent.setup();
    show();
    rowOf(tides.id).focus();
    await user.keyboard("p");
    expect(factsOf(tides.id)?.pinned).toBe(true);
    screen.getByRole("button", { name: "Undo" }).focus();
    await user.keyboard("{Control>}z{/Control}");
    expect(factsOf(tides.id)?.pinned).toBe(false);
    expect(document.activeElement?.closest(".rail")).not.toBeNull();
  });

  it("gives the focus to the title of a page that hides the list when the line goes", async () => {
    // One column: the page covers the list, which then takes no focus.
    const list = document.createElement("style");
    list.textContent = '[data-depth="thread"] > .rail { display: none }';
    document.head.append(list);
    onTestFinished(() => list.remove());
    const user = userEvent.setup();
    show();
    rowOf(tides.id).focus();
    await user.keyboard("p");
    act(() =>
      store.set(the.tilesAtom, {
        open: [{ kind: "view", view: "tools" }],
        focus: 0,
        sizes: [1],
      }),
    );
    const tools = await screen.findByRole("heading", { level: 1, name: "Tools" });
    screen.getByRole("button", { name: "Undo" }).focus();
    await user.keyboard("{Control>}z{/Control}");
    expect(factsOf(tides.id)?.pinned).toBe(false);
    expect(tools).toHaveFocus();
  });

  it("answers nothing for the second press of a double one on Undo, which lay over the question", async () => {
    vi.useFakeTimers({ now: NOW });
    const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    show();
    rowOf(tides.id).focus();
    fireEvent.keyDown(rowOf(tides.id), { key: "p" });
    await wait(1500);
    const deny = document.querySelector('[data-rail-ask] [data-answer="deny"]');
    if (deny === null) throw new Error("Nothing is asked");
    expect(deny).toHaveAttribute("aria-disabled", "false");
    fireEvent.click(screen.getByRole("button", { name: "Undo" }), { detail: 1 });
    await wait(120);
    fireEvent.pointerDown(deny);
    fireEvent.click(deny, { detail: 2 });
    expect(agentPermissionRespond).not.toHaveBeenCalled();
    await wait(500);
    expect(deny).toHaveAttribute("aria-disabled", "false");
  });

  it("says why a thread that works stays, and leaves it where it is", async () => {
    const user = userEvent.setup();
    show();
    open(tides.id);
    rowOf(tides.id).focus();
    await user.keyboard("s");
    expect(screen.getByText(/Cannot Be Settled\. It Is Working$/)).toBeVisible();
    expect(place()).toEqual({ kind: "thread", id: tides.id });
  });

  it("has seen a thread when it is left, not when it is opened, and never one it could not read", () => {
    show();
    open(hebrew.id);
    expect(factsOf(hebrew.id)?.seenSeq ?? 0).toBe(0);
    open(tides.id);
    expect(factsOf(hebrew.id)?.seenSeq).toBeGreaterThan(0);
    cleanup();
    expect(factsOf(tides.id)?.seenSeq).toBeGreaterThan(0);
    feed.state = { ...ready, status: "loading" };
    the.useThreadFacts.setState({ facts: new Map() });
    show();
    expect(place()).toEqual({ kind: "thread", id: tides.id });
    cleanup();
    expect(the.useThreadFacts.getState().facts.size).toBe(0);
  });

  it("has seen an old thread of which only its own read brought anything", async () => {
    const own = threadEvents.filter(
      ({ payload }) => Reflect.get(Object(payload), "workerId") === hebrew.id,
    );
    const last = own.at(-1)?.seq ?? 0;
    invoke.mockResolvedValue({ events: own, nextBefore: null, asOfSeq: threadEvents.at(-1)?.seq });
    const [other] = threadEvents.filter(({ seq }) => seq > last);
    if (other === undefined) throw new Error("Nothing came after it");
    const rest = { ...foldLog([other], NOW), earlier: true };
    feed.state = { ...ready, recording: rest, earlier: { seq: other.seq, at: other.ts } };
    show();
    open(hebrew.id);
    await waitFor(() => expect(screen.getByRole("slider")).toBeVisible());
    open(tides.id);
    expect(factsOf(hebrew.id)?.seenSeq).toBe(last);
  });

  it("has seen the open thread when the window is hidden", () => {
    show();
    open(hebrew.id);
    const state = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    fireEvent(document, new Event("visibilitychange"));
    state.mockRestore();
    expect(factsOf(hebrew.id)?.seenSeq).toBeGreaterThan(0);
  });

  it("has not seen a thread after which a part of the log is missing", () => {
    const tear = { from: NOW, to: NOW, fromSeq: 1e6, toSeq: 1e6 };
    feed.state = { ...ready, recording: { ...recording, tears: [tear] } };
    show();
    const row = [...document.querySelectorAll<HTMLElement>("[data-thread]")].find((one) =>
      one.textContent.endsWith("Not Read"),
    );
    const id = row?.dataset["thread"] ?? "";
    open(id);
    expect(place()).toEqual({ kind: "thread", id });
    open(hebrew.id);
    expect(factsOf(id)).toBeUndefined();
  });

  it("keeps its line for as long as the pointer or the focus is on it", async () => {
    vi.useFakeTimers({ now: NOW });
    const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    show();
    fireEvent.keyDown(rowOf(tides.id), { key: "p" });
    const undo = () => screen.queryByRole("button", { name: "Undo" });
    const line = document.querySelector(".notice");
    if (line === null) throw new Error("No line");
    fireEvent.pointerEnter(line);
    await wait(the.NOTICE_MS * 2);
    expect(undo()).not.toBeNull();
    fireEvent.pointerLeave(line);
    act(() => undo()?.focus());
    await wait(the.NOTICE_MS * 2);
    act(() => undo()?.blur());
    await wait(the.NOTICE_MS - 1);
    expect(undo()).not.toBeNull();
    await wait(1);
    expect(undo()).toBeNull();
  });

  it("says of what was done elsewhere, once the list is read and somebody sees the window", () => {
    const line = () => document.querySelector(".notice")?.textContent;
    feed.state = { ...ready, recording: null, status: "loading" };
    the.useWorkerStore.setState({ workers: new Map() });
    the.useThreadFacts.setState({ gaveWay: new Map([[tides.id, "Settled"]]) });
    const { rerender } = show();
    expect(line()).toBe("");
    const state = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    feed.state = ready;
    rerender(shell());
    expect(line()).toBe("");
    state.mockRestore();
    fireEvent(document, new Event("visibilitychange"));
    expect(line()).toMatch(/Tide Tables Was Settled Elsewhere Meanwhile/);
    // What was kept meanwhile has its undo first.
    act(() => {
      the.useNotices.getState().say("Pinned: Hebrew", () => {});
      the.useThreadFacts.setState({ gaveWay: new Map([[tides.id, "Pinned"]]) });
    });
    expect(line()).toMatch(/^Pinned: Hebrew/);
    act(() => the.useNotices.getState().dismiss());
    expect(line()).toMatch(/Tide Tables Was Pinned Elsewhere Meanwhile/);
  });

  it("copies the folder and says so, and says it in the dialog when the clipboard refuses", async () => {
    const user = userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, "writeText").mockRejectedValueOnce(new Error("no"));
    show();
    open(hebrew.id);
    const tile = within(screen.getByRole("main"));
    await user.click(tile.getByRole("button", { name: "Thread Menu" }));
    await user.click(screen.getByRole("menuitem", { name: "Thread Details" }));
    const dialog = within(screen.getByRole("dialog"));
    await user.click(dialog.getByRole("button", { name: "Copy Folder" }));
    expect(await dialog.findByRole("alert")).toHaveTextContent("The Clipboard Refused");
    write.mockResolvedValueOnce();
    await user.click(dialog.getByRole("button", { name: "Copy Folder" }));
    expect(await screen.findByText("Folder Copied")).toBeVisible();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("shows a thread's particulars, and says what was not recorded", async () => {
    const user = userEvent.setup();
    show();
    open(hebrew.id);
    const tile = within(screen.getByRole("main"));
    await user.click(tile.getByRole("button", { name: "Thread Menu" }));
    await user.click(screen.getByRole("menuitem", { name: "Thread Details" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent(hebrew.id);
    expect(dialog).toHaveTextContent("ProcessNot Recorded");
    expect(dialog).toHaveTextContent("Running For");
    act(() => the.useLink.setState({ link: { kind: "away", heardAt: NOW, refused: false } }));
    expect(dialog).toHaveTextContent("Was Running For");
    act(() => the.useLink.setState({ link: { kind: "back" } }));
    act(() => the.useWorkerStore.setState({ workers: new Map() }));
    // Nothing runs, and one line says so.
    expect(dialog).toHaveTextContent("ProcessIt Has Ended");
    expect(dialog).not.toHaveTextContent("Running For");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

describe("ThreadShell with nothing to show", () => {
  it("begins with New Thread when the log holds none, and not before it was read", async () => {
    feed.state = { ...ready, recording: null, status: "loading" };
    the.useWorkerStore.setState({ workers: new Map() });
    const { rerender } = show();
    expect(title()).toHaveTextContent("Nothing Is Open");
    feed.state = { ...ready, recording: null };
    rerender(shell());
    expect(title()).toHaveTextContent("Start Your First Thread");
    expect(depth()).toBe("thread");
    expect(await screen.findByRole("textbox", { name: "What Should Be Done?" })).toHaveFocus();
  });

  describe("in an app without a thread", () => {
    beforeEach(() => {
      feed.state = { ...ready, recording: null };
      the.useWorkerStore.setState({ workers: new Map() });
    });

    it("keeps the page while the first thread starts, and opens the thread", async () => {
      const user = userEvent.setup();
      let answer = (_: string): void => {};
      vi.mocked(agentSpawn).mockReturnValue(new Promise((resolve) => (answer = resolve)));
      show();
      const box = await screen.findByRole("textbox", { name: "What Should Be Done?" });
      await user.type(box, "Go{Enter}");
      await waitFor(() => expect(agentSpawn).toHaveBeenCalledOnce());
      // The thread is in the list before the answer to its start is here.
      const [first] = running;
      act(() =>
        the.useWorkerStore.setState({
          workers: new Map(running.slice(0, 1).map((w) => [w.id, w])),
        }),
      );
      expect(box).toBeInTheDocument();
      expect(box).toHaveFocus();
      await act(async () => answer(first?.id ?? ""));
      expect(place()).toEqual({ kind: "thread", id: first?.id });
    });

    it("leads back to the list, which offers the page again", async () => {
      const user = userEvent.setup();
      show();
      await user.click(await screen.findByRole("button", { name: "Back To Threads" }));
      expect(depth()).toBe("rail");
      expect(title()).toHaveTextContent("Nothing Is Open");
      expect(document.body).not.toHaveFocus();
      await user.click(screen.getByRole("button", { name: "New Thread" }));
      expect(title()).toHaveTextContent("Start Your First Thread");
      expect(await screen.findByRole("textbox", { name: "What Should Be Done?" })).toHaveFocus();
    });
  });

  it("says that it reads the log while a thread it was left on is not there yet", () => {
    feed.state = { ...ready, recording: null, status: "loading" };
    the.useWorkerStore.setState({ workers: new Map() });
    show();
    open(tides.id);
    expect(screen.getByRole("main")).toHaveTextContent("Reading The Log");
    expect(depth()).toBe("thread");
  });
});
