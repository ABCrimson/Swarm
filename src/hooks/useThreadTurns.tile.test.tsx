// What the tile claims of a thread whose beginning is read page by page: that a turn is whole, what
// the thread cost, where it worked and what ended a turn, all by the recording that is shown.

import { act, render, renderHook, screen, within } from "@testing-library/react";
import { getDefaultStore } from "jotai";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadPanel } from "#components/panel/PanelPart";
import { ThreadTile } from "#components/thread/ThreadTile";
import { useThreadTurns } from "#hooks/useThreadTurns";
import type { DomainEvent } from "#lib/event-bus";
import type { FeedState } from "#lib/recorder/feed";
import { foldLog } from "#lib/recorder/recording";
import { threadsOf } from "#lib/thread/threads";
import { useAgentSessionStore } from "#store/agent-sessions";
import { selectedEventAtom } from "#store/selection";
import { installIntersectionObserver } from "#test/intersection-observer";

const feed = vi.hoisted(() => ({
  state: null as FeedState | null,
  loadEarlier: vi.fn(),
  retry: vi.fn(),
}));
vi.mock("#hooks/useRecorderFeed", () => ({ useRecorderFeed: () => feed }));
const invoke = vi.hoisted(() => vi.fn());
vi.mock(import("#lib/tauri"), async (original) => ({ ...(await original()), invoke }));

const wire = vi.hoisted(() => new Set<(event: DomainEvent) => void>());
vi.mock(import("#lib/recorder/feed"), async (original) => {
  const feeds = await original();
  const subscribe = (listener: (event: DomainEvent) => void) => {
    wire.add(listener);
    return () => wire.delete(listener);
  };
  return { ...feeds, appLog: { ...feeds.appLog, subscribe } };
});

/** The thread of this case: what was read of one is kept while the window lives. */
let me = "";
const T0 = 1_798_100_000_000;

/** What `thread` recorded: its beginning, where it `began`, and three turns that each wrote files. */
function threeTurns(began = false): DomainEvent[] {
  const log: DomainEvent[] = [];
  const say = (type: string, payload: object, causeSeq?: number): number => {
    const seq = 101 + log.length;
    const cause = causeSeq === undefined ? {} : { causeSeq };
    log.push({ seq, ts: T0 + seq * 1000, type, ...cause, payload: { workerId: me, ...payload } });
    return seq;
  };
  if (began) {
    say("worker_spawned", { name: "Old Thread" });
    say("worktree_created", { worktreePath: "/w", branch: "old" });
    say("agent_session_started", { provider: "codex", sessionId: "s", cwd: "/w" });
  }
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
    const usage = { last: { totalTokens: 24_000 }, modelContextWindow: 200_000 };
    const end = { status: "interrupted", cancelled: true, durationMs: 10, costUsd: 0.1, usage };
    say("agent_turn_settled", { turnId, requestId, ...end }, cause);
  }
  return log;
}
const seqOf = (log: readonly DomainEvent[], toolUseId: string): number =>
  log.find(({ payload }) => Reflect.get(Object(payload), "toolUseId") === toolUseId)?.seq ?? 0;

/** Shows the thread, of which the shared log holds what came from the seq `from` on. */
function show(log: readonly DomainEvent[], from: number, open = false): ReturnType<typeof render> {
  const recording = { ...foldLog(log.filter(({ seq }) => seq >= from)), earlier: true };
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
    workers: new Map([[me, { id: me, state: "running", startedAt: "2026-12-24T12:00:00Z" }]]),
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
    now: T0 + 1e6,
  }).get(me);
  if (row === undefined) throw new Error("the log has the thread");
  return render(
    <ThreadTile
      panel={{ open, tab: "why" }}
      onPanel={() => {}}
      onGo={() => {}}
      thread={row}
      rows={new Map()}
      onBack={() => {}}
      onAct={() => {}}
      onGoOn={() => {}}
      onWorkers={() => {}}
    />,
  );
}
const turns = () => screen.getAllByRole("article");
const files = (turn: Element | undefined) =>
  turn?.textContent?.match(/(At Least )?\d+ Changed Files?/)?.[0];
const wait = () => act(() => vi.advanceTimersByTimeAsync(500));
/** A server that has all of `log` in one page. */
const whole = (log: readonly DomainEvent[]) => async () => ({
  events: log,
  nextBefore: null,
  asOfSeq: log.at(-1)?.seq,
});

beforeEach(() => {
  me = crypto.randomUUID();
  vi.useFakeTimers({ now: T0 + 1e6 });
  installIntersectionObserver({ intersecting: true });
  useAgentSessionStore.setState({ transcripts: new Map() });
});
afterEach(() => vi.useRealTimers());

it("says that a count is a least one until the whole turn is here", async () => {
  const log = threeTurns();
  // The swarm-wide log begins inside the last turn, after its first file, and the thread's own
  // first page after its second one.
  const { promise: rest, resolve: go } = Promise.withResolvers<void>();
  invoke.mockImplementation(async (_: string, { beforeSeq }: { beforeSeq?: number }) => {
    if (beforeSeq !== undefined) await rest;
    const first = beforeSeq === undefined ? seqOf(log, "u-c3.ts") : 0;
    const events = log.filter(({ seq }) => seq >= first && seq < (beforeSeq ?? Infinity));
    return { events, nextBefore: first === 0 ? null : first, asOfSeq: log.at(-1)?.seq };
  });
  show(log, seqOf(log, "u-c2.ts"));
  const count = () => files(turns().at(-1));
  expect(count()).toBe("At Least 2 Changed Files");

  await wait();
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(count()).toBe("At Least 2 Changed Files");

  go();
  await wait();
  expect(turns().map((turn) => turn.getAttribute("data-turn"))).toEqual(["A", "B", "C"]);
  expect(count()).toBe("3 Changed Files");
});

it("claims all that the thread's own recording proves, from its first turn on", async () => {
  const log = threeTurns(true);
  invoke.mockImplementation(whole(log));
  // Of the last turn only the last words are in the swarm-wide log.
  show(log.slice(0, -1), (log.at(-1)?.seq ?? 0) - 1);
  expect(screen.queryByText(/Tokens/)).toBeNull();
  await wait();
  expect(turns().map(files)).toEqual(["1 Changed File", "1 Changed File", "3 Changed Files"]);
  expect(screen.getByText("24k Of 200k Tokens, $0.30 So Far")).toBeVisible();
});

it("tells why of a step that only the thread's own recording has", async () => {
  await loadPanel();
  const log = threeTurns(true);
  invoke.mockImplementation(whole(log));
  show(log, (log.at(-1)?.seq ?? 0) - 1, true);
  await wait();
  const seq = seqOf(log, "u-a1.ts");
  act(() => getDefaultStore().set(selectedEventAtom, { thread: me, seq }));
  const led = within(screen.getByRole("tabpanel", { name: "Why" }));
  expect(led.getByRole("button", { current: true })).toHaveTextContent("a1.ts");
  expect(led.getByText("Ask A")).toBeVisible();
});

it("says by the thread's own recording which turn a kill ended", async () => {
  // The turn that ran has no end of its own, and neither does its beginning stand in the shared log.
  const log = threeTurns(true).slice(0, -1);
  const seq = (log.at(-1)?.seq ?? 0) + 1;
  log.push({ seq, ts: T0 + seq * 1000, type: "worker_killed", payload: { workerId: me } });
  invoke.mockImplementation(whole(log));
  show(log, seq);
  await wait();
  expect(turns().at(-1)).toHaveTextContent(/Stopped/);
  expect(turns()[0]).toHaveTextContent("1 Changed File");
});

it("tells of a place that the thread's own recording lacks at the turn it lies in", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const log = threeTurns(true);
  const lost = seqOf(log, "u-c3.ts");
  const first = log.filter(({ seq }) => seq < lost);
  invoke.mockImplementationOnce(whole(first)).mockRejectedValue("Event Log: disk I/O error");
  show(first, seqOf(log, "u-c1.ts"));
  await wait();
  expect(screen.queryByText("This Thread May Not Be Whole")).toBeNull();
  const end = log.at(-1);
  if (end === undefined) throw new Error("the log has an end");
  act(() => {
    for (const listener of wire) listener(end);
  });
  await wait();
  // The shared recording of the time before has no tear.
  expect(feed.state?.recording?.tears).toEqual([]);
  expect(turns().map(files)).toEqual([
    "1 Changed File",
    "1 Changed File",
    "At Least 2 Changed Files",
  ]);
  expect(screen.getByRole("alert")).toHaveTextContent("This Thread May Not Be Whole");
});

it("says that a place is only being read, and that it is lost once that has failed", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const log = threeTurns(true);
  const first = log.filter(({ seq }) => seq < seqOf(log, "u-c1.ts"));
  invoke.mockImplementation(whole(first));
  const { unmount } = show(first, seqOf(log, "u-b1.ts"));
  await wait();
  unmount();
  // More came since than the shared log holds, and it was read anew.
  const { promise, reject } = Promise.withResolvers<never>();
  invoke.mockReturnValueOnce(promise);
  show(log, seqOf(log, "u-c3.ts"));
  await wait();
  expect(turns().map(files).at(-1)).toMatch(/^At Least/);
  expect(screen.getByText("Part Of This Thread Is Still Being Read.")).toBeVisible();
  expect(screen.queryByRole("alert")).toBeNull();

  reject("Event Log: disk I/O error");
  await wait();
  expect(screen.queryByText("Part Of This Thread Is Still Being Read.")).toBeNull();
  expect(screen.getByRole("alert")).toHaveTextContent("Part Of The Log Could Not Be Read");
});

it("calls no place lost while the shared log is read again, which can bring it", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const log = threeTurns(true);
  const first = log.filter(({ seq }) => seq < seqOf(log, "u-c3.ts"));
  invoke.mockImplementationOnce(whole(first)).mockRejectedValue("Event Log: disk I/O error");
  const { unmount } = show(first, seqOf(log, "u-c1.ts"));
  await wait();
  unmount();
  const { result, rerender } = renderHook(() => useThreadTurns(me));
  await wait();
  const ready = feed.state;
  if (ready === null) throw new Error("the shared log was shown");
  feed.state = { ...ready, status: "loading", recording: null, earlier: null };
  const end = log.at(-1);
  if (end === undefined) throw new Error("the log has an end");
  act(() => {
    for (const listener of wire) listener(end);
  });
  await wait();
  expect(result.current).toMatchObject({ torn: true, closing: true });

  feed.state = { ...ready, recording: { ...foldLog(log), earlier: true } };
  rerender();
  expect(result.current).toMatchObject({ torn: false });
});
