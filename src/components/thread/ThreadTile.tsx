import { useAtom, useAtomValue } from "jotai";
import {
  Fragment,
  type RefObject,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { PanelPart } from "#components/panel/PanelPart";
import type { ThreadAct } from "#components/shell/ThreadMenu";
import { Spine } from "#components/spine/Spine";
import { SpineEnds } from "#components/spine/SpineEnds";
import { PassingButton } from "#components/thread/PassingButton";
import { Quote } from "#components/thread/Quote";
import { askTitle, RequestCard } from "#components/thread/RequestCard";
import { NewSince, Quiet } from "#components/thread/Steps";
import { ThreadComposer } from "#components/thread/ThreadComposer";
import { type HeaderChanges, ThreadHeader } from "#components/thread/ThreadHeader";
import { ToLatest } from "#components/thread/ToLatest";
import { Turn, type TurnProps } from "#components/thread/Turn";
import { useBeyond } from "#hooks/useBeyond";
import { type Changes, useChanges } from "#hooks/useChanges";
import { coverOf, enterTile, focusTile } from "#hooks/useHandOff";
import { useNewSince } from "#hooks/useNewSince";
import { useNow } from "#hooks/useNow";
import { useRecorderFeed } from "#hooks/useRecorderFeed";
import { newestIn, type ThreadTurns, useThreadTurns } from "#hooks/useThreadTurns";
import type { PermissionDecision } from "#lib/agent-events";
import { escapeForDisplay } from "#lib/display-escape";
import { day } from "#lib/recorder/clock";
import { appLog } from "#lib/recorder/feed";
import { neverRan, type Recording } from "#lib/recorder/recording";
import { spoken, tell } from "#lib/recorder/words";
import type { LeftOver } from "#lib/thread/actions";
import { drawnAhead } from "#lib/thread/ahead";
import { linesOf } from "#lib/thread/changes";
import { bringTo, holdLine, inSight } from "#lib/thread/hold";
import { rowKey } from "#lib/thread/keys";
import { pagesOf, type TurnPage } from "#lib/thread/pages";
import { rowIn } from "#lib/thread/places";
import {
  type LogLack,
  longestStep,
  type OwnShip,
  type ShipStand,
  shipStand,
  shipWord,
} from "#lib/thread/ship";
import { type Boundary, marksOf, newIn, rowAt } from "#lib/thread/spine";
import type { ThreadStatus } from "#lib/thread/status";
import { eventWords, overIn } from "#lib/thread/step-words";
import type { ThreadRow } from "#lib/thread/threads";
import { askedAt, contextOf, killedTurn, type ThreadTurn } from "#lib/thread/turns";
import { costLine } from "#lib/thread/words";
import { onTranscriptKeyDown } from "#lib/transcript-keys";
import { type ThreadQueue, useCompose } from "#store/compose";
import { useLostAt } from "#store/link";
import { useOwnShips } from "#store/own-ships";
import { type PanelFrame, readingPlacesAtom } from "#store/places";
import { type Selected, selectedEventAtom } from "#store/selection";
import { useThreadFacts } from "#store/thread-facts";

const DECIDED: Readonly<Record<PermissionDecision, string>> = {
  allow: "Allowed",
  deny: "Denied",
};

/** Why nobody is written to here. A thread of any other kind can be. */
const ELSEWHERE: Partial<Record<ThreadRow["kind"], string>> = {
  chat: "This Is A Built-In Chat. The Log Holds Its Actions, Not Its Words.",
  terminal: "This Is A Plain Terminal.",
};

/** Why the transcript has nothing, or not all; null where it is said above it or below. */
function hollowWords({ turns, loading, error, earlier, torn }: ThreadTurns): string | null {
  if (error !== null) return null;
  // What this window heard by itself stands there already.
  if (loading) return "Reading The Log";
  if (turns.length > 0) return null;
  return earlier || torn ? "No Turn Is In What Is Loaded" : "Nothing Asked Yet";
}

/** What of the log is not here, and the way to it. */
function Missing({ log }: { readonly log: ThreadTurns }): React.ReactElement | null {
  const { earlier, loadingEarlier, earlierError, error, unread, torn, closing } = log;
  if (!earlier && !torn && error === null) return null;
  const isLost = error !== null || (torn && !closing);
  return (
    <div className="missing">
      {torn && !isLost && <p>Part Of This Thread Is Still Being Read.</p>}
      {isLost && (
        <div className="acts">
          <p role="alert">
            {!unread || error === null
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
 * Whether only this window heard that `turn` ended, which gives its end no time: the log could not be
 * read since, and may have more of the turn, and its price.
 */
const isOnlyHeard = ({ turn }: ThreadTurn): boolean => turn.endSeq !== null && turn.end === null;

/**
 * One turn in the transcript, as wide as the tile: off the screen it is not
 * drawn, and what such a box holds is cut at its edge, so it reaches past the
 * column to what stands beside it.
 */
function TurnRow({
  previous,
  last,
  whole,
  since,
  partial: loadedInPart,
  ...props
}: Omit<TurnProps, "day"> & {
  readonly previous: ThreadTurn | null;
  /** Whether all of it came since the thread was last left: the line of that stands over it. */
  readonly whole: boolean;
  /** Whether no turn follows it: the line of the record ends with it. */
  readonly last: boolean;
}): React.ReactElement {
  const { turn } = props;
  const partial = loadedInPart || isOnlyHeard(turn);
  const at = day(askedAt(turn));
  return (
    <div
      ref={drawnAhead}
      className="turn-row"
      data-first={previous === null ? "" : undefined}
      data-last={last ? "" : undefined}
    >
      {previous !== null && !partial && <Quiet from={lastOf(previous)} to={turn.turn.start} />}
      {whole && since !== null && <NewSince at={since} of={askedAt(turn)} />}
      <Turn
        {...props}
        partial={partial}
        since={whole ? null : since}
        day={previous !== null && day(askedAt(previous)) === at ? null : at}
      />
    </div>
  );
}

/**
 * The turn that `status` speaks of: the one it names, or else the last that has
 * begun. It is never a message that waits behind the turn that runs.
 */
function spokenOf(status: ThreadStatus, turns: readonly ThreadTurn[]): string | null {
  const named =
    status.kind === "needs_you"
      ? status.request.turn
      : "turn" in status
        ? (status.turn?.id ?? null)
        : null;
  const turn =
    turns.findLast(({ id }) => id === named) ??
    turns.findLast(({ unstarted }) => unstarted === null) ??
    null;
  return turn?.id ?? null;
}

/**
 * Lays out the rows from `first` on that fill `height`, before they are on
 * screen: by the height that is guessed until then the place of a reader can
 * lie beyond the end, and the end would be painted first.
 */
function layOutFrom(first: Element | null, height: number): void {
  const rows: HTMLElement[] = [];
  let left = height;
  for (let row = first; row instanceof HTMLElement && left > 0; row = row.nextElementSibling) {
    row.style.contentVisibility = "visible";
    left -= row.offsetHeight;
    rows.push(row);
  }
  // By the second frame they are on screen, and stay laid out by themselves.
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      for (const row of rows) row.style.removeProperty("content-visibility");
    }),
  );
}

/** The transcript's scroller. It keeps its place for a reader who leaves the thread and comes back. */
function Scroller({
  id,
  asks,
  scrollerRef,
  onWhy,
  onOpens,
  children,
}: {
  readonly id: string;
  /** What is asked stands on the end of the transcript, which is then what is read. */
  readonly asks: boolean;
  readonly scrollerRef: RefObject<HTMLDivElement | null>;
  /** Asks why the event of a row happened. */
  readonly onWhy: (seq: number) => void;
  /** Goes where a button of a turn leads, which says it in its attributes (`TurnMargin`). */
  readonly onOpens: (button: HTMLElement) => void;
  readonly children: React.ReactNode;
}): React.ReactElement {
  const places = useAtomValue(readingPlacesAtom);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a question that comes or goes moves nobody who reads
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (scroller === null) return;
    const topOf = (turn: Element): number =>
      turn.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    const place = places.get(id);
    places.delete(id);
    const turn =
      place && !asks ? scroller.querySelector(`[data-turn="${CSS.escape(place.turn)}"]`) : null;
    if (place && turn instanceof HTMLElement) {
      layOutFrom(turn.closest(".turn-row"), scroller.clientHeight - place.top);
      holdLine(turn, place.top);
    }
    // This runs before the element leaves the page; behind a hidden frame it has no boxes.
    return () => {
      if (scroller.getClientRects().length === 0 || scroller.scrollTop > -1) return;
      const first = [...scroller.querySelectorAll<HTMLElement>("[data-turn]")].find(
        (one) => topOf(one) + one.offsetHeight > 0,
      );
      const name = first?.getAttribute("data-turn");
      if (first && name) places.set(id, { turn: name, top: topOf(first) });
    };
  }, [id, places, scrollerRef]);
  return (
    <div
      ref={scrollerRef}
      className="scroller"
      role="log"
      aria-label="Transcript"
      aria-live="off"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroller must take the focus so that it scrolls without a mouse (WCAG 2.1.1)
      tabIndex={0}
      onClick={({ target }) => {
        const button =
          target instanceof Element ? target.closest<HTMLElement>("[data-opens]") : null;
        if (button !== null) onOpens(button);
      }}
      onKeyDown={(event) => {
        const { target, nativeEvent } = event;
        const row = target instanceof Element ? target.closest<HTMLElement>("[data-seq]") : null;
        const { seq } = row?.dataset ?? {};
        if (seq === undefined || rowKey(nativeEvent) !== "why") {
          onTranscriptKeyDown(event);
          return;
        }
        event.preventDefault();
        onWhy(Number(seq));
      }}
    >
      {children}
    </div>
  );
}

/** What is the same for every turn of the thread. */
interface Common {
  /** The newest event that was there when the thread was last left; null in one that never was. */
  readonly seen: number | null;
  /** Whether the way from the selected event back to its message is drawn. */
  readonly way: boolean;
  /** Whether the room beside the column is free. */
  readonly beside: boolean;
}

/** What only one page has, each part a plain value: the other pages turn back at their props. */
interface Own {
  /** The turn in which an event is selected, and the event. */
  readonly pickedTurn: string | null;
  readonly pickedSeq: number | null;
  /** The turn in which the unseen part begins, whether all of it is unseen, when the thread was last left, and the newest event that had come since. */
  readonly newTurn: string | null;
  readonly newWhole: boolean;
  readonly newAt: number | null;
  readonly newUpTo: number | null;
}

const NOT_HERE: Own = {
  pickedTurn: null,
  pickedSeq: null,
  newTurn: null,
  newWhole: false,
  newAt: null,
  newUpTo: null,
};

/** Some of the turns that follow each other. */
function Page({
  page,
  last,
  spoken,
  status,
  killed,
  unsent,
  foreign,
  ended,
  root,
  inHome,
  hasWorktree,
  provider,
  seen,
  way,
  beside,
  pickedTurn,
  pickedSeq,
  newTurn,
  newWhole,
  newAt,
  newUpTo,
}: Common &
  Own & {
    readonly page: TurnPage;
    /** Whether no page follows it. */
    readonly last: boolean;
    /** The turn of this page that `status` speaks of; both are null on every other page. */
    readonly spoken: string | null;
    readonly status: ThreadStatus | null;
    /** The turn that a kill ended. */
    readonly killed: string | null;
    /** Whether what never ran waited for a worker that was killed. */
    readonly unsent: boolean;
    /** Whether another worker killed it, and no person. */
    readonly foreign: boolean;
    readonly ended: boolean;
    readonly root: string | null;
    readonly inHome: boolean;
    readonly hasWorktree: boolean;
    readonly provider: string | null;
  }): React.ReactElement {
  return (
    // The key makes it a node of React's own, at which it turns back when the page is the same;
    // without one it goes through every row to find that out.
    <Fragment key="page">
      {page.map((one, index) => (
        <TurnRow
          key={one.turn.id}
          {...one}
          last={last && index === page.length - 1}
          seen={seen}
          picked={one.turn.id === pickedTurn ? pickedSeq : null}
          way={way}
          beside={beside}
          whole={newWhole && one.turn.id === newTurn}
          since={one.turn.id === newTurn ? newAt : null}
          upTo={one.turn.id === newTurn ? newUpTo : null}
          status={one.turn.id === spoken ? status : null}
          killed={one.turn.id === killed || (unsent && neverRan(one.turn.turn))}
          foreign={foreign}
          ended={ended}
          root={root}
          inHome={inHome}
          hasWorktree={hasWorktree}
          provider={provider}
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
  thread: { id, kind, status, open, provider, inHome, worktreePath },
  log,
  common,
  own,
}: {
  readonly thread: ThreadRow;
  readonly log: ThreadTurns;
  readonly common: Common;
  readonly own: Own;
}): React.ReactElement {
  // What is said of the turns, and of what is missing, is judged by what they are made of.
  const { turns, recording } = log;
  const [known, setKnown] = useState<Paged>({ turns: [], recording: null, pages: [] });
  const current =
    known.turns === turns && known.recording === recording
      ? known
      : { turns, recording, pages: pagesOf(turns, recording, known.pages) };
  if (current !== known) setKnown(current);
  const { pages } = current;
  const lane = recording?.lanes.get(id);
  const root = lane?.root ?? null;
  const end = lane?.ends.at(-1);
  const over = end?.how === "killed";
  const hollow = kind in ELSEWHERE ? null : hollowWords(log);
  const spoken = spokenOf(status, turns);
  const killed = recording === null ? null : killedTurn(recording, id);
  return (
    <div className="sheet">
      <Missing log={log} />
      {hollow !== null && <p className="hollow">{hollow}</p>}
      {pages.map((page, index) => {
        const holds = (id: string | null): boolean => page.some(({ turn }) => turn.id === id);
        const here = holds(spoken);
        const { pickedTurn, pickedSeq, newTurn, newWhole, newAt, newUpTo } = own;
        return (
          <Page
            key={page[0]?.turn.id}
            {...common}
            {...NOT_HERE}
            {...(holds(pickedTurn) && { pickedTurn, pickedSeq })}
            {...(holds(newTurn) && { newTurn, newWhole, newAt, newUpTo })}
            page={page}
            last={index === pages.length - 1}
            spoken={here ? spoken : null}
            status={here ? status : null}
            killed={killed}
            unsent={over}
            foreign={over && end.by !== null}
            ended={open === false}
            root={root}
            inHome={inHome}
            hasWorktree={worktreePath !== null}
            provider={provider}
          />
        );
      })}
    </div>
  );
}

/**
 * Under the transcript: the question, and the message box. In a window of one
 * column, or in a low one, the box rests at one line without its controls while
 * a question is open, and shows them when it takes the focus (shell.css). It
 * rests again only when the focus leaves the dock: a held Allow takes a few
 * presses at one place, and the first of them, which takes the focus from the
 * box, must not move it.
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

/** What was answered here to the newest question of the thread's last turns, while the log does not say so. */
function answeredIn(
  turns: readonly ThreadTurn[],
): { readonly seq: number; readonly decision: PermissionDecision } | null {
  const last = turns.findLast(({ unstarted }) => unstarted === null);
  const ask = last?.later.at(-1) ?? last?.items.findLast((item) => item.kind === "ask");
  return ask?.kind === "ask" && ask.answer !== null && ask.request.outcome === "waiting"
    ? { seq: ask.seq, decision: ask.answer }
    : null;
}

/** `log` without this window's messages that stand in the queue as "Sent?": there a person decides on them. */
function withoutQueued(log: ThreadTurns, queue: ThreadQueue | undefined): ThreadTurns {
  const queued = new Set(queue?.messages.map(({ id }) => id));
  const turns = log.turns.filter(
    ({ unstarted, prompt }) => unstarted !== "lost" || !queued.has(prompt?.own ?? ""),
  );
  return turns.length === log.turns.length ? log : { ...log, turns };
}

const hasNew = (since: Boundary | null): boolean => since !== null && since.upTo > since.seen;

/**
 * Says what Why tells of when it opens or turns to another event: a key does both and leaves the focus
 * where it is. Whoever has the focus in the panel hears its entry, and nothing twice.
 */
function WhySaid({
  seq,
  wordsOf,
  tileRef,
}: {
  /** The event that Why shows; null while it shows none. */
  readonly seq: number | null;
  readonly wordsOf: (seq: number) => string;
  readonly tileRef: RefObject<HTMLElement | null>;
}): React.ReactElement {
  const [said, setSaid] = useState("");
  const say = useEffectEvent(() => {
    const inside = tileRef.current?.querySelector(".panel")?.contains(document.activeElement);
    setSaid(seq === null || inside === true ? "" : `Why: ${wordsOf(seq)}`);
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs again whenever Why shows another event
  useEffect(() => {
    // The press that opened it moves the focus first, where it does.
    const timer = setTimeout(() => say());
    return () => clearTimeout(timer);
  }, [seq]);
  return (
    <p role="status" className="sr-only">
      {said}
    </p>
  );
}

/** How often it is asked whether a ship may still be under way. */
const STAND_MS = 5000;

/** Whether a part of the log that was read, or should have been, is not here. */
const isMissing = ({ recording, unread, error, torn }: ThreadTurns): boolean =>
  recording === null || unread || error !== null || torn;

/** Why the log cannot say that no ship of the thread runs. Null when it can. */
function lackOf(log: ThreadTurns, now: number): LogLack | null {
  const { recording, loading, error, closing, earlier, loadingEarlier, earlierError } = log;
  if (isMissing(log)) {
    return error === null && (loading || closing || recording === null) ? "reading" : "failed";
  }
  // Of a log that is not loaded from its beginning, what is here has to reach as far back as a step can take.
  if (!earlier || recording === null || now - recording.from >= longestStep("push")) return null;
  if (loadingEarlier) return "reading";
  return earlierError === null ? "short" : "failed";
}

/** What the header says of the thread's changes; undefined until they were read, but for a ship on its way. */
function headerOf(
  { list, preflight, isCurrent, isAfterShip, mode }: Changes,
  stand: ShipStand,
  isFree: boolean,
  own: OwnShip | undefined,
): HeaderChanges | undefined {
  const isCut = list?.truncated === true;
  const mayShip = isFree && isAfterShip;
  const ship = shipWord(stand, { preflight, isCurrent, mode, isCut, mayShip }, own);
  if (list === null) {
    return ship === "awaiting" || ship === "shipping"
      ? { added: null, removed: null, files: 0, partly: false, ship }
      : undefined;
  }
  const { files, truncated, notCompared } = list;
  const { insertions, deletions, known } = linesOf(files);
  return {
    added: known === 0 ? null : insertions,
    removed: known === 0 ? null : deletions,
    files: files.length,
    partly: truncated || notCompared.length > 0 || known < files.length,
    ship,
  };
}

/** The selections that a tile has shown. A thread that is opened again goes back to none of them. */
const shownBefore = new WeakSet<Selected>();

/** One thread: what it is, what it did, what it asks, and what is said to it next. */
export function ThreadTile({
  thread,
  rows,
  waiting = 0,
  panel,
  onPanel,
  onGo,
  onBack,
  onAct,
  onGoOn,
  onWorkers,
}: {
  readonly thread: ThreadRow;
  /** All threads, as in `ThreadMenu`. */
  readonly rows: ReadonlyMap<string, ThreadRow>;
  /** How many other threads need you. */
  readonly waiting?: number;
  /** The panel beside the thread, and the one way to change it (`usePanel`). */
  readonly panel: PanelFrame;
  readonly onPanel: (next: PanelFrame) => void;
  /** To another thread, and to an event of it. */
  readonly onGo: (thread: string, seq: number | null) => void;
  readonly onBack: () => void;
  readonly onAct: (thread: ThreadRow, act: ThreadAct) => void;
  /** Leads an ended thread on in a new one. */
  readonly onGoOn: (left: LeftOver) => void;
  /** To the Workers page of the classic view. */
  readonly onWorkers: () => void;
}): React.ReactElement {
  const { id, kind, status } = thread;
  const tileRef = useRef<HTMLElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  useBeyond(scrollerRef, id);
  const elsewhere = ELSEWHERE[kind];
  const request = status.kind === "needs_you" && elsewhere === undefined ? status.request : null;
  const queue = useCompose((s) => s.queues.get(id));
  const known = useThreadTurns(id);
  const { recording } = known;
  // Under a question, and in a thread that has ended, the queue gives way to the transcript.
  const log = request === null && thread.open !== false ? withoutQueued(known, queue) : known;
  const answered = request === null ? answeredIn(log.turns) : null;
  // What was seen is read by itself, and may come after the log.
  const factsRead = useThreadFacts((s) => s.status) !== "loading";
  const loaded = recording !== null && log.turns.length > 0 && factsRead;
  const newest = Math.max(thread.lastSeq, newestIn(recording, id));
  const boundary = useNewSince(thread, loaded, newest);
  const fresh = boundary === null ? null : newIn(log.turns, boundary);
  /** This window's own messages that stand in the transcript. */
  const standing = new Set(log.turns.flatMap(({ prompt }) => prompt?.own ?? []));
  // Until the log is read nobody knows what the thread cost.
  const cost =
    recording === null || log.turns.some(isOnlyHeard)
      ? ""
      : costLine(
          log.turns,
          contextOf(recording, id),
          recording.lanes.get(id)?.priced ?? null,
          thread.open === false,
        );

  // Opening a thread gives it the focus, and first the question it waits on. A question that
  // comes to a thread that is open does not: whoever types there would answer it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs again whenever another thread is open
  useLayoutEffect(() => {
    // A dialog over both frames gives its focus back by itself.
    if (document.activeElement?.closest('dialog, [role="dialog"]')) return;
    enterTile(tileRef.current);
  }, [id]);

  const [selected, setSelected] = useAtom(selectedEventAtom);
  const own = selected?.thread === id ? selected : null;
  /** The row on which the selected event stands, and its turn. */
  const at = own === null ? null : rowAt(log.turns, own.seq);
  const stands = loaded && at !== null;
  /** Whether what it is to open at is here, or nothing more of it comes by itself. */
  const isHere = own !== null ? at !== null : fresh !== null || !hasNew(boundary);
  const opens = loaded && (isHere || !log.loadingEarlier);
  /** Where the transcript stood when that began to be awaited: a reader who scrolls meanwhile is not moved. */
  const awaitedRef = useRef<{ readonly id: string; readonly top: number } | null>(null);
  /** The thread that the effect below has opened: whoever comes back from the classic view is not moved. */
  const openedRef = useRef<string | null>(null);
  // A thread opens at the event it was opened for; else where its reader left it (`Scroller`); else
  // where the unseen part begins; else at its end: there stands what it asks and what it does now.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once for a thread, when its log is there
  useLayoutEffect(() => {
    const tile = tileRef.current;
    if (!loaded || tile === null || openedRef.current === id) return;
    const top = scrollerRef.current?.scrollTop ?? 0;
    if (!opens) {
      awaitedRef.current = { id, top };
      return;
    }
    openedRef.current = id;
    const awaited = awaitedRef.current;
    if (awaited?.id === id && Math.abs(awaited.top - top) > 1) return;
    if (own !== null && at !== null && !shownBefore.has(own)) {
      bringTo(() => rowIn(tile, at));
      return;
    }
    if (top < -1 || request !== null) return;
    // A message that still waits stands after the turn that works.
    const last = log.turns.findLast(({ unstarted }) => unstarted === null);
    if (last?.turn.outcome === "open") return;
    bringTo(() => {
      const line = tile.querySelector<HTMLElement>(".new-since");
      if (line !== null || fresh === null) return line;
      // It begins among the steps of a closed fold, whose line says how many are new.
      const turn = CSS.escape(fresh.turn);
      return tile.querySelector<HTMLElement>(`.turn[data-turn="${turn}"] > .fold`);
    }, 20);
  }, [id, loaded, opens]);
  useLayoutEffect(() => {
    if (stands && own !== null) shownBefore.add(own);
  }, [stands, own]);
  // Under 760 px a panel leaves the dock free only while a question stands in it.
  const asks = request !== null;
  useLayoutEffect(() => {
    const dock = tileRef.current?.querySelector(".dock") ?? null;
    if (!asks && dock?.contains(document.activeElement)) coverOf(dock)?.focus();
  }, [asks]);

  const swarm = useRecorderFeed(appLog);
  /** Selects an event of this thread, and brings its row into view if it is not there. */
  const select = (seq: number, next = panel): void => {
    const tile = tileRef.current;
    const to = rowAt(log.turns, seq);
    const row = tile && to && rowIn(tile, to);
    // The line of a closed fold is not yet the row.
    const isRow = row?.matches("[data-seq]") === true;
    const stays = isRow && inSight(row);
    // Its reader may have closed the fold of what is selected already: a new selection opens it.
    if (!isRow) flushSync(() => setSelected(null));
    flushSync(() => setSelected({ thread: id, seq }));
    // It holds the row that was picked just now.
    if (next !== panel) onPanel(next);
    if (tile && to && !stays) bringTo(() => rowIn(tile, to));
  };

  const askWhy = (seq: number): void => select(seq, { ...panel, open: true, tab: "why" });

  // It is read here and not in the panel, which may be closed.
  const begun = known.turns.findLast(({ unstarted }) => unstarted === null);
  const turn = begun?.turn.outcome === "open" ? begun.id : null;
  const now = useNow(STAND_MS);
  const ownShip = useOwnShips(({ ships }) => ships.get(id));
  const over = useOwnShips((s) => s.over);
  const stand = shipStand(recording?.ships.values() ?? [], id, now, longestStep, ownShip, over);
  const lack = lackOf(known, now);
  const isSeen = panel.open && panel.tab === "changes";
  const isShort = isSeen && thread.worktreePath !== null && lack === "short";
  const loadFurther = useEffectEvent(known.loadEarlier);
  // A thread that did much in the last minutes has a log that says so only further back. Before the
  // paint: nobody has to press for it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: another thread has another log
  useLayoutEffect(() => {
    if (isShort) loadFurther();
  }, [isShort, id]);
  const changes = useChanges(thread, {
    turn,
    begun: begun?.id ?? null,
    // The clock ends a ship of which nobody will say any more, and then all is read again.
    ship: "ship" in stand ? `${stand.kind}:${stand.ship.id}` : stand.kind,
    wrote: recording?.files.findLast(({ worker }) => worker === id)?.seq ?? null,
    seen: isSeen,
  });

  /**
   * What of Changes a press asked for, until it is there: a file, by its path in git, or the foot,
   * which then takes the focus.
   */
  const [wish, setWish] = useState<{
    readonly thread: string;
    readonly file: string | null;
  } | null>(null);
  // It may come late, with the code of the panel: who has gone elsewhere by then stays there.
  const isLeft = wish?.thread !== id || !panel.open || panel.tab !== "changes";
  const isListed = (path: string): boolean =>
    changes.list?.files.some((file) => file.path === path) ?? true;
  if (wish !== null && (isLeft || (wish.file !== null && !isListed(wish.file)))) setWish(null);
  const wished = wish?.thread === id ? wish : null;

  /** Opens Changes, and there the file that git calls `file`. */
  const openChanges = (file: string | null): void => {
    onPanel({ ...panel, open: true, tab: "changes" });
    if (file === null) return;
    const { list, open, toggle } = changes;
    const isWithheld = list?.files.some(({ path, withheld }) => path === file && withheld !== null);
    if (!open.has(file) && isWithheld !== true) toggle(file);
    setWish({ thread: id, file });
  };

  /**
   * Where a button of a turn leads: to a step of it, or to Changes, and there to one file. A file in which
   * git finds no difference any more has nothing there, and neither has a thread without a worktree, or on
   * a server that shows no changes: then it is the step that wrote it.
   */
  const openFrom = ({ dataset }: HTMLElement): void => {
    const { opens, path, event } = dataset;
    const { list, offered } = changes;
    const file = list?.files.find(
      (one) => path !== undefined && (one.path === path || one.previousPath === path),
    );
    const isGone = path !== undefined && list !== null && file === undefined;
    if (opens === "step" || thread.worktreePath === null || !offered || isGone) {
      if (event !== undefined) select(Number(event));
      return;
    }
    openChanges(file?.path ?? path ?? null);
  };

  /** While Why is open: the way from the selected event back to the message of its turn. */
  const isWhy = panel.open && panel.tab === "why";
  const asked = log.turns.find(({ id }) => id === at?.turn)?.prompt?.seq ?? null;
  const way =
    isWhy && at !== null && asked !== null && asked !== at.seq ? { from: asked, to: at.seq } : null;

  const isAway = useLostAt() !== null;
  const overOf = overIn(recording, id, thread.open === false, isAway);
  const root = recording?.lanes.get(id)?.root ?? null;
  /** An event of this thread in one line, also one that has no row, as Why words it. */
  const wordsOf = (seq: number): string => {
    const moment = recording?.moments.find((one) => one.seq === seq);
    const row = rowAt(log.turns, seq);
    const turn = log.turns.find(({ id }) => id === row?.turn);
    // An answer ends its turn, and has no words for that.
    if (turn !== undefined && row !== null && moment?.kind !== "finished") {
      const over = overOf(turn);
      const words = eventWords(turn, seq, root, over) ?? eventWords(turn, row.seq, root, over);
      if (words !== null) return words;
    }
    return recording && moment ? spoken(tell(recording, moment)) : "An Event Of This Thread";
  };

  return (
    // A press on its words takes the focus to the tile, never to `<body>`.
    <main
      ref={tileRef}
      className="tile"
      data-tile={id}
      data-panel={panel.open ? "" : undefined}
      tabIndex={-1}
    >
      <ThreadHeader
        {...{ thread, rows, waiting, onBack, onAct }}
        panelOpen={panel.open}
        onPanel={() => onPanel({ ...panel, open: !panel.open })}
        changes={headerOf(changes, stand, turn === null && !asks && lack === null, ownShip)}
        changesOpen={panel.open && panel.tab === "changes"}
        onChanges={(ship) => {
          onPanel({ ...panel, open: true, tab: "changes" });
          // After the panel, which takes the focus where it covers the thread.
          setWish(ship ? { thread: id, file: null } : null);
        }}
      />
      {/* A question that comes while the thread is open takes no focus, so it is said, and so is
          the answer, with which the card goes. A line that stands before its words come is read
          out; the key makes the next question, in the same words, a new one. */}
      <p role="status" className="sr-only">
        {request !== null && <span key={request.seq}>{askTitle(thread, request)}</span>}
        {answered !== null && (
          <span key={`answer-${answered.seq}`}>{DECIDED[answered.decision]}</span>
        )}
      </p>
      <WhySaid seq={isWhy ? (own?.seq ?? null) : null} wordsOf={wordsOf} tileRef={tileRef} />
      {/* The key: another thread's transcript is not scrolled to where this one was. */}
      <Scroller
        key={id}
        id={id}
        asks={asks}
        scrollerRef={scrollerRef}
        onWhy={askWhy}
        onOpens={openFrom}
      >
        <Transcript
          thread={thread}
          log={log}
          common={{
            seen: boundary?.seen ?? null,
            way: isWhy,
            beside: !panel.open,
          }}
          own={{
            ...NOT_HERE,
            pickedTurn: at?.turn ?? null,
            pickedSeq: at?.seq ?? null,
            ...(fresh !== null && {
              newTurn: fresh.turn,
              newWhole: fresh.whole,
              newAt: boundary?.at ?? null,
              newUpTo: boundary?.upTo ?? null,
            }),
          }}
        />
      </Scroller>
      <SpineEnds
        key={`ends-${id}`}
        marks={marksOf(log.turns, overOf)}
        seen={boundary?.seen ?? null}
        way={way}
        tileRef={tileRef}
      />
      <Spine
        key={`spine-${id}`}
        thread={thread}
        turns={log.turns}
        root={root}
        selected={at?.seq ?? null}
        tileRef={tileRef}
        onSelect={select}
        onWhy={askWhy}
        onLeave={() => focusTile(tileRef.current)}
        overOf={overOf}
      />
      <ToLatest key={`latest-${id}`} scrollerRef={scrollerRef} />
      {elsewhere !== undefined ? (
        <div className="tile-note">
          <p>{elsewhere}</p>
          <button type="button" className="button" onClick={onWorkers}>
            Open In Classic View
          </button>
        </div>
      ) : (
        <Dock key={`dock-${id}`}>
          {request !== null && <RequestCard key={request.seq} thread={thread} request={request} />}
          <ThreadComposer
            thread={thread}
            cost={cost}
            standing={standing}
            onGoOn={(unsent) => {
              // One whose words are missing is the last message all the same.
              const { text = null, cutFrom = null } =
                log.turns.findLast(({ wordless }) => wordless !== "nobody")?.prompt ?? {};
              onGoOn({ request: text, isCut: cutFrom !== null, unsent });
            }}
          />
        </Dock>
      )}
      {elsewhere === undefined && thread.open !== false && (
        <Quote key={`quote-${id}`} thread={id} tileRef={tileRef} onWhy={askWhy} />
      )}
      {panel.open && (
        <PanelPart
          key={`panel-${id}`}
          {...{ thread, rows, recording, log, swarm, changes }}
          turns={log.turns}
          tab={panel.tab}
          {...{ stand, lack }}
          onReadLog={isMissing(known) ? known.retry : known.loadEarlier}
          busy={asks ? "question" : turn === null ? null : "turn"}
          selected={own?.seq ?? null}
          wide={panel.wide === true}
          onWide={(wide) => onPanel({ ...panel, wide })}
          onTab={(tab) => onPanel({ ...panel, open: true, tab })}
          onGo={(to, seq) => {
            if (to !== id) onGo(to, seq);
            else if (seq !== null) select(seq);
          }}
          toShip={wished !== null && wished.file === null}
          toFile={wished?.file ?? null}
          onShip={() => setWish(null)}
          onFile={() => setWish(null)}
          onOpenFile={openChanges}
          onDraft={() => {
            if (coverOf(tileRef.current) !== null) onPanel({ ...panel, open: false });
            focusTile(tileRef.current);
          }}
          onClose={() => onPanel({ ...panel, open: false })}
        />
      )}
    </main>
  );
}
