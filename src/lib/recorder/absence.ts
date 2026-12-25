// When the person was last away: the one thing the recorder needs that the log
// does not hold. The app's window tells it by being hidden and shown again.
//
// The record is one `localStorage` key, because the write has to be done when
// the handler returns (a closing window waits for no IPC), and because both
// the desktop webview and a `swarmd` tab have it. It is per browser on
// purpose: another tab or machine is another pair of eyes.

import * as z from "zod";

const KEY = "swarm.recorder.absence";
/** Shorter than this the window was only out of the way, and the last real absence stands. */
const AWAY_FROM_MS = 5 * 60_000;

export interface Absence {
  readonly left: number;
  readonly back: number;
}

const RecordSchema = z.object({
  /** When the window was hidden, while nothing has shown it since. */
  hidden: z.int().optional(),
  left: z.int().optional(),
  back: z.int().optional(),
});
type AwayRecord = z.output<typeof RecordSchema>;

const listeners = new Set<() => void>();
let current: Absence | null = null;

function read(): AwayRecord {
  try {
    const parsed = RecordSchema.safeParse(JSON.parse(localStorage.getItem(KEY) ?? "{}"));
    return parsed.success ? parsed.data : {};
  } catch {
    // Storage that is blocked or holds something else: no absence is known.
    return {};
  }
}

function write(record: AwayRecord): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(record));
  } catch {
    // Blocked storage loses the record at the next start, and nothing else.
  }
}

function leave(): void {
  const { hidden: _, ...last } = read();
  write({ ...last, hidden: Date.now() });
}

function comeBack(): void {
  const { hidden, left, back } = read();
  const now = Date.now();
  const next =
    hidden !== undefined && now - hidden >= AWAY_FROM_MS
      ? { left: hidden, back: now }
      : { left, back };
  if (hidden !== undefined) write(next);
  if (next.left === undefined || next.back === undefined) return;
  if (current?.left === next.left && current.back === next.back) return;
  current = { left: next.left, back: next.back };
  for (const listener of listeners) listener();
}

/**
 * Keeps the record until the returned function is called; the app root runs it
 * once, whatever page is open. A start counts as a return, so closing the
 * window at night and opening it in the morning is an absence too.
 */
export function watchAbsence(): () => void {
  const onChange = () => {
    if (document.visibilityState === "hidden") leave();
    else comeBack();
  };
  document.addEventListener("visibilitychange", onChange);
  // A webview that closes with its window may never report itself hidden.
  window.addEventListener("pagehide", leave);
  if (document.visibilityState === "visible") comeBack();
  return () => {
    document.removeEventListener("visibilitychange", onChange);
    window.removeEventListener("pagehide", leave);
  };
}

export function lastAbsence(): Absence | null {
  return current;
}

export function onAbsence(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
