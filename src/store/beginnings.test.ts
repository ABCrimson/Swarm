import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { DomainEvent } from "#lib/event-bus";
import { foldLog } from "#lib/recorder/recording";
import { keepLeavers, noteBeginning, noteName, useBeginnings } from "#store/beginnings";
import type { Worker } from "#store/types";
import { useWorkerStore } from "#store/workers";

/** Opens `thread`, whose own read tells that it is called `name`. */
function open(thread: string, name = thread): void {
  const payload = { workerId: thread, name };
  const spawned: DomainEvent = { seq: 1, ts: 1, type: "worker_spawned", payload };
  noteBeginning(thread, foldLog([spawned]));
}
const kept = () => useBeginnings.getState().threads;

describe("noteBeginning", () => {
  beforeEach(() => useBeginnings.setState({ threads: new Map() }));

  it("keeps the 1,000 threads that were open last", () => {
    for (let i = 0; i < 1500; i++) open(`t${i}`);
    expect([...kept().keys()]).toEqual(Array.from({ length: 1000 }, (_, i) => `t${i + 500}`));
  });

  it("counts a thread as open whenever it is opened, also when that tells nothing new", () => {
    open("again");
    for (let i = 0; i < 999; i++) open(`t${i}`);
    open("again");
    open("last");
    expect(kept().size).toBe(1000);
    expect(kept().get("again")).toMatchObject({ name: "again" });
    expect(kept().has("t0")).toBe(false);
  });

  it("counts one that tells something new as open last too", () => {
    open("t0");
    open("t1");
    open("t0", "Renamed");
    expect([...kept().keys()]).toEqual(["t1", "t0"]);
    expect(kept().get("t0")?.name).toBe("Renamed");
  });

  it("tells its readers nothing when nothing is new", () => {
    open("t0");
    open("t1");
    const heard = vi.fn();
    const leave = useBeginnings.subscribe(heard);
    open("t0");
    expect(heard).not.toHaveBeenCalled();
    open("t0", "Renamed");
    expect(heard).toHaveBeenCalledOnce();
    leave();
  });

  it("does not keep one that is longer than 16 KB, nor lets go of what it had", () => {
    open("t0");
    open("t0", "x".repeat(16_384));
    open("t1", "x".repeat(16_384));
    expect([...kept()]).toEqual([["t0", expect.objectContaining({ name: "t0" })]]);
    open("t1", "x".repeat(15_000));
    expect(kept().has("t1")).toBe(true);
  });
});

describe("noteName", () => {
  it("names a thread that has no name yet, and leaves the one that is known", () => {
    useBeginnings.setState({ threads: new Map() });
    noteName("t0", "Tides");
    noteName("t0", "Buoys");
    expect([...kept()]).toEqual([["t0", expect.objectContaining({ name: "Tides" })]]);
  });
});

describe("keepLeavers", () => {
  const worker = (id: string, more: Partial<Worker> = {}): Worker => ({
    id,
    state: "running",
    startedAt: "2026-12-24T12:00:00Z",
    ...more,
  });
  beforeEach(() => {
    useBeginnings.setState({ threads: new Map() });
    useWorkerStore.setState({ workers: new Map() });
    onTestFinished(keepLeavers());
  });

  it("keeps what the list said of a worker that leaves it, and nothing of one that stays", () => {
    const place = {
      worktreePath: "/trees/a",
      branch: "swarm/a",
      repoRoot: "/src/tides",
      baseCommit: "31aec66",
    };
    const { addWorker, removeWorker } = useWorkerStore.getState();
    addWorker(worker("a", { name: "Tides", ...place }));
    addWorker(worker("b", { name: "Buoys" }));
    expect(kept().size).toBe(0);
    removeWorker("a");
    expect([...kept().keys()]).toEqual(["a"]);
    const { worktreePath, ...rest } = place;
    expect(kept().get("a")).toMatchObject({ name: "Tides", root: worktreePath, ...rest });
  });

  it("takes nothing from what the thread's own read told", () => {
    open("a", "Tides");
    const { addWorker, removeWorker } = useWorkerStore.getState();
    addWorker(worker("a", { branch: "swarm/a" }));
    removeWorker("a");
    expect(kept().get("a")).toMatchObject({ name: "Tides", branch: "swarm/a", kind: "terminal" });
  });
});
