// The record beside a thread that is not all here: its marks, what is new, the pressed ends and the
// slider are made of the turns that are shown, whoever read them, and claim no more than their rows.

import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SpineEnds } from "#components/spine/SpineEnds";
import { ThreadTile } from "#components/thread/ThreadTile";
import { newestRead } from "#hooks/useThreadTurns";
import type { DomainEvent } from "#lib/event-bus";
import type { FeedState } from "#lib/recorder/feed";
import { foldLog } from "#lib/recorder/recording";
import { NO_FACTS, threadsOf } from "#lib/thread/threads";
import { useAgentSessionStore } from "#store/agent-sessions";
import { useThreadFacts } from "#store/thread-facts";
import { installIntersectionObserver } from "#test/intersection-observer";
import { loseServer, serverIsBack } from "#test/server-link";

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

/** What the canvas of the pressed ends was given last. */
const ends = vi.hoisted(() => ({ marks: [] as readonly number[], seen: null as number | null }));
vi.mock("#components/spine/SpineEnds", () => ({
  SpineEnds: ({ marks, seen }: Parameters<typeof SpineEnds>[0]) => {
    ends.marks = marks.map(({ seq }) => seq);
    ends.seen = seen;
    return null;
  },
}));

/** The thread of this case: what was read of one is kept while the window lives. */
let me = "";
const T0 = 1_798_100_000_000;

/** A log of `me`: the events of three turns, each with one command. The last one runs if it is `open`. */
function threeTurns(open = false): DomainEvent[] {
  const log: DomainEvent[] = [];
  const say = (type: string, payload: object): number => {
    const seq = 101 + log.length;
    log.push({ seq, ts: T0 + seq * 1000, type, payload: { workerId: me, ...payload } });
    return seq;
  };
  say("worker_spawned", { name: "Old Thread" });
  say("agent_session_started", { provider: "claude_code", sessionId: "s", cwd: "/w" });
  for (const turnId of ["A", "B", "C"]) {
    const requestId = `r-${turnId}`;
    const call = { turnId, toolUseId: `u-${turnId}` };
    say("agent_turn_requested", { requestId, prompt: `Ask ${turnId}` });
    say("agent_turn_dispatched", { turnId, requestId });
    say("agent_tool_call", { ...call, name: "Bash", input: { command: `make ${turnId}` } });
    if (open && turnId === "C") break;
    say("agent_tool_result", { ...call, isError: false, content: "ok" });
    const content = { type: "text", text: `Done ${turnId}` };
    say("agent_block", { turnId, blockIndex: 0, kind: "text", content });
    const end = turnId === "C" ? { status: "error", error: "Boom" } : { status: "ok" };
    say("agent_turn_settled", { turnId, requestId, durationMs: 10, costUsd: 0.1, ...end });
  }
  return log;
}
/** The event of `type` in the turn `id`. */
function seqOf(log: readonly DomainEvent[], type: string, id: string): number {
  const found = log.find(({ type: is, payload }) => {
    const { turnId, requestId } = Object(payload);
    return is === type && (turnId === id || requestId === `r-${id}`);
  });
  if (found === undefined) throw new Error(`No ${type} in ${id}`);
  return found.seq;
}

/** The thread, last left at the event `seen`, of which the shared log holds what came from `from` on. */
function tileOf(log: readonly DomainEvent[], from: number, seen = 0): React.ReactElement {
  const other: DomainEvent = {
    seq: 900,
    ts: T0 + 900_000,
    type: "worker_spawned",
    payload: { workerId: "another", name: "Another" },
  };
  const held = log.filter(({ seq }) => seq >= from);
  const recording = {
    ...foldLog(held.length > 0 ? held : [other]),
    earlier: from > 101,
  };
  feed.state = {
    status: "ready",
    error: null,
    recording,
    earlier: from > 101 ? { seq: 1, at: 1 } : null,
    loadingEarlier: false,
    earlierError: null,
  };
  const facts = { ...NO_FACTS, seenSeq: seen, seenAt: seen === 0 ? null : T0 + seen * 1000 };
  const row = threadsOf({
    recording,
    workers: new Map([[me, { id: me, state: "running", startedAt: "2026-12-24T12:00:00Z" }]]),
    listed: true,
    sessions: new Map(),
    sessionsListed: false,
    facts: new Map([[me, facts]]),
    begun: new Map(),
    queued: new Map(),
    running: new Map(),
    streamedAt: new Map(),
    answered: new Map(),
    openInChats: new Set(),
    now: T0 + 1e6,
  }).get(me);
  if (row === undefined) throw new Error("the log has the thread");
  return (
    <ThreadTile
      panel={{ open: false, tab: "why" }}
      onPanel={() => {}}
      onGo={() => {}}
      thread={row}
      rows={new Map()}
      onBack={() => {}}
      onAct={() => {}}
      onGoOn={() => {}}
      onWorkers={() => {}}
    />
  );
}
const wait = () => act(() => vi.advanceTimersByTimeAsync(500));
/** A server that has all of `log` in one page, and nothing of another thread after `asOfSeq`. */
const whole =
  (log: readonly DomainEvent[], asOfSeq = log.at(-1)?.seq) =>
  async () => ({ events: log, nextBefore: null, asOfSeq });
const slider = () => screen.getByRole("slider", { name: "What Was Recorded" });
const said = () => slider().getAttribute("aria-valuetext") ?? "";
/** The turn over which the unseen part begins. */
const newTurn = () => document.querySelector(".new-since ~ [data-turn]")?.getAttribute("data-turn");
/** What the rows and the closed folds draw, and what the slider and the pressed ends were given. */
const marks = () => ({
  rows: document.querySelectorAll(".turn [data-seq][data-mark], .packed > [data-mark]").length,
  slider: Number(slider().getAttribute("aria-valuemax")),
  ends: ends.marks.length,
});
/** Of a turn: its message, its command, its answer. The last one ends with an error. */
const ALL = { rows: 10, slider: 10, ends: 10 };

beforeEach(() => {
  me = crypto.randomUUID();
  vi.useFakeTimers({ now: T0 + 1e6 });
  installIntersectionObserver({ intersecting: true });
  useAgentSessionStore.setState({ transcripts: new Map() });
  useThreadFacts.setState({ status: "ready" });
});
afterEach(() => vi.useRealTimers());

it("is made of what the thread's own read brought, of which the shared log holds nothing", async () => {
  const log = threeTurns();
  invoke.mockImplementation(whole(log, 900));
  const seen = seqOf(log, "agent_turn_settled", "A");
  const { rerender } = render(tileOf(log, 800, seen));
  expect(screen.queryByRole("slider")).toBeNull();
  await wait();
  expect(marks()).toEqual(ALL);
  expect(said()).toMatch(/^\d\d:\d\d:\d\d, .*The Turn Ended With An Error$/);
  // The row of the list knows no event of it, and still what came since is new.
  expect(newTurn()).toBe("B");
  expect(ends.seen).toBe(seen);
  expect(document.querySelectorAll(".turn [data-new]").length).toBeGreaterThan(0);
  // Whoever leaves it now has seen all of that.
  const last = seqOf(log, "agent_turn_settled", "C");
  expect(newestRead(feed.state?.recording ?? null, me)).toBe(last);
  rerender(tileOf(log, 800, last));
  expect(newTurn()).toBe("B");
});

it("says no more of a thread that is loaded in part than its rows, and where the new part begins once that is here", async () => {
  const log = threeTurns();
  const { promise, resolve } = Promise.withResolvers<object>();
  invoke.mockReturnValue(promise);
  // The shared log begins inside the last turn, behind its command.
  render(tileOf(log, seqOf(log, "agent_block", "C"), seqOf(log, "agent_turn_settled", "A")));
  await wait();
  expect(marks()).toEqual({ rows: 2, slider: 2, ends: 2 });
  expect(screen.queryByText(/No Step Recorded/)).toBeNull();
  // All that is here is new, and what came before it is not known.
  expect(document.querySelector(".new-since")).toBeNull();
  expect(slider()).toHaveAttribute("aria-valuenow", "2");
  resolve(await whole(log)());
  await wait();
  expect(marks()).toEqual(ALL);
  expect(newTurn()).toBe("B");
  // The event that was meant is the same one, at its new place.
  expect(slider()).toHaveAttribute("aria-valuenow", "10");
});

it("keeps the marks on both sides of a place that was given up", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const log = threeTurns();
  const first = log.filter(({ seq }) => seq < seqOf(log, "agent_tool_call", "C"));
  invoke.mockImplementationOnce(whole(first)).mockRejectedValue("Event Log: disk I/O error");
  const seen = seqOf(log, "agent_turn_settled", "B");
  render(tileOf(first, seqOf(log, "agent_turn_requested", "B"), seen));
  await wait();
  expect(marks()).toEqual({ rows: 7, slider: 7, ends: 7 });
  const end = log.at(-1);
  if (end === undefined) throw new Error("the log has an end");
  act(() => {
    for (const listener of wire) listener(end);
  });
  await wait();
  expect(screen.getByRole("alert")).toHaveTextContent("This Thread May Not Be Whole");
  // Its command and its answer are lost, and its end is not.
  expect(marks()).toEqual({ rows: 8, slider: 8, ends: 8 });
  expect(said()).toMatch(/The Turn Ended With An Error$/);
  expect(newTurn()).toBe("C");
  expect(screen.queryByText(/No Step Recorded/)).toBeNull();
});

it("says of nothing that it runs while the server is away, on its row or beside it", async () => {
  const log = threeTurns(true);
  invoke.mockImplementation(whole(log));
  render(tileOf(log, 101));
  await wait();
  const row = () => document.querySelector(".step[data-mark]");
  const seen = () => [row()?.hasAttribute("data-live"), row()?.querySelector(".verb")?.textContent];
  expect(seen()).toEqual([true, "Running"]);
  expect(said()).toMatch(/Running make C$/);
  loseServer(T0 + 200_000);
  expect(document.querySelector(".now")).toHaveTextContent(/^Last Heard /);
  expect(seen()).toEqual([false, "Began"]);
  expect(said()).toMatch(/Began make C$/);
  expect(marks().slider).toBe(8);
  serverIsBack();
  expect(seen()).toEqual([true, "Running"]);
  expect(said()).toMatch(/Running make C$/);
});

it("says of every turn of a thread in the home folder that its files are kept there", async () => {
  const input = { file_path: "/w/notes.md", old_string: "a", new_string: "b" };
  const log = threeTurns().map((event): DomainEvent => {
    const more = {
      agent_session_started: { inHome: true },
      agent_tool_call: { name: "Edit", input },
      agent_turn_settled: { status: "error", error: "Cancelled" },
    }[event.type];
    return { ...event, payload: { ...Object(event.payload), ...more } };
  });
  invoke.mockImplementation(whole(log));
  render(tileOf(log, 101));
  await wait();
  const ends = [...document.querySelectorAll(".ending p")].map((end) => end.textContent);
  expect(ends).toHaveLength(3);
  for (const end of ends) expect(end).toMatch(/1 Changed File Kept In The Home Folder\.$/);
});
