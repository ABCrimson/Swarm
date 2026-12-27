import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useThreads } from "#hooks/useThreads";
import type { AgentPermissionRequestPayload, AgentSessionStartedPayload } from "#lib/agent-events";
import type { DomainEvent } from "#lib/event-bus";
import type { FeedState } from "#lib/recorder/feed";
import { LogFold, SILENT_AFTER_MS } from "#lib/recorder/recording";
import { NO_FACTS, railOrder, type ThreadFacts } from "#lib/thread/threads";
import { useAgentSessionStore } from "#store/agent-sessions";
import { type AnswerState, useAnswers } from "#store/answers";
import { type ThreadQueue, useCompose } from "#store/compose";
import { useThreadFacts } from "#store/thread-facts";
import { useWorkerStore } from "#store/workers";
import { NOW, THREADS, threadEvents } from "#test/threads-fixture";

const feed = vi.hoisted(() => ({ state: null as FeedState | null, retry: vi.fn() }));
vi.mock("#hooks/useRecorderFeed", () => ({ useRecorderFeed: () => feed }));

const { id: BACKFILL } = THREADS.backfill;
const { id: TIDES } = THREADS.tides;
const QUESTION = 494_568;
/** When Claude Code denies it by itself. */
const DEADLINE = 1_798_117_509_647;

/** One fold that only grows, as the feed keeps it. */
let fold: LogFold;

/** What the feed says once `events` are in. */
function heard(events: readonly DomainEvent[]): FeedState {
  fold.append(events);
  return {
    status: "ready",
    error: null,
    recording: fold.snapshot(NOW),
    earlier: null,
    loadingEarlier: false,
    earlierError: null,
  };
}

/** Minute by minute, so that each timer the hook sets anew can fire. */
function minutes(count: number): void {
  for (let i = 0; i < count; i++) act(() => vi.advanceTimersByTime(60_000));
}

const show = () => renderHook(() => useThreads());
const kindOf = (threads: ReturnType<typeof useThreads>, id: string) =>
  threads.rows.get(id)?.status.kind;

describe("useThreads", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    fold = new LogFold();
    feed.state = heard(threadEvents);
    useAnswers.setState({ answers: new Map() });
    useAgentSessionStore.setState({
      sessions: new Map(),
      transcripts: new Map(),
      ended: new Map(),
      slots: null,
    });
    useThreadFacts.setState({ facts: new Map() });
    useCompose.setState({ queues: new Map() });
    useWorkerStore.setState({
      listed: true,
      workers: new Map(
        Object.values(THREADS)
          .filter(({ alive }) => alive)
          .map(({ id }) => [id, { id, state: "running", startedAt: "2026-12-24T12:00:00Z" }]),
      ),
    });
  });

  it("has a row for each thread and the rail's order", () => {
    const { result } = show();
    expect(result.current.status).toBe("ready");
    expect(result.current.rows.size).toBe(25);
    expect(result.current.order.get("needs_you")?.[0]).toBe(BACKFILL);
  });

  it("stops asking the moment an answer is sent, and asks again when it was not", () => {
    const { result } = show();
    const say = (answer: AnswerState) =>
      act(() => useAnswers.setState({ answers: new Map([[QUESTION, answer]]) }));
    expect(kindOf(result.current, BACKFILL)).toBe("needs_you");
    say({ state: "sending", decision: "deny" });
    expect(kindOf(result.current, BACKFILL)).toBe("working");
    say({ state: "failed", message: "No Such Session" });
    expect(kindOf(result.current, BACKFILL)).toBe("needs_you");
  });

  it("stops asking when the deadline passes and nothing else happens", () => {
    const { result } = show();
    act(() => vi.advanceTimersByTime(DEADLINE - NOW - 1));
    expect(kindOf(result.current, BACKFILL)).toBe("needs_you");
    act(() => vi.advanceTimersByTime(1));
    expect(kindOf(result.current, BACKFILL)).not.toBe("needs_you");
  });

  it("asks past the deadline while the agent chat still offers the question: the machine slept", () => {
    const { setSession, applyEvent, setPermissionState } = useAgentSessionStore.getState();
    const events = threadEvents.filter(({ payload }) => {
      const { workerId } = payload as { readonly workerId?: unknown };
      return workerId === BACKFILL;
    });
    const started = events.findLast(({ type }) => type === "agent_session_started");
    const asked = events.find(({ seq }) => seq === QUESTION);
    if (started === undefined || asked === undefined) throw new Error("The fixture asks nothing");
    act(() => {
      setSession(BACKFILL, started.payload as AgentSessionStartedPayload);
      applyEvent({
        type: "agent_permission_request",
        seq: QUESTION,
        payload: asked.payload as AgentPermissionRequestPayload,
      });
    });
    const { result } = show();
    act(() => vi.advanceTimersByTime(DEADLINE - NOW + 1));
    expect(kindOf(result.current, BACKFILL)).toBe("needs_you");
    const { requestId } = asked.payload as AgentPermissionRequestPayload;
    act(() => {
      setPermissionState(BACKFILL, requestId, "answering");
    });
    expect(kindOf(result.current, BACKFILL)).toBe("working");
  });

  it("does not call a thread silent while its text streams", () => {
    const { result } = show();
    minutes(14);
    act(() =>
      useAgentSessionStore.getState().applyEvent({
        type: "agent_turn_delta",
        seq: 600_000,
        payload: {
          workerId: TIDES,
          turnId: "e85f9766-dea2-413b-b0ad-0c88b21800f9",
          blockIndex: 0,
          kind: "text",
          text: "Still ",
        },
      }),
    );
    minutes(5);
    expect(kindOf(result.current, TIDES)).toBe("working");
    minutes(SILENT_AFTER_MS / 60_000);
    expect(kindOf(result.current, TIDES)).toBe("silent");
  });

  it("puts what a person put away into its section, and wakes a thread when its time has come", () => {
    const { result } = show();
    const row = result.current.rows.get(THREADS.hebrew.id);
    const until = { ...NO_FACTS, snoozedUntil: NOW + 5000 };
    act(() =>
      useThreadFacts.setState({
        facts: new Map<string, ThreadFacts>([
          [THREADS.hebrew.id, { ...NO_FACTS, settledAt: NOW }],
          [THREADS.fresh.id, until],
        ]),
      }),
    );
    expect(row?.facts).toEqual(NO_FACTS);
    expect(result.current.order.get("settled")).toEqual([THREADS.hebrew.id]);
    expect(result.current.now).toBe(NOW);
    act(() => vi.advanceTimersByTime(5000));
    expect(result.current.now).toBeGreaterThanOrEqual(NOW + 5000);
  });

  it("goes back with a clock that was put right, so that who is put to sleep sleeps", () => {
    const DAY = 86_400_000;
    vi.setSystemTime(NOW + 3 * DAY);
    const { result } = show();
    expect(result.current.now).toBe(NOW + 3 * DAY);
    vi.setSystemTime(NOW);
    const asleep = { ...NO_FACTS, snoozedUntil: NOW + DAY };
    act(() => useThreadFacts.setState({ facts: new Map([[THREADS.hebrew.id, asleep]]) }));
    act(() => vi.advanceTimersByTime(1));
    expect(result.current.now).toBeLessThan(NOW + 1000);
  });

  it("goes by this computer's clock, also where the log is ahead of it", () => {
    vi.setSystemTime(NOW - 60_000);
    const { result } = show();
    expect(result.current.now).toBe(NOW - 60_000);
    // What the log says is judged by the later of the two.
    expect(kindOf(result.current, BACKFILL)).toBe("needs_you");
  });

  it("says how many turns may run, as the server counted them last", () => {
    const { result } = show();
    expect(result.current.slots).toBeNull();
    const slots = { limit: 4, running: 2, queued: 1 };
    act(() => useAgentSessionStore.setState({ slots }));
    expect(result.current.slots).toBe(slots);
  });

  it("counts the messages that go out by themselves, and no others", () => {
    const { result } = show();
    const message = { id: "m", text: "Next", at: NOW - 9, sending: false, now: false };
    const queue = { messages: [message], held: null, why: null, sender: "here" as const };
    const say = (held: ThreadQueue["held"]) =>
      act(() =>
        useCompose.setState({ queues: new Map([[THREADS.hebrew.id, { ...queue, held }]]) }),
      );
    say(null);
    expect(result.current.rows.get(THREADS.hebrew.id)?.status).toEqual({
      kind: "queued",
      count: 1,
      since: NOW - 9,
    });
    say("restored");
    expect(kindOf(result.current, THREADS.hebrew.id)).toBe("finished");
  });

  it("counts no message behind an agent that has ended: it goes out no more", () => {
    const { result } = show();
    const { id } = THREADS.hebrew;
    const message = { id: "m", text: "Next", at: NOW - 9, sending: false, now: false };
    act(() =>
      useCompose.setState({
        queues: new Map([
          [id, { messages: [message], held: null, why: null, sender: "here" as const }],
        ]),
      }),
    );
    expect(kindOf(result.current, id)).toBe("queued");
    act(() =>
      useAgentSessionStore.setState({ ended: new Map([[id, { seq: 900_000, provider: null }]]) }),
    );
    expect(kindOf(result.current, id)).toBe("finished");
  });

  it("counts a message that goes out now once, with those behind it", () => {
    const { result } = show();
    const { id } = THREADS.hebrew;
    const message = { id: "m1", text: "Next", at: NOW - 9, sending: true, now: false };
    const behind = { ...message, id: "m2", at: NOW + 5, sending: false };
    act(() => {
      useAgentSessionStore.getState().addUserTurn(id, "m1", "Next");
      useCompose.setState({
        queues: new Map([
          [id, { messages: [message, behind], held: null, why: null, sender: "here" as const }],
        ]),
      });
    });
    expect(result.current.rows.get(id)?.status).toEqual({
      kind: "queued",
      count: 2,
      since: NOW,
    });
  });

  it("puts the newest first once the log is read, wherever the rows stood before", () => {
    const { state } = feed;
    if (state === null) throw new Error("No state");
    feed.state = { ...state, status: "loading", recording: null };
    const { result, rerender } = show();
    expect(result.current.order.get("quiet")).toHaveLength(15);
    feed.state = state;
    rerender();
    expect(result.current.order).toEqual(railOrder(result.current.rows, []));
  });

  it("moves only the row whose state changed, and the parent that had it from that row", () => {
    const { result } = show();
    const first = result.current.order;
    const working = first.get("working");
    act(() =>
      useAnswers.setState({
        answers: new Map([[QUESTION, { state: "sent", decision: "allow", at: NOW }]]),
      }),
    );
    expect(result.current.order.get("working")).toEqual([
      BACKFILL,
      THREADS.columnar.id,
      ...(working ?? []),
    ]);
    // Back again it stands first, not where it once stood, and the parent behind whoever asks.
    act(() => useAnswers.setState({ answers: new Map() }));
    expect(result.current.order).toEqual(first);
  });

  it("keeps the rows where they are while one of them is heard of", () => {
    const { result, rerender } = show();
    const before = result.current;
    const block = {
      seq: 600_000,
      ts: NOW,
      type: "agent_block",
      payload: {
        workerId: result.current.order.get("working")?.at(-1),
        turnId: "none",
        blockIndex: 0,
        kind: "text",
        content: { type: "text", text: "Hello" },
      },
    };
    feed.state = heard([block]);
    rerender();
    expect(result.current.order).toEqual(before.order);
    expect(result.current.rows.get(BACKFILL)).toBe(before.rows.get(BACKFILL));
  });
});
