import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore, Provider } from "jotai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ThreadTile } from "#components/thread/ThreadTile";
import { AgentTurnRequestedPayloadSchema } from "#lib/agent-events";
import type { FeedState } from "#lib/recorder/feed";
import { foldLog } from "#lib/recorder/recording";
import { NO_FACTS, type ThreadRow, threadsOf } from "#lib/thread/threads";
import { turnsOf } from "#lib/thread/turns";
import { useAgentSessionStore } from "#store/agent-sessions";
import { selectedEventAtom } from "#store/selection";
import { useThreadFacts } from "#store/thread-facts";
import { installIntersectionObserver } from "#test/intersection-observer";
import { NOW, THREADS, threadEvents, threadRecording } from "#test/threads-fixture";

const recording = threadRecording();
const ready: FeedState = {
  status: "ready",
  error: null,
  recording,
  earlier: null,
  loadingEarlier: false,
  earlierError: null,
};
const feed = vi.hoisted(() => ({
  state: null as FeedState | null,
  loadEarlier: vi.fn(),
  retry: vi.fn(),
}));
vi.mock("#hooks/useRecorderFeed", () => ({ useRecorderFeed: () => feed }));

const rows = threadsOf({
  recording,
  workers: new Map(
    Object.values(THREADS)
      .filter(({ alive }) => alive)
      .map(({ id }) => [id, { id, state: "running", startedAt: "2026-12-24T12:00:00Z" }]),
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
function rowOf(name: keyof typeof THREADS): ThreadRow {
  const row = rows.get(THREADS[name].id);
  if (row === undefined) throw new Error(`No row for ${name}`);
  return row;
}

const onBack = vi.fn();
const onWorkers = vi.fn();
const onGoOn = vi.fn();
const view = (thread: ThreadRow) => (
  <ThreadTile
    panel={{ open: false, tab: "why" }}
    onPanel={() => {}}
    onGo={() => {}}
    {...{ thread, onBack, onGoOn, onWorkers }}
    rows={new Map()}
    onAct={vi.fn()}
  />
);
const command = () => screen.getByRole("region", { name: /^The Exact Command/ });

describe("ThreadTile", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, shouldAdvanceTime: true });
    installIntersectionObserver({ intersecting: false });
    feed.state = ready;
    useAgentSessionStore.setState({ transcripts: new Map() });
  });

  // Defect A3 of the design study.
  it("puts the focus on what is asked when a thread that asks is opened", () => {
    const { rerender } = render(view(rowOf("tides")));
    rerender(view(rowOf("backfill")));
    expect(command()).toHaveFocus();
  });

  it("leaves nothing of the thread before in the tile of another", () => {
    const { rerender } = render(view(rowOf("tides")));
    rerender(view(rowOf("harmonics")));
    expect(screen.getAllByRole("log")).toHaveLength(1);
    expect(screen.getAllByRole("textbox")).toHaveLength(1);
    const turns = screen.getAllByRole("article").map((turn) => turn.getAttribute("data-turn"));
    const own = recording.lanes.get(THREADS.harmonics.id)?.turns.map(({ id }) => id);
    expect(turns).toEqual(own);
  });

  it("does not take the focus when a question comes to a thread that is open", () => {
    const asks = rowOf("backfill");
    const { rerender } = render(view({ ...asks, status: { kind: "idle", since: NOW } }));
    const before = document.activeElement;
    rerender(view(asks));
    expect(command()).toBeVisible();
    expect(before).toHaveFocus();
  });

  it("keeps the focus in the tile when a question ends by itself", () => {
    const asks = rowOf("backfill");
    const { rerender } = render(view(asks));
    expect(command()).toHaveFocus();
    rerender(view({ ...asks, status: { kind: "idle", since: NOW } }));
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveFocus();
  });

  it("begins anew with the next question of a thread", async () => {
    installIntersectionObserver({ intersecting: true });
    const asks = rowOf("backfill");
    const { rerender } = render(view(asks));
    await act(() => vi.advanceTimersByTimeAsync(1000));
    const allow = () => screen.getByRole("button", { name: "Allow Once" });
    expect(allow()).toHaveAttribute("aria-disabled", "false");
    const { status } = rowOf("search-index");
    rerender(view({ ...asks, status }));
    expect(command()).toHaveTextContent("pnpm migrate --database harbor_dev");
    expect(allow()).toHaveAttribute("aria-disabled", "true");
  });

  it("says each question once, also a second in the same words, from a line that stood before it", () => {
    const asks = rowOf("backfill");
    const { rerender } = render(view({ ...asks, status: { kind: "idle", since: NOW } }));
    const line = screen.getAllByRole("status").find((one) => one.closest("[data-ask]") === null);
    expect(line).toBeEmptyDOMElement();
    rerender(view(asks));
    expect(line).toHaveTextContent("Claude Code Asks To Run A Command");
    const first = line?.firstChild;
    // The same question comes as a new object with every event.
    rerender(view({ ...asks, status: { ...asks.status } }));
    expect(line?.firstChild).toBe(first);
    if (asks.status.kind !== "needs_you") throw new Error("Nobody asks");
    const request = { ...asks.status.request, seq: 1 };
    rerender(view({ ...asks, status: { ...asks.status, request } }));
    expect(line).toHaveTextContent("Claude Code Asks To Run A Command");
    expect(line?.firstChild).not.toBe(first);
    rerender(view({ ...asks, status: { kind: "idle", since: NOW } }));
    expect(line).toBeEmptyDOMElement();
  });

  it("leaves the focus in a dialog that stands over the frames", () => {
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.tabIndex = -1;
    document.body.append(dialog);
    dialog.focus();
    render(view(rowOf("backfill")));
    expect(dialog).toHaveFocus();
    dialog.remove();
  });

  it("says why earlier turns did not come, and can be asked again", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const page = threadEvents.filter(({ type }) => type !== "worker_spawned");
    const earlier = { seq: 1, at: 0 };
    feed.state = { ...ready, recording: foldLog(page, NOW), earlier, earlierError: "disk" };
    render(view(rowOf("tides")));
    expect(screen.getAllByRole("article").length).toBeGreaterThan(0);
    expect(screen.getByText("Earlier Turns Could Not Be Read. disk")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Load Earlier Turns" }));
    expect(feed.loadEarlier).toHaveBeenCalledOnce();
  });

  it("says that a part of the log is missing above what it shows, and keeps the focus when it reads again", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const tears = [{ from: 0, to: 1, fromSeq: 0, toSeq: Number.POSITIVE_INFINITY }];
    feed.state = { ...ready, recording: { ...recording, tears } };
    const { rerender } = render(view(rowOf("tides")));
    expect(screen.getAllByRole("article").length).toBeGreaterThan(0);
    expect(screen.getByText(/^Part Of The Log Could Not Be Read\./)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Read It Again" }));
    expect(feed.retry).toHaveBeenCalledOnce();
    feed.state = { ...ready, status: "loading", recording: null };
    rerender(view({ ...rowOf("tides") }));
    expect(screen.getByText("Reading The Log")).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveFocus();
  });

  it("says that a built-in chat is not written here, and leads to it", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(view({ ...rowOf("tides"), kind: "chat" }));
    expect(screen.queryByRole("textbox")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Open In Classic View" }));
    expect(onWorkers).toHaveBeenCalledOnce();
  });

  it.each([
    ["rate-limiter", /^Stopped At /, null],
    ["loader", /^The Agent's Process Ended /, "fail"],
  ] as const)("says how the last turn of %s ended", (name, words, tone) => {
    const { container } = render(view(rowOf(name)));
    const ending = [...container.querySelectorAll(".ending")].at(-1);
    expect(ending?.textContent).toMatch(words);
    expect(ending?.getAttribute("data-tone")).toBe(tone);
  });

  it("does not say that a command runs in a thread that has ended, nor that a price will come", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    // Its turn was open when the app was closed.
    const row = rowOf("writer");
    const { rerender } = render(view({ ...row, open: null }));
    const [verb] = screen.getAllByText("Running", { selector: ".verb" });
    const step = verb?.closest<HTMLElement>("button");
    expect(step).toHaveTextContent("Running");
    expect(screen.getByText("The Price Shows When The Turn Ends")).toBeVisible();
    rerender(view({ ...row, open: false }));
    expect(screen.queryByText("Running", { selector: ".verb" })).toBeNull();
    expect(step).toHaveTextContent(/^Began.*No Result Recorded/);
    if (step) await user.click(step);
    expect(screen.queryByText("No Output Recorded Yet")).toBeNull();
    expect(screen.getByText("No Price Reported")).toBeVisible();
  });

  it("goes on without an older message where the last one was not saved", async () => {
    const { id } = THREADS["invoice-pdf"];
    const asked = (event: (typeof threadEvents)[number]) =>
      event.type === "agent_turn_requested"
        ? AgentTurnRequestedPayloadSchema.parse(event.payload)
        : null;
    const last = threadEvents.findLast((event) => asked(event)?.workerId === id);
    const events = threadEvents.map((event) =>
      event === last ? { ...event, payload: { ...asked(event), prompt: undefined } } : event,
    );
    feed.state = { ...ready, recording: foldLog(events, NOW) };
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(view({ ...rowOf("invoice-pdf"), open: false }));
    await user.click(screen.getByRole("button", { name: "New Thread With This Context" }));
    expect(onGoOn.mock.calls).toEqual([[expect.objectContaining({ request: null })]]);
  });

  it("has no message box for a thread that has ended, and one while nobody has said so", () => {
    const row = rowOf("tides");
    const { rerender } = render(view({ ...row, open: false }));
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByText("This Thread Has Ended")).toBeVisible();
    rerender(view({ ...row, open: null }));
    expect(screen.getByRole("textbox", { name: "Message" })).toBeVisible();
    expect(screen.queryByText("This Thread Has Ended")).toBeNull();
  });

  it("takes the step that is opened for the one that is read, in its own thread alone", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const store = createStore();
    const at = (name: keyof typeof THREADS) => (
      <Provider store={store}>{view(rowOf(name))}</Provider>
    );
    const { container, rerender } = render(at("harmonics"));
    const picked = () => [...container.querySelectorAll("[data-picked]")];
    await user.click(container.querySelector("button.fold") ?? container);
    const step = container.querySelector(".step[data-kind='step'] .step-line");
    if (step === null) throw new Error("No step");
    await user.click(step);
    const row = step.closest("[data-seq]");
    expect(picked()).toEqual([row]);
    expect(store.get(selectedEventAtom)).toEqual({
      thread: THREADS.harmonics.id,
      seq: Number(row?.getAttribute("data-seq")),
    });
    rerender(at("invoice-pdf"));
    expect(picked()).toEqual([]);
  });

  it("goes to an event from its record, opens its fold as often as it is asked, and gives the focus back", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const { container } = render(
      <Provider store={createStore()}>{view(rowOf("harmonics"))}</Provider>,
    );
    const slider = screen.getByRole("slider", { name: "What Was Recorded" });
    act(() => slider.focus());
    await user.keyboard("{Home}{ArrowDown}{Enter}");
    const picked = container.querySelector("[data-picked]");
    expect(picked?.closest(".body")).toHaveAttribute("data-open");
    await user.click(container.querySelector("button.fold[aria-expanded='true']") ?? container);
    expect(container.querySelector("button.fold")).toHaveAttribute("aria-expanded", "false");
    act(() => slider.focus());
    await user.keyboard("{Enter}");
    expect(container.querySelector("button.fold")).toHaveAttribute("aria-expanded", "true");
    await user.keyboard("{Escape}");
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveFocus();
  });

  describe("what came since the thread was left", () => {
    const turns = turnsOf(recording, THREADS.harmonics.id, null);
    const [, second, third] = turns;
    if (second === undefined || third === undefined) throw new Error("Too few turns");
    /** The thread, left when `seen` was its newest event. */
    const left = (seen: number): ThreadRow => ({
      ...rowOf("harmonics"),
      facts: { ...NO_FACTS, seenSeq: seen, seenAt: NOW - 60_000 },
    });
    const lines = () => screen.queryAllByText(/^New Since /);

    beforeEach(() => useThreadFacts.setState({ status: "ready" }));

    it("begins over the turn that is wholly new, once, and moves for nothing that comes later", () => {
      const { rerender } = render(view(left(third.turn.seq - 2)));
      const [line, ...others] = lines();
      expect(others).toEqual([]);
      const row = line?.closest(".turn-row");
      expect(line?.parentElement).toBe(row);
      expect(row?.querySelector("[data-turn]")).toHaveAttribute("data-turn", third.id);
      // It is read, and more comes.
      const more = { ...left(rowOf("harmonics").lastSeq), lastSeq: rowOf("harmonics").lastSeq + 9 };
      rerender(view(more));
      expect(lines()).toEqual([line]);
      // Another thread, and back: all of it was seen by then.
      rerender(view(rowOf("tides")));
      rerender(view(more));
      expect(lines()).toEqual([]);
    });

    it("stands inside the turn that went on, or is counted on its closed fold", () => {
      const step = second.items.find(({ kind }) => kind === "step");
      if (step === undefined) throw new Error("No step");
      render(view(left(step.seq - 1)));
      expect(lines()).toEqual([]);
      const news = screen.getAllByText(/^\d+ New$/);
      expect(news).toHaveLength(1);
      expect(news[0]?.closest("[data-turn]")).toHaveAttribute("data-turn", second.id);
    });

    it("counts only what had come when the thread was opened, and not what comes under the eyes", () => {
      const steps = second.items.filter(({ kind }) => kind === "step");
      const [one, two, three] = steps;
      if (one === undefined || two === undefined || three === undefined)
        throw new Error("No steps");
      /** The log and the thread as they were once `last` had come. */
      const until = (last: number): ThreadRow => {
        const events = threadEvents.filter(({ seq }) => seq <= last);
        feed.state = { ...ready, recording: foldLog(events, NOW) };
        return { ...left(one.seq - 1), lastSeq: last };
      };
      const news = () => screen.queryAllByText(/^\d+ New$/).map(({ textContent }) => textContent);
      const { rerender } = render(view(until(two.seq)));
      for (const last of [three.seq, second.turn.endSeq ?? 0]) {
        rerender(view(until(last)));
      }
      expect(news()).toEqual(["2 New"]);
    });

    it("waits until what was seen is read, and draws nothing in a thread that nobody left", () => {
      useThreadFacts.setState({ status: "loading" });
      const seen = third.turn.seq - 2;
      const { rerender } = render(view(rowOf("harmonics")));
      expect(lines()).toEqual([]);
      act(() => useThreadFacts.setState({ status: "ready" }));
      expect(lines()).toEqual([]);
      rerender(view(rowOf("tides")));
      act(() => useThreadFacts.setState({ status: "loading" }));
      rerender(view(left(seen)));
      expect(lines()).toEqual([]);
      act(() => useThreadFacts.setState({ status: "ready" }));
      expect(lines()).toHaveLength(1);
    });

    it("is one line from the first turn to the last, and says where it ends", () => {
      const { container } = render(view(rowOf("harmonics")));
      const rows = [...container.querySelectorAll(".turn-row")];
      expect(rows.map((row) => row.hasAttribute("data-first"))).toEqual(
        turns.map((_, index) => index === 0),
      );
      expect(rows.map((row) => row.hasAttribute("data-last"))).toEqual(
        turns.map((_, index) => index === turns.length - 1),
      );
    });
  });
});
