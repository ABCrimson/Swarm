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

const PROMPT_LIST =
  "m-0 flex min-w-0 flex-col gap-2 border-0 border-t border-[oklch(0.45_0.12_75)] bg-[oklch(0.14_0.04_75/0.6)] px-4 py-2.5";

const HEADING = "text-[13px] leading-normal text-[oklch(0.88_0.03_220)]";

const ROW = "m-0 min-w-0 border-0 p-0";

const ACTIONS = "mt-1.5 flex flex-wrap gap-2";

function ApprovalRow({
  request,
  onResolved,
}: {
  readonly request: ToolApprovalRequest;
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
      {/* Mounts with the request, so a screen reader announces each new call once. */}
      <span role="alert" className="sr-only">
        {`Approval Needed: ${request.tool}`}
      </span>
      <div className={HEADING}>
        <strong>{request.tool}</strong>
      </div>
      <ApprovalArgList review={review} />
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
 * `read_file`): one row per call waiting for an answer, oldest first,
 * each showing the tool and every field of its validated input as
 * escaped data (never prose built from model strings). A long value is
 * cut with a count of what is hidden; commands and file paths never are.
 * Allow Once and Allow For Session stay off until each cut value has been
 * expanded once; Deny is always available. An answer given from a focused
 * button calls `onResolved`, which moves focus off the row before it unmounts. Shows the calls made by
 * `workerId`'s turn (and any whose worker is unknown). The tool loop
 * stays paused until each row is answered; the list is a named group and
 * each row carries its own alert that mounts with the call, so a new call is
 * announced once without re-reading the ones already waiting.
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
  if (mine.length === 0) return null;
  return (
    <fieldset aria-label="Tool Approval" className={PROMPT_LIST}>
      {mine.map((request) => (
        <ApprovalRow key={request.id} request={request} onResolved={onResolved} />
      ))}
    </fieldset>
  );
}
