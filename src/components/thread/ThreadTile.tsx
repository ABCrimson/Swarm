import { useLayoutEffect, useRef } from "react";
import { askTitle, RequestCard } from "#components/thread/RequestCard";
import { ThreadHeader } from "#components/thread/ThreadHeader";
import { focusTile } from "#hooks/useHandOff";
import type { ThreadRow } from "#lib/thread/threads";
import { onTranscriptKeyDown } from "#lib/transcript-keys";

/** Why nobody is written to here. A thread of any other kind can be. */
const ELSEWHERE: Partial<Record<ThreadRow["kind"], string>> = {
  chat: "This Is A Built-In Chat. The Log Holds Its Actions, Not Its Words.",
  terminal: "This Is A Plain Terminal.",
};

/** One thread: what it is, what it did, and what it asks. */
export function ThreadTile({
  thread,
  onBack,
  onWorkers,
}: {
  readonly thread: ThreadRow;
  readonly onBack: () => void;
  /** To the Workers page of the classic view. */
  readonly onWorkers: () => void;
}): React.ReactElement {
  const { id, kind, status } = thread;
  const tileRef = useRef<HTMLElement>(null);
  const elsewhere = ELSEWHERE[kind];
  const request = status.kind === "needs_you" && elsewhere === undefined ? status.request : null;

  // Opening a thread gives it the focus, and first the question it waits on. A question that
  // comes to a thread that is open does not: whoever types there would answer it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs again whenever another thread is open
  useLayoutEffect(() => {
    // A dialog over both frames gives its focus back by itself.
    if (document.activeElement?.closest('dialog, [role="dialog"]')) return;
    const tile = tileRef.current;
    const question = tile?.querySelector<HTMLElement>("[data-ask] .exact");
    if (question) question.focus({ preventScroll: true });
    else focusTile(tile);
  }, [id]);

  return (
    // A press on its words takes the focus to the tile, never to `<body>`.
    <main ref={tileRef} className="tile" data-tile={id} tabIndex={-1}>
      <ThreadHeader thread={thread} onBack={onBack} />
      {/* A question that comes while the thread is open takes no focus, so it is said. A line that
          stands before its words come is read out; the key makes the next question, in the same
          words, a new one. */}
      <p role="status" className="sr-only">
        {request !== null && <span key={request.seq}>{askTitle(thread, request)}</span>}
      </p>
      {/* The key: another thread's transcript is not scrolled to where this one was. */}
      <div
        key={id}
        className="scroller"
        role="log"
        aria-label="Transcript"
        aria-live="off"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroller must take the focus so that it scrolls without a mouse (WCAG 2.1.1)
        tabIndex={0}
        onKeyDown={onTranscriptKeyDown}
      />
      {elsewhere !== undefined ? (
        <div className="tile-note">
          <p>{elsewhere}</p>
          <button type="button" className="button" onClick={onWorkers}>
            Open In Workers
          </button>
        </div>
      ) : (
        request !== null && (
          <div className="dock">
            <RequestCard key={request.seq} thread={thread} request={request} />
          </div>
        )
      )}
    </main>
  );
}
