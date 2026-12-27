import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ThreadTile } from "#components/thread/ThreadTile";
import { AgentTurnRequestedPayloadSchema } from "#lib/agent-events";
import type { FeedState } from "#lib/recorder/feed";
import { foldLog } from "#lib/recorder/recording";
import { type ThreadRow, threadsOf } from "#lib/thread/threads";
import { useAgentSessionStore } from "#store/agent-sessions";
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
  <ThreadTile {...{ thread, onBack, onGoOn, onWorkers }} rows={new Map()} onAct={vi.fn()} />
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
});
