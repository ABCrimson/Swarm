import { type RefObject, useEffect, useState } from "react";
import { type RailGroup, sameGroups, stillThere } from "#lib/thread/rail";
import type { ThreadRow } from "#lib/thread/threads";

/** A pointer that has not moved for this long rests, and is not on its way to a row. */
const RESTS_AFTER_MS = 1500;
/** The second press of a double one comes sooner than this. */
const PRESSED_FOR_MS = 500;

/**
 * The list as it may be drawn now. While a pointer moves over it, holds a
 * button, or pressed one a moment ago, the list stands as it stood: no row
 * comes, goes or changes its place under it, and a question that was answered
 * keeps its room. So it does for as long as the caller says `hold`. Only a
 * thread that is gone leaves. What the rows say of themselves goes on. `letGo`
 * ends the pointer's hold at once, for what a person did to the list.
 */
export function useSteadyList(
  next: readonly RailGroup[],
  rows: ReadonlyMap<string, ThreadRow>,
  listRef: RefObject<HTMLElement | null>,
  hold = false,
): { readonly groups: readonly RailGroup[]; readonly letGo: () => void } {
  const [busy, setBusy] = useState(false);
  const [shown, setShown] = useState(next);
  const wanted = busy || hold ? stillThere(shown, rows) : next;
  const groups = sameGroups(shown, wanted) ? shown : wanted;
  if (groups !== shown) setShown(groups);

  useEffect(() => {
    const list = listRef.current;
    if (list === null) return;
    const listening = new AbortController();
    const { signal } = listening;
    let down = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const holdFor = (ms: number): void => {
      clearTimeout(timer);
      setBusy(true);
      timer = setTimeout(() => setBusy(false), ms);
    };
    const up = (): void => {
      if (!down) return;
      down = false;
      holdFor(PRESSED_FOR_MS);
    };
    list.addEventListener(
      "pointerdown",
      () => {
        down = true;
        clearTimeout(timer);
        setBusy(true);
      },
      { signal },
    );
    list.addEventListener("pointermove", () => !down && holdFor(RESTS_AFTER_MS), { signal });
    list.addEventListener(
      "pointerleave",
      // A finger that is lifted leaves too, right after its press.
      ({ pointerType }) => !down && pointerType !== "touch" && holdFor(0),
      { signal },
    );
    // A button may come up anywhere, or never here.
    for (const type of ["pointerup", "pointercancel", "blur"]) {
      window.addEventListener(type, up, { signal });
    }
    return () => {
      listening.abort();
      clearTimeout(timer);
      setBusy(false);
    };
  }, [listRef]);

  return { groups, letGo: () => setBusy(false) };
}
