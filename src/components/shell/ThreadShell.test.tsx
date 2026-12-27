import "#test/top-layer-shim";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore, Provider } from "jotai";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ThreadShell } from "#components/shell/ThreadShell";
import type { FeedState } from "#lib/recorder/feed";
import { agentSendTurn, agentSpawn, validateRepoRoot } from "#lib/tauri";
import { useAgentSessionStore } from "#store/agent-sessions";
import { useAnswers } from "#store/answers";
import { useCompose } from "#store/compose";
import { undoLast } from "#store/notices";
import { tilesAtom } from "#store/places";
import { currentPageAtom } from "#store/ui";
import { useWorkerStore } from "#store/workers";
import { installIntersectionObserver } from "#test/intersection-observer";
import { NOW, THREADS, threadRecording } from "#test/threads-fixture";

const recording = threadRecording();
const feed = vi.hoisted(() => ({ state: null as FeedState | null }));
vi.mock("#hooks/useRecorderFeed", () => ({ useRecorderFeed: () => feed }));
// What it reads and sends has suites of its own.
vi.mock("#lib/thread/start", () => ({ startThreads: vi.fn() }));
vi.mock("#lib/tauri", async (original) => ({
  ...(await original<typeof import("#lib/tauri")>()),
  agentProbe: vi.fn(async () => ({ available: true })),
  agentSendTurn: vi.fn(async () => null),
  agentSpawn: vi.fn(),
  validateRepoRoot: vi.fn(),
}));

function show() {
  const store = createStore();
  store.set(currentPageAtom, "recorder");
  store.set(currentPageAtom, "threads");
  render(
    <Provider store={store}>
      <ThreadShell />
    </Provider>,
  );
  return store;
}
const title = () => screen.getByRole("heading", { level: 1 });
const { tides } = THREADS;

describe("ThreadShell", () => {
  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    installIntersectionObserver({ intersecting: false });
    feed.state = {
      status: "ready",
      error: null,
      recording,
      earlier: null,
      loadingEarlier: false,
      earlierError: null,
    };
    useAnswers.setState({ answers: new Map() });
    const running = { id: tides.id, state: "running", startedAt: "2026-12-24T12:00:00Z" } as const;
    useWorkerStore.setState({ listed: true, workers: new Map([[tides.id, running]]) });
  });

  it("starts with who needs you, opens a thread, and goes home again", async () => {
    const user = userEvent.setup();
    show();
    expect(title()).toHaveTextContent("2 Threads Need You");
    await user.click(screen.getByRole("button", { name: /Offline Tide Tables/ }));
    expect(title()).toHaveTextContent("Offline Tide Tables");
    await user.click(screen.getByRole("button", { name: "Swarm" }));
    expect(title()).toHaveTextContent("2 Threads Need You");
  });

  it("returns to the page of the classic view that was left", async () => {
    const store = show();
    await userEvent.setup().click(screen.getByRole("button", { name: "Classic View" }));
    await waitFor(() => expect(store.get(currentPageAtom)).toBe("recorder"));
  });

  it("takes a focus that was lost with the other frame", () => {
    show();
    expect(screen.getByRole("navigation", { name: "Threads" })).toContainElement(
      document.activeElement as HTMLElement,
    );
  });

  it("keeps the focus on a thread whose row moves to another section", () => {
    const { backfill } = THREADS;
    useWorkerStore.setState({
      workers: new Map([
        [backfill.id, { id: backfill.id, state: "running", startedAt: "2026-12-24T12:00:00Z" }],
      ]),
    });
    show();
    const row = (name: string) =>
      within(screen.getByRole("region", { name })).getByRole("button", { name: /Backfill/ });
    row("Needs You").focus();
    const answers = new Map([[494_568, { state: "sent", decision: "deny", at: NOW }]] as const);
    act(() => useAnswers.setState({ answers }));
    expect(row("Working")).toHaveFocus();
  });

  it("puts a thread away by a key on its row, and the row below it has the focus", async () => {
    show();
    const rail = screen.getByRole("navigation", { name: "Threads" });
    const rows = () => [...rail.querySelectorAll<HTMLElement>("[data-thread]")];
    const rowOf = (id: string) => rail.querySelector<HTMLElement>(`[data-thread="${id}"]`);
    const { id } = THREADS.tabs;
    const below = rows()[rows().findIndex(({ dataset: { thread } }) => thread === id) + 1];
    rowOf(id)?.focus();
    await userEvent.setup().keyboard("s");
    expect(rowOf(id)).toBeNull();
    expect(within(rail).getByRole("button", { name: "Settled, 1" })).toBeVisible();
    expect(below).toHaveFocus();
    act(() => void undoLast());
    expect(rowOf(id)).toBeInTheDocument();
  });

  it("leaves the focus where a person let go of it", async () => {
    show();
    await userEvent.setup().click(document.body);
    expect(document.body).toHaveFocus();
    act(() => useWorkerStore.setState({ workers: new Map() }));
    expect(document.body).toHaveFocus();
  });

  it("gives the focus to a thread that was opened from the list of who needs you", async () => {
    show();
    const home = within(screen.getByRole("main"));
    await userEvent.setup().click(home.getByRole("button", { name: /Constants Loader/ }));
    expect(title()).toHaveTextContent("Stream The Constants Loader");
    expect(screen.getByRole("log")).toHaveFocus();
  });

  it("keeps the focus in the rail when a thread is left by its own button", async () => {
    const user = userEvent.setup();
    show();
    await user.click(screen.getByRole("button", { name: /Offline Tide Tables/ }));
    await user.click(screen.getByRole("button", { name: "Back To Threads, 2 Need You" }));
    expect(title()).toHaveTextContent("2 Threads Need You");
    expect(screen.getByRole("button", { name: /Offline Tide Tables/ })).toHaveFocus();
  });

  it("says how many other threads need you, whichever is open", async () => {
    const user = userEvent.setup();
    show();
    // It stands before its words change, so that a change is read out.
    const line = screen
      .getAllByRole("status")
      .find((one) => one.parentElement?.hasAttribute("data-frame"));
    expect(line).toHaveTextContent("2 Threads Need You");
    await user.click(screen.getByRole("button", { name: /Offline Tide Tables/ }));
    expect(line).toHaveTextContent("2 Other Threads Need You");
    // The open one is not one of the others.
    const rail = within(screen.getByRole("navigation", { name: "Threads" }));
    await user.click(rail.getByRole("button", { name: /Constants Loader/ }));
    expect(line).toHaveTextContent("1 Other Thread Needs You");
    expect(screen.getByRole("button", { name: "Back To Threads, 1 Needs You" })).toHaveTextContent(
      "1",
    );
  });

  it("counts no parent that is among those who need you only for a child", async () => {
    const { backfill } = THREADS;
    const running = {
      id: backfill.id,
      state: "running",
      startedAt: "2026-12-24T12:00:00Z",
    } as const;
    useWorkerStore.setState({ workers: new Map([[backfill.id, running]]) });
    show();
    const rail = within(screen.getByRole("navigation", { name: "Threads" }));
    const asking = within(rail.getByRole("region", { name: "Needs You" }));
    expect(asking.getAllByRole("img", { name: /Needs You|Failed|Limited/ })).toHaveLength(4);
    const line = screen
      .getAllByRole("status")
      .find((one) => one.parentElement?.hasAttribute("data-frame"));
    expect(line).toHaveTextContent("3 Threads Need You");
    await userEvent.setup().click(asking.getByRole("button", { name: /Backfill/ }));
    expect(line).toHaveTextContent("2 Other Threads Need You");
    expect(screen.getByRole("button", { name: "Back To Threads, 2 Need You" })).toBeVisible();
  });

  it("leads an ended thread on in a new one with what never went out, and once only", async () => {
    const user = userEvent.setup();
    useCompose.setState({ drafts: new Map(), refusals: new Map(), queues: new Map() });
    useWorkerStore.setState({ listed: true, workers: new Map() });
    useAgentSessionStore.setState({ ended: new Map([[tides.id, { seq: 1e6, provider: null }]]) });
    onTestFinished(() => useAgentSessionStore.setState({ ended: new Map() }));
    useCompose.getState().enqueue(tides.id, "Then The Moon");
    useCompose.getState().setDraft(`thread:${tides.id}`, "And The Sun");
    vi.mocked(agentSpawn).mockResolvedValue("next");
    vi.mocked(validateRepoRoot).mockResolvedValue("/home/dev/almanac");
    show();
    await user.click(screen.getByRole("button", { name: /Offline Tide Tables/ }));
    const goOn = () => user.click(screen.getByRole("button", { name: /^New Thread With/ }));
    await goOn();
    const box = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "What Should Be Done?" });
    expect(box.value).toMatch(/\n\nThen The Moon\n\nAnd The Sun\n\nThe work so far is on the/);
    await user.type(box, " Go On.");
    const typed = box.value;
    // A second press does not write over what was typed there.
    await user.click(screen.getByRole("button", { name: "Back To Threads" }));
    await user.click(screen.getByRole("button", { name: /Offline Tide Tables/ }));
    await goOn();
    expect(screen.getByRole("textbox", { name: "What Should Be Done?" })).toHaveValue(typed);
    await user.keyboard("{Enter}");
    await waitFor(() => expect(agentSendTurn).toHaveBeenCalledTimes(1));
    // It went out with the new thread, and waits in the old one no more.
    await waitFor(() => expect(useCompose.getState().queues.has(tides.id)).toBe(false));
    expect([...useCompose.getState().drafts]).toEqual([]);
  });

  it("has nothing open when the thread is in no list any more", () => {
    const store = show();
    act(() =>
      store.set(tilesAtom, { open: [{ kind: "thread", id: "gone" }], focus: 0, sizes: [1] }),
    );
    expect(title()).toHaveTextContent("2 Threads Need You");
    expect(document.querySelector("[data-depth]")).toHaveAttribute("data-depth", "rail");
  });

  it("says that it reads the log while a thread it was left on is not there yet", () => {
    if (feed.state !== null) feed.state = { ...feed.state, recording: null, status: "loading" };
    useWorkerStore.setState({ workers: new Map() });
    const store = show();
    act(() =>
      store.set(tilesAtom, { open: [{ kind: "thread", id: tides.id }], focus: 0, sizes: [1] }),
    );
    expect(screen.getByRole("main")).toHaveTextContent("Reading The Log");
    expect(document.querySelector("[data-depth]")).toHaveAttribute("data-depth", "thread");
  });

  it("wears its own colours", () => {
    show();
    act(() => {});
    expect(document.documentElement).toHaveAttribute("data-shell");
  });
});

describe("ThreadShell with nothing to show", () => {
  const box = () => screen.findByRole("textbox", { name: "What Should Be Done?" });
  const depth = () => document.querySelector("[data-depth]")?.getAttribute("data-depth");
  beforeEach(() => {
    localStorage.clear();
    useCompose.setState({ drafts: new Map(), refusals: new Map(), queues: new Map() });
    useWorkerStore.setState({ listed: true, workers: new Map() });
    feed.state = {
      status: "ready",
      error: null,
      recording: null,
      earlier: null,
      loadingEarlier: false,
      earlierError: null,
    };
  });

  it("begins with New Thread when the log holds none, and not before it was read", async () => {
    const { state } = feed;
    if (state === null) throw new Error("No feed");
    feed.state = { ...state, status: "loading" };
    const store = createStore();
    const shell = () => (
      <Provider store={store}>
        <ThreadShell />
      </Provider>
    );
    const { rerender } = render(shell());
    expect(title()).toHaveTextContent("Nothing Is Open");
    feed.state = state;
    rerender(shell());
    expect(title()).toHaveTextContent("Start Your First Thread");
    expect(depth()).toBe("thread");
    expect(await box()).toHaveFocus();
  });

  it("keeps the page while the first thread starts, and opens the thread", async () => {
    const user = userEvent.setup();
    let answer = (_: string): void => {};
    vi.mocked(agentSpawn).mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const store = show();
    await user.type(await box(), "Go{Enter}");
    await waitFor(() => expect(agentSpawn).toHaveBeenCalledOnce());
    // The thread is in the list before the answer to its start is here.
    const first = { id: tides.id, state: "running", startedAt: "2026-12-24T12:00:00Z" } as const;
    act(() => useWorkerStore.setState({ workers: new Map([[first.id, first]]) }));
    expect(await box()).toHaveFocus();
    await act(async () => answer(first.id));
    expect(store.get(tilesAtom).open).toEqual([{ kind: "thread", id: first.id }]);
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
    expect(await box()).toHaveFocus();
  });
});
