// What a thread changed: its worktree beside the commit it began at, and one file's patch.
//
// These two reads stand here and not in `#lib/tauri`, so that they arrive with the thread view
// and cost the first screen nothing.

import * as z from "zod";
import { hasTransport, invoke, parseResponse } from "#lib/tauri";

/** One file that differs from the commit the thread began at (Rust's `ChangedFile`). */
export interface ChangedFile {
  readonly path: string;
  /** Its path where the thread began, for a renamed file. */
  readonly previousPath: string | null;
  readonly status: "added" | "modified" | "deleted" | "renamed";
  /** Null when the lines were not counted. Never read as 0. */
  readonly insertions: number | null;
  readonly deletions: number | null;
  readonly binary: boolean;
  readonly untracked: boolean;
  /** Why its contents are not shown; null when {@link workerFileDiff} can be asked for them. */
  readonly withheld: string | null;
}

/** The lines of `files` that were counted together, and of how many files they are. */
export function linesOf(files: readonly Pick<ChangedFile, "insertions" | "deletions">[]): {
  readonly insertions: number;
  readonly deletions: number;
  readonly known: number;
} {
  const sum = { insertions: 0, deletions: 0, known: 0 };
  for (const { insertions, deletions } of files) {
    if (insertions === null || deletions === null) continue;
    sum.insertions += insertions;
    sum.deletions += deletions;
    sum.known += 1;
  }
  return sum;
}

/** A path of the worktree that was not compared with anything (Rust's `NotCompared`). */
interface NotCompared {
  readonly path: string;
  /** Why, for a person to read. */
  readonly why: string;
}

/** What a worktree holds now, beside the commit it began at (Rust's `WorkerChanges`). */
export interface WorkerChanges {
  readonly baseCommit: string;
  /** Null on a branch that has no commit. */
  readonly headCommit: string | null;
  readonly files: readonly ChangedFile[];
  /** What may differ and was not looked at: an empty `files` does not say that these are as they were. */
  readonly notCompared: readonly NotCompared[];
  /** More files differ, or may differ, than are listed here. */
  readonly truncated: boolean;
  /** Why, for a person to read, when they can do something about it; null otherwise. */
  readonly whyTruncated: string | null;
}

const LinesSchema = z.int().nonnegative().nullable();

const ChangedFileSchema = z.object({
  path: z.string(),
  previousPath: z.string().nullable(),
  status: z.enum(["added", "modified", "deleted", "renamed"]),
  insertions: LinesSchema,
  deletions: LinesSchema,
  binary: z.boolean(),
  untracked: z.boolean(),
  withheld: z.string().nullable(),
});

const WorkerChangesSchema = z.object({
  baseCommit: z.string(),
  headCommit: z.string().nullable(),
  files: z.array(ChangedFileSchema),
  notCompared: z.array(z.object({ path: z.string(), why: z.string() })),
  truncated: z.boolean(),
  whyTruncated: z.string().nullable(),
});

const FileDiffSchema = z.object({ patch: z.string(), truncated: z.boolean() });

/**
 * The answer of `cmd`; null without a backend transport, and from a server too old to know it.
 * The desktop's contract test finds a command's caller by its name in a call of this function,
 * and looks for such a function only in the file that calls it.
 */
async function invokeKnown(cmd: string, args: Record<string, unknown>): Promise<unknown> {
  if (!hasTransport()) return null;
  try {
    return await invoke(cmd, args);
  } catch (err) {
    if (typeof err === "string" && err.startsWith("Unknown Command:")) return null;
    throw err;
  }
}

/**
 * The files that differ between a thread's worktree and the commit it began at, also after the
 * thread has ended (Rust's `worker_changes`). Null from a server that cannot say: one too old for
 * the command, or none at all. Rejects with the reason when the two cannot be compared.
 */
export async function workerChanges(workerId: string): Promise<WorkerChanges | null> {
  const raw = await invokeKnown("worker_changes", { workerId });
  if (raw == null) return null;
  return parseResponse(WorkerChangesSchema, raw, "Worker Changes Returned An Unexpected Shape.");
}

/**
 * The patch of one file that {@link workerChanges} lists, by its listed `path` (Rust's
 * `worker_file_diff`). Null as there. Rejects with the reason when the file is not shown.
 */
export async function workerFileDiff(
  workerId: string,
  path: string,
): Promise<{ readonly patch: string; readonly truncated: boolean } | null> {
  const raw = await invokeKnown("worker_file_diff", { workerId, path });
  if (raw == null) return null;
  return parseResponse(FileDiffSchema, raw, "Worker File Diff Returned An Unexpected Shape.");
}
