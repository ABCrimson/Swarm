// What a thread's own read learned of its beginning, in the frame that shows it: the head keeps its
// words when the worker leaves the list, and a plain terminal is told as one. Over the real stores;
// the shared log, and the server that reads one thread, are stand-ins.

import { act, render, screen } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ThreadTile } from "#components/thread/ThreadTile";
import { useThreads } from "#hooks/useThreads";
import type { DomainEvent } from "#lib/event-bus";
import type { FeedState } from "#lib/recorder/feed";
import { foldLog } from "#lib/recorder/recording";
import { useBeginnings } from "#store/beginnings";
import { useWorkerStore } from "#store/workers";
import { installIntersectionObserver } from "#test/intersection-observer";

const feed = vi.hoisted(() => ({
  state: null as FeedState | null,
  loadEarlier: vi.fn(),
  retry: vi.fn(),
}));
vi.mock("#hooks/useRecorderFeed", () => ({ useRecorderFeed: () => feed }));
const invoke = vi.hoisted(() => vi.fn());
vi.mock(import("#lib/tauri"), async (original) => ({ ...(await original()), invoke }));

const T0 = 1_798_100_000_000;
const BUSY = "67680114-2e46-460b-ab6c-46e0bc102c25";

const event = (seq: number, type: string, workerId: string, payload: object = {}): DomainEvent => ({
  seq,
  ts: T0 + seq * 1000,
  type,
  payload: { workerId, ...payload },
});
/** The log, of which the shared one holds what came from the seq 500 on. */
let log: DomainEvent[] = [];
function share(): void {
  const recent = log.filter(({ seq }) => seq >= 500);
  feed.state = {
    status: "ready",
    error: null,
    recording: { ...foldLog(recent), earlier: true },
    earlier: { seq: 1, at: 1 },
    loadingEarlier: false,
    earlierError: null,
  };
}
/** How a thread begins whose agent is `provider`; null for a plain terminal. */
function begin(id: string, first: number, provider: string | null): DomainEvent[] {
  const all = [
    event(first, "worker_spawned", id, { name: `Tides ${first}` }),
    event(first + 1, "worktree_created", id, {
      worktreePath: `/trees/${first}`,
      branch: `swarm/tides-${first}`,
      repoRoot: "/src/tides",
      baseCommit: "31aec66",
    }),
  ];
  if (provider === null) return all;
  const turn = { turnId: `t${first}`, requestId: `r${first}` };
  return [
    ...all,
    event(first + 2, "agent_session_started", id, {
      provider,
      model: "claude-sonnet-5",
      trustTier: "standard",
    }),
    event(first + 3, "agent_turn_requested", id, { ...turn, prompt: "Mend The Table" }),
    event(first + 4, "agent_turn_dispatched", id, turn),
    event(first + 5, "agent_turn_settled", id, { ...turn, status: "ok", durationMs: 10 }),
  ];
}

const list = (...ids: string[]): void =>
  useWorkerStore.setState({
    listed: true,
    workers: new Map(
      ids.map((id) => [id, { id, state: "running", startedAt: "2026-12-24T12:00:00Z" }]),
    ),
  });

function Frame({ id }: { readonly id: string }): React.ReactNode {
  const { rows } = useThreads();
  const row = rows.get(id);
  return row === undefined ? null : (
    <ThreadTile
      panel={{ open: false, tab: "why" }}
      onPanel={() => {}}
      onGo={() => {}}
      thread={row}
      rows={rows}
      onBack={() => {}}
      onAct={() => {}}
      onGoOn={() => {}}
      onWorkers={() => {}}
    />
  );
}
/** Tells each new `onFrame` of the first frame, which has what a layout effect changed and no more. */
function Watched({ id, onFrame }: { readonly id: string; readonly onFrame: () => void }) {
  useLayoutEffect(() => queueMicrotask(onFrame), [onFrame]);
  return <Frame id={id} />;
}
const wait = () => act(() => vi.advanceTimersByTimeAsync(500));
const head = () => screen.getByRole("banner").textContent;
const HEAD = "Claude Code Sonnet 5Standardswarm/tides-";

/** How many events of one thread a page holds. */
let size = Number.POSITIVE_INFINITY;
interface Args {
  readonly workerId: string;
  readonly beforeSeq?: number;
  readonly types?: readonly string[];
}
/** Whether a call asks only for what tells what the thread is. */
const isTyped = (args: Args): boolean => args.types !== undefined;

let me = "";
beforeEach(() => {
  me = crypto.randomUUID();
  size = Number.POSITIVE_INFINITY;
  vi.useFakeTimers({ now: T0 + 1e6 });
  installIntersectionObserver({ intersecting: true });
  invoke.mockImplementation(async (command: string, args: Args) => {
    if (command !== "worker_events") return null;
    const { workerId, beforeSeq = Number.POSITIVE_INFINITY, types } = args;
    const all = log.filter(
      ({ seq, type, payload }) =>
        seq < beforeSeq &&
        (types?.includes(type) ?? true) &&
        Reflect.get(Object(payload), "workerId") === workerId,
    );
    const events = all.slice(-size);
    const nextBefore = events.length < all.length ? (events[0]?.seq ?? null) : null;
    return { events, nextBefore, asOfSeq: log.at(-1)?.seq ?? 0 };
  });
});
afterEach(() => vi.useRealTimers());

it("keeps the name, the agent, the model, the tier and the branch when the worker leaves the list", async () => {
  log = [...begin(me, 1, "claude_code"), event(500, "worker_spawned", BUSY, { name: "Busy" })];
  share();
  list(me);
  const { rerender } = render(<Frame id={me} />);
  await wait();
  expect(head()).toContain(`Tides 1${HEAD}1`);

  log.push(event(501, "worker_killed", me));
  share();
  act(() => list());
  rerender(<Frame id={me} />);
  expect(head()).toContain(`Tides 1${HEAD}1`);
  await wait();
  expect(head()).toContain(`Tides 1${HEAD}1`);
  expect(screen.getByRole("button", { name: "New Thread With This Context" })).toBeVisible();
});

it("has them for the window's life, also of a thread whose events were let go", async () => {
  const ids = Array.from({ length: 10 }, () => crypto.randomUUID());
  log = ids.flatMap((id, i) => begin(id, 10 * i + 1, "claude_code"));
  log.push(...ids.map((id, i) => event(500 + i, "worker_killed", id)));
  share();
  list();
  const { rerender } = render(<Frame id={ids[0] ?? ""} />);
  for (const id of ids) {
    rerender(<Frame id={id} />);
    await wait();
  }
  invoke.mockReturnValue(new Promise(() => {}));
  const reads = invoke.mock.calls.length;
  rerender(<Frame id={ids[0] ?? ""} />);
  await wait();
  // It is read anew, and nothing of it is here yet.
  expect(invoke.mock.calls.length).toBe(reads + 1);
  expect(screen.queryAllByRole("article")).toEqual([]);
  expect(head()).toContain(`Tides 1${HEAD}1`);
});

it("tells a plain terminal as one, with the way to its beginning while that is not here", async () => {
  log = [...begin(me, 1, null), event(500, "worker_spawned", BUSY, { name: "Busy" })];
  share();
  list(me);
  const { promise, resolve } = Promise.withResolvers<void>();
  const answer = invoke.getMockImplementation();
  invoke.mockImplementation(async (...args: unknown[]) => {
    await promise;
    return answer?.(...args);
  });
  const { unmount } = render(<Frame id={me} />);
  await wait();
  expect(screen.getByText("No Turn Is In What Is Loaded")).toBeVisible();
  expect(screen.getByRole("button", { name: "Load Earlier Turns" })).toBeVisible();

  resolve();
  await wait();
  expect(screen.getByText("This Is A Plain Terminal.")).toBeVisible();
  expect(screen.getByRole("button", { name: "Open In Classic View" })).toBeVisible();
  expect(screen.queryByText("Nothing Asked Yet")).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("button", { name: "Load Earlier Turns" })).toBeNull();
  unmount();

  // Eight others are opened, and nobody can read it again.
  for (let i = 0; i < 9; i++) {
    const { unmount: leave } = render(<Frame id={BUSY} />);
    leave();
    const other = crypto.randomUUID();
    log.push(event(510 + i, "agent_block", other, { turnId: "t", blockIndex: 0, kind: "text" }));
    share();
    const one = render(<Frame id={other} />);
    await wait();
    one.unmount();
  }
  invoke.mockRejectedValue("Event Log: disk I/O error");
  render(<Frame id={me} />);
  await wait();
  expect(screen.getByText("This Is A Plain Terminal.")).toBeVisible();
  expect(screen.getByRole("button", { name: "Load Earlier Turns" })).toBeVisible();
});

/** A thread of twelve turns that began before the shared log, and of which a page holds two. */
function long(): void {
  size = 2;
  const turns = Array.from({ length: 12 }, (_, i) =>
    event(10 + i, "agent_turn_settled", me, { turnId: `u${i}`, status: "ok", durationMs: 10 }),
  );
  log = [
    ...begin(me, 1, "codex"),
    event(8, "agent_model_changed", me, { from: "claude-sonnet-5", to: "gpt-6-astra" }),
    ...turns,
    event(500, "worker_spawned", BUSY, { name: "Busy" }),
  ];
}

it("keeps them of a thread that was read only in part, though nobody asked for the rest", async () => {
  long();
  share();
  list(me);
  const { rerender } = render(<Frame id={me} />);
  await wait();
  expect(screen.getByRole("button", { name: "Load Earlier Turns" })).toBeVisible();

  log.push(event(501, "worker_killed", me));
  share();
  act(() => list());
  rerender(<Frame id={me} />);
  await wait();
  expect(head()).toContain("Tides 1Codex");
  expect(head()).toContain("Standardswarm/tides-1");
  expect(screen.getByTitle("gpt-6-astra")).toBeVisible();
  expect(screen.getByRole("button", { name: "Load Earlier Turns" })).toBeVisible();
});

it("asks for them once, and again only after that failed", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  long();
  share();
  const answer = invoke.getMockImplementation();
  let fails = true;
  invoke.mockImplementation(async (command: string, args: Args) => {
    if (fails && isTyped(args)) throw "Too Many Reads Are Running. Try Again.";
    return answer?.(command, args);
  });
  log.push(event(501, "worker_killed", me));
  share();
  const typed = () => invoke.mock.calls.filter(([, args]) => isTyped(args)).length;
  const visit = async (): Promise<string | null> => {
    const { unmount } = render(<Frame id={me} />);
    await wait();
    const words = head();
    unmount();
    return words;
  };
  expect(await visit()).toContain(me.slice(0, 8));
  expect(typed()).toBe(1);
  fails = false;
  expect(await visit()).toContain("Tides 1Codex");
  const asked = typed();
  expect(await visit()).toContain("Tides 1Codex");
  expect(typed()).toBe(asked);
});

it("reads no further when the thread is left, and starts again when it is back", async () => {
  long();
  log.push(event(501, "worker_killed", me));
  share();
  const answer = invoke.getMockImplementation();
  const { promise, resolve } = Promise.withResolvers<void>();
  let typed = 0;
  invoke.mockImplementation(async (command: string, args: Args) => {
    if (isTyped(args)) {
      typed += 1;
      await promise;
    }
    return answer?.(command, args);
  });
  const { unmount } = render(<Frame id={me} />);
  await wait();
  unmount();
  resolve();
  await wait();
  expect(typed).toBe(1);
  render(<Frame id={me} />);
  await wait();
  expect(typed).toBe(3);
  expect(head()).toContain("Tides 1Codex");
});

it("has the words of the head in the first frame that has the turns", async () => {
  log = [
    ...begin(me, 1, "claude_code"),
    event(500, "worker_killed", me),
    event(501, "worker_spawned", BUSY, { name: "Busy" }),
  ];
  share();
  list();
  const { unmount } = render(<Frame id={me} />);
  await wait();
  unmount();
  // The pages are here, and what was learned of them is not.
  useBeginnings.setState({ threads: new Map() });
  const at = document.createElement("div");
  const root = createRoot(at);
  const seen: (string | null)[] = [];
  const look = () => seen.push(at.textContent);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
  try {
    root.render(<Watched id={BUSY} onFrame={() => look()} />);
    // Long enough for the list to listen to what is learned.
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    await vi.waitFor(() => expect(useBeginnings.getState().threads.has(BUSY)).toBe(true));
    root.render(<Watched id={me} onFrame={() => look()} />);
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(seen[1]).toContain("Mend The Table");
    expect(seen[1]).toContain(`Tides 1${HEAD}1`);
    root.unmount();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("does not call a thread a plain terminal while a part of it is not here", async () => {
  size = 1;
  log = [
    ...begin(me, 1, null),
    event(5, "agent_turn_started", me, { model: "claude-sonnet-5" }),
    event(6, "worker_input", me, { preview: "ls" }),
    event(500, "worker_spawned", BUSY, { name: "Busy" }),
  ];
  share();
  list(me);
  render(<Frame id={me} />);
  await wait();
  expect(screen.queryByText("This Is A Plain Terminal.")).toBeNull();
  expect(screen.getByRole("button", { name: "Load Earlier Turns" })).toBeVisible();
});
