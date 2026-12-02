import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Session, Snapshot } from "#store/types";

const disk = vi.hoisted(() => new Map<string, unknown>());
const snapshotsStore = vi.hoisted(() => ({
  get: vi.fn(async (key: string) => disk.get(key)),
  set: vi.fn(async (key: string, value: unknown) => {
    // A yield between read and write is where an unserialized
    // read-modify-write would interleave.
    await Promise.resolve();
    disk.set(key, structuredClone(value));
  }),
  delete: vi.fn(async (key: string) => disk.delete(key)),
}));

// String form: the fake is a partial NativeStore, which the typed overload rejects.
vi.mock("#lib/lazy-store", () => ({ snapshotsStore }));

import {
  clearSnapshots,
  createSnapshot,
  MAX_SNAPSHOTS_PER_SESSION,
  SNAPSHOTS_KEPT_WHEN_FULL,
} from "#lib/snapshots";
import { useSessionStore } from "#store/sessions";
import { useWorkerStore } from "#store/workers";

const WORKER = "33333333-3333-4333-8333-333333333333";

function session(): Session {
  return {
    id: crypto.randomUUID(),
    name: "Session",
    workerIds: [WORKER, "44444444-4444-4444-8444-444444444444"],
    createdAt: "2026-09-23T12:00:00Z",
    updatedAt: "2026-09-23T12:00:00Z",
  };
}

const stored = (sessionId: string) => disk.get(`swarm:snapshots:${sessionId}`) as Snapshot[];

describe("#lib/snapshots", () => {
  beforeEach(() => {
    disk.clear();
    useSessionStore.setState({ sessions: new Map(), activeSessionId: null });
    useWorkerStore.setState({ workers: new Map() });
  });

  it("captures the session and its live workers, skipping workers that are gone", async () => {
    const s = session();
    useWorkerStore.getState().addWorker({
      id: WORKER,
      state: "running",
      startedAt: "2026-09-23T12:00:00Z",
    });

    const snapshot = await createSnapshot(s);

    expect(snapshot.sessionId).toBe(s.id);
    expect(snapshot.data).toStrictEqual({
      session: s,
      workers: { [WORKER]: { id: WORKER, state: "running", startedAt: "2026-09-23T12:00:00Z" } },
    });
    expect(stored(s.id)).toStrictEqual([snapshot]);
  });

  it("keeps the newest snapshots and points the session's snapshotIds at exactly those", async () => {
    const s = session();
    useSessionStore.getState().addSession(s);

    const ids: string[] = [];
    for (let i = 0; i < MAX_SNAPSHOTS_PER_SESSION + 3; i++) ids.push((await createSnapshot(s)).id);

    const retained = ids.slice(-MAX_SNAPSHOTS_PER_SESSION);
    expect(stored(s.id).map((snap) => snap.id)).toStrictEqual(retained);
    expect(useSessionStore.getState().sessions.get(s.id)?.snapshotIds).toStrictEqual(retained);
  });

  it("serializes concurrent snapshots of one session so neither is lost", async () => {
    const s = session();
    useSessionStore.getState().addSession(s);

    const [a, b] = await Promise.all([createSnapshot(s), createSnapshot(s)]);

    expect(stored(s.id).map((snap) => snap.id)).toStrictEqual([a.id, b.id]);
    expect(useSessionStore.getState().sessions.get(s.id)?.snapshotIds).toStrictEqual([a.id, b.id]);
  });

  it("does not resurrect a session deleted while its snapshot was being written", async () => {
    const s = session();
    useSessionStore.getState().addSession(s);

    const pending = createSnapshot(s);
    useSessionStore.getState().removeSession(s.id);
    await pending;

    expect(useSessionStore.getState().sessions.has(s.id)).toBe(false);
  });

  describe("when the shell refuses the write as too large", () => {
    const fileFull = (key: string) =>
      `Saving "${key}" Would Make swarm-snapshots.json Larger Than 64 MiB.`;

    it(`keeps the session's newest ${SNAPSHOTS_KEPT_WHEN_FULL} and retries once`, async () => {
      const s = session();
      useSessionStore.getState().addSession(s);
      const ids: string[] = [];
      for (let i = 0; i < 20; i++) ids.push((await createSnapshot(s)).id);
      snapshotsStore.set.mockRejectedValueOnce(fileFull(`swarm:snapshots:${s.id}`));
      snapshotsStore.set.mockClear();

      const snapshot = await createSnapshot(s);

      const kept = [...ids, snapshot.id].slice(-SNAPSHOTS_KEPT_WHEN_FULL);
      expect(snapshotsStore.set).toHaveBeenCalledTimes(2);
      expect(stored(s.id).map((snap) => snap.id)).toStrictEqual(kept);
      expect(useSessionStore.getState().sessions.get(s.id)?.snapshotIds).toStrictEqual(kept);
    });

    it("rejects with the shell's message when the shorter list is refused too", async () => {
      const s = session();
      useSessionStore.getState().addSession(s);
      for (let i = 0; i < 20; i++) await createSnapshot(s);
      const before = stored(s.id);
      const message = fileFull(`swarm:snapshots:${s.id}`);
      snapshotsStore.set.mockRejectedValueOnce(message).mockRejectedValueOnce(message);

      await expect(createSnapshot(s)).rejects.toBe(message);
      expect(stored(s.id)).toStrictEqual(before);
    });

    it("does not retry when the list is already that short", async () => {
      const s = session();
      const message = fileFull(`swarm:snapshots:${s.id}`);
      snapshotsStore.set.mockClear().mockRejectedValueOnce(message);

      await expect(createSnapshot(s)).rejects.toBe(message);
      expect(snapshotsStore.set).toHaveBeenCalledOnce();
    });
  });

  it("does not drop snapshots for a refusal other than a size bound", async () => {
    const s = session();
    for (let i = 0; i < 20; i++) await createSnapshot(s);
    snapshotsStore.set.mockClear().mockRejectedValueOnce("Permission Denied");

    await expect(createSnapshot(s)).rejects.toBe("Permission Denied");
    expect(snapshotsStore.set).toHaveBeenCalledOnce();
    expect(stored(s.id)).toHaveLength(20);
  });

  it("clearSnapshots deletes every snapshot of a session", async () => {
    const s = session();
    await createSnapshot(s);

    await clearSnapshots(s.id);

    expect(disk.has(`swarm:snapshots:${s.id}`)).toBe(false);
  });
});
