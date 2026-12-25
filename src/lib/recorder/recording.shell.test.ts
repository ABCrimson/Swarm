import { describe, expect, it } from "vitest";
import type { DomainEvent } from "#lib/event-bus";
import { foldLog } from "#lib/recorder/recording";

const T = 1_798_117_260_000;
const WORKER = "w-1";

/** Events a second apart, numbered from 1. */
function log(...events: readonly (readonly [string, Record<string, unknown>])[]): DomainEvent[] {
  return events.map(([type, payload], index) => ({
    seq: index + 1,
    ts: T + index * 1000,
    type,
    payload: { workerId: WORKER, ...payload },
  }));
}

const spawned = [
  "worker_spawned",
  { name: "Search Index", pid: 1, isolation: "worktree" },
] as const;

describe("what the thread shell takes from the fold", () => {
  it("keeps the branch, the repository and the commit a worktree began from", () => {
    const created = [
      "worktree_created",
      {
        worktreePath: "/home/dev/.swarm/worktrees/harbor/w-1",
        branch: "swarm/search-index",
        repoRoot: "/home/dev/src/harbor",
        baseCommit: "31aec663836a56f68c43fb5304371088879c31f7",
      },
    ] as const;
    const { lanes } = foldLog(log(spawned, created), T + 5000);
    expect(lanes.get(WORKER)).toMatchObject({
      root: "/home/dev/.swarm/worktrees/harbor/w-1",
      branch: "swarm/search-index",
      repoRoot: "/home/dev/src/harbor",
      baseCommit: "31aec663836a56f68c43fb5304371088879c31f7",
    });
  });

  it("says null for a worker that has no worktree", () => {
    const { lanes } = foldLog(log(spawned), T + 5000);
    expect(lanes.get(WORKER)).toMatchObject({ branch: null, repoRoot: null, baseCommit: null });
  });

  it("keeps the id an answer has to name, for each of two requests that share it", () => {
    const asks = [
      "agent_permission_request",
      {
        turnId: "t-1",
        requestId: "0",
        tool: "commandExecution",
        input: { command: "pnpm migrate" },
      },
    ] as const;
    const { requests } = foldLog(log(spawned, asks, asks), T + 5000);
    expect([...requests.values()].map(({ seq, requestId }) => [seq, requestId])).toEqual([
      [2, "0"],
      [3, "0"],
    ]);
  });

  it("says null when an event names no id", () => {
    const asks = ["agent_permission_request", { turnId: "t-1", tool: "Bash", input: {} }] as const;
    const { requests } = foldLog(log(spawned, asks), T + 5000);
    expect(requests.get(2)?.requestId).toBeNull();
  });
});
