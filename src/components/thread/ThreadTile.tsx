import { Fragment, useLayoutEffect, useRef, useState } from "react";
import { PassingButton } from "#components/thread/PassingButton";
import { askTitle, RequestCard } from "#components/thread/RequestCard";
import { ThreadComposer } from "#components/thread/ThreadComposer";
import { ThreadHeader } from "#components/thread/ThreadHeader";
import { Quiet, Turn, type TurnProps } from "#components/thread/Turn";
import { useBeyond } from "#hooks/useBeyond";
import { focusTile } from "#hooks/useHandOff";
import { useRecorderFeed } from "#hooks/useRecorderFeed";
import { type ThreadTurns, useThreadTurns } from "#hooks/useThreadTurns";
import { escapeForDisplay } from "#lib/display-escape";
import { day } from "#lib/recorder/clock";
import { appLog } from "#lib/recorder/feed";
import type { Recording } from "#lib/recorder/recording";
import { pagesOf, type TurnPage } from "#lib/thread/pages";
import type { ThreadStatus } from "#lib/thread/status";
import type { ThreadRow } from "#lib/thread/threads";
import { contextOf, type ThreadTurn } from "#lib/thread/turns";
import { costLine } from "#lib/thread/words";
import { onTranscriptKeyDown } from "#lib/transcript-keys";

/** Why nobody is written to here. A thread of any other kind can be. */
const ELSEWHERE: Partial<Record<ThreadRow["kind"], string>> = {
  chat: "This Is A Built-In Chat. The Log Holds Its Actions, Not Its Words.",
  terminal: "This Is A Plain Terminal.",
};

/** Why nothing stands in the transcript; null where it is said above it or below. */
function hollowWords({ loading, error, earlier, torn }: ThreadTurns): string | null {
  if (error !== null) return null;
  if (loading) return "Reading The Log";
  return earlier || torn ? "No Turn Is In What Is Loaded" : "Nothing Asked Yet";
}

/** What of the log is not here, and the way to it. */
function Missing({ log }: { readonly log: ThreadTurns }): React.ReactElement | null {
  const { turns, earlier, loadingEarlier, earlierError, error, torn } = log;
  if (!earlier && !torn && error === null) return null;
  return (
    <div className="missing">
      {(torn || error !== null) && (
        <div className="acts">
          <p role="alert">
            {turns.length > 0 || error === null
              ? "Part Of The Log Could Not Be Read. This Thread May Not Be Whole."
              : `The Log Could Not Be Read. ${escapeForDisplay(error)}`}
          </p>
          <PassingButton className="button" onClick={log.retry}>
            Read It Again
          </PassingButton>
        </div>
      )}
      {earlier && (
        <div className="acts">
          <PassingButton
            className="button"
            aria-busy={loadingEarlier}
            onClick={() => log.loadEarlier()}
          >
            Load Earlier Turns
          </PassingButton>
          {earlierError !== null && (
            <p role="alert">
              {`Earlier Turns Could Not Be Read. ${escapeForDisplay(earlierError)}`}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/** When the last event of `turn` was heard. */
const lastOf = ({ turn }: ThreadTurn): number => turn.end ?? turn.last;

/**
 * One turn in the transcript, as wide as the tile: off the screen it is not
 * drawn, and what such a box holds is cut at its edge, so it reaches past the
 * column to what stands beside it.
 */
function TurnRow({
  previous,
  ...props
}: Omit<TurnProps, "day" | "beside"> & {
  readonly previous: ThreadTurn | null;
}): React.ReactElement {
  const { turn, partial } = props;
  const { start } = turn.turn;
  const at = day(start);
  return (
    <div className="turn-row">
      {previous !== null && !partial && <Quiet from={lastOf(previous)} to={start} />}
      <Turn
        {...props}
        day={previous !== null && day(previous.turn.start) === at ? null : at}
        beside
      />
    </div>
  );
}

/** Some of the turns that follow each other. Only the thread's last turn has a `status`. */
function Page({
  page,
  status,
  root,
}: {
  readonly page: TurnPage;
  readonly status: ThreadStatus | null;
  readonly root: string | null;
}): React.ReactElement {
  return (
    // The key makes it a node of React's own, at which it turns back when the page is the same;
    // without one it goes through every row to find that out.
    <Fragment key="page">
      {page.map((one, index) => (
        <TurnRow
          key={one.turn.id}
          {...one}
          status={index === page.length - 1 ? status : null}
          root={root}
        />
      ))}
    </Fragment>
  );
}

/** What the pages are made of, and the pages. */
interface Paged {
  readonly turns: readonly ThreadTurn[];
  readonly recording: Recording | null;
  readonly pages: readonly TurnPage[];
}

/** What the thread did, turn by turn. */
function Transcript({
  thread: { id, kind, status },
  recording,
  log,
}: {
  readonly thread: ThreadRow;
  readonly recording: Recording | null;
  readonly log: ThreadTurns;
}): React.ReactElement {
  const { turns } = log;
  const [known, setKnown] = useState<Paged>({ turns: [], recording: null, pages: [] });
  const current =
    known.turns === turns && known.recording === recording
      ? known
      : { turns, recording, pages: pagesOf(turns, recording, known.pages) };
  if (current !== known) setKnown(current);
  const { pages } = current;
  const root = recording?.lanes.get(id)?.root ?? null;
  const hollow = turns.length > 0 || kind in ELSEWHERE ? null : hollowWords(log);
  return (
    <div className="sheet">
      <Missing log={log} />
      {hollow !== null && <p className="hollow">{hollow}</p>}
      {pages.map((page, index) => (
        <Page
          key={page[0]?.turn.id}
          page={page}
          status={index === pages.length - 1 ? status : null}
          root={root}
        />
      ))}
    </div>
  );
}

/**
 * Under the transcript: the question, and the message box. In a window of one
 * column the box rests at one line while a question is open (shell.css), and
 * grows when it takes the focus. It rests again only when the focus leaves the
 * dock: a held Allow takes two or three presses at one place, and the first of
 * them, which takes the focus from the box, must not move it.
 */
function Dock({ children }: { readonly children: React.ReactNode }): React.ReactElement {
  const [held, setHeld] = useState(false);
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: it only hears where the focus is
    <div
      className="dock"
      data-held={held ? "" : undefined}
      onFocus={({ target }) => {
        if (target.closest("[data-ask]") === null) setHeld(true);
      }}
      onBlur={({ target, relatedTarget, currentTarget }) => {
        // A window that is left keeps its focused element.
        if (document.activeElement === target || currentTarget.contains(relatedTarget)) return;
        setHeld(false);
      }}
    >
      {children}
    </div>
  );
}

/** One thread: what it is, what it did, what it asks, and what is said to it next. */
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
  const scrollerRef = useRef<HTMLDivElement>(null);
  useBeyond(scrollerRef, id);
  const elsewhere = ELSEWHERE[kind];
  const request = status.kind === "needs_you" && elsewhere === undefined ? status.request : null;
  const { recording } = useRecorderFeed(appLog).state;
  const log = useThreadTurns(id);
  // Until the log is read nobody knows what the thread cost.
  const cost =
    recording === null
      ? ""
      : costLine(log.turns, contextOf(recording, id), recording.lanes.get(id)?.priced ?? null);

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
        ref={scrollerRef}
        className="scroller"
        role="log"
        aria-label="Transcript"
        aria-live="off"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroller must take the focus so that it scrolls without a mouse (WCAG 2.1.1)
        tabIndex={0}
        onKeyDown={onTranscriptKeyDown}
      >
        <Transcript thread={thread} recording={recording} log={log} />
      </div>
      {elsewhere !== undefined ? (
        <div className="tile-note">
          <p>{elsewhere}</p>
          <button type="button" className="button" onClick={onWorkers}>
            Open In Workers
          </button>
        </div>
      ) : (
        <Dock key={`dock-${id}`}>
          {request !== null && <RequestCard key={request.seq} thread={thread} request={request} />}
          <ThreadComposer thread={thread} cost={cost} />
        </Dock>
      )}
    </main>
  );
}
