// What the tile claims of a thread whose beginning is read page by page: it judges by the
// swarm-wide log whether a turn is whole, and shows the thread's own.

import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ThreadTile } from "#components/thread/ThreadTile";
import type { DomainEvent } from "#lib/event-bus";
import type { FeedState } from "#lib/recorder/feed";
import { foldLog } from "#lib/recorder/recording";
import { threadsOf } from "#lib/thread/threads";
import { useAgentSessionStore } from "#store/agent-sessions";
import { installIntersectionObserver } from "#test/intersection-observer";

const feed = vi.hoisted(() => ({
  state: null as FeedState | null,
  loadEarlier: vi.fn(),
  retry: vi.fn(),
}));
vi.mock("#hooks/useRecorderFeed", () => ({ useRecorderFeed: () => feed }));
const invoke = vi.hoisted(() => vi.fn());
vi.mock(import("#lib/tauri"), async (original) => ({ ...(await original()), invoke }));

const ME = "963cca9c-9f1a-42e5-9b7e-6742c0c103ed";
const T0 = 1_798_100_000_000;

/** Three turns that each wrote files, and nothing of what was before them. */
function threeTurns(): DomainEvent[] {
  const log: DomainEvent[] = [];
  const say = (type: string, payload: object, causeSeq?: number): number => {
    const seq = 101 + log.length;
    const cause = causeSeq === undefined ? {} : { causeSeq };
    log.push({ seq, ts: T0 + seq * 1000, type, ...cause, payload: { workerId: ME, ...payload } });
    return seq;
  };
  for (const [turnId, files] of [
    ["A", ["a1.ts"]],
    ["B", ["b1.ts"]],
    ["C", ["c1.ts", "c2.ts", "c3.ts"]],
  ] as const) {
    const requestId = `r-${turnId}`;
    const cause = say("agent_turn_requested", { requestId, prompt: `Ask ${turnId}` });
    say("agent_turn_dispatched", { turnId, requestId }, cause);
    for (const file of files) {
      const path = `/w/${file}`;
      const call = { turnId, toolUseId: `u-${file}` };
      say("agent_tool_call", { ...call, name: "Write", input: { file_path: path, content: "x" } });
      say("agent_tool_result", { ...call, isError: false, content: "ok" });
      say("file_written", { path }, cause);
    }
    const content = { type: "text", text: `Done ${turnId}` };
    say("agent_block", { turnId, blockIndex: 0, kind: "text", content });
    const end = { status: "interrupted", cancelled: true, durationMs: 10 };
    say("agent_turn_settled", { turnId, requestId, ...end }, cause);
  }
  return log;
}

beforeEach(() => {
  vi.useFakeTimers({ now: T0 + 1e6 });
  installIntersectionObserver({ intersecting: true });
  useAgentSessionStore.setState({ transcripts: new Map() });
});
afterEach(() => vi.useRealTimers());

it("says that a count is a least one until the whole turn is here", async () => {
  const log = threeTurns();
  const at = (toolUseId: string): number =>
    log.find(({ payload }) => Reflect.get(Object(payload), "toolUseId") === toolUseId)?.seq ?? 0;
  // The swarm-wide log begins inside the last turn, after its first file, and the thread's own
  // first page after its second one.
  const recording = { ...foldLog(log.filter(({ seq }) => seq >= at("u-c2.ts"))), earlier: true };
  const { promise: rest, resolve: go } = Promise.withResolvers<void>();
  invoke.mockImplementation(async (_: string, { beforeSeq }: { beforeSeq?: number }) => {
    if (beforeSeq !== undefined) await rest;
    const first = beforeSeq === undefined ? at("u-c3.ts") : 0;
    const events = log.filter(({ seq }) => seq >= first && seq < (beforeSeq ?? Infinity));
    return { events, nextBefore: first === 0 ? null : first, asOfSeq: log.at(-1)?.seq };
  });
  feed.state = {
    status: "ready",
    error: null,
    recording,
    earlier: { seq: 1, at: 1 },
    loadingEarlier: false,
    earlierError: null,
  };
  const row = threadsOf({
    recording,
    workers: new Map([[ME, { id: ME, state: "running", startedAt: "2026-12-24T12:00:00Z" }]]),
    listed: true,
    sessions: new Map(),
    sessionsListed: false,
    facts: new Map(),
    queued: new Map(),
    running: new Map(),
    streamedAt: new Map(),
    answered: new Map(),
    openInChats: new Set(),
    now: T0 + 1e6,
  }).get(ME);
  if (row === undefined) throw new Error("the log has the thread");
  render(<ThreadTile thread={row} onBack={() => {}} onWorkers={() => {}} />);
  const turns = () => screen.getAllByRole("article");
  const count = () =>
    turns()
      .at(-1)
      ?.textContent?.match(/(At Least )?\d+ Changed Files?/)?.[0];
  expect(count()).toBe("At Least 2 Changed Files");

  await act(() => vi.advanceTimersByTimeAsync(500));
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(count()).toBe("At Least 2 Changed Files");

  go();
  await act(() => vi.advanceTimersByTimeAsync(500));
  expect(turns().map((turn) => turn.getAttribute("data-turn"))).toEqual(["A", "B", "C"]);
  expect(count()).toBe("3 Changed Files");
});
