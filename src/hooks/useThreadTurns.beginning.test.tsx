// What a thread's own read learned of its beginning, in the frame that shows it: the head keeps its
// words when the worker leaves the list, and a plain terminal is told as one. Over the real stores;
// the shared log, and the server that reads one thread, are stand-ins.

import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ThreadTile } from "#components/thread/ThreadTile";
import { useThreads } from "#hooks/useThreads";
import type { DomainEvent } from "#lib/event-bus";
import type { FeedState } from "#lib/recorder/feed";
import { foldLog } from "#lib/recorder/recording";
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
      thread={row}
      rows={rows}
      onBack={() => {}}
      onAct={() => {}}
      onGoOn={() => {}}
      onWorkers={() => {}}
    />
  );
}
const wait = () => act(() => vi.advanceTimersByTimeAsync(500));
const head = () => screen.getByRole("banner").textContent;
const HEAD = "Claude Code Sonnet 5Standardswarm/tides-";

let me = "";
beforeEach(() => {
  me = crypto.randomUUID();
  vi.useFakeTimers({ now: T0 + 1e6 });
  installIntersectionObserver({ intersecting: true });
  invoke.mockImplementation(async (command: string, args: { workerId: string }) => {
    if (command !== "worker_events") return null;
    const events = log.filter(
      ({ payload }) => Reflect.get(Object(payload), "workerId") === args.workerId,
    );
    return { events, nextBefore: null, asOfSeq: log.at(-1)?.seq ?? 0 };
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
