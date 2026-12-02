import { useStore } from "jotai";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "#components/ui/Button";
import {
  type ApprovalChoice,
  getPendingToolApprovals,
  resolveToolApproval,
  subscribeToolApprovals,
  type ToolApprovalRequest,
} from "#lib/tools";
import { commandPaletteOpenAtom } from "#store/ui";
import { ApprovalArgList, ApprovalBlockedReason, useApprovalReview } from "./ApprovalArgs.tsx";

/**
 * The band between the transcript and the message box. It may shrink to
 * nothing but its fixed rows, and scrolls itself only below that.
 */
const PROMPT_LIST =
  "scroll-area m-0 flex min-h-0 min-w-0 flex-col overflow-y-auto border-0 border-t border-[oklch(0.45_0.12_75)] bg-[oklch(0.14_0.04_75/0.6)] px-4 pt-2.5";

const ROW = "m-0 flex min-h-0 min-w-0 flex-1 flex-col border-0 p-0";

const HEADING =
  "flex shrink-0 items-baseline gap-2 text-[13px] leading-normal text-[oklch(0.88_0.03_220)]";

/**
 * The band's 10 px under the buttons is the actions row's own padding, not
 * the band's: when the band scrolls, the row (`ROW`) has shrunk and the
 * actions overflow it, so only padding inside that overflow can be scrolled
 * to. The buttons' scroll margin makes Tab scroll that far, so a focused
 * button keeps its ring, which lies outside its box, in view.
 */
const ACTIONS = "mt-1.5 flex shrink-0 flex-wrap gap-2 pb-2.5 *:scroll-mb-2.5";

const COUNTER =
  "ml-auto shrink-0 font-sans text-(length:--text-sm) whitespace-nowrap text-fg-dim tabular-nums";

/**
 * Only the arguments scroll. `1lh` is one 18 px argument line, so the floor
 * is one whole row with its `py-1` and never more than the content.
 * `-mx-4 px-4` puts the inset focus ring on the band's edges and the
 * scrollbar in the transcript's column. `.approval-args` fades the last line
 * while more lies below (components.css).
 */
const ARGS_SCROLLER =
  "approval-args scroll-area -mx-4 mt-1 min-h-[calc(1lh+0.5rem)] shrink overflow-y-auto px-4 text-[12px] leading-normal -outline-offset-2";

/**
 * How long a newly shown call answers nothing. One call shows at a time, so
 * answering one puts the next call's buttons where the pointer and the
 * keyboard already are: without this, a double click, a key repeat or a
 * click aimed at what was there before would answer a call nobody has read.
 * Browser permission prompts arm their buttons after a delay for the same
 * reason.
 */
const ARMING_DELAY_MS = 500;

/**
 * Whether the shown call has been on screen for `ARMING_DELAY_MS`. False at
 * mount, and the row is keyed by the call, so every new call starts unarmed.
 * The delay counts from the frame after the first one that paints the call
 * (two animation frames), not from the commit, so a long task between the
 * commit and the paint, or a slow layout of a long call, takes nothing off
 * the time the call is on screen and unanswerable. It fails closed: a frame
 * or a timer that never comes (a hidden document runs no frames) arms
 * nothing, and an unmount cancels both. A hidden `<Activity>` (PageHost's
 * pages, Tabs' panels) runs the cleanup too, which disarms the call, so it is
 * unarmed again for `ARMING_DELAY_MS` each time its page is shown. The same
 * restart runs when the window regains focus or the document becomes
 * visible: the click that brings an unfocused window forward lands on
 * whatever is under the pointer, so browser permission prompts restart their
 * delay on focus too. Focus moving inside the page is not a window focus
 * event, and a document going hidden leaves the call as it is. It runs too
 * when any `<dialog>` fires `cancel` or `close`, and when the command palette
 * closes: a call that arrives under a modal dialog or the palette arms behind
 * it, and the press that dismisses it (a backdrop click, Escape, a palette
 * item chosen over the buttons) would otherwise reach a button nobody could
 * read. The palette is a Radix dialog, not a `<dialog>`, and fires neither
 * event, so its open atom is watched instead. `cancel` comes before the
 * second click of a double click on the backdrop where the engine has
 * `closedby`; `close` is queued and arrives up to a frame later, so a press
 * between a `close()` call (a dialog's own button, or the backdrop fallback
 * where `closedby` is missing) and that event is not covered. A button that has
 * focus when a restart disables it loses focus to the page, and it does not
 * come back on arming; Tab continues from the button's place.
 *
 * `armed` draws the buttons; `armedNow` is the arming at this moment, which
 * an answer and a press read. A restart from outside an input event renders
 * late: modern-cmdk runs a clicked item's command, which closes the palette,
 * in its own animation-frame batch, and in WebKit the buttons stayed drawn
 * enabled for tens of milliseconds after it, long enough for a second click
 * to answer.
 */
function useArmed(): { readonly armed: boolean; readonly armedNow: React.RefObject<boolean> } {
  const store = useStore();
  const [armed, setArmed] = useState(false);
  const armedNow = useRef(false);
  useEffect(() => {
    let frame: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const disarm = (): void => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      clearTimeout(timer);
      armedNow.current = false;
      setArmed(false);
    };
    const restart = (): void => {
      disarm();
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          timer = setTimeout(() => {
            armedNow.current = true;
            setArmed(true);
          }, ARMING_DELAY_MS);
        });
      });
    };
    const onVisibility = (): void => {
      if (document.visibilityState === "visible") restart();
    };
    restart();
    window.addEventListener("focus", restart);
    document.addEventListener("visibilitychange", onVisibility);
    // A dialog's cancel and close do not bubble, so they are captured.
    document.addEventListener("cancel", restart, true);
    document.addEventListener("close", restart, true);
    const unsubscribePalette = store.sub(commandPaletteOpenAtom, () => {
      if (!store.get(commandPaletteOpenAtom)) restart();
    });
    return () => {
      window.removeEventListener("focus", restart);
      document.removeEventListener("visibilitychange", onVisibility);
      document.removeEventListener("cancel", restart, true);
      document.removeEventListener("close", restart, true);
      unsubscribePalette();
      disarm();
    };
  }, [store]);
  return { armed, armedNow };
}

/**
 * The scroll hold on Allow. `seen` is true once both 1 px corners of `end`
 * (laid over the list's last pixel row: a zero-height row on a fractional
 * clip edge never intersects) have been on screen at once since the last Show All
 * growth (`grown`), judged by an IntersectionObserver with no root, so every
 * clip counts; it stays true when scrolled back. No observer runs
 * while a value is shown cut (`whole` false: a cut list's end is not the
 * value's) or without IntersectionObserver, so the hold stays on. `known` is
 * true while a value is cut, without IntersectionObserver, or once the
 * current content's first observation has arrived; it is false from mount
 * for a call with nothing cut and from each growth that leaves nothing cut,
 * until that observation, so the hold's sentence waits and arguments that
 * fit never flash it.
 */
function useEndSeen(grown: number, whole: boolean) {
  const end = useRef<HTMLDivElement>(null);
  const [seenAt, setSeenAt] = useState<number | null>(null);
  // The `grown` count of the last observation, so a growth waits for its own.
  const [observedAt, setObservedAt] = useState<number | null>(null);
  useEffect(() => {
    const edge = end.current;
    if (!whole || edge === null || typeof IntersectionObserver !== "function") return;
    const corners = [...edge.children];
    // Each corner's latest entry: the row counts as seen only while both are on screen at once.
    const onScreen = new Map<Element, boolean>();
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) onScreen.set(entry.target, entry.isIntersecting);
      if (onScreen.size < corners.length) return;
      setObservedAt(grown);
      if (![...onScreen.values()].every(Boolean)) return;
      setSeenAt(grown);
      observer.disconnect();
    });
    for (const corner of corners) observer.observe(corner);
    return () => observer.disconnect();
  }, [grown, whole]);
  return {
    seen: seenAt === grown,
    known: !whole || observedAt === grown || typeof IntersectionObserver !== "function",
    end,
  };
}

function ApprovalRow({
  request,
  waiting,
  takeFocus,
  onHandOff,
}: {
  readonly request: ToolApprovalRequest;
  /** How many other calls wait behind this one. */
  readonly waiting: number;
  /** Focus the arguments (the heading when there are none) on mount: the previous call was answered while focus was in its row or on nothing. */
  readonly takeFocus: boolean;
  /** Called after an answer given while focus was in this row or on nothing, since the row is about to unmount and focus would drop to <body>. */
  readonly onHandOff: () => void;
}): React.ReactElement {
  const review = useApprovalReview(request.tool, request.input);
  const { armed, armedNow } = useArmed();
  const { seen, known, end } = useEndSeen(review.expansions, review.collapsed.length === 0);
  const scrollHeld = review.args.length > 0 && !seen;
  const held = review.blocked || scrollHeld;
  // The scroll hold's reason line, and the buttons' description pointing at it, wait for `known`.
  const explained = review.blocked || (scrollHeld && known);
  // Once shown, the reason line's box stays for the row's life: mounting it
  // lifts the arguments, and dropping it on release would move an end just
  // seen back out of a clip below the band (the pane's or the window's).
  const [boxKept, setBoxKept] = useState(false);
  if (explained && !boxKept) setBoxKept(true);
  const row = useRef<HTMLFieldSetElement>(null);
  const heading = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (takeFocus) (scroller.current ?? heading.current)?.focus();
  }, [takeFocus]);
  // Whether the pointer press under way began while the call was unarmed.
  // The engines dispatch pointerdown to a disabled button, but the click at
  // pointerup goes to the button as it is then, so a slow press aimed at what
  // was there before the call appeared would answer it once armed.
  const pressedUnarmed = useRef(false);
  // Answering removes this row, so focus inside it would drop to <body>; the prompt hands it on.
  // Where focus is decides, not the button: a mouse click focuses the button
  // in Chromium but leaves focus on <body> in WebKit. Focus outside the row
  // (the message box, another panel) stays where it is.
  const answer = (choice: ApprovalChoice, event: React.MouseEvent): void => {
    // Nothing answers while unarmed, even before the render that disables the buttons.
    if (!armedNow.current) return;
    // A pointer click (detail > 0) whose press began unarmed answers nothing; a key press is detail 0.
    if (event.detail > 0 && pressedUnarmed.current) return;
    const active = document.activeElement;
    const handOff =
      active === null || active === document.body || row.current?.contains(active) === true;
    resolveToolApproval(request.id, choice);
    if (handOff) onHandOff();
  };
  return (
    <fieldset
      ref={row}
      aria-label={`Approve ${request.tool}`}
      className={ROW}
      onPointerDownCapture={() => {
        pressedUnarmed.current = !armedNow.current;
      }}
    >
      <div ref={heading} tabIndex={review.args.length > 0 ? undefined : -1} className={HEADING}>
        <strong className="min-w-0 wrap-anywhere">{request.tool}</strong>
        {waiting > 0 && (
          <span className={COUNTER}>
            {waiting === 1 ? "1 More Call Waiting" : `${waiting} More Calls Waiting`}
          </span>
        )}
      </div>
      {review.args.length > 0 && (
        // biome-ignore lint/a11y/useSemanticElements: the arguments are data (a description list), not form controls; the row and the prompt around them are the fieldsets.
        <div
          ref={scroller}
          role="group"
          aria-label={`${request.tool} Arguments`}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be keyboard-focusable so it can be scrolled without a mouse (WCAG 2.1.1); WebKit (WKWebView, WebKitGTK) does not focus scroll containers natively.
          tabIndex={0}
          className={ARGS_SCROLLER}
        >
          <ApprovalArgList review={review} />
          {/* The scroll hold's sentinels: two 1 px corners over the list's last pixel row, at its inline start and end, so they add nothing to the scroll range. */}
          {/* They assume one CSS pixel is at least one device pixel: in WebKit, under CSS zoom 0.67 or 0.5, a sentinel stops intersecting at the scroll end and a long call is never allowed. Nothing zooms the webview today; if zoom is ever enabled, make them two device pixels tall at the smallest zoom and rerun the heredoc test under zoom in WebKit. */}
          <div ref={end} className="pointer-events-none -mt-px flex h-px justify-between">
            <div className="size-px" />
            <div className="size-px" />
          </div>
        </div>
      )}
      <ApprovalBlockedReason review={review} scrollHeld={scrollHeld && known} keepBox={boxKept} />
      <div className={ACTIONS}>
        <Button
          size="sm"
          variant="primary"
          disabled={!armed || held}
          aria-describedby={explained ? review.reasonId : undefined}
          onClick={(event) => answer("once", event)}
        >
          Allow Once
        </Button>
        {request.sessionAllowed && (
          <Button
            size="sm"
            variant="secondary"
            disabled={!armed || held}
            aria-describedby={explained ? review.reasonId : undefined}
            onClick={(event) => answer("session", event)}
          >
            Allow For Session
          </Button>
        )}
        <Button
          size="sm"
          variant="danger"
          disabled={!armed}
          onClick={(event) => answer("deny", event)}
        >
          Deny
        </Button>
      </div>
    </fieldset>
  );
}

/**
 * The approval prompt for the AI tools that act on the user's machine
 * (`run_command`, `spawn_worker`, `kill_worker`, `write_file`,
 * `read_file`). It shows one waiting call, the oldest, with the count of
 * the others; the next appears when it is answered. The call shows the tool
 * and every field of its validated input as escaped data (never prose built
 * from model strings). A long value is cut with a count of what is hidden;
 * commands and file paths never are. Only the arguments scroll: the
 * heading, the reason line and the buttons never shrink. Every shown call
 * is unarmed for its first `ARMING_DELAY_MS` on screen, and again after the
 * window comes back or a dialog or the command palette closes (see `useArmed`): all three buttons are disabled, so a double click or a key repeat cannot
 * answer the next call as it takes the previous one's place, and a pointer
 * press that began then answers nothing when it ends. Once armed, Allow
 * Once and Allow For Session stay off until each cut value has been
 * expanded once and the arguments' end, with no value cut, has been on
 * screen (scrolled to, or fitting without scrolling), again after Show All
 * grows them; Deny is live once the call is armed. When the pane leaves the
 * band too short to show one argument row (a short window, or a long draft
 * in the message box), the hold fails closed: Allow stays off until the pane
 * is made taller or the band is scrolled to that row.
 * An answer hands focus on
 * unless focus is on something outside the row: while another call waits,
 * the next call's row focuses its arguments (its heading when it has none)
 * when it mounts, never a button, and with no call left `onResolved` runs
 * before the row is gone. Shows the calls made by `workerId`'s turn (and
 * any whose worker is unknown). The tool loop stays paused until each call
 * is answered. The prompt is a named group; every
 * waiting call has its own alert that mounts with it, so each call is
 * announced once on arrival and never again when it becomes the one shown.
 * Renders nothing when no call is waiting.
 */
export function ToolApprovalPrompt({
  workerId,
  onResolved,
}: {
  readonly workerId: string;
  /** Called after the last waiting call is answered while focus was in its row or on nothing, so the caller can take keyboard focus. */
  readonly onResolved?: (() => void) | undefined;
}): React.ReactElement | null {
  const pending = useSyncExternalStore(subscribeToolApprovals, getPendingToolApprovals);
  // The call whose row takes focus when it mounts, because the one before it was answered while focus was in its row or on nothing.
  const [focusOnShow, setFocusOnShow] = useState<string | null>(null);
  const mine = pending.filter(
    (request) => request.workerId === undefined || request.workerId === workerId,
  );
  const [first, next] = mine;
  if (first === undefined) return null;
  const handOn = (): void => {
    if (next === undefined) onResolved?.();
    else setFocusOnShow(next.id);
  };
  return (
    <fieldset aria-label="Tool Approval" className={PROMPT_LIST}>
      {mine.map((request) => (
        <span key={request.id} role="alert" className="sr-only">
          {`Approval Needed: ${request.tool}`}
        </span>
      ))}
      {/* Keyed by the call, so the next one starts unarmed, with its own Show All and scroll state. */}
      <ApprovalRow
        key={first.id}
        request={first}
        waiting={mine.length - 1}
        takeFocus={focusOnShow === first.id}
        onHandOff={handOn}
      />
    </fieldset>
  );
}
