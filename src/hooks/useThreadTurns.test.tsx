import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useThreadTurns } from "#hooks/useThreadTurns";
import type { DomainEvent } from "#lib/event-bus";
import type { FeedState } from "#lib/recorder/feed";
import { foldLog } from "#lib/recorder/recording";
import type { ThreadTurn } from "#lib/thread/turns";
import { useAgentSessionStore } from "#store/agent-sessions";
import { NOW, THREADS, threadEvents, threadRecording } from "#test/threads-fixture";

const feed = vi.hoisted(() => ({
  state: null as FeedState | null,
  retry: vi.fn(),
  loadEarlier: vi.fn(),
}));
vi.mock("#hooks/useRecorderFeed", () => ({ useRecorderFeed: () => feed }));

const { id: TIDES } = THREADS.tides;
const OPEN = "e85f9766-dea2-413b-b0ad-0c88b21800f9";
const ready: FeedState = {
  status: "ready",
  error: null,
  recording: threadRecording(),
  earlier: null,
  loadingEarlier: false,
  earlierError: null,
};
const words = (turns: readonly ThreadTurn[]) =>
  turns
    .find(({ id }) => id === OPEN)
    ?.items.flatMap((item) => (item.kind === "say" ? [item.text] : [])) ?? [];

describe("useThreadTurns", () => {
  beforeEach(() => {
    feed.state = ready;
    useAgentSessionStore.setState({ transcripts: new Map() });
  });

  it("shows a block's words once in every render, from the first letter to the recording", () => {
    const seen: string[][] = [];
    const { result, rerender } = renderHook(() => {
      const value = useThreadTurns(TIDES);
      seen.push(words(value.turns));
      return value;
    });
    const before = words(result.current.turns);
    const say = (text: string) =>
      act(() =>
        useAgentSessionStore.getState().applyEvent({
          type: "agent_turn_delta",
          seq: 600_000,
          payload: { workerId: TIDES, turnId: OPEN, blockIndex: 9, kind: "text", text },
        }),
      );
    say("High water ");
    say("at 07:12.");
    const from = seen.length - 1;
    const payload = {
      workerId: TIDES,
      turnId: OPEN,
      blockIndex: 9,
      kind: "text",
      content: { type: "text", text: "High water at 07:12." },
    };
    act(() =>
      useAgentSessionStore.getState().applyEvent({ type: "agent_block", seq: 600_001, payload }),
    );
    const block: DomainEvent = { seq: 600_001, ts: NOW, type: "agent_block", payload };
    feed.state = { ...ready, recording: threadRecording([block]) };
    rerender();
    for (const shown of seen.slice(from))
      expect(shown).toEqual([...before, "High water at 07:12."]);
  });

  it("shows another thread's turns in the first render that asks for them", () => {
    const { result, rerender } = renderHook(({ id }) => useThreadTurns(id), {
      initialProps: { id: TIDES as string },
    });
    rerender({ id: THREADS.harmonics.id });
    expect(result.current.turns.every(({ turn }) => turn.worker === THREADS.harmonics.id)).toBe(
      true,
    );
  });

  it("offers earlier turns only while this thread's beginning is not loaded", () => {
    const earlier = { seq: 1, at: 0 };
    feed.state = { ...ready, earlier };
    const { result, rerender } = renderHook(() => useThreadTurns(TIDES));
    expect(result.current.earlier).toBe(false);
    const page = threadEvents.filter(({ type }) => type !== "worker_spawned");
    feed.state = { ...ready, earlier, recording: foldLog(page, NOW) };
    rerender();
    expect(result.current.earlier).toBe(true);
    result.current.loadEarlier();
    expect(feed.loadEarlier).toHaveBeenCalledOnce();
  });

  it("keeps a failed page of earlier turns apart from a log that could not be read", () => {
    const earlier = { seq: 1, at: 0 };
    const page = threadEvents.filter(({ type }) => type !== "worker_spawned");
    const recording = foldLog(page, NOW);
    feed.state = { ...ready, recording, earlier, loadingEarlier: true };
    const { result, rerender } = renderHook(() => useThreadTurns(TIDES));
    expect(result.current).toMatchObject({ loading: false, loadingEarlier: true, error: null });
    feed.state = { ...ready, recording, earlier, earlierError: "disk" };
    rerender();
    expect(result.current).toMatchObject({ earlier: true, error: null, earlierError: "disk" });
  });

  it("says that a thread may not be whole only when what was not read can be its own", () => {
    const recording = threadRecording();
    const spawn = recording.lanes.get(TIDES)?.spawn;
    if (spawn == null) throw new Error("The fixture has no beginning of the thread");
    const tornTo = (toSeq: number): FeedState => ({
      ...ready,
      recording: { ...recording, tears: [{ from: 0, to: 1, fromSeq: 0, toSeq }] },
    });
    feed.state = tornTo(spawn - 1);
    const { result, rerender } = renderHook(() => useThreadTurns(TIDES));
    expect(result.current.torn).toBe(false);
    feed.state = tornTo(spawn + 1);
    rerender();
    expect(result.current.torn).toBe(true);
    result.current.retry();
    expect(feed.retry).toHaveBeenCalledOnce();
  });

  it("tells a log that is being read from one that could not be read", () => {
    feed.state = { ...ready, status: "loading", recording: null };
    const { result, rerender } = renderHook(() => useThreadTurns(TIDES));
    expect(result.current).toMatchObject({ turns: [], loading: true, error: null });
    feed.state = { ...ready, status: "failed", recording: null, error: "disk" };
    rerender();
    expect(result.current).toMatchObject({ turns: [], loading: false, error: "disk" });
  });
});
