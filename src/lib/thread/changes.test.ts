// The two reads of what a thread changed, against a mocked Tauri `invoke`: what each one sends,
// and that a server which cannot say, a failure and an odd answer never read as "nothing changed".

import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ChangedFile,
  type WorkerChanges,
  workerChanges,
  workerFileDiff,
} from "#lib/thread/changes";

const WORKER_UUID = "550e8400-e29b-41d4-a716-446655440000";

beforeEach(() => {
  vi.mocked(tauriInvoke).mockReset();
  vi.stubGlobal("isTauri", true);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("workerChanges and workerFileDiff", () => {
  const FILE: ChangedFile = {
    path: "src/a.ts",
    previousPath: null,
    status: "modified",
    insertions: null,
    deletions: 2,
    binary: false,
    untracked: false,
    withheld: null,
  };
  const CHANGES: WorkerChanges = {
    baseCommit: "a".repeat(40),
    headCommit: null,
    files: [FILE],
    notCompared: [{ path: "vendor/lib", why: "A Submodule, With A History Of Its Own" }],
    truncated: true,
    whyTruncated: "New Files Are Only Listed With Git 2.55 Or Newer",
  };

  it("hands on what the server says, and what it did not count as null", async () => {
    vi.mocked(tauriInvoke).mockResolvedValueOnce(CHANGES);
    await expect(workerChanges(WORKER_UUID)).resolves.toEqual(CHANGES);
    expect(tauriInvoke).toHaveBeenLastCalledWith("worker_changes", { workerId: WORKER_UUID });

    vi.mocked(tauriInvoke).mockResolvedValueOnce({ patch: "@@", truncated: false });
    await expect(workerFileDiff(WORKER_UUID, "src/a.ts")).resolves.toEqual({
      patch: "@@",
      truncated: false,
    });
    expect(tauriInvoke).toHaveBeenLastCalledWith("worker_file_diff", {
      workerId: WORKER_UUID,
      path: "src/a.ts",
    });
  });

  it("is null for an old server, and rejects with the reason for everything else", async () => {
    vi.mocked(tauriInvoke).mockRejectedValueOnce('Unknown Command: "worker_changes".');
    await expect(workerChanges(WORKER_UUID)).resolves.toBeNull();
    vi.mocked(tauriInvoke).mockRejectedValueOnce('Unknown Command: "worker_file_diff".');
    await expect(workerFileDiff(WORKER_UUID, "a")).resolves.toBeNull();
    const gone = "This Thread's Worktree Is Gone, So Its Files Cannot Be Compared.";
    vi.mocked(tauriInvoke).mockRejectedValueOnce(gone);
    await expect(workerChanges(WORKER_UUID)).rejects.toBe(gone);
  });

  it.each(["files", "notCompared"])(
    "refuses an answer without its %s, which would read as nothing changed",
    async (list) => {
      vi.mocked(tauriInvoke).mockResolvedValueOnce({ ...CHANGES, [list]: undefined });
      await expect(workerChanges(WORKER_UUID)).rejects.toThrow(
        "Worker Changes Returned An Unexpected Shape.",
      );
    },
  );
});
