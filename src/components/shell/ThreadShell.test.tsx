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
import { keepLeavers, useBeginnings } from "#store/beginnings";
import { useCompose } from "#store/compose";
import { undoLast } from "#store/notices";
import { tilesAtom } from "#store/places";
import { useThreadFacts } from "#store/thread-facts";
import { currentPageAtom, shellCommandsAtom } from "#store/ui";
import { useWorkerStore } from "#store/workers";
import { installIntersectionObserver } from "#test/intersection-observer";
import { loseServer, serverIsBack } from "#test/server-link";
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
  const { container } = render(
    <Provider store={store}>
      <ThreadShell />
    </Provider>,
  );
  return { store, container };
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
    // Each case leaves threads that it opened. That they are seen then is saved a moment later, into the
    // next case, where one that failed would need nobody any more.
    useThreadFacts.setState({ facts: new Map(), markSeen: () => {} });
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

  it("says in one line, whatever is open, that the server is away and that it is back", async () => {
    const user = userEvent.setup();
    vi.mocked(validateRepoRoot).mockResolvedValue("/home/dev/almanac");
    const { container } = show();
    const line = () => container.querySelector(".server");
    // It stands before its words come, so that they are read out once.
    expect(line()).toHaveAttribute("role", "status");
    expect(line()).toBeEmptyDOMElement();
    loseServer(NOW);
    const words = line()?.textContent;
    expect(words).toMatch(/^The Server Is Away\. Last Heard \d\d:\d\d\. Trying Again$/);
    await user.click(screen.getByRole("button", { name: /Offline Tide Tables/ }));
    expect(line()?.textContent).toBe(words);
    await user.click(screen.getByRole("button", { name: "New Thread" }));
    expect(line()?.textContent).toBe(words);
    serverIsBack();
    expect(line()?.textContent).toBe("The Server Is Back");
  });

  it.each([
    [NOW - 86_400_000, false, /^The Server Is Away\. Last Heard Dec 23, \d\d:\d\d\. Trying Again$/],
    [0, false, /^The Server Does Not Answer\. Trying Again$/],
    [0, true, /^Not Let In\. Open The Link That swarmd Printed$/],
  ])("says what is known of a server that is away: %j, %j", (heardAt, refused, words) => {
    const { container } = show();
    loseServer(heardAt, refused);
    expect(container.querySelector(".server")?.textContent).toMatch(words);
  });

  it("keeps the open thread where a server that was started again knows nothing of its worker", async () => {
    useBeginnings.setState({ threads: new Map() });
    onTestFinished(keepLeavers());
    const id = "00000000-0000-4000-8000-0000000000aa";
    // It began, and spoke last, before what is loaded.
    const old = {
      id,
      name: "Name The Buoys",
      state: "running",
      startedAt: "2026-12-24T12:00:00Z",
      branch: "swarm/name-the-buoys",
    } as const;
    useWorkerStore.getState().addWorker(old);
    const { container } = show();
    await userEvent.setup().click(screen.getByRole("button", { name: /Name The Buoys/ }));
    const tile = container.querySelector("[data-tile]");
    const box = screen.getByRole("textbox", { name: "Message" });
    box.focus();
    act(() => useCompose.getState().setDraft(`thread:${id}`, "half a thought"));
    act(() => useWorkerStore.getState().removeWorker(id));
    expect(container.querySelector("[data-tile]")).toBe(tile);
    expect(title()).toHaveTextContent("Name The Buoys");
    expect(screen.getByText("This Thread Has Ended")).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Not Sent" })).toHaveValue("half a thought");
    // The rail's row moved in the same moment, and the focus stays in the tile all the same.
    expect(screen.getByRole("log")).toHaveFocus();
    const row = container.querySelector(`[data-thread="${id}"]`);
    expect(row).toHaveTextContent("Name The Buoys");
    expect(row?.querySelector(".row-age")).toBeEmptyDOMElement();
  });

  it("returns to the page of the classic view that was left", async () => {
    const { store } = show();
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
    const { store } = show();
    act(() =>
      store.set(tilesAtom, { open: [{ kind: "thread", id: "gone" }], focus: 0, sizes: [1] }),
    );
    expect(title()).toHaveTextContent("2 Threads Need You");
    expect(document.querySelector("[data-depth]")).toHaveAttribute("data-depth", "rail");
  });

  it("shows a page beside the rail, and leads back to the thread that was open", async () => {
    const user = userEvent.setup();
    const { container } = show();
    const row = () => container.querySelector(`[data-thread="${tides.id}"]`);
    const pages = () => screen.getByRole("button", { name: "Pages" });
    await user.click(screen.getByRole("button", { name: /Offline Tide Tables/ }));
    expect(row()).toHaveAttribute("aria-current");
    await user.click(pages());
    const menu = within(screen.getByRole("menu", { name: "Pages" }));
    expect(menu.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Swarm",
      "Recorder",
      "Diagnostics",
      "Sessions",
      "Tools",
      "Workspace",
      "SettingsCtrl+,",
    ]);
    await user.click(menu.getByRole("menuitem", { name: "Diagnostics" }));
    const heading = await screen.findByRole("heading", { level: 1, name: "Diagnostics" });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(screen.getByRole("navigation", { name: "Threads" })).toBeVisible();
    expect(container.querySelector("[data-depth]")).toHaveAttribute("data-depth", "thread");
    expect(row()).not.toHaveAttribute("aria-current");
    expect(screen.getByRole("button", { name: "Swarm" })).not.toHaveAttribute("aria-current");
    expect(pages()).toHaveAttribute("aria-current", "page");
    // The entry of the page that is open changes nothing.
    await user.click(pages());
    await user.click(screen.getByRole("menuitem", { name: "Diagnostics" }));
    expect(heading).toHaveFocus();
    await user.click(screen.getByRole("button", { name: /^Back/ }));
    expect(title()).toHaveTextContent("Offline Tide Tables");
    expect(pages()).not.toHaveAttribute("aria-current");
  });

  it("leads home from a page that was open when the app began", async () => {
    const { store } = show();
    act(() =>
      store.set(tilesAtom, { open: [{ kind: "view", view: "settings" }], focus: 0, sizes: [1] }),
    );
    await screen.findByRole("heading", { level: 1, name: "Settings" });
    await userEvent.setup().click(screen.getByRole("button", { name: /^Back/ }));
    expect(title()).toHaveTextContent("2 Threads Need You");
  });

  it("opens Settings with Ctrl+, and leads back with it, from another page too", async () => {
    const user = userEvent.setup();
    const { store } = show();
    const key = () => user.keyboard("{Control>},{/Control}");
    await user.click(screen.getByRole("button", { name: /Offline Tide Tables/ }));
    await key();
    await screen.findByRole("heading", { level: 1, name: "Settings" });
    expect(store.get(tilesAtom).open).toEqual([{ kind: "view", view: "settings" }]);
    await key();
    expect(title()).toHaveTextContent("Offline Tide Tables");
    act(() => {
      const open = store.get(shellCommandsAtom)?.read() ?? [];
      expect(open.filter(({ group }) => group === "Pages").map(({ label }) => label)).toEqual([
        "Open Swarm",
        "Open Recorder",
        "Open Diagnostics",
        "Open Sessions",
        "Open Tools",
        "Open Workspace",
        "Open Settings",
      ]);
      open.find(({ label }) => label === "Open Tools")?.action();
    });
    await screen.findByRole("heading", { level: 1, name: "Tools" });
    await key();
    await screen.findByRole("heading", { level: 1, name: "Settings" });
    await key();
    expect(title()).toHaveTextContent("Offline Tide Tables");
  });

  it("goes between the rail and a view with F6", async () => {
    const user = userEvent.setup();
    show();
    await user.click(screen.getByRole("button", { name: "Pages" }));
    await user.click(await screen.findByRole("menuitem", { name: /^Settings/ }));
    const title = await screen.findByRole("heading", { level: 1, name: "Settings" });
    await waitFor(() => expect(title).toHaveFocus());
    await user.keyboard("{F6}");
    expect(screen.getByRole("navigation", { name: "Threads" })).toContainElement(
      document.activeElement as HTMLElement,
    );
    await user.keyboard("{F6}");
    expect(title).toHaveFocus();
  });

  it("wears its own colours", () => {
    show();
    act(() => {});
    expect(document.documentElement).toHaveAttribute("data-theme");
  });
});
