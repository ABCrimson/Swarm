// useWorkerEvents against the real event bus: Rust-shaped envelopes go
// in through the `swarm://events` listener, and the stores come out.

import { configure, renderHook, waitFor } from "@testing-library/react";
import { getDefaultStore } from "jotai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useWorkerEvents } from "#hooks/useWorkerEvents";
import { connectEventBus, resetEventBus } from "#lib/event-bus";
import { REPLAY_CHANNEL } from "#lib/transport";
import { useSessionStore } from "#store/sessions";
import type { Worker } from "#store/types";
import { selectedWorkerIdAtom } from "#store/ui";
import { useWorkerAgentStore } from "#store/worker-agents";
import { useWorkerStore } from "#store/workers";
import type { LooseHandler } from "#test/mock-types";

// Like the app (main.tsx): effects run twice on mount.
configure({ reactStrictMode: true });

const listeners = new Map<string, LooseHandler<unknown>>();
const mockListWorkers = vi.fn<() => Promise<Worker[]>>();
const mockSessionRemoveWorker = vi.fn();
const mockCancelChatTurn = vi.fn();

vi.mock(import("#lib/ai-chat"), () => ({
  cancelChatTurn: (...args: unknown[]) => mockCancelChatTurn(...args),
}));

vi.mock(import("#lib/tauri"), () => ({
  listen: vi.fn(async (event: string, handler: LooseHandler<unknown>) => {
    listeners.set(event, handler);
    return () => listeners.delete(event);
  }),
  invoke: vi.fn(),
  listWorkers: () => mockListWorkers(),
  sessionRemoveWorker: (...args: unknown[]) => mockSessionRemoveWorker(...args),
}));

let seq = 0;
function emit(type: string, payload: unknown): void {
  seq += 1;
  listeners.get("swarm://events")?.({ seq, ts: seq, type, payload });
}

const W1 = "11111111-2222-4333-8444-555555555555";
const W2 = "22222222-3333-4444-8555-666666666666";
const S1 = "99999999-8888-4777-8666-555555555555";
const S2 = "aaaaaaaa-1111-4222-8333-444444444444";

function worker(id: string, overrides?: Partial<Worker>): Worker {
  return {
    id,
    state: "running",
    name: `Worker ${id.slice(0, 4)}`,
    startedAt: "2026-09-23T00:00:00.000Z",
    ...overrides,
  };
}

function session(id: string, workerIds: string[]): void {
  const now = new Date().toISOString();
  useSessionStore
    .getState()
    .addSession({ id, name: id, workerIds, createdAt: now, updatedAt: now });
}

describe("useWorkerEvents", () => {
  beforeEach(async () => {
    seq = 0;
    listeners.clear();
    resetEventBus();
    useWorkerStore.setState({ workers: new Map(), listed: false });
    useWorkerAgentStore.setState({ metadata: new Map() });
    useSessionStore.setState({ sessions: new Map() });
    getDefaultStore().set(selectedWorkerIdAtom, null);
    mockListWorkers.mockReset().mockResolvedValue([]);
    mockSessionRemoveWorker.mockReset().mockResolvedValue(undefined);
    await connectEventBus();
  });

  describe("startup hydration", () => {
    it("loads the workers the backend is already running", async () => {
      mockListWorkers.mockResolvedValue([
        worker(W1),
        worker(W2, { state: "paused", windowsBuild: 26_300 }),
      ]);

      renderHook(() => useWorkerEvents());

      await waitFor(() => expect(useWorkerStore.getState().workers.size).toBe(2));
      expect(useWorkerStore.getState().workers.get(W2)).toMatchObject({
        state: "paused",
        windowsBuild: 26_300,
      });
      expect(useWorkerStore.getState().listed).toBe(true);
    });

    it("does not bring back a worker killed while the list was in flight", async () => {
      const list = Promise.withResolvers<Worker[]>();
      mockListWorkers.mockReturnValue(list.promise);
      renderHook(() => useWorkerEvents());

      emit("worker_killed", { workerId: W1 });
      list.resolve([worker(W1), worker(W2)]);

      await waitFor(() => expect(useWorkerStore.getState().workers.has(W2)).toBe(true));
      expect(useWorkerStore.getState().workers.has(W1)).toBe(false);
    });

    it("applies a state and worktree change that landed while the list was in flight", async () => {
      const list = Promise.withResolvers<Worker[]>();
      mockListWorkers.mockReturnValue(list.promise);
      renderHook(() => useWorkerEvents());

      emit("worker_state", { workerId: W1, state: "error" });
      emit("worktree_created", {
        workerId: W1,
        sessionId: null,
        repoRoot: "C:/repo",
        worktreePath: "C:/worktrees/alpha",
        branch: "swarm/alpha-11111111",
        baseCommit: "deadbeef",
      });
      list.resolve([worker(W1)]);

      await waitFor(() => expect(useWorkerStore.getState().workers.has(W1)).toBe(true));
      expect(useWorkerStore.getState().workers.get(W1)).toMatchObject({
        state: "error",
        worktreePath: "C:/worktrees/alpha",
        branch: "swarm/alpha-11111111",
        repoRoot: "C:/repo",
        baseCommit: "deadbeef",
      });
    });

    it("keeps a worker that a live event added before the list arrived", async () => {
      const list = Promise.withResolvers<Worker[]>();
      mockListWorkers.mockReturnValue(list.promise);
      renderHook(() => useWorkerEvents());

      emit("worker_spawned", { workerId: W1, name: "Live", pid: 7, isolation: "none" });
      list.resolve([worker(W1, { name: "Stale" })]);

      await waitFor(() => expect(mockListWorkers).toHaveBeenCalled());
      await list.promise;
      expect(useWorkerStore.getState().workers.get(W1)?.name).toBe("Live");
    });

    it("lists a worker that was spawned before the stream stood", async () => {
      resetEventBus();
      listeners.clear();
      renderHook(() => useWorkerEvents());
      // The backend has it, and its `worker_spawned` went to nobody.
      mockListWorkers.mockResolvedValue([worker(W1)]);

      await connectEventBus();

      await waitFor(() => expect(useWorkerStore.getState().workers.has(W1)).toBe(true));
    });

    it("logs a failed load and keeps working", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      mockListWorkers.mockRejectedValue(new Error("Not Connected To The Swarm Daemon."));
      renderHook(() => useWorkerEvents());

      await waitFor(() =>
        expect(error).toHaveBeenCalledWith(
          "useWorkerEvents: could not load workers",
          expect.any(Error),
        ),
      );
      emit("worker_spawned", { workerId: W1, name: "Later", pid: null });
      expect(useWorkerStore.getState().workers.has(W1)).toBe(true);
      expect(useWorkerStore.getState().listed).toBe(false);
    });
  });

  describe("a daemon socket that comes back", () => {
    const attached = async (): Promise<void> => {
      renderHook(() => useWorkerEvents());
      await waitFor(() => expect(useWorkerStore.getState().listed).toBe(true));
      mockListWorkers.mockClear();
    };
    const replay = (missed: () => void = () => {}): void => {
      listeners.get(REPLAY_CHANNEL)?.({ phase: "start" });
      missed();
      listeners.get(REPLAY_CHANNEL)?.({ phase: "end", seq });
    };

    it("asks for the list again, after the replay", async () => {
      await attached();
      replay(() => {
        emit("worker_spawned", { workerId: W1, name: "Missed", pid: 7 });
        expect(mockListWorkers).not.toHaveBeenCalled();
      });

      expect(mockListWorkers).toHaveBeenCalledOnce();
    });

    it("takes away a worker that ended without an event, and all that is keyed on it", async () => {
      mockListWorkers.mockResolvedValue([worker(W1), worker(W2)]);
      session(S1, [W1, W2]);
      await attached();
      useWorkerAgentStore.getState().setAgentMetadata(W1, { role: "coder" });
      getDefaultStore().set(selectedWorkerIdAtom, W1);
      mockCancelChatTurn.mockClear();

      // The daemon was killed and its workers with it: its log does not say so.
      mockListWorkers.mockResolvedValue([worker(W2)]);
      replay();

      await waitFor(() => expect(useWorkerStore.getState().workers.has(W1)).toBe(false));
      expect(useWorkerStore.getState().workers.has(W2)).toBe(true);
      expect(useWorkerAgentStore.getState().metadata.has(W1)).toBe(false);
      expect(getDefaultStore().get(selectedWorkerIdAtom)).toBeNull();
      expect(mockSessionRemoveWorker).toHaveBeenCalledExactlyOnceWith(S1, W1);
      await vi.waitFor(() => expect(mockCancelChatTurn).toHaveBeenCalledExactlyOnceWith(W1));
      expect(useWorkerStore.getState().listed).toBe(true);
    });

    it("keeps a worker that was spawned after the list was asked for", async () => {
      await attached();
      const list = Promise.withResolvers<Worker[]>();
      mockListWorkers.mockReturnValue(list.promise);
      replay();

      emit("worker_spawned", { workerId: W1, name: "Newer", pid: 7 });
      list.resolve([worker(W2)]);

      await waitFor(() => expect(useWorkerStore.getState().workers.has(W2)).toBe(true));
      expect(useWorkerStore.getState().workers.get(W1)?.name).toBe("Newer");
    });

    it("does not bring back a worker killed during the outage or while the list was in flight", async () => {
      mockListWorkers.mockResolvedValue([worker(W1), worker(W2)]);
      await attached();
      const list = Promise.withResolvers<Worker[]>();
      mockListWorkers.mockReturnValue(list.promise);
      replay(() => emit("worker_killed", { workerId: W1 }));

      emit("worker_killed", { workerId: W2 });
      const later = "33333333-4444-4555-8666-777777777777";
      list.resolve([worker(W1), worker(W2), worker(later)]);

      await waitFor(() => expect(useWorkerStore.getState().workers.has(later)).toBe(true));
      expect([...useWorkerStore.getState().workers.keys()]).toStrictEqual([later]);
    });

    it("applies a change that landed while a later list was in flight", async () => {
      await attached();
      const list = Promise.withResolvers<Worker[]>();
      mockListWorkers.mockReturnValue(list.promise);
      replay();

      emit("worker_state", { workerId: W1, state: "paused" });
      list.resolve([worker(W1)]);

      await waitFor(() => expect(useWorkerStore.getState().workers.has(W1)).toBe(true));
      expect(useWorkerStore.getState().workers.get(W1)?.state).toBe("paused");
    });

    it("keeps every worker, and its output, when the list cannot be read", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      mockListWorkers.mockResolvedValue([worker(W1)]);
      await attached();
      emit("worker_output", { workerId: W1, data: "hello" });
      mockListWorkers.mockRejectedValue(new Error("Connection Lost."));
      replay();

      await waitFor(() => expect(error).toHaveBeenCalled());
      expect(useWorkerStore.getState().workers.get(W1)?.output).toBe("hello");
      expect(useWorkerStore.getState().listed).toBe(true);
    });

    it("reads the list a first socket lost", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      mockListWorkers.mockRejectedValue(new Error("Connection Lost."));
      renderHook(() => useWorkerEvents());
      await vi.waitFor(() => expect(console.error).toHaveBeenCalled());
      expect(useWorkerStore.getState().listed).toBe(false);

      mockListWorkers.mockResolvedValue([worker(W1)]);
      replay();

      await waitFor(() => expect(useWorkerStore.getState().listed).toBe(true));
      expect(useWorkerStore.getState().workers.has(W1)).toBe(true);
    });
  });

  it("dates a spawned worker from the event's ts, not from its delivery", () => {
    renderHook(() => useWorkerEvents());

    listeners.get("swarm://events")?.({
      seq: 1,
      ts: Date.UTC(2026, 8, 23, 12, 30, 15, 250),
      type: "worker_spawned",
      payload: { workerId: W1, name: "Replayed", pid: 9, isolation: "none" },
    });

    expect(useWorkerStore.getState().workers.get(W1)?.startedAt).toBe("2026-09-23T12:30:15.250Z");
  });

  it("adds a spawned worker, omitting a null pid", () => {
    renderHook(() => useWorkerEvents());

    emit("worker_spawned", { workerId: W1, name: "Alpha", pid: null, isolation: "worktree" });

    const stored = useWorkerStore.getState().workers.get(W1);
    expect(stored).toMatchObject({ id: W1, name: "Alpha", state: "running" });
    expect(stored).not.toHaveProperty("pid");
  });

  it("keeps the Windows build a spawn reports, and none for null or a row that predates the field", () => {
    renderHook(() => useWorkerEvents());
    const spawned = (
      workerId: string,
      build: { windowsBuild?: number | null },
    ): Worker | undefined => {
      emit("worker_spawned", { workerId, name: "W", pid: 7, isolation: "none", ...build });
      return useWorkerStore.getState().workers.get(workerId);
    };

    expect(spawned(W1, { windowsBuild: 26_300 })).toHaveProperty("windowsBuild", 26_300);
    expect(spawned(W1, { windowsBuild: null })).not.toHaveProperty("windowsBuild");
    expect(spawned(W2, {})).not.toHaveProperty("windowsBuild");
  });

  it("applies worker_output, worker_state and worktree_created", () => {
    useWorkerStore.getState().addWorker(worker(W1));
    renderHook(() => useWorkerEvents());

    emit("worker_output", { workerId: W1, data: "hello" });
    emit("worker_state", { workerId: W1, state: "paused" });
    emit("worktree_created", {
      workerId: W1,
      sessionId: null,
      repoRoot: "/repo",
      worktreePath: "/home/user/.swarm/worktrees/repo-abcd1234/w-11112222",
      branch: "swarm/isolated-worker-11112222",
      baseCommit: "deadbeef",
    });

    expect(useWorkerStore.getState().workers.get(W1)).toMatchObject({
      output: "hello",
      outputChunks: [{ seq: 1, start: 0, end: 5 }],
      state: "paused",
      worktreePath: "/home/user/.swarm/worktrees/repo-abcd1234/w-11112222",
      branch: "swarm/isolated-worker-11112222",
    });
  });

  it("ignores an event whose payload does not match the Rust shape", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    useWorkerStore.getState().addWorker(worker(W1));
    renderHook(() => useWorkerEvents());

    emit("worker_state", { workerId: W1, state: "zombie" });

    expect(useWorkerStore.getState().workers.get(W1)?.state).toBe("running");
  });

  describe("worker_killed", () => {
    it("removes the worker, its agent metadata and the selection pointing at it", () => {
      useWorkerStore.getState().addWorker(worker(W1));
      useWorkerAgentStore.getState().setAgentMetadata(W1, { role: "coder", model: "sonnet" });
      getDefaultStore().set(selectedWorkerIdAtom, W1);
      renderHook(() => useWorkerEvents());

      emit("worker_killed", { workerId: W1 });

      expect(useWorkerStore.getState().workers.has(W1)).toBe(false);
      expect(useWorkerAgentStore.getState().metadata.has(W1)).toBe(false);
      expect(getDefaultStore().get(selectedWorkerIdAtom)).toBeNull();
    });

    it("worker_killed cancels the worker's in-flight chat turn", async () => {
      renderHook(() => useWorkerEvents());
      mockCancelChatTurn.mockClear();

      emit("worker_killed", { workerId: W1 });

      await vi.waitFor(() => expect(mockCancelChatTurn).toHaveBeenCalledExactlyOnceWith(W1));
    });

    it("keeps the selection when another worker is killed", () => {
      getDefaultStore().set(selectedWorkerIdAtom, W2);
      renderHook(() => useWorkerEvents());

      emit("worker_killed", { workerId: W1 });

      expect(getDefaultStore().get(selectedWorkerIdAtom)).toBe(W2);
    });

    it("prunes the worker from every session that lists it, and only those", () => {
      session(S1, [W1]);
      session(S2, [W2]);
      renderHook(() => useWorkerEvents());

      emit("worker_killed", { workerId: W1 });

      expect(mockSessionRemoveWorker).toHaveBeenCalledExactlyOnceWith(S1, W1);
    });

    it("prunes it from each of several sessions", () => {
      session(S1, [W1]);
      session(S2, [W1, W2]);
      renderHook(() => useWorkerEvents());

      emit("worker_killed", { workerId: W1 });

      expect(mockSessionRemoveWorker.mock.calls).toStrictEqual([
        [S1, W1],
        [S2, W1],
      ]);
    });
  });

  it("unsubscribes on unmount", () => {
    const { unmount } = renderHook(() => useWorkerEvents());
    unmount();

    emit("worker_spawned", { workerId: W1, name: "After", pid: null });

    expect(useWorkerStore.getState().workers.size).toBe(0);
  });
});
