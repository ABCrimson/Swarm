import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { type GraphThreads, WorkerGraph } from "#components/graph/WorkerGraph";
import type { Threads } from "#hooks/useThreads";
import { type ViewDoors, ViewDoorsContext } from "#hooks/useViewDoors";
import type { ThreadRow } from "#lib/thread/threads";
import { Swarm } from "#pages/Swarm";
import { useWorkerStore } from "#store/workers";
import { threadRow } from "#test/thread-row";

vi.mock("#components/graph/WorkerGraph", () => ({ WorkerGraph: vi.fn(() => null) }));
vi.mock("#hooks/useRecorderFeed", () => ({
  useRecorderFeed: () => ({ state: { recording: null, earlier: null } }),
}));

const runs = (id: string) =>
  [id, { id, state: "running", startedAt: "2026-12-24T12:00:00Z" }] as const;

/** All of `rows` that wait stand in the first group of the list. */
const threadsOf = (...rows: readonly ThreadRow[]): Threads => ({
  status: "ready",
  error: null,
  retry: vi.fn(),
  rows: new Map(rows.map((row) => [row.id, row])),
  order: new Map([["needs_you", rows.map(({ id }) => id)]]),
  now: 0,
  slots: null,
});

it("counts what runs, not every thread the log knows", () => {
  const ids = ["w-a", "w-b", "e-1", "e-2", "e-3", "e-4"];
  const threads = threadsOf(...ids.map((id) => threadRow(id, id, { open: !id.startsWith("e-") })));
  useWorkerStore.setState({ listed: true, workers: new Map([runs("w-a"), runs("w-b")]) });
  render(<Swarm threads={threads} onAct={vi.fn()} />);
  expect(screen.getByRole("banner")).toHaveTextContent("2 Threads");
});

it("says how many of them wait, and nothing before the server has said what runs", () => {
  const request = {} as Extract<ThreadRow["status"], { kind: "needs_you" }>["request"];
  const status = { kind: "needs_you", since: 1, request, deadline: null } as const;
  const threads = threadsOf(
    threadRow("w-a", "Dock", { status }),
    threadRow("w-b", "Harbor", { status, unheard: true }),
    threadRow("w-c", "Pier", { status: { kind: "failed", since: 1 } as ThreadRow["status"] }),
    threadRow("e-1", "Quay", { status }),
  );
  const workers = new Map([runs("w-a"), runs("w-b"), runs("w-c")]);
  useWorkerStore.setState({ listed: false, workers });
  const { rerender } = render(<Swarm threads={threads} onAct={vi.fn()} />);
  expect(screen.getByRole("banner")).toHaveTextContent(/^Swarm$/);
  useWorkerStore.setState({ listed: true });
  rerender(<Swarm threads={threads} onAct={vi.fn()} />);
  expect(screen.getByRole("banner")).toHaveTextContent("3 Threads, 2 Need You");
});

it("leads to a thread, and to an event of it, by the ways out of the page", () => {
  const doors: ViewDoors = {
    back: vi.fn(),
    openThread: vi.fn(),
    openStep: vi.fn(),
    newThread: vi.fn(),
  };
  render(
    <ViewDoorsContext value={doors}>
      <Swarm threads={threadsOf()} onAct={vi.fn()} />
    </ViewDoorsContext>,
  );
  const [props] = vi.mocked(WorkerGraph).mock.lastCall ?? [];
  const graph: GraphThreads | undefined = props?.threads;
  graph?.onOpen("w-a");
  graph?.onStep("w-b", 41);
  expect(doors.openThread).toHaveBeenCalledExactlyOnceWith("w-a");
  expect(doors.openStep).toHaveBeenCalledExactlyOnceWith("w-b", 41);
  expect(props?.onSpawnRequest).toBe(doors.newThread);
  expect(graph?.whole).toBe(false);
});
