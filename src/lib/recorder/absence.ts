// When the person was last away: the one thing the recorder needs that the log
// does not hold. It is told by when the app's window was last in view.
//
// The record is one `localStorage` key, because the write has to be done when
// the handler returns (a closing window waits for no IPC), and because both
// the desktop webview and a `swarmd` tab have it. It is per browser on
// purpose: another tab or machine is another pair of eyes.
//
// The moment of leaving is not always announced. A desktop window that closes
// fires no `pagehide`, a machine that sleeps fires nothing, and WebView2 calls
// a minimized window visible, because the shell does not tell it otherwise. So
// the time is also noted while the window is in view, and the last note stands.

import * as z from "zod";

const KEY = "swarm.recorder.absence";
/** Shorter than this the window was only out of the way, and the last real absence stands. */
const AWAY_FROM_MS = 5 * 60_000;
const NOTE_EVERY_MS = 30_000;
/**
 * Windows parks a minimized window 32,000 device pixels up and to the left:
 * past this in CSS pixels at any scale it offers, and past any display.
 */
const PARKED_BEFORE_PX = -5000;

export interface Absence {
  readonly left: number;
  readonly back: number;
}

const RecordSchema = z.object({
  /** When the window was last known to be in view. */
  seen: z.int().optional(),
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

function inView(): boolean {
  const parked = window.screenX < PARKED_BEFORE_PX && window.screenY < PARKED_BEFORE_PX;
  return document.visibilityState === "visible" && !parked;
}

/** The window is in view now; a long time since it last was is an absence. */
function note(): void {
  const { seen, left, back } = read();
  const now = Date.now();
  const last =
    seen !== undefined && now - seen >= AWAY_FROM_MS ? { left: seen, back: now } : { left, back };
  write({ ...last, seen: now });
  if (last.left === undefined || last.back === undefined) return;
  if (current?.left === last.left && current.back === last.back) return;
  current = { left: last.left, back: last.back };
  for (const listener of listeners) listener();
}

/**
 * Keeps the record until the returned function is called; the app root runs it
 * once, whatever page is open. A start counts as a return, so closing the
 * window at night and opening it in the morning is an absence too.
 */
export function watchAbsence(): () => void {
  let here = inView();
  const look = () => {
    // The change itself is the last moment of the view it ends.
    const was = here;
    here = inView();
    if (here || was) note();
  };
  const leave = () => {
    if (here) note();
    here = false;
  };
  if (here) note();
  const timer = setInterval(() => {
    here = inView();
    if (here) note();
  }, NOTE_EVERY_MS);
  document.addEventListener("visibilitychange", look);
  // Minimizing takes the focus before it moves the window, and restoring gives it back.
  window.addEventListener("blur", look);
  window.addEventListener("focus", look);
  window.addEventListener("pagehide", leave);
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", look);
    window.removeEventListener("blur", look);
    window.removeEventListener("focus", look);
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
