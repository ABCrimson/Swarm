import { type RefObject, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ExactText } from "#components/thread/ExactText";
import { askTitle } from "#components/thread/RequestCard";
import { useAnswerGate, useEvidence } from "#hooks/useAnswerGate";
import { useNow } from "#hooks/useNow";
import { fitsWell, isClearAt, isWhole } from "#hooks/useShownToEnd";
import { escapeForDisplay } from "#lib/display-escape";
import { pluralize } from "#lib/format";
import { clock } from "#lib/recorder/clock";
import { fields } from "#lib/recorder/payload";
import type { PermissionRequest } from "#lib/recorder/recording";
import { exactInRail } from "#lib/thread/ask";
import { countdown } from "#lib/thread/rail";
import type { ThreadRow } from "#lib/thread/threads";
import { remaining } from "#lib/thread/words";
import { faultOf } from "#store/answers";
import { useLostAt } from "#store/link";

/** When the provider answers by itself. A component of its own: it alone renders every second. */
function Countdown({ at }: { readonly at: number }): React.ReactElement {
  const now = useNow(1000);
  // The clock runs on while the machine sleeps, and the provider's timer does not.
  const left = at - now;
  const isAway = useLostAt() !== null;
  // While the server is away nobody knows whether the agent that counts is still there.
  const [seen, words] = isAway
    ? [`At ${clock(at)}`, `Set To Auto-Deny At ${clock(at)}`]
    : left > 0
      ? [countdown(left), `Auto-Denies In ${remaining(left)}`]
      : ["Soon", "Auto-Denies Soon"];
  return (
    <span className="rail-ask-expiry">
      <span aria-hidden="true" title={words}>
        {seen}
      </span>
      <span className="sr-only">{words}</span>
    </span>
  );
}

/** Whether the text is wider than the room of its one line. */
function useIsCut(wellRef: RefObject<HTMLElement | null>): boolean {
  const [isCut, setIsCut] = useState(false);
  useEffect(() => {
    const well = wellRef.current;
    if (well === null || typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(() => setIsCut(!fitsWell(well)));
    for (const box of [well, ...well.children]) observer.observe(box);
    return () => observer.disconnect();
  }, [wellRef]);
  return isCut;
}

/**
 * Whether all of `foot` can be read in `list`, which scrolls around it: clear of
 * the fade at the lower edge, for as far as the list scrolls on, and with nothing
 * over any of its lines.
 */
function isInSight(foot: Element, list: Element | null): boolean {
  if (list === null) return true;
  const { top, bottom } = list.getBoundingClientRect();
  const isAtEnd = list.scrollHeight - list.clientHeight - list.scrollTop < 1;
  const fade = isAtEnd ? 0 : Number.parseFloat(getComputedStyle(list).scrollPaddingBottom) || 0;
  return [...foot.children].every((line) => {
    // What is only heard has no place, and a line with nothing to read cannot be hidden.
    if (line.matches(".sr-only, [data-nothing]")) return true;
    const box = line.getBoundingClientRect();
    return isWhole(box, { top, bottom: bottom - fade }) && isClearAt(line, box, box);
  });
}

/**
 * A question under its thread's row, and its answer (`useAnswerGate`). One line
 * of what is asked stands there; when that is all of it, and all of it is on
 * screen, it can be allowed at once. A text of more lines is never allowed before
 * it is opened: a press on Allow opens it in place. The words between the text
 * and the buttons say what the text cannot. So Allow lives only once they and
 * the buttons were on the glass for half a second too, and while they are: a key
 * that presses it out of sight brings them back. Key it by the request's `seq`.
 */
export function RailRequest({
  thread,
  request,
  over = false,
  still = false,
}: {
  readonly thread: ThreadRow;
  readonly request: PermissionRequest;
  /** The thread does not ask it any more; the list that stands still keeps its room (`useSteadyList`). */
  readonly over?: boolean;
  /** A menu hangs on a row of the list, and moves with it: what the block says of being covered takes no room. */
  readonly still?: boolean;
}): React.ReactElement {
  const blockRef = useRef<HTMLElement>(null);
  const wellRef = useRef<HTMLElement>(null);
  /** All that stands under the text and is read with it. */
  const footRef = useRef<HTMLDivElement>(null);
  /** The list, which the well scrolls in: known before the first effect that asks. */
  const aroundRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    aroundRef.current = blockRef.current?.closest<HTMLElement>(".rail-list") ?? null;
  }, []);
  const [opened, setOpened] = useState(false);
  const isCut = useIsCut(wellRef);
  const titleId = useId();
  const holdId = useId();
  const folderId = useId();
  const foldedId = useId();
  /** The row above keeps the focus, or gets it back: the list is where the next question is. */
  const toRow = (): void => {
    const row = blockRef.current?.closest("li")?.querySelector<HTMLElement>("[data-thread]");
    row?.focus({ preventScroll: true });
  };
  const { evidence, failure, readAgain } = useEvidence(request);
  const { what, lines, folded, folderUnsaid } = exactInRail(
    evidence ?? { input: { ...fields(request.input) }, reason: request.reason },
    request.tool,
    thread.worktreePath,
  );
  const isClear = (): boolean =>
    footRef.current !== null && isInSight(footRef.current, aroundRef.current);
  const {
    answered,
    denies,
    allows,
    toRead,
    isPartHidden,
    hold,
    isWritten,
    told,
    startRef,
    endRef,
    onDeny,
    onAllow,
    onPointerDownCapture,
    onKeyDownCapture,
    onExactKeyDown,
  } = useAnswerGate(request, {
    evidence,
    failure,
    what,
    count: lines.length,
    blockRef,
    aroundRef,
    wellRef,
    isClear,
    over,
    onSent: toRow,
    onReadOn: () => {
      if (!isClear()) {
        footRef.current?.scrollIntoView({ block: "nearest" });
        return true;
      }
      if (opened) return false;
      setOpened(true);
      return true;
    },
  });
  // The text opens downwards, and its end may lie under the edge of the list.
  useLayoutEffect(() => {
    if (opened) blockRef.current?.scrollIntoView({ block: "nearest" });
  }, [opened]);
  const count = lines.length === 1 ? "1 Line" : `${lines.length} Lines`;
  /** Nobody can say whether the answer arrived. */
  const isUntold = answered?.state === "unknown";
  const fault = isUntold && over ? null : faultOf(answered);
  /** It ended before an answer from here counted. */
  const gone =
    answered?.state === "late" ||
    (over && (answered === undefined || answered.state === "failed" || isUntold));
  const unread = evidence === null && failure !== null ? escapeForDisplay(failure) : null;
  const isToOpen = toRead && !opened;
  const words = (): string => {
    if (gone) return "This Request Is Over";
    if (unread !== null) return unread;
    if (isUntold) return hold;
    // The box is in the thread, where the reason was written.
    if (isWritten) return "Deny Sends The Reason You Wrote. Empty It In The Thread To Allow";
    return isToOpen ? `Read ${count} To Allow` : hold;
  };
  const said = words();
  const isCovered = isPartHidden && !gone;
  const why = isCovered ? "Part Of The Request Is Hidden" : said;
  /**
   * Seen, and not only heard: all but what the button beside Allow says already. The room of an opened text's
   * is kept while there is nothing to say, because a block that changes its size is unarmed again.
   */
  const isPlain =
    opened ||
    gone ||
    unread !== null ||
    isWritten ||
    ((isCovered && !still ? why : said) !== "" && !isToOpen);
  const describes = [folderUnsaid && folderId, folded.length > 0 && foldedId, holdId]
    .filter(Boolean)
    .join(" ");

  // A question that ends by itself while it holds the focus gives it to its row.
  useLayoutEffect(() => {
    const block = blockRef.current;
    const row = block?.closest("li")?.querySelector<HTMLElement>("[data-thread]");
    return () => {
      if (block?.contains(document.activeElement) === true) row?.focus({ preventScroll: true });
    };
  }, []);

  return (
    <section
      ref={blockRef}
      data-rail-ask={request.worker}
      aria-labelledby={titleId}
      className="rail-ask"
      data-open={opened ? "" : undefined}
      onPointerDownCapture={onPointerDownCapture}
      onKeyDownCapture={onKeyDownCapture}
    >
      <p id={titleId} className="sr-only">
        {askTitle(thread, request)}
      </p>
      <section
        ref={wellRef}
        dir="ltr"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroller must take the focus so that it scrolls without a mouse (WCAG 2.1.1)
        tabIndex={0}
        aria-label={`The Exact ${what}, ${evidence === null ? "Not Read Yet" : count}`}
        className="rail-exact"
        data-cut={isCut ? "" : undefined}
        // Closed, it does not scroll: nobody gets to the end of what they have not opened.
        onKeyDown={opened ? onExactKeyDown : undefined}
        style={{ "--digits": `${lines.length}`.length }}
      >
        <div className="rail-exact-text">
          <ExactText lines={lines} startRef={startRef} />
          <div ref={endRef} className="exact-end">
            <i />
            <i />
          </div>
        </div>
      </section>
      {fault !== null && (
        <p role="alert" className="rail-ask-failed" data-doubt={isUntold ? "" : undefined}>
          {fault}
        </p>
      )}
      <div ref={footRef}>
        {request.expires !== null && <Countdown at={request.expires} />}
        {folderUnsaid && (
          <p id={folderId} className="rail-ask-said">
            Folder Not Stated
          </p>
        )}
        {folded.length > 0 && (
          <p id={foldedId} className="rail-ask-said">
            Also Sent: {pluralize("Field", folded.length)} For Programs
          </p>
        )}
        <div className="rail-ask-acts">
          <button
            type="button"
            className="button"
            data-answer="deny"
            aria-disabled={!denies}
            onClick={onDeny}
          >
            Deny
          </button>
          <button
            type="button"
            className="button main"
            data-answer="allow"
            aria-disabled={!allows}
            aria-describedby={describes}
            onClick={onAllow}
          >
            Allow Once
          </button>
          {evidence === null && failure !== null ? (
            <button
              type="button"
              className="button plain"
              onClick={() => {
                // The button goes with the failure, and must not take the focus with it.
                wellRef.current?.focus({ preventScroll: true });
                readAgain();
              }}
            >
              Read It Again
            </button>
          ) : (
            (opened || lines.length > 1 || (toRead && isCut)) && (
              <button
                type="button"
                className="button plain"
                aria-expanded={opened}
                onClick={() => setOpened(!opened)}
              >
                {opened ? "Close" : `Read ${count}`}
              </button>
            )
          )}
        </div>
        <p
          id={holdId}
          // It has nothing to read also while it says that a part is hidden, or it would hide itself with that.
          data-nothing={said === "" ? "" : undefined}
          className={!isPlain ? "sr-only" : unread !== null ? "rail-ask-failed" : "rail-ask-why"}
        >
          {why}
        </p>
      </div>
      <p role="status" className="sr-only">
        {told && `Allow Is Held Until The Whole ${what} Was Shown`}
      </p>
    </section>
  );
}
