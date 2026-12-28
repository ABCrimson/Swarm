import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "#components/ui/Button";
import { useArmed } from "#hooks/useArmed";
import { isNowhere } from "#hooks/usePageKeys";
import { useShownToEnd } from "#hooks/useShownToEnd";
import {
  getPendingToolApprovals,
  subscribeToolApprovals,
  type ToolApprovalRequest,
} from "#lib/tool-approvals";
import { type ApprovalChoice, resolveToolApproval } from "#lib/tools";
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
  const { armed, armedNow, round } = useArmed();
  const scroller = useRef<HTMLDivElement>(null);
  const { shown, known, end } = useShownToEnd(scroller, {
    revision: review.expansions,
    whole: review.collapsed.length === 0,
    dwell: 0,
  });
  const scrollHeld = review.args.length > 0 && !shown;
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
  useEffect(() => {
    if (takeFocus) (scroller.current ?? heading.current)?.focus();
  }, [takeFocus]);
  // How the call stood when the press under way began; null for a click whose
  // beginning this row never saw. That is assistive technology's, which no
  // pointer made (its `detail` is 0), or a finger's that went down on the call
  // before this one, which must answer nothing here. The engines dispatch
  // pointerdown to a disabled button, but the click goes to the button as it is
  // when the press ends, so a slow press aimed at what was there before the call
  // was armed, or before it was armed again, would answer it.
  const began = useRef<{ readonly armed: boolean; readonly round: number } | null>(null);
  const note = (): void => {
    began.current = { armed: armedNow.current, round: round.current };
  };
  // Answering removes this row, so focus inside it would drop to <body>; the prompt hands it on.
  // Where focus is decides, not the button: a mouse click focuses the button
  // in Chromium but leaves focus on <body> in WebKit. Focus outside the row
  // (the message box, another panel) stays where it is.
  const answer = (choice: ApprovalChoice, { detail }: React.MouseEvent): void => {
    const press = began.current;
    // Each press is asked once.
    began.current = null;
    // Nothing answers while unarmed, even before the render that disables the buttons.
    if (!armedNow.current) return;
    if (press === null ? detail !== 0 : !press.armed || press.round !== round.current) return;
    const active = document.activeElement;
    const handOff = isNowhere(active) || row.current?.contains(active) === true;
    resolveToolApproval(request.id, choice);
    if (handOff) onHandOff();
  };
  return (
    <fieldset
      ref={row}
      aria-label={`Approve ${request.tool}`}
      className={ROW}
      onPointerDownCapture={note}
      onKeyDownCapture={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        if (!event.repeat) note();
        // A browser clicks a button on every repeat of a held Enter, and at the end of a held Space that only
        // repeats here because the focus came while it was down. Neither click says so.
        else event.preventDefault();
      }}
      onKeyUpCapture={({ target }) => {
        // A key that comes up beside the buttons (in the arguments) clicks nothing: its press is over.
        if (!(target instanceof HTMLButtonElement)) began.current = null;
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
      <ApprovalBlockedReason
        review={review}
        scrollHeld={scrollHeld && known ? "end" : null}
        keepBox={boxKept ? "end" : null}
      />
      <div className={ACTIONS}>
        <Button
          size="sm"
          variant="primary"
          disabled={!armed || held}
          aria-describedby={explained ? review.reasonId : undefined}
          onClick={(click) => answer("once", click)}
        >
          Allow Once
        </Button>
        {request.sessionAllowed && (
          <Button
            size="sm"
            variant="secondary"
            disabled={!armed || held}
            aria-describedby={explained ? review.reasonId : undefined}
            onClick={(click) => answer("session", click)}
          >
            Allow For Session
          </Button>
        )}
        <Button
          size="sm"
          variant="danger"
          disabled={!armed}
          onClick={(click) => answer("deny", click)}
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
 * window comes back or a dialog or the command palette closes (see
 * `useArmed`): all three buttons are disabled, so a double click or a key
 * repeat cannot answer the next call as it takes the previous one's place,
 * and a press, by pointer or by key, that began then, before a restart or on
 * the call before this one answers nothing when it ends. Once armed, Allow
 * Once and Allow For Session stay off until each cut value has been expanded
 * once and the arguments' end, with no value cut, has been on screen
 * (scrolled to, or fitting without scrolling), again after Show All grows them; Deny is live once the call is armed. When the pane leaves the
 * band too short to show one argument row (a short window, or a long draft in
 * the message box), the hold fails closed: Allow stays off until the pane is
 * made taller or the band is scrolled to that row. An answer hands focus on
 * unless focus is on something outside the row: while another call waits, the
 * next call's row focuses its arguments (its heading when it has none) when
 * it mounts, never a button, and with no call left `onResolved` runs before
 * the row is gone. Shows the calls made by `workerId`'s turn (and any whose
 * worker is unknown). The tool loop stays paused until each call is answered.
 * The prompt is a named group; every waiting call has its own alert that
 * mounts with it, so each call is announced once on arrival and never again
 * when it becomes the one shown. Renders nothing when no call is waiting.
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
