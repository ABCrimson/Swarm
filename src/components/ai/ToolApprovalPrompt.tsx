import { useSyncExternalStore } from "react";
import { Button } from "#components/ui/Button";
import {
  type ApprovalChoice,
  getPendingToolApprovals,
  resolveToolApproval,
  subscribeToolApprovals,
  type ToolApprovalRequest,
} from "#lib/tools";
import { ApprovalArgList, ApprovalBlockedReason, useApprovalReview } from "./ApprovalArgs.tsx";

/**
 * The band between the transcript and the message box. It may shrink to
 * nothing but its fixed rows, and scrolls itself only below that.
 */
const PROMPT_LIST =
  "scroll-area m-0 flex min-h-0 min-w-0 flex-col overflow-y-auto border-0 border-t border-[oklch(0.45_0.12_75)] bg-[oklch(0.14_0.04_75/0.6)] px-4 py-2.5";

const ROW = "m-0 flex min-h-0 min-w-0 flex-1 flex-col border-0 p-0";

const HEADING =
  "flex shrink-0 items-baseline gap-2 text-[13px] leading-normal text-[oklch(0.88_0.03_220)]";

const ACTIONS = "mt-1.5 flex shrink-0 flex-wrap gap-2";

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
  onResolved,
}: {
  readonly request: ToolApprovalRequest;
  /** How many other calls wait behind this one. */
  readonly waiting: number;
  readonly onResolved?: (() => void) | undefined;
}): React.ReactElement {
  const review = useApprovalReview(request.tool, request.input);
  // Answering removes this row, so a focused button would drop focus to <body>; hand it back to the chat.
  const answer = (choice: ApprovalChoice, button: HTMLButtonElement): void => {
    const hadFocus = document.activeElement === button;
    resolveToolApproval(request.id, choice);
    if (hadFocus) onResolved?.();
  };
  return (
    <fieldset aria-label={`Approve ${request.tool}`} className={ROW}>
      <div className={HEADING}>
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
          role="group"
          aria-label={`${request.tool} Arguments`}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be keyboard-focusable so it can be scrolled without a mouse (WCAG 2.1.1); WebKit (WKWebView, WebKitGTK) does not focus scroll containers natively.
          tabIndex={0}
          className={ARGS_SCROLLER}
        >
          <ApprovalArgList review={review} />
        </div>
      )}
      <ApprovalBlockedReason review={review} />
      <div className={ACTIONS}>
        <Button
          size="sm"
          variant="primary"
          disabled={review.blocked}
          aria-describedby={review.blocked ? review.reasonId : undefined}
          onClick={(e) => answer("once", e.currentTarget)}
        >
          Allow Once
        </Button>
        {request.sessionAllowed && (
          <Button
            size="sm"
            variant="secondary"
            disabled={review.blocked}
            aria-describedby={review.blocked ? review.reasonId : undefined}
            onClick={(e) => answer("session", e.currentTarget)}
          >
            Allow For Session
          </Button>
        )}
        <Button size="sm" variant="danger" onClick={(e) => answer("deny", e.currentTarget)}>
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
 * heading, the reason line and the buttons never shrink. Allow Once and
 * Allow For Session stay off until each cut value has been expanded once;
 * Deny is always available. An answer given from a focused button calls `onResolved`,
 * which moves focus off the row before it unmounts. Shows the calls made by
 * `workerId`'s turn (and any whose worker is unknown). The tool loop stays
 * paused until each call is answered. The prompt is a named group; every
 * waiting call has its own alert that mounts with it, so each call is
 * announced once on arrival and never again when it becomes the one shown.
 * Renders nothing when no call is waiting.
 */
export function ToolApprovalPrompt({
  workerId,
  onResolved,
}: {
  readonly workerId: string;
  /** Called after a call is answered from a focused button, so the caller can take keyboard focus. */
  readonly onResolved?: (() => void) | undefined;
}): React.ReactElement | null {
  const pending = useSyncExternalStore(subscribeToolApprovals, getPendingToolApprovals);
  const mine = pending.filter(
    (request) => request.workerId === undefined || request.workerId === workerId,
  );
  const [first] = mine;
  if (first === undefined) return null;
  return (
    <fieldset aria-label="Tool Approval" className={PROMPT_LIST}>
      {mine.map((request) => (
        <span key={request.id} role="alert" className="sr-only">
          {`Approval Needed: ${request.tool}`}
        </span>
      ))}
      {/* Keyed by the call, so the next one starts with its own Show All state. */}
      <ApprovalRow
        key={first.id}
        request={first}
        waiting={mine.length - 1}
        onResolved={onResolved}
      />
    </fieldset>
  );
}
