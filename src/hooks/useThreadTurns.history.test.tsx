import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useThreadTurns } from "#hooks/useThreadTurns";
import type { DomainEvent } from "#lib/event-bus";
import type { FeedState } from "#lib/recorder/feed";
import { fields } from "#lib/recorder/payload";
import { foldLog, type Recording } from "#lib/recorder/recording";
import type { WorkerEventsPage } from "#lib/thread/history";
import { turnsOf } from "#lib/thread/turns";
import { useAgentSessionStore } from "#store/agent-sessions";
import { NOW, THREADS, threadEvents } from "#test/threads-fixture";

const feed = vi.hoisted(() => ({
  state: null as FeedState | null,
  retry: vi.fn(),
  loadEarlier: vi.fn(),
}));
vi.mock("#hooks/useRecorderFeed", () => ({ useRecorderFeed: () => feed }));
const invoke = vi.hoisted(() => vi.fn());
vi.mock(import("#lib/tauri"), async (original) => ({ ...(await original()), invoke }));

/** The first of the thread's two turns, and the one that runs, behind which a message waits. */
const FIRST = "b70535d1-261c-4102-a650-65187aee2581";
const OPEN = "e85f9766-dea2-413b-b0ad-0c88b21800f9";
const workerOf = ({ payload }: DomainEvent): unknown => Reflect.get(Object(payload), "workerId");
/** The thread and the log of one case. What was read of a thread stays when its tile goes. */
let ME = "";
let log: readonly DomainEvent[] = [];
let mine: readonly DomainEvent[] = [];
const page = (events: readonly DomainEvent[], nextBefore: number | null): WorkerEventsPage => ({
  events,
  nextBefore,
  asOfSeq: log.at(-1)?.seq ?? 0,
});
/** The swarm-wide log from `seq` on, with more before it. */
const from = (seq: number, earlier = true): FeedState => {
  const recording: Recording = {
    ...foldLog(
      log.filter((event) => event.seq >= seq),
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
/** The seq of the thread's `n`th event from the end. */
const last = (n: number): number => mine.at(-n)?.seq ?? 0;
/** A server with `size` events of a thread to a page. */
const pagesOf =
  (size: number) =>
  async (_: string, args: { workerId: string; beforeSeq?: number; afterSeq?: number }) => {
    const { workerId, beforeSeq = Number.POSITIVE_INFINITY, afterSeq = -1 } = args;
    const all = log.filter(
      (event) => event.seq < beforeSeq && event.seq > afterSeq && workerOf(event) === workerId,
    );
    const events = all.slice(-size);
    return page(events, all.length > size ? (events[0]?.seq ?? null) : null);
  };
/** What the page shows of `events`: the turns, and the message that waits for the last one. */
const idsIn = (events: readonly DomainEvent[]) =>
  turnsOf(foldLog(events, NOW), ME, null).map(({ id }) => id);
/** How many of the thread's last events go back into its first turn, and no further than its end. */
const twoTurns = (): number =>
  mine.length - mine.findLastIndex(({ payload }) => fields(payload).turnId === FIRST);

describe("useThreadTurns, a thread that began before the loaded log", () => {
  beforeEach(() => {
    ME = crypto.randomUUID();
    log = threadEvents.map((event) =>
      workerOf(event) === THREADS.tides.id
        ? { ...event, payload: { ...Object(event.payload), workerId: ME } }
        : event,
    );
    mine = log.filter((event) => workerOf(event) === ME);
    invoke.mockReset();
    feed.loadEarlier.mockReset();
    feed.retry.mockReset();
    feed.state = from(last(3));
    useAgentSessionStore.setState({ transcripts: new Map() });
  });

  it("reads the thread itself to its first event and leaves the swarm's log alone", async () => {
    const border = mine.at(-4)?.seq ?? null;
    invoke.mockImplementation(async (_: string, args: { beforeSeq?: number }) =>
      args.beforeSeq === undefined ? page(mine.slice(-4), border) : page(mine.slice(0, -4), null),
    );
    const { result, rerender } = renderHook(() => useThreadTurns(ME));
    expect(result.current.loadingEarlier).toBe(true);
    await waitFor(() => expect(result.current.loadingEarlier).toBe(false));
    expect(result.current.earlier).toBe(true);
    // Somebody else loads more of the shared log.
    feed.state = { ...from(last(3)), loadingEarlier: true };
    rerender();
    expect(result.current.loadingEarlier).toBe(false);

    act(() => result.current.loadEarlier());
    await waitFor(() => expect(result.current.earlier).toBe(false));
    expect(feed.loadEarlier).not.toHaveBeenCalled();
    expect(result.current.recording?.lanes.get(ME)?.spawn).toBe(mine[0]?.seq);
    expect(result.current.turns.map(({ id }) => id)).toEqual(idsIn(mine));
  });

  it("takes no turn off the screen, however little a page of the thread holds", async () => {
    invoke.mockImplementation(pagesOf(10));
    const back = twoTurns();
    feed.state = from(last(back));
    const known = idsIn(mine.slice(-back));
    expect(known.length).toBeGreaterThan(idsIn(mine.slice(-10)).length);
    const seen: { ids: string[]; waits: boolean; isShared: boolean; from: number }[] = [];
    const { result, rerender } = renderHook(() => {
      const { turns, loadingEarlier, recording } = useThreadTurns(ME);
      const [first] = recording?.log ?? [];
      seen.push({
        ids: turns.map(({ id }) => id),
        waits: loadingEarlier,
        isShared: recording === feed.state?.recording,
        from: first?.seq ?? 0,
      });
      return { turns, loadingEarlier, recording };
    });
    await waitFor(() => expect(result.current.loadingEarlier).toBe(false));
    expect(result.current.recording).not.toBe(feed.state?.recording);
    for (const { ids, waits, isShared, from: first } of seen) {
      expect(ids).toEqual(expect.arrayContaining(known));
      expect(first).toBeLessThanOrEqual(last(back));
      expect(waits).toBe(isShared);
    }

    // Whoever loads more of the shared log takes nothing away either.
    feed.state = from(last(back + 13));
    rerender();
    expect(result.current.recording).toBe(feed.state?.recording);
    await waitFor(() => expect(result.current.loadingEarlier).toBe(false));
    expect(result.current.recording).not.toBe(feed.state?.recording);
    expect(result.current.turns.map(({ id }) => id)).toEqual(
      expect.arrayContaining(idsIn(mine.slice(-back - 13))),
    );
    expect(feed.loadEarlier).not.toHaveBeenCalled();
  });

  it("has what was loaded when the thread is opened again", async () => {
    // One page ends inside the turn that runs, and two reach into the first one.
    const size = Math.ceil(twoTurns() / 2);
    invoke.mockImplementation(pagesOf(size));
    const { result, rerender } = renderHook(({ id }) => useThreadTurns(id), {
      initialProps: { id: ME },
    });
    await waitFor(() => expect(result.current.loadingEarlier).toBe(false));
    act(() => result.current.loadEarlier());
    await waitFor(() => expect(result.current.loadingEarlier).toBe(false));
    const ids = result.current.turns.map(({ id }) => id);
    expect(ids).toEqual(idsIn(mine.slice(-2 * size)));
    expect(ids.length).toBeGreaterThan(idsIn(mine.slice(-size)).length);

    // The beginning of this one is loaded, so there is nothing to read.
    const other = THREADS.harmonics.id;
    const spawned = { seq: last(1) + 1_000_000, ts: NOW, type: "worker_spawned" };
    log = [...log, { ...spawned, payload: { workerId: other, name: "Harmonics" } }];
    feed.state = from(last(3));
    invoke.mockClear();
    rerender({ id: other });
    expect(result.current.recording).toBe(feed.state?.recording);
    expect(result.current.turns.every(({ turn }) => turn.worker === other)).toBe(true);
    expect(invoke).not.toHaveBeenCalled();

    rerender({ id: ME });
    expect(result.current.turns.map(({ id }) => id)).toEqual(ids);
    await waitFor(() => expect(invoke).toHaveBeenCalled());
    for (const [, args] of invoke.mock.calls)
      expect(args).toMatchObject({ workerId: ME, afterSeq: expect.any(Number) });
  });

  it.each(["waits", "fails"])(
    "shows at once what the shared log has when the thread is opened again, also while the read %s",
    async (how) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const whole = log;
      const [end] = mine.slice(-twoTurns());
      const start = mine.findIndex(({ seq }) => seq === end?.seq);
      // The first turn runs when the thread is left.
      log = whole.filter(({ seq }) => seq < (end?.seq ?? 0));
      const early = log.filter((event) => workerOf(event) === ME);
      const share = (): FeedState => from(early.at(-3)?.seq ?? 0);
      feed.state = share();
      invoke.mockImplementation(pagesOf(start - 4));
      const { result, rerender } = renderHook(({ id }) => useThreadTurns(id), {
        initialProps: { id: ME },
      });
      await waitFor(() => expect(result.current.loadingEarlier).toBe(false));
      expect(result.current.recording).not.toBe(feed.state?.recording);
      expect(result.current.turns.map(({ id, turn }) => [id, turn.endSeq])).toEqual([
        [FIRST, null],
      ]);

      rerender({ id: THREADS.harmonics.id });
      log = whole;
      feed.state = share();
      const { promise: never } = Promise.withResolvers<never>();
      invoke.mockImplementation(() =>
        how === "waits" ? never : Promise.reject("Event Log: disk I/O error"),
      );
      rerender({ id: ME });
      const isWhole = () => {
        expect(result.current.turns.map(({ id }) => id)).toEqual(idsIn(mine));
        expect(result.current.turns[0]?.turn.endSeq).toBe(end?.seq);
        const [first] = result.current.recording?.log ?? [];
        expect(first?.seq).toBe(mine[4]?.seq);
      };
      isWhole();
      await waitFor(() => expect(invoke).toHaveBeenCalled());
      await act(() => new Promise((resolve) => setTimeout(resolve, 400)));
      isWhole();
      expect(result.current.torn).toBe(false);
    },
  );

  it("keeps every turn when the shared log is read again and comes back shorter", async () => {
    feed.state = from(last(twoTurns()));
    invoke.mockRejectedValue("Event Log: disk I/O error");
    const { result, rerender } = renderHook(() => useThreadTurns(ME));
    await waitFor(() => expect(result.current.earlierError).not.toBeNull());
    const ids = result.current.turns.map(({ id }) => id);
    expect(ids).toEqual(idsIn(mine));
    feed.state = { ...from(0), status: "loading", recording: null, earlier: null };
    rerender();
    expect(result.current.turns.map(({ id }) => id)).toEqual(ids);
    feed.state = from(last(3));
    rerender();
    expect(result.current.turns.map(({ id }) => id)).toEqual(ids);
    expect(result.current.earlier).toBe(true);
  });

  it("keeps the pages of the last eight threads and no more", async () => {
    invoke.mockImplementation(pagesOf(6));
    const open = async (id: string) => {
      const { result, unmount } = renderHook(() => useThreadTurns(id));
      const atOnce = result.current.recording !== feed.state?.recording;
      await waitFor(() => expect(result.current.loadingEarlier).toBe(false));
      unmount();
      return atOnce;
    };
    const others = Array.from({ length: 8 }, () => crypto.randomUUID());
    await open(ME);
    for (const id of others.slice(1)) await open(id);
    expect(await open(ME)).toBe(true);
    // Those that the shared log holds from their beginning have no pages, and push nobody out.
    const shared = feed.state;
    feed.state = from(0, false);
    for (const id of others) renderHook(() => useThreadTurns(`${id}-whole`)).unmount();
    feed.state = shared;
    // The one that was open longest ago goes, not the one that was read first.
    await open(crypto.randomUUID());
    expect(await open(ME)).toBe(true);
    for (const id of others) await open(id);
    expect(await open(ME)).toBe(false);
  });

  it("asks the shared log too when the thread could not be read, and lets go of why", async () => {
    invoke.mockRejectedValue("Too Many Reads Are Running. Try Again.");
    const { result, rerender } = renderHook(() => useThreadTurns(ME));
    await waitFor(() =>
      expect(result.current.earlierError).toBe("Too Many Reads Are Running. Try Again."),
    );
    expect(result.current).toMatchObject({ earlier: true, loadingEarlier: false, error: null });
    expect(result.current.recording).toBe(feed.state?.recording);

    act(() => result.current.loadEarlier());
    expect(feed.loadEarlier).toHaveBeenCalledOnce();
    expect(invoke).toHaveBeenCalledTimes(2);
    feed.state = from(last(20));
    rerender();
    await waitFor(() => expect(result.current.loadingEarlier).toBe(false));
    expect(result.current.earlierError).toBeNull();
    expect(result.current.recording).toBe(feed.state?.recording);

    invoke.mockImplementation(pagesOf(6));
    act(() => result.current.loadEarlier());
    await waitFor(() => expect(result.current.loadingEarlier).toBe(false));
    expect(result.current.recording).not.toBe(feed.state?.recording);
  });

  it("stays with the shared log when the way down breaks off, and goes on when asked", async () => {
    const answer = pagesOf(20);
    invoke.mockImplementationOnce(answer).mockRejectedValueOnce("Event Log: disk I/O error");
    invoke.mockImplementation(answer);
    feed.state = from(last(twoTurns()));
    const { result } = renderHook(() => useThreadTurns(ME));
    await waitFor(() => expect(result.current.earlierError).toBe("Event Log: disk I/O error"));
    expect(result.current.loadingEarlier).toBe(false);
    expect(result.current.recording).toBe(feed.state?.recording);

    act(() => result.current.loadEarlier());
    await waitFor(() => expect(result.current.recording).not.toBe(feed.state?.recording));
    expect(result.current).toMatchObject({ earlierError: null, loadingEarlier: false });
    expect(result.current.turns.map(({ id }) => id)).toEqual(idsIn(mine.slice(-60)));
  });

  it("reads both logs again when asked to", async () => {
    invoke.mockRejectedValueOnce("Event Log: disk I/O error").mockImplementation(pagesOf(6));
    const { result } = renderHook(() => useThreadTurns(ME));
    await waitFor(() => expect(result.current.earlierError).not.toBeNull());
    act(() => result.current.retry());
    expect(feed.retry).toHaveBeenCalledOnce();
    await waitFor(() => expect(result.current.recording).not.toBe(feed.state?.recording));
    expect(result.current.earlierError).toBeNull();
  });

  it("lets its own log say how a turn ended, also when the shared one cannot be read", async () => {
    invoke.mockImplementation(pagesOf(50));
    const shared = from(last(3));
    feed.state = { ...shared, status: "failed", error: "disk" };
    const { result } = renderHook(() => useThreadTurns(ME));
    const settled = { workerId: ME, turnId: OPEN, status: "ok" };
    act(() =>
      useAgentSessionStore.getState().applyEvent({
        type: "agent_turn_settled",
        seq: last(1) + 1_000_000,
        payload: { ...settled, usage: null, costUsd: null, numTurns: 1, durationMs: 1 },
      } as Parameters<ReturnType<typeof useAgentSessionStore.getState>["applyEvent"]>[0]),
    );
    const end = () => result.current.turns.find(({ id }) => id === OPEN)?.turn.endSeq;
    expect(end()).not.toBeNull();
    await waitFor(() => expect(result.current.recording).not.toBe(shared.recording));
    expect(end()).toBeNull();
  });

  it("keeps to the shared log with a server that cannot read one thread", async () => {
    invoke.mockResolvedValue(null);
    const { result } = renderHook(() => useThreadTurns(ME));
    await waitFor(() => expect(result.current.loadingEarlier).toBe(false));
    expect(result.current.recording).toBe(feed.state?.recording);
    act(() => result.current.loadEarlier());
    expect(feed.loadEarlier).toHaveBeenCalledOnce();
  });

  it("asks for nothing when the shared log holds the thread from its beginning", () => {
    feed.state = from(0, false);
    const { result } = renderHook(() => useThreadTurns(ME));
    expect(invoke).not.toHaveBeenCalled();
    expect(result.current.earlier).toBe(false);
  });
});
