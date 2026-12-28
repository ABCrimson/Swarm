// What this window learned of the beginning of each thread that was open, or whose worker left the
// list of workers: the shared log, of which the list of threads is made, may have nothing of it.
// The events of a thread are let go when others are read; this stays for as long as the window lives.

import { create } from "zustand";
import type { Recording } from "#lib/recorder/recording";
import { type Beginning, beginningOf, NOTHING } from "#lib/thread/beginning";
import type { Worker } from "#store/types";
import { useWorkerStore } from "#store/workers";

/** So many threads, those that were open, or had a worker, last. */
const MOST = 1000;
/** One beginning is some names and folders. One that is longer than this, as JSON, is not kept. */
const LONGEST = 16_384;

/** The one that was open last is the last. */
export const useBeginnings = create<{ readonly threads: Map<string, Beginning> }>()(() => ({
  threads: new Map(),
}));

/** Keeps what `recording` tells of the beginning of `thread`, with what was known of it before. */
export function noteBeginning(thread: string, { lanes, log }: Recording): void {
  const lane = lanes.get(thread);
  if (lane === undefined) return;
  const kept = useBeginnings.getState().threads.get(thread);
  const spawn = lane.spawn === null ? undefined : log.find(lane.spawn);
  keep(thread, beginningOf(lane, spawn?.originWorker ?? null, kept));
}

/** Keeps that `thread` is called `name`, by its start: nothing else of it, or its row would go to another group. */
export function noteName(thread: string, name: string): void {
  const kept = useBeginnings.getState().threads.get(thread) ?? NOTHING;
  keep(thread, { ...kept, name: kept.name ?? name });
}

/** Keeps what the list of workers said of one that has left it. */
function noteWorker({ id, name, worktreePath, branch, repoRoot, baseCommit }: Worker): void {
  const kept = useBeginnings.getState().threads.get(id) ?? NOTHING;
  keep(id, {
    ...kept,
    name: name ?? kept.name,
    root: worktreePath ?? kept.root,
    inHome: worktreePath === undefined && kept.inHome,
    branch: branch ?? kept.branch,
    repoRoot: repoRoot ?? kept.repoRoot,
    baseCommit: baseCommit ?? kept.baseCommit,
  });
}

/**
 * Notes each worker that leaves the list, until the answer is called: a server that was started
 * again has none of those it had, and the loaded log may hold nothing of a thread that began long
 * ago. The list of threads keeps whoever is noted here.
 */
export const keepLeavers = (): (() => void) =>
  useWorkerStore.subscribe(({ workers }, { workers: before }) => {
    if (workers === before) return;
    for (const [id, worker] of before) if (!workers.has(id)) noteWorker(worker);
  });

function keep(thread: string, beginning: Beginning): void {
  const { threads: known } = useBeginnings.getState();
  const kept = known.get(thread);
  const text = JSON.stringify(beginning);
  if (text.length > LONGEST) return;
  if (kept !== undefined && text === JSON.stringify(kept)) {
    // It was open last now, which is no news for a reader.
    known.delete(thread);
    known.set(thread, kept);
    return;
  }
  const threads = new Map(known);
  threads.delete(thread);
  threads.set(thread, beginning);
  const [oldest] = threads.keys();
  if (threads.size > MOST && oldest !== undefined) threads.delete(oldest);
  useBeginnings.setState({ threads });
}
