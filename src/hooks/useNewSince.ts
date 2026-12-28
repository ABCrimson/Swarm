import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { Boundary } from "#lib/thread/spine";
import type { ThreadRow } from "#lib/thread/threads";

/** The log of a window that slept catches up after the window is there: what comes then came before it. */
const CATCHES_UP_MS = 5000;

/** Null in a thread that nobody has left yet: all of it is as new as the rest. */
function boundaryOf({ facts: { seenSeq, seenAt } }: ThreadRow, upTo: number): Boundary | null {
  return seenSeq > 0 && seenAt !== null ? { seen: seenSeq, at: seenAt, upTo } : null;
}

/** The newest event of the thread that was open when the window was hidden, or the classic view came. */
interface Left {
  readonly id: string;
  readonly newest: number;
}

/**
 * What had come since `thread` was last left. It is decided once, when the thread
 * is opened: what comes under the reader's eyes is not new to them. Whoever comes
 * back, to the window or from the classic view (`<Activity>`), is asked for once
 * more, and the line stays when nothing came. `ready` says that the log and what
 * was seen are both read, and `newest` is the last event of the thread that is
 * here: its row knows only the shared log, which may hold none of an old one.
 */
export function useNewSince(thread: ThreadRow, ready: boolean, newest: number): Boundary | null {
  const { id } = thread;
  const [kept, setKept] = useState<{ id: string; boundary: Boundary | null } | null>(null);
  /** Set for as long as what comes may have come while nobody looked. */
  const [back, setBack] = useState<Left | null>(null);
  const now = ready ? boundaryOf(thread, newest) : null;
  const was = kept?.id === id ? kept.boundary : null;
  if (ready && kept?.id !== id) setKept({ id, boundary: now });
  else if (
    back?.id === id &&
    now !== null &&
    // Until the leaving itself is written down, `seen` is that of an earlier one.
    now.seen >= back.newest &&
    now.upTo > now.seen &&
    (was?.seen !== now.seen || was.upTo !== now.upTo)
  ) {
    setKept({ id, boundary: now });
  }
  const leftRef = useRef<Left | null>(null);
  const leave = useEffectEvent(() => {
    leftRef.current = { id, newest };
  });
  useEffect(() => {
    let late: ReturnType<typeof setTimeout> | undefined;
    const comeBack = (): void => {
      clearTimeout(late);
      setBack(leftRef.current);
      late = setTimeout(() => setBack(null), CATCHES_UP_MS);
    };
    const turned = (): void => {
      if (document.visibilityState === "visible") comeBack();
      else leave();
    };
    if (leftRef.current !== null) comeBack();
    document.addEventListener("visibilitychange", turned);
    return () => {
      clearTimeout(late);
      document.removeEventListener("visibilitychange", turned);
      leave();
    };
  }, []);
  return kept?.id === id ? kept.boundary : null;
}
