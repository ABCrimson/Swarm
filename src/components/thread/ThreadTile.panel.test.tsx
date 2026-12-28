// ResizeObserver, for Git Output.
import "#test/top-layer-shim";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore, Provider } from "jotai";
import { useRef } from "react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPanel } from "#components/panel/PanelPart";
import { ThreadTile } from "#components/thread/ThreadTile";
import { usePanel } from "#hooks/usePanel";
import type { FeedState } from "#lib/recorder/feed";
import { gitShipPreflight, shipContext } from "#lib/tauri";
import { type WorkerChanges, workerChanges, workerFileDiff } from "#lib/thread/changes";
import { bringTo } from "#lib/thread/hold";
import { longestStep, type ShipRecord } from "#lib/thread/ship";
import { NO_FACTS, type ThreadRow, threadsOf } from "#lib/thread/threads";
import { turnsOf } from "#lib/thread/turns";
import { useAgentSessionStore } from "#store/agent-sessions";
import { noteShip, useOwnShips } from "#store/own-ships";
import { frameAtom } from "#store/places";
import { selectedEventAtom } from "#store/selection";
import { useThreadFacts } from "#store/thread-facts";
import { installIntersectionObserver } from "#test/intersection-observer";
import { at, CLEAN, listOf, makeContext, PUSH_REJECTED } from "#test/ship-fixture";
import { NOW, THREADS, threadRecording } from "#test/threads-fixture";

const recording = threadRecording();
const feed = vi.hoisted(() => ({
  state: null as FeedState | null,
  loadEarlier: vi.fn(),
  retry: vi.fn(),
}));
vi.mock("#hooks/useRecorderFeed", () => ({ useRecorderFeed: () => feed }));
// jsdom lays nothing out: what is asked for is all that this suite can see.
vi.mock("#lib/thread/hold", async (original) => ({
  ...(await original<typeof import("#lib/thread/hold")>()),
  bringTo: vi.fn(),
}));

/** While set, the code of the panel is still on its way. */
const held = vi.hoisted(() => ({ back: false }));
vi.mock(import("#components/panel/PanelPart"), async (original) => {
  const real = await original();
  return {
    ...real,
    PanelPart: (props) => (held.back ? <i /> : <real.PanelPart {...props} />),
  };
});
vi.mock(import("#lib/tauri"), async (original) => ({
  ...(await original()),
  gitShipPreflight: vi.fn<typeof gitShipPreflight>(),
  shipContext: vi.fn<typeof shipContext>(),
}));
vi.mock(import("#lib/thread/changes"), async (original) => ({
  ...(await original()),
  workerChanges: vi.fn<typeof workerChanges>(),
  workerFileDiff: vi.fn<typeof workerFileDiff>(),
}));

const rows = threadsOf({
  recording,
  workers: new Map(
    [THREADS.harmonics, THREADS.backfill].map(({ id }) => [
      id,
      { id, state: "running", startedAt: "2026-12-24T12:00:00Z" },
    ]),
  ),
  listed: true,
  sessions: new Map(),
  sessionsListed: false,
  facts: new Map(),
  begun: new Map(),
  queued: new Map(),
  running: new Map(),
  streamedAt: new Map(),
  answered: new Map(),
  openInChats: new Set(),
  now: NOW,
});
const thread = ((): ThreadRow => {
  const row = rows.get(THREADS.harmonics.id);
  if (row === undefined) throw new Error("No row");
  return row;
})();

const onGo = vi.fn();
let store: ReturnType<typeof createStore>;
function Open({ of = thread }: { of?: ThreadRow }) {
  const frameRef = useRef<HTMLDivElement>(null);
  const [panel, onPanel] = usePanel(frameRef);
  return (
    <div ref={frameRef} style={{ display: "contents" }}>
      <ThreadTile
        {...{ rows, panel, onPanel, onGo }}
        thread={of}
        onBack={() => {}}
        onWorkers={() => {}}
        onAct={() => {}}
        onGoOn={() => {}}
      />
    </div>
  );
}
const show = (of?: ThreadRow) =>
  render(
    <Provider store={store}>
      <Open {...(of && { of })} />
    </Provider>,
  );
const toggle = () => screen.getByRole("button", { name: "Panel" });
const panel = () => screen.getByRole("complementary", { name: "Panel" });
const noPanel = () => screen.queryByRole("complementary", { name: "Panel" }) === null;
const slider = () => screen.getByRole("slider");
/** The first step of the thread, whose fold is opened for it. */
const openStep = async (user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> => {
  const fold = document.querySelector<HTMLElement>("button.fold");
  if (fold !== null) await user.click(fold);
  const step = document.querySelector<HTMLElement>(".step button");
  if (step === null) throw new Error("No step is on the page");
  return step;
};

// It is a chunk of its own, which is read while the page is idle.
beforeAll(loadPanel);
beforeEach(() => {
  vi.useFakeTimers({ now: NOW, shouldAdvanceTime: true });
  installIntersectionObserver({ intersecting: false });
  onGo.mockReset();
  store = createStore();
  feed.state = {
    status: "ready",
    error: null,
    recording,
    earlier: null,
    loadingEarlier: false,
    earlierError: null,
  };
  vi.mocked(bringTo).mockReset();
  vi.mocked(shipContext).mockImplementation(async (worker) => makeContext(worker));
  vi.mocked(gitShipPreflight).mockReturnValue(new Promise(() => {}));
  vi.mocked(workerChanges).mockReturnValue(new Promise(() => {}));
  vi.mocked(workerFileDiff)
    .mockReset()
    .mockReturnValue(new Promise(() => {}));
  useAgentSessionStore.setState({ transcripts: new Map() });
  useOwnShips.setState({ ships: new Map() });
  useThreadFacts.setState({ status: "ready", facts: new Map() });
});

describe("the panel of a thread", () => {
  it("opens and closes by the header's button, and gives back a focus that was in it", async () => {
    const user = userEvent.setup();
    show();
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
    await user.click(toggle());
    expect(toggle()).toHaveAttribute("aria-expanded", "true");
    expect(within(panel()).getByText("Nothing Selected.")).toBeVisible();
    await user.click(within(panel()).getByRole("button", { name: "Close The Panel" }));
    expect(noPanel()).toBe(true);
    expect(document.body).not.toHaveFocus();
    expect(document.activeElement?.closest("[data-tile]")).not.toBeNull();
  });

  it("puts the contents of the margin under the request while it is open", async () => {
    show();
    const beside = () => document.querySelector(".turn-margin")?.getAttribute("data-beside");
    expect(beside()).toBe("true");
    await userEvent.setup().click(toggle());
    expect(beside()).toBe("false");
  });

  it("asks why from the slider and from a step, and shows one event in all three places", async () => {
    const user = userEvent.setup();
    show();
    slider().focus();
    // The first is the message, and what comes after it opens the fold in which it stands.
    await user.keyboard("{Home}{ArrowDown}w");
    const first = store.get(selectedEventAtom);
    expect(first?.thread).toBe(thread.id);
    const picked = () => document.querySelector("[data-picked]")?.getAttribute("data-seq");
    expect(picked()).toBe(`${first?.seq}`);
    expect(within(panel()).getByRole("button", { current: true })).toBeVisible();
    expect(slider()).toHaveAttribute("aria-valuenow", "2");
    const step = document.querySelector<HTMLElement>(".step button");
    if (step === null) throw new Error("No step is on the page");
    step.focus();
    await user.keyboard("w");
    expect(picked()).toBe(step.closest("[data-seq]")?.getAttribute("data-seq"));
  });

  it("tells of the step that a press opens", async () => {
    const user = userEvent.setup();
    show();
    slider().focus();
    await user.keyboard("{Home}w");
    const step = await openStep(user);
    await user.click(step);
    const { seq } = step.closest<HTMLElement>("[data-seq]")?.dataset ?? {};
    expect(document.querySelector("[data-picked]")?.getAttribute("data-seq")).toBe(seq);
    expect(store.get(selectedEventAtom)).toEqual({ thread: thread.id, seq: Number(seq) });
  });

  it("keeps the focus on the event when an entry of the panel is pressed", async () => {
    const user = userEvent.setup();
    show();
    slider().focus();
    await user.keyboard("{Home}w");
    const heading = within(panel()).getByRole("heading", { name: "What Followed" });
    const [followed] = within(heading.nextElementSibling as HTMLElement).getAllByRole("button");
    if (followed === undefined) throw new Error("Nothing followed");
    await user.click(followed);
    expect(within(panel()).getByRole("button", { current: true })).toHaveFocus();
  });

  it("types a W into the message box and asks nothing", async () => {
    show();
    await userEvent.setup().type(screen.getByRole("textbox"), "w");
    expect(screen.getByRole("textbox")).toHaveValue("w");
    expect(noPanel()).toBe(true);
  });

  it("draws the way back only while Why is open", async () => {
    const user = userEvent.setup();
    show();
    slider().focus();
    await user.keyboard("{End}w");
    expect(document.querySelectorAll("[data-way]")).toHaveLength(1);
    await user.click(screen.getByRole("tab", { name: "Family" }));
    expect(document.querySelector("[data-way]")).toBeNull();
  });

  it("has no selection that is another thread's", () => {
    // An event that stands on a row of this one: only the thread's name tells that it is not meant.
    const seq = turnsOf(recording, thread.id, null).at(-1)?.prompt?.seq ?? -1;
    store.set(frameAtom, (was) => ({ ...was, panel: { open: true, tab: "why" } }));
    store.set(selectedEventAtom, { thread: thread.id, seq });
    const { unmount } = show();
    expect(document.querySelectorAll("[data-picked]")).toHaveLength(1);
    unmount();
    store.set(selectedEventAtom, { thread: THREADS.tides.id, seq });
    show();
    expect(document.querySelector("[data-picked]")).toBeNull();
    expect(within(panel()).getByText("Nothing Selected.")).toBeVisible();
  });

  const said = () =>
    screen.getAllByRole("status").flatMap(({ textContent }) => textContent.match(/^Why: .*/) ?? []);

  it("says what Why tells of when a key opens it or turns it, and not to one who is in the panel", async () => {
    const user = userEvent.setup();
    show();
    slider().focus();
    await user.keyboard("{Home}w");
    expect(slider()).toHaveFocus();
    await waitFor(() => expect(said()).toEqual([expect.stringMatching(/^Why: \S/)]));
    const [first] = said();
    await user.keyboard("{ArrowDown}{Enter}");
    await waitFor(() => expect(said()).not.toEqual([first]));
    expect(said()).toHaveLength(1);
    // Whoever goes on in the panel hears its entry, which has the focus.
    const [request] = within(panel()).getAllByRole("button", { name: /^Request/ });
    if (request === undefined) throw new Error("No request led to it");
    await user.click(request);
    expect(within(panel()).getByRole("button", { current: true })).toHaveFocus();
    await waitFor(() => expect(said()).toEqual([]));
  });

  it("says of an event without a row what it was", async () => {
    const spawn = recording.lanes.get(thread.id)?.spawn;
    if (spawn == null) throw new Error("Nobody started it");
    store.set(frameAtom, (was) => ({ ...was, panel: { open: true, tab: "why" } }));
    store.set(selectedEventAtom, { thread: thread.id, seq: spawn });
    show();
    await waitFor(() => expect(said()).toEqual([expect.stringMatching(/^Why: Started/)]));
    const end = recording.lanes.get(thread.id)?.turns.findLast(({ endSeq }) => endSeq !== null);
    if (end?.endSeq == null) throw new Error("No turn ended");
    const { endSeq: seq } = end;
    act(() => store.set(selectedEventAtom, { thread: thread.id, seq }));
    await waitFor(() => expect(said()).toEqual([expect.stringMatching(/^Why: Finished A Turn/)]));
  });

  it("keeps the focus on its button while the log is read again, and in the panel when that is here", async () => {
    const user = userEvent.setup();
    const { state: ready } = feed;
    if (ready === null) throw new Error("No state");
    const read = (more: Partial<FeedState>) => {
      feed.state = { ...ready, ...more };
      again();
    };
    feed.state = { ...ready, status: "failed", error: "Boom" };
    store.set(frameAtom, (was) => ({ ...was, panel: { open: true, tab: "family" } }));
    const { rerender } = show();
    const again = () =>
      rerender(
        <Provider store={store}>
          <Open />
        </Provider>,
      );
    const button = () => within(panel()).queryByRole("button", { name: /Read It Again|Load/ });
    button()?.focus();
    await user.keyboard("{Enter}");
    expect(feed.retry).toHaveBeenCalled();
    read({ status: "loading" });
    expect(button()).toHaveFocus();
    expect(button()).toHaveAttribute("aria-busy", "true");
    read({ status: "failed", error: "Boom" });
    expect(button()).toHaveFocus();
    expect(button()).not.toHaveAttribute("aria-busy", "true");
    read({});
    expect(button()).toBeNull();
    expect(within(panel()).getByRole("tab", { name: "Family", selected: true })).toHaveFocus();
  });

  it("says since when the thread is new, and nothing in one that nobody left", () => {
    const newest = turnsOf(recording, thread.id, null).at(-1)?.items.at(-1);
    const seen = (newest?.seq ?? 0) - 1;
    const { unmount } = show({ ...thread, facts: { ...NO_FACTS, seenSeq: seen, seenAt: NOW } });
    expect(document.querySelector(".tile")?.textContent).toMatch(/New Since .*\d\d:\d\d|\d+ New/);
    unmount();
    show();
    expect(document.querySelector(".tile")?.textContent).not.toMatch(/New Since|\d New/);
  });

  it("opens where the new part begins, also when what was seen is read after the log", () => {
    const items = turnsOf(recording, thread.id, null).at(-1)?.items ?? [];
    const seen = { ...NO_FACTS, seenSeq: (items[0]?.seq ?? 0) - 1, seenAt: NOW };
    useThreadFacts.setState({ status: "loading" });
    const { rerender } = show();
    expect(bringTo).not.toHaveBeenCalled();
    act(() => {
      useThreadFacts.setState({ status: "ready" });
      rerender(
        <Provider store={store}>
          <Open of={{ ...thread, facts: seen }} />
        </Provider>,
      );
    });
    const [find] = vi.mocked(bringTo).mock.lastCall ?? [];
    // Its first step is behind the line of a closed fold.
    expect(find?.()?.textContent).toMatch(/\d+ New/);
  });

  it("takes the focus in one column when the question goes that kept the message box in sight", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("width") }));
    const asks = rows.get(THREADS.backfill.id);
    if (asks === undefined) throw new Error("No row");
    store.set(frameAtom, (was) => ({ ...was, panel: { open: true, tab: "why" } }));
    const { rerender } = show(asks);
    expect(screen.getByRole("button", { name: "Allow Once" })).toBeVisible();
    act(() => screen.getByRole("textbox").focus());
    rerender(
      <Provider store={store}>
        <Open of={{ ...asks, status: thread.status }} />
      </Provider>,
    );
    expect(within(panel()).getByRole("tab", { selected: true })).toHaveFocus();
  });
});

describe("how far the thread is on its way out", () => {
  const SHA = "c0ffee";
  const here = { ...thread, worktreePath: "/r/w" };
  const asks = ((): ThreadRow => {
    const row = rows.get(THREADS.backfill.id);
    if (row === undefined) throw new Error("No row");
    return { ...row, worktreePath: "/r/w" };
  })();
  const LIST = listOf("fit.py", "nodal.py");

  /** What git says from now on: the files that are not committed, and the newest commit. */
  const git = (unstaged: readonly string[], list: WorkerChanges = LIST): void => {
    const over = { unstaged: [...unstaged], headSha: SHA };
    vi.mocked(gitShipPreflight).mockImplementation(async () => at("s1", over).preflight as never);
    vi.mocked(workerChanges).mockResolvedValue(list);
  };
  const ship = (over: Partial<ShipRecord>): ShipRecord => ({
    id: "one",
    worker: here.id,
    seq: 9_000_000,
    at: NOW,
    end: NOW,
    endSeq: 9_000_001,
    ok: true,
    sha: SHA,
    step: null,
    pushedRef: "origin/x",
    url: null,
    error: null,
    ...over,
  });
  /** The log holds these ships. */
  const logged = (...records: readonly ShipRecord[]): void => {
    if (feed.state === null) throw new Error("No state");
    const ships = new Map(records.map((record) => [record.id, record as never]));
    const now = feed.state.recording ?? recording;
    feed.state = { ...feed.state, recording: { ...now, ships } };
  };
  const failedOf = (error: ShipRecord["error"]) => ship({ ok: false, pushedRef: null, error });
  const again = ({ rerender }: ReturnType<typeof show>, of: ThreadRow): void =>
    rerender(
      <Provider store={store}>
        <Open of={of} />
      </Provider>,
    );
  const button = (name: string | RegExp) => screen.queryByRole("button", { name });
  const banner = () => within(screen.getAllByRole("banner")[0] ?? document.body);

  it("counts what changed, opens it by the counts, and closes it again", async () => {
    const user = userEvent.setup();
    git(["fit.py"]);
    show(here);
    const counts = await screen.findByRole("button", {
      name: "Changes: 2 Files, 30 Added, 12 Removed",
    });
    expect(counts).toHaveTextContent("+30 \u221212");
    await user.click(counts);
    expect(within(panel()).getByRole("tab", { name: "Changes", selected: true })).toBeVisible();
    await user.click(counts);
    expect(noPanel()).toBe(true);
    expect(counts).toHaveFocus();
  });

  it("Ship is gone while a turn runs and while a question is open, and comes back", async () => {
    const { state } = feed;
    git(["fit.py"]);
    const shown = show(here);
    expect(await screen.findByRole("button", { name: "Ship" })).toBeVisible();
    // A question, and then its answer.
    again(shown, { ...here, status: asks.status });
    expect(button("Ship")).toBeNull();
    again(shown, here);
    expect(button("Ship")).toBeVisible();
    working();
    again(shown, here);
    expect(button("Ship")).toBeNull();
    expect(button(/^Changes:/)).toBeVisible();
    feed.state = state;
    again(shown, here);
    expect(await screen.findByRole("button", { name: "Ship" })).toBeVisible();
  });

  it("Ship opens the panel at the foot, with the focus on it", async () => {
    const user = userEvent.setup();
    git(["fit.py"]);
    show(here);
    await user.click(await screen.findByRole("button", { name: "Ship" }));
    const heading = within(panel()).getByRole("heading", { name: "Ready To Ship" });
    await waitFor(() => expect(heading).toHaveFocus());
    // Once for a press: what the tab does later moves nobody.
    act(() => slider().focus());
    await user.click(within(panel()).getByRole("tab", { name: "Why" }));
    await user.click(within(panel()).getByRole("tab", { name: "Changes" }));
    expect(heading).not.toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Ship" }));
    await waitFor(() => expect(heading).toHaveFocus());
  });

  it("takes the focus to no foot that comes after its thread was left", async () => {
    const user = userEvent.setup();
    git(["fit.py"]);
    held.back = true;
    try {
      const shown = show(here);
      await user.click(await screen.findByRole("button", { name: "Ship" }));
      const other = { ...here, id: asks.id };
      again(shown, other);
      // Its page is read before the panel comes, so that its foot has a heading at once.
      await act(() => vi.advanceTimersByTimeAsync(1000));
      held.back = false;
      again(shown, { ...other });
      const foot = await screen.findByRole("region", { name: "Ship" });
      expect(within(foot).getByRole("heading", { level: 3 })).toBeVisible();
      await act(() => vi.advanceTimersByTimeAsync(200));
      expect(foot.contains(document.activeElement)).toBe(false);
    } finally {
      held.back = false;
    }
  });

  it("a button of the head that goes with the focus on it gives that to Panel beside it", async () => {
    git(["fit.py"]);
    const { state } = feed;
    const shown = show(here);
    const offer = await screen.findByRole("button", { name: "Ship" });
    act(() => offer.focus());
    working();
    again(shown, { ...here });
    expect(button("Ship")).toBeNull();
    expect(toggle()).toHaveFocus();
    // The counts go once nothing differs any more.
    act(() => button(/^Changes:/)?.focus());
    git([], { ...LIST, files: [] });
    feed.state = state;
    again(shown, { ...here });
    await waitFor(() => expect(button(/^Changes:/)).toBeNull());
    expect(toggle()).toHaveFocus();
    // Who is elsewhere stays there.
    git(["fit.py"]);
    act(() => void window.dispatchEvent(new Event("blur")));
    act(() => void window.dispatchEvent(new Event("focus")));
    await screen.findByRole("button", { name: "Ship" });
    act(() => slider().focus());
    working();
    again(shown, { ...here });
    expect(button("Ship")).toBeNull();
    expect(slider()).toHaveFocus();
  });

  it("gives it to the panel where that covers Panel", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("width") }));
    git(["fit.py"]);
    store.set(frameAtom, (was) => ({ ...was, panel: { open: true, tab: "why" } }));
    const shown = show(here);
    const offer = await screen.findByRole("button", { name: "Ship" });
    act(() => offer.focus());
    working();
    again(shown, { ...here });
    expect(button("Ship")).toBeNull();
    expect(within(panel()).getByRole("tab", { selected: true })).toHaveFocus();
  });

  it("offers no ship by what was read before the last one ended", async () => {
    git(["fit.py"]);
    const shown = show(here);
    expect(await screen.findByRole("button", { name: "Ship" })).toBeVisible();
    vi.mocked(gitShipPreflight).mockReturnValue(new Promise(() => {}));
    logged(ship({}));
    again(shown, { ...here });
    expect(button("Ship")).toBeNull();
    expect(button(/^Changes:/)).toBeVisible();
  });

  it("Shipped becomes Ship again with the next change", async () => {
    git([]);
    logged(ship({}));
    show(here);
    expect(await banner().findByText("Shipped")).toBeVisible();
    expect(button("Ship")).toBeNull();
    git(["fit.py"]);
    act(() => void window.dispatchEvent(new Event("blur")));
    expect(banner().queryByText("Shipped")).toBeNull();
    act(() => void window.dispatchEvent(new Event("focus")));
    expect(await screen.findByRole("button", { name: "Ship" })).toBeVisible();
    expect(banner().queryByText("Shipped")).toBeNull();
  });

  it("a hook that failed says Not Shipped, a push that was refused says Push Rejected", async () => {
    git(["fit.py"]);
    logged(failedOf({ ...PUSH_REJECTED, kind: "hookFailed", remedy: null }));
    const shown = show(here);
    expect(await screen.findByRole("button", { name: "Not Shipped" })).toBeVisible();
    logged({ ...failedOf(PUSH_REJECTED), id: "two" });
    again(shown, here);
    const rejected = await screen.findByRole("button", { name: "Push Rejected" });
    await userEvent.setup().click(rejected);
    const notice = within(panel()).getByRole("group", { name: "Push Rejected" });
    await waitFor(() => expect(notice).toHaveFocus());
  });

  it("a push that is unknown after its longest time reads a new preflight before a button is there", async () => {
    // The commit is made, and nobody knows whether `origin` has it.
    const waits = {
      unstaged: ["fit.py"],
      headSha: SHA,
      ahead: 1,
      unpushed: [{ ...CLEAN, sha: SHA }],
    };
    vi.mocked(gitShipPreflight).mockResolvedValue(at("s1", waits).preflight as never);
    vi.mocked(workerChanges).mockResolvedValue(LIST);
    const step = { name: "push", status: "running", at: Date.now() } as const;
    logged(ship({ end: null, endSeq: null, ok: null, pushedRef: null, step, at: Date.now() }));
    show(here);
    expect(await banner().findByText("Awaiting Confirmation")).toBeVisible();
    await userEvent.setup().click(screen.getByRole("button", { name: /^Changes:/ }));
    const foot = await within(panel()).findByRole("heading", { name: "Awaiting Confirmation" });
    expect(foot).toBeVisible();
    expect(button(/^(?:Commit|Push) /)).toBeNull();
    expect(button("Ship")).toBeNull();
    const { promise, resolve } = Promise.withResolvers<never>();
    vi.mocked(gitShipPreflight).mockClear().mockReturnValue(promise);
    await act(() => vi.advanceTimersByTimeAsync(longestStep("push") + 5000));
    expect(gitShipPreflight).toHaveBeenCalledOnce();
    expect(button(/^Commit 1 File And Push/)).toBeDisabled();
    await act(async () => resolve(at("s2", waits).preflight as never));
    expect(button(/^Commit 1 File And Push/)).toBeEnabled();
    expect(within(panel()).getByText(/^Nobody Recorded How The Last Push Ended/)).toBeVisible();
    expect(gitShipPreflight).toHaveBeenCalledOnce();
  });

  /** The last turn of the log runs on. */
  const working = (): void => {
    const { state } = feed;
    const lane = recording.lanes.get(here.id);
    if (state === null || lane === undefined) throw new Error("No lane");
    const turns = lane.turns.map((turn, i) =>
      i < lane.turns.length - 1 ? turn : { ...turn, end: null, endSeq: null, outcome: "open" },
    );
    const lanes = new Map(recording.lanes).set(here.id, { ...lane, turns } as never);
    feed.state = { ...state, recording: { ...recording, lanes } };
  };
  const toShip = () => button(/^(?:Commit|Push) /);
  const inChangesNow = () =>
    store.set(frameAtom, (was) => ({ ...was, panel: { open: true, tab: "changes" } }));

  it("neither the header nor the foot says Shipped while a turn may be changing what stands there", async () => {
    git([], { ...LIST, files: [] });
    inChangesNow();
    logged(ship({}));
    const shown = show(here);
    expect(await banner().findByText("Shipped")).toBeVisible();
    expect(await within(panel()).findByRole("heading", { name: "Shipped" })).toBeVisible();
    working();
    logged(ship({}));
    again(shown, { ...here });
    expect(banner().queryByText("Shipped")).toBeNull();
    expect(within(panel()).queryByRole("heading", { name: "Shipped" })).toBeNull();
    // What went out is there to read all the same.
    expect(within(panel()).getByRole("group", { name: "What Went Out" })).toBeVisible();
  });

  it("the foot has no button while a turn runs, nor while a question is open", async () => {
    git(["fit.py"]);
    inChangesNow();
    const shown = show(here);
    await waitFor(() => expect(toShip()).not.toBeNull());
    again(shown, { ...here, status: asks.status });
    expect(toShip()).toBeNull();
    expect(within(panel()).getByText(/Once You Have Answered$/)).toBeVisible();
    working();
    again(shown, { ...here });
    expect(toShip()).toBeNull();
    expect(within(panel()).getByText(/Once This Turn Has Ended$/)).toBeVisible();
  });

  it("offers no ship before the log says whether one runs, and leads to the log", async () => {
    git(["fit.py"]);
    inChangesNow();
    const { state: ready } = feed;
    if (ready === null) throw new Error("No state");
    feed.state = { ...ready, status: "loading", recording: null };
    const shown = show(here);
    await waitFor(() => expect(toShip()).toBeDisabled());
    expect(toShip()).toHaveAccessibleDescription("Reading Whether A Ship Still Runs");
    expect(button("Ship")).toBeNull();
    feed.state = { ...ready, status: "failed", recording: null, error: "Database Is Locked" };
    again(shown, { ...here });
    expect(toShip()).toBeDisabled();
    feed.retry.mockClear();
    await userEvent.setup().click(screen.getByRole("button", { name: "Read The Log Again" }));
    expect(feed.retry).toHaveBeenCalledOnce();
    // A part of it is missing, which may tell of a ship.
    const last = recording.lanes.get(here.id)?.heard.at(-1) ?? 0;
    const tear = { from: NOW, to: NOW, fromSeq: last + 1, toSeq: last + 9 };
    feed.state = { ...ready, recording: { ...recording, tears: [tear as never] } };
    again(shown, { ...here });
    expect(toShip()).toBeDisabled();
    expect(button("Ship")).toBeNull();
    feed.state = ready;
    again(shown, { ...here });
    await waitFor(() => expect(toShip()).toBeEnabled());
    expect(button("Ship")).toBeVisible();
  });

  it("loads a log that begins later than a push may have begun, and says so only meanwhile", async () => {
    git(["fit.py"]);
    const { state: ready } = feed;
    if (ready === null) throw new Error("No state");
    const lane = recording.lanes.get(here.id);
    const lanes = new Map(recording.lanes).set(here.id, { ...lane, spawn: null } as never);
    const from = (ago: number): FeedState => ({
      ...ready,
      earlier: { seq: 1, at: 1 },
      recording: { ...recording, lanes, from: Date.now() - ago },
    });
    const page = (state: FeedState): void => {
      feed.state = state;
      again(shown, { ...here });
    };
    feed.loadEarlier.mockReset();
    feed.state = from(1000);
    const shown = show(here);
    // The panel is closed, and nobody waits for it.
    expect(feed.loadEarlier).not.toHaveBeenCalled();
    act(inChangesNow);
    await waitFor(() => expect(toShip()).toBeDisabled());
    expect(feed.loadEarlier).toHaveBeenCalledOnce();
    // One that nothing loads says so, and has the way to it.
    expect(within(panel()).queryByText(/^Reading Whether/)).toBeNull();
    page({ ...from(1000), loadingEarlier: true });
    expect(toShip()).toHaveAccessibleDescription("Reading Whether A Ship Still Runs");
    // The page before it does not go back far enough either.
    page(from(60_000));
    expect(feed.loadEarlier).toHaveBeenCalledTimes(2);
    page({ ...from(60_000), loadingEarlier: true });
    page({ ...from(60_000), earlierError: "Database Is Locked" });
    expect(toShip()).toHaveAccessibleDescription(/^The Log Could Not Be Read/);
    expect(feed.loadEarlier).toHaveBeenCalledTimes(2);
    feed.retry.mockClear();
    await userEvent.setup().click(screen.getByRole("button", { name: "Read The Log Again" }));
    expect(feed.loadEarlier).toHaveBeenCalledTimes(3);
    expect(feed.retry).not.toHaveBeenCalled();
    page(from(longestStep("push") + 1000));
    await waitFor(() => expect(toShip()).toBeEnabled());
    expect(button("Ship")).toBeVisible();
    // Nothing is shipped from a thread without a worktree, however short its log is.
    feed.loadEarlier.mockClear();
    feed.state = from(1000);
    again(shown, { ...here, worktreePath: null });
    expect(feed.loadEarlier).not.toHaveBeenCalled();
  });

  it("offers nothing in the header that the foot does not let go", async () => {
    const waits = [{ ...CLEAN, withheld: [{ path: ".env", reason: "Looks Like A Credential" }] }];
    vi.mocked(workerChanges).mockResolvedValue(LIST);
    for (const over of [
      { headSha: null },
      { unpushed: waits },
      { blockers: ["No `origin` Remote Configured."] },
    ]) {
      const { preflight } = at("s1", over);
      vi.mocked(gitShipPreflight).mockResolvedValue(preflight as never);
      const { unmount } = show(here);
      expect(await screen.findByRole("button", { name: /^Changes:/ })).toBeVisible();
      expect(button("Ship")).toBeNull();
      unmount();
    }
  });

  it("the header says of this window's own ship what the foot says", async () => {
    git(["fit.py"]);
    const own = { id: "one", at: NOW, cmd: null };
    const step = { name: "commit", status: "ok", at: Date.now() } as const;
    act(() => noteShip(here.id, { ...own, how: "runs" }));
    show(here);
    expect(await banner().findByText("Shipping")).toBeVisible();
    // No row of it is in the log.
    act(() => noteShip(here.id, { ...own, how: "lost", cmd: "git_stage_commit" }));
    expect(banner().getByText("Awaiting Confirmation")).toBeVisible();
    // A hook changed the commit, and nobody pushes it.
    vi.mocked(gitShipPreflight).mockResolvedValue(
      at("s2", { headSha: SHA, ahead: 1, unpushed: [{ ...CLEAN, sha: SHA }] }).preflight as never,
    );
    logged(ship({ end: null, endSeq: null, ok: null, pushedRef: null, step, at: Date.now() }));
    act(() => noteShip(here.id, { ...own, how: "over" }));
    expect(await screen.findByRole("button", { name: "Committed, Not Pushed" })).toBeVisible();
  });

  it("says Shipped while an older ship that this window knows to be over could still run", async () => {
    git([], { ...LIST, files: [] });
    const step = { name: "commit", status: "ok", at: Date.now() } as const;
    const stopped = { end: null, endSeq: null, ok: null, pushedRef: null, step, sha: "f00d" };
    logged(ship({ ...stopped, at: Date.now() }), { ...ship({}), id: "two", seq: 9_000_002 });
    for (const id of ["one", "two"])
      act(() => noteShip(here.id, { id, at: NOW, how: "over", cmd: null }));
    show(here);
    expect(await banner().findByText("Shipped")).toBeVisible();
  });

  it("goes to the message box with the way out of a refused push", async () => {
    const user = userEvent.setup();
    git(["fit.py"]);
    logged(failedOf(PUSH_REJECTED));
    show(here);
    await user.click(await screen.findByRole("button", { name: "Push Rejected" }));
    await user.click(screen.getByRole("button", { name: "Put This In The Message Box" }));
    const box = document.querySelector<HTMLTextAreaElement>(".composer textarea");
    expect(box).toHaveFocus();
    expect(box?.value).toMatch(/Do not push\.$/);
  });

  it("draws no turn again when the clock goes on", async () => {
    git(["fit.py"]);
    show(here);
    await screen.findByRole("button", { name: "Ship" });
    const [turn] = document.querySelectorAll(".turn");
    if (turn === undefined) throw new Error("No turn");
    const changed = vi.fn();
    const observer = new MutationObserver(changed);
    observer.observe(turn, { subtree: true, childList: true, attributes: true });
    await act(() => vi.advanceTimersByTimeAsync(11_000));
    expect(changed).not.toHaveBeenCalled();
    observer.disconnect();
  });

  /** A list in which git names what the second turn wrote. */
  const TURN = listOf("harmonics/fit.py", "harmonics/nodal.py", "tests/test_fit.py");
  const inChanges = (name: string | RegExp) =>
    within(within(panel()).getByRole("tabpanel", { name: "Changes" })).findByRole("button", {
      name,
    });

  it("the line under a turn opens Changes, and a file beside it opens there", async () => {
    const user = userEvent.setup();
    git([], TURN);
    show(here);
    await user.click(button("3 Changed Files Kept In The Worktree.") ?? document.body);
    expect(within(panel()).getByRole("tab", { name: "Changes", selected: true })).toBeVisible();
    const row = await inChanges(/^nodal\.py/);
    expect(row).toHaveAttribute("aria-expanded", "false");
    // The panel has the room beside the turn.
    expect(document.querySelector(".turn-file")).toBeNull();
    await user.click(toggle());
    const sought = vi.spyOn(Element.prototype, "scrollIntoView");
    await user.click(button("nodal.py In harmonics, 5 Added") ?? document.body);
    expect(await inChanges(/^nodal\.py/)).toHaveAttribute("aria-expanded", "true");
    expect(sought.mock.contexts).toContain((await inChanges(/^nodal\.py/)).closest("li"));
    // One that is open already is not closed by it.
    await user.click(toggle());
    await user.click(button("nodal.py In harmonics, 5 Added") ?? document.body);
    expect(await inChanges(/^nodal\.py/)).toHaveAttribute("aria-expanded", "true");
    sought.mockRestore();
  });

  it("a file beside a turn is found under its new name", async () => {
    const [fit, nodal, test] = TURN.files;
    if (!(fit && nodal && test)) throw new Error("No files");
    const renamed = { ...nodal, path: "harmonics/year.py", previousPath: nodal.path };
    git([], { ...TURN, files: [fit, renamed, test] });
    show(here);
    await screen.findByRole("button", { name: /^Changes: 3 Files/ });
    await userEvent.setup().click(button("nodal.py In harmonics, 5 Added") ?? document.body);
    expect(await inChanges(/^year\.py/)).toHaveAttribute("aria-expanded", "true");
  });

  it("asks for no line of a file that is withheld", async () => {
    const user = userEvent.setup();
    const why = { withheld: "Looks Like A Credential" };
    const files = TURN.files.map((one) => (/nodal/.test(one.path) ? { ...one, ...why } : one));
    git([], { ...TURN, files });
    show(here);
    await screen.findByRole("button", { name: /^Changes: 3 Files/ });
    await user.click(button("nodal.py In harmonics, 5 Added") ?? document.body);
    await inChanges(/^fit\.py/);
    expect(vi.mocked(workerFileDiff)).not.toHaveBeenCalled();
    await user.click(await inChanges(/^fit\.py/));
    expect(vi.mocked(workerFileDiff)).toHaveBeenCalledOnce();
  });

  it("reads again for a write of its own while Changes is in sight, and for no other", async () => {
    git(["fit.py"], TURN);
    working();
    const { state } = feed;
    if (state?.recording == null) throw new Error("No log");
    const log = state.recording;
    let { files } = log;
    const shown = show(here);
    /** `worker` writes, and the page has long enough to read. Says how often it read. */
    const reads = async (worker: string): Promise<number> => {
      const last = files.at(-1);
      if (last === undefined) throw new Error("No write");
      files = [...files, { ...last, worker, seq: last.seq + 1000 }];
      feed.state = { ...state, recording: { ...log, files } };
      vi.mocked(workerChanges).mockClear();
      again(shown, { ...here });
      await act(() => vi.advanceTimersByTimeAsync(12_000));
      return vi.mocked(workerChanges).mock.calls.length;
    };
    await screen.findByRole("button", { name: /^Changes: 3 Files/ });
    expect(await reads(here.id)).toBe(0);
    await userEvent.setup().click(button(/^Changes: 3 Files/) ?? document.body);
    await act(() => vi.advanceTimersByTimeAsync(12_000));
    expect(await reads(asks.id)).toBe(0);
    expect(await reads(here.id)).toBe(1);
  });

  it("forgets where a press led once its thread was left", async () => {
    git(["fit.py"]);
    held.back = true;
    try {
      const shown = show(here);
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: "Ship" }));
      again(shown, { ...here, id: asks.id });
      again(shown, { ...here });
      await act(() => vi.advanceTimersByTimeAsync(1000));
      held.back = false;
      again(shown, { ...here });
      const foot = await screen.findByRole("region", { name: "Ship" });
      await act(() => vi.advanceTimersByTimeAsync(200));
      expect(foot.contains(document.activeElement)).toBe(false);
    } finally {
      held.back = false;
    }
  });

  it("a file in which git finds nothing any more leads to the step that wrote it", async () => {
    const user = userEvent.setup();
    git([], listOf("harmonics/fit.py"));
    show(here);
    await screen.findByRole("button", { name: /^Changes: 1 File/ });
    await user.click(button("nodal.py In harmonics, 5 Added") ?? document.body);
    expect(noPanel()).toBe(true);
    const event = store.get(selectedEventAtom)?.seq;
    const row = document.querySelector(`[data-seq="${event}"]`);
    expect(row).toHaveTextContent("nodal.py");
  });

  it("a touched file that differs opens in Changes, and its button gives the focus to the tab", async () => {
    const user = userEvent.setup();
    git([], TURN);
    show(here);
    await user.click(toggle());
    await user.click(within(panel()).getByRole("tab", { name: "Files" }));
    await user.click(await screen.findByRole("button", { name: "Changes Of harmonics/nodal.py" }));
    expect(await inChanges(/^nodal\.py/)).toHaveAttribute("aria-expanded", "true");
    expect(within(panel()).getByRole("tab", { name: "Changes", selected: true })).toHaveFocus();
  });

  it("without a worktree nothing is said to be kept in one, and a file leads to its step", async () => {
    const user = userEvent.setup();
    show({ ...thread, worktreePath: null });
    expect(screen.queryByText(/Changed Files Kept/)).toBeNull();
    await user.click(button("nodal.py In harmonics, 5 Added") ?? document.body);
    expect(noPanel()).toBe(true);
    expect(store.get(selectedEventAtom)).not.toBeNull();
  });

  it("the last edit leads to its step", async () => {
    const user = userEvent.setup();
    git([], TURN);
    show(here);
    await user.click(button(/^Last Edit test_fit\.py/) ?? document.body);
    expect(noPanel()).toBe(true);
    const event = store.get(selectedEventAtom)?.seq;
    expect(document.querySelector(`[data-seq="${event}"]`)).toHaveTextContent("test_fit.py");
  });

  it("a press in the margin draws no other turn again", async () => {
    const user = userEvent.setup();
    git([], TURN);
    show(here);
    const [first] = document.querySelectorAll(".turn");
    if (first === undefined) throw new Error("No turn");
    expect(first.querySelector(".turn-file")).toBeNull();
    const changed = vi.fn();
    const observer = new MutationObserver(changed);
    observer.observe(first, { subtree: true, childList: true, characterData: true });
    await user.click(button(/^Last Edit test_fit\.py/) ?? document.body);
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(changed).not.toHaveBeenCalled();
    observer.disconnect();
  });

  it("a press on a file beside a turn leaves the focus in the tile, not on the page", async () => {
    const user = userEvent.setup();
    git([], TURN);
    show(here);
    await user.click(button("nodal.py In harmonics, 5 Added") ?? document.body);
    expect(document.querySelector(".turn-file")).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement?.closest("[data-tile]")).not.toBeNull();
  });
});
