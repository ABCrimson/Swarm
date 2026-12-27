import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useThreadTurns } from "#hooks/useThreadTurns";
import type { DomainEvent } from "#lib/event-bus";
import type { FeedState } from "#lib/recorder/feed";
import { foldLog, type Recording } from "#lib/recorder/recording";
import type { WorkerEventsPage } from "#lib/thread/history";
import { NOW, THREADS, threadEvents } from "#test/threads-fixture";

const feed = vi.hoisted(() => ({
  state: null as FeedState | null,
  retry: vi.fn(),
  loadEarlier: vi.fn(),
}));
vi.mock("#hooks/useRecorderFeed", () => ({ useRecorderFeed: () => feed }));
const invoke = vi.hoisted(() => vi.fn());
vi.mock(import("#lib/tauri"), async (original) => ({ ...(await original()), invoke }));

const { id: TIDES } = THREADS.tides;
const mine = threadEvents.filter(
  ({ payload }) => Reflect.get(Object(payload), "workerId") === TIDES,
);
const page = (events: readonly DomainEvent[], nextBefore: number | null): WorkerEventsPage => ({
  events,
  nextBefore,
  asOfSeq: 0,
});
/** The swarm-wide log from `seq` on, with more before it. */
const from = (seq: number, earlier = true): FeedState => {
  const recording: Recording = {
    ...foldLog(
      threadEvents.filter((event) => event.seq >= seq),
      NOW,
    ),
    earlier,
  };
  return {
    status: "ready",
    error: null,
    recording,
    earlier: earlier ? { seq: 1, at: 1 } : null,
    loadingEarlier: false,
    earlierError: null,
  };
};
const second = mine.at(-3)?.seq ?? 0;

describe("useThreadTurns, a thread that began before the loaded log", () => {
  beforeEach(() => {
    invoke.mockReset();
    feed.state = from(second);
  });

  it("reads the thread itself to its first event and leaves the swarm's log alone", async () => {
    invoke
      .mockResolvedValueOnce(page(mine.slice(-4), mine.at(-4)?.seq ?? null))
      .mockResolvedValueOnce(page(mine.slice(0, -4), null));
    const { result } = renderHook(() => useThreadTurns(TIDES));
    expect(result.current.loadingEarlier).toBe(true);
    await waitFor(() => expect(result.current.loadingEarlier).toBe(false));
    expect(result.current.earlier).toBe(true);

    act(() => result.current.loadEarlier());
    await waitFor(() => expect(result.current.earlier).toBe(false));
    expect(feed.loadEarlier).not.toHaveBeenCalled();
    expect(result.current.recording?.lanes.get(TIDES)?.spawn).toBe(mine[0]?.seq);
    expect(result.current.turns.map(({ id }) => id)).toEqual(
      foldLog(mine)
        .lanes.get(TIDES)
        ?.turns.map(({ id }) => id),
    );
  });

  it("keeps to the shared log with a server that cannot read one thread", async () => {
    invoke.mockResolvedValue(null);
    const { result } = renderHook(() => useThreadTurns(TIDES));
    await waitFor(() => expect(result.current.loadingEarlier).toBe(false));
    expect(result.current.recording).toBe(feed.state?.recording);
    act(() => result.current.loadEarlier());
    expect(feed.loadEarlier).toHaveBeenCalledOnce();
  });

  it("asks for nothing when the shared log holds the thread from its beginning", () => {
    feed.state = from(0, false);
    const { result } = renderHook(() => useThreadTurns(TIDES));
    expect(invoke).not.toHaveBeenCalled();
    expect(result.current.earlier).toBe(false);
  });
});
