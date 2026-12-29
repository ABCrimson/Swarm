import { type RefObject, useLayoutEffect } from "react";

/** The box of a tile's message. A question that asks why it is denied, and a queued message that is changed, have one of their own, before it. */
const MESSAGE = "textarea:not([data-ask] *, .queued-edit *)";

export const SELECTED_TAB = '[role="tab"][aria-selected="true"]';

/** What has the focus of a panel that covers its tile: the selected tab, or the way back while the tabs are still being read. */
const COVERS = `.panel ${SELECTED_TAB}, .panel[data-late] > .panel-head > .back`;

/**
 * That of the panel that covers `from`: an open one covers its whole tile in a window of one column, and
 * else what stands under it at the far side of a narrow tile (spine.css). Null where none does.
 */
export function coverOf(from: Element | null): HTMLElement | null {
  const tile = from?.closest("[data-tile]");
  const panel = tile?.querySelector(".panel");
  if (!from || !panel) return null;
  const narrow = globalThis.matchMedia?.("(width < 760px)").matches ?? false;
  const under = (): boolean =>
    !panel.contains(from) && from.getBoundingClientRect().left > panel.getBoundingClientRect().left;
  return narrow || under() ? (tile?.querySelector<HTMLElement>(COVERS) ?? null) : null;
}

/**
 * Gives the focus to the tile that `from` stands in: to its message box, or to
 * its transcript where it has none, or where a finger is what presses and the
 * box would raise a keyboard over the thread. A panel that covers both has it.
 */
export function focusTile(from: Element | null): void {
  const coarse = globalThis.matchMedia?.("(pointer: coarse)").matches ?? false;
  focusPart(from, coarse ? null : MESSAGE);
}

/** Gives the focus to what `tile` waits for: the question it asks, else as {@link focusTile}. */
export function enterTile(tile: Element | null): void {
  const question = tile?.querySelector<HTMLElement>("[data-ask] .exact");
  if (question) question.focus({ preventScroll: true });
  else focusTile(tile);
}

/** Gives the focus to the title of the view that is on screen, if one is; tells whether it did. The others are hidden by their `<Activity>`. */
export function focusView(from: ParentNode | null | undefined): boolean {
  const title = from?.querySelector<HTMLElement>('[data-view]:not([style*="display: none"]) h1');
  title?.focus({ preventScroll: true });
  return title != null;
}

/** A text box that lost the focus with its question, and what had the focus after it. */
interface Left {
  readonly question: string;
  readonly selection: readonly [start: number, end: number];
  readonly to: Element | null;
  readonly typed: string | null;
}
let left: Left | null = null;

const typedIn = (element: Element | null): string | null =>
  element instanceof HTMLTextAreaElement ? element.value : null;

/** Notes that the focus went from `box` to where it is now, for {@link giveBack}. */
export function leaveBox(question: string, box: HTMLTextAreaElement): void {
  const to = document.activeElement;
  const selection = [box.selectionStart, box.selectionEnd] as const;
  left = { question, selection, to, typed: typedIn(to) };
}

/**
 * Gives `box` the focus that the last box of the same question had, where nobody
 * has done anything with it since. The card of a question is made anew when an
 * answer did not go out, and when the log takes the question over.
 */
function giveBack(question: string, box: HTMLTextAreaElement): void {
  if (left?.question !== question) return;
  const { to, typed, selection } = left;
  left = null;
  if (document.activeElement !== to || typedIn(to) !== typed) return;
  box.focus({ preventScroll: true });
  box.setSelectionRange(...selection);
}

function focusPart(from: Element | null, first: string | null): void {
  const tile = from?.closest("[data-tile]");
  // Two questions, not one selector: the transcript comes first in the document.
  const box = first === null ? null : tile?.querySelector<HTMLElement>(first);
  const to = coverOf(from) ?? box ?? tile?.querySelector<HTMLElement>('[role="log"]');
  to?.focus({ preventScroll: true });
}

/**
 * For the message box, which leaves when the thread ends: the transcript of its tile gets the focus
 * that `leavingRef` had. It goes before the box does, because the row of the thread moves in the same
 * moment, and the rail takes a focus that is nowhere.
 */
export function useLeaveToTranscript(leavingRef: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const leaving = leavingRef.current;
    return () => {
      if (leaving?.contains(document.activeElement)) focusPart(leaving, null);
    };
  }, [leavingRef]);
}

/**
 * For a part of a tile that can leave while it holds the focus: a question that
 * ends by itself, a button that its own press takes away. The focus would drop
 * to `<body>`; it goes to the tile instead, or from within a panel to its
 * selected tab: who reads there goes on there. A layout effect's cleanup runs
 * before the part leaves the document, while the focus is still in it.
 *
 * Whoever types in a text box of that part gets the transcript, where no tab is: the
 * rest of the sentence would stand in the message box, and its Enter would send it.
 * The next part of the same `question` gives it back.
 */
export function useHandOff(leavingRef: RefObject<HTMLElement | null>, question = ""): void {
  useLayoutEffect(() => {
    const leaving = leavingRef.current;
    const box = leaving?.querySelector("textarea");
    if (box) giveBack(question, box);
    return () => {
      const holder = document.activeElement;
      if (leaving?.contains(holder) !== true) return;
      const isBox = holder instanceof HTMLTextAreaElement;
      const tab = leaving.closest(".panel")?.querySelector<HTMLElement>(SELECTED_TAB);
      if (tab) tab.focus({ preventScroll: true });
      else if (isBox) focusPart(leaving, null);
      else focusTile(leaving);
      if (isBox) leaveBox(question, holder);
    };
  }, [leavingRef, question]);
}
