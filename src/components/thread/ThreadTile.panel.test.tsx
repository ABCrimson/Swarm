import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore, Provider } from "jotai";
import { useRef } from "react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPanel } from "#components/panel/PanelPart";
import { ThreadTile } from "#components/thread/ThreadTile";
import { usePanel } from "#hooks/usePanel";
import type { FeedState } from "#lib/recorder/feed";
import { bringTo } from "#lib/thread/hold";
import { NO_FACTS, type ThreadRow, threadsOf } from "#lib/thread/threads";
import { turnsOf } from "#lib/thread/turns";
import { useAgentSessionStore } from "#store/agent-sessions";
import { frameAtom } from "#store/places";
import { selectedEventAtom } from "#store/selection";
import { useThreadFacts } from "#store/thread-facts";
import { installIntersectionObserver } from "#test/intersection-observer";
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
  useAgentSessionStore.setState({ transcripts: new Map() });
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
