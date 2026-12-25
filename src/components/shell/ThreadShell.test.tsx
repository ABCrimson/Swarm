import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore, Provider } from "jotai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ThreadShell } from "#components/shell/ThreadShell";
import type { FeedState } from "#lib/recorder/feed";
import { useAnswers } from "#store/answers";
import { currentPageAtom } from "#store/ui";
import { useWorkerStore } from "#store/workers";
import { installIntersectionObserver } from "#test/intersection-observer";
import { NOW, THREADS, threadRecording } from "#test/threads-fixture";

const recording = threadRecording();
const feed = vi.hoisted(() => ({ state: null as FeedState | null }));
vi.mock("#hooks/useRecorderFeed", () => ({ useRecorderFeed: () => feed }));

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

  it("starts with nothing open, opens a thread, and goes home again", async () => {
    const user = userEvent.setup();
    show();
    expect(title()).toHaveTextContent("Nothing Is Open");
    await user.click(screen.getByRole("button", { name: /Offline Tide Tables/ }));
    expect(title()).toHaveTextContent("Offline Tide Tables");
    await user.click(screen.getByRole("button", { name: "Swarm" }));
    expect(title()).toHaveTextContent("Nothing Is Open");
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
    const answers = new Map([[494_568, { state: "sent", decision: "deny" }]] as const);
    act(() => useAnswers.setState({ answers }));
    expect(row("Working")).toHaveFocus();
  });

  it("leaves the focus where a person let go of it", async () => {
    show();
    await userEvent.setup().click(document.body);
    expect(document.body).toHaveFocus();
    act(() => useWorkerStore.setState({ workers: new Map() }));
    expect(document.body).toHaveFocus();
  });

  it("gives the focus to the row of a thread that was opened from the list of who needs you", async () => {
    show();
    const home = within(screen.getByRole("main"));
    await userEvent.setup().click(home.getByRole("button", { name: /Constants Loader/ }));
    expect(document.activeElement).toHaveAttribute("aria-current", "page");
    expect(document.activeElement).toHaveTextContent("Stream The Constants Loader");
  });

  it("wears its own colours", () => {
    show();
    act(() => {});
    expect(document.documentElement).toHaveAttribute("data-shell");
  });
});
