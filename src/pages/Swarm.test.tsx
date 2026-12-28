import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { Threads } from "#hooks/useThreads";
import { Swarm } from "#pages/Swarm";
import { useWorkerStore } from "#store/workers";
import { threadRow } from "#test/thread-row";

vi.mock("#components/graph/WorkerGraph", () => ({ WorkerGraph: () => null }));
vi.mock("#hooks/useRecorderFeed", () => ({
  useRecorderFeed: () => ({ state: { recording: null, earlier: null } }),
}));

it("counts what runs, not every thread the log knows", () => {
  const ids = ["w-a", "w-b", "e-1", "e-2", "e-3", "e-4"];
  const threads: Threads = {
    status: "ready",
    error: null,
    retry: vi.fn(),
    rows: new Map(ids.map((id) => [id, threadRow(id, id, { open: !id.startsWith("e-") })])),
    order: new Map(),
    now: 0,
    slots: null,
  };
  const runs = (id: string) =>
    [id, { id, state: "running", startedAt: "2026-12-24T12:00:00Z" }] as const;
  useWorkerStore.setState({ listed: true, workers: new Map([runs("w-a"), runs("w-b")]) });
  render(<Swarm threads={threads} onAct={vi.fn()} />);
  expect(screen.getByRole("banner")).toHaveTextContent("2 Threads");
});
