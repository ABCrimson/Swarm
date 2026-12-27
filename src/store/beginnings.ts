// What this window learned of the beginning of each thread that was open: a thread's own read may
// have it where the shared log, of which the list is made, has not. The events of a thread are let
// go when others are read; this stays for as long as the window lives.

import { create } from "zustand";
import type { Recording } from "#lib/recorder/recording";
import { type Beginning, beginningOf } from "#lib/thread/beginning";

/** So many threads, those that were open last. */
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
  const { threads: known } = useBeginnings.getState();
  const kept = known.get(thread);
  const spawn = lane.spawn === null ? undefined : log.find(lane.spawn);
  const beginning = beginningOf(lane, spawn?.originWorker ?? null, kept);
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
