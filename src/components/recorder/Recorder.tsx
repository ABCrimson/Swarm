import "./recorder.css";

import { useResizeObserver } from "@crimson_dev/use-resize-observer";
import { useAtomValue } from "jotai";
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { BlankStrip } from "#components/recorder/BlankStrip";
import { Brief } from "#components/recorder/Brief";
import { Desk } from "#components/recorder/Desk";
import { Dock } from "#components/recorder/Dock";
import { LaneHeaders } from "#components/recorder/LaneHeaders";
import { ListView } from "#components/recorder/ListView";
import { RecorderTitle, RecorderTools } from "#components/recorder/RecorderHead";
import { Stage, useRuler } from "#components/recorder/Stage";
import { Keys, Transport } from "#components/recorder/Transport";
import { useDeck } from "#hooks/useDeck";
import { isNowhere } from "#hooks/usePageKeys";
import { usePresent } from "#hooks/usePresent";
import { useRecorderFeed } from "#hooks/useRecorderFeed";
import { escapeForDisplay } from "#lib/display-escape";
import { type Absence, lastAbsence, onAbsence } from "#lib/recorder/absence";
import type { LiveWorkers } from "#lib/recorder/as-of";
import { clock, DAY_MS, day } from "#lib/recorder/clock";
import { Deck, type DeckInput } from "#lib/recorder/deck";
import { answered, named, narrow, newestStretch } from "#lib/recorder/digest";
import { appLog, type FeedState, type LogSource, PAGE_EVENTS } from "#lib/recorder/feed";
import { heightFor, leastLane, stageOf } from "#lib/recorder/layout";
import type { Moment, Recording } from "#lib/recorder/recording";
import { rangeWords } from "#lib/recorder/words";
import { oneColumnAtom } from "#store/ui";

/** The recorder's own width from which it has room for a gutter, and for three columns under the strip. */
const GUTTER_FROM = 640;
const WIDE_FROM = 880;
/** Until the strip is measured, and at the least; the stylesheet never gives its box less. */
const STAGE_MIN = 260;

const NOBODY: readonly string[] = [];
const NO_ASKS: readonly ReadonlyMap<number, number | null>[] = [];

interface RecorderProps {
  /** The workers to show; without it all of them. */
  readonly workers?: ReadonlySet<string>;
  /** Names by worker id, for a worker whose spawn lies before what is loaded. */
  readonly names?: ReadonlyMap<string, string>;
  /** Which workers exist now; null while that is not known. */
  readonly live: LiveWorkers;
  /** The workers whose chat asks for an approval: the log does not hold every such question. */
  readonly asking?: readonly string[];
  /** What the chats know of the requests in the log, by seq: when each was answered, or null while it is open. */
  readonly asks?: readonly ReadonlyMap<number, number | null>[];
  /** The log to read; without it the app's. */
  readonly source?: LogSource;
  readonly title?: string;
  readonly onOpenWorker: (id: string) => void;
  /** Goes to where a first worker is spawned. */
  readonly onSpawn: () => void;
}

/**
 * The flight recorder: the persisted event log as one strip of time, a lane
 * per worker. It measures the box it is mounted in and not the window, so it
 * works as a page, beside something else, and for some of the workers.
 */
export function Recorder({
  workers,
  names,
  live,
  asking = NOBODY,
  asks = NO_ASKS,
  source = appLog,
  title = "Recorder",
  onOpenWorker,
  onSpawn,
}: RecorderProps): React.ReactElement {
  const { state, retry, loadEarlier } = useRecorderFeed(source);
  const absence = useSyncExternalStore(onAbsence, lastAbsence);
  const retriedRef = useRef(false);
  const shownRef = useRef(false);
  // After the effects of the head, which asks for what was before it; and again each time the page is shown.
  useLayoutEffect(() => {
    shownRef.current = true;
    return () => {
      shownRef.current = false;
    };
  }, []);
  const { recording: read } = state;
  const known = read === null ? null : answered(read, asks);
  const whole = known === null || names === undefined ? known : named(known, names);
  const recording = whole === null || workers === undefined ? whole : narrow(whole, workers);
  // The others are not this recorder's to speak of.
  const present = live === null || workers === undefined ? live : live.intersection(workers);
  // The button that was pressed goes with the strip it stood on, and what follows takes the focus on.
  const again = () => {
    retriedRef.current = true;
    retry();
  };
  if (recording === null || recording.lanes.size === 0) {
    const blank =
      recording === null
        ? state.status === "failed"
          ? "failed"
          : "loading"
        : recording.tears.length > 0
          ? "torn"
          : recording.earlier
            ? "unread"
            : "empty";
    return (
      <section className="rec" aria-label={title}>
        <BlankStrip
          title={title}
          state={blank}
          note={
            blank === "unread" &&
            recording !== null && (
              <History recording={recording} feed={state} onEarlier={loadEarlier} />
            )
          }
          shownRef={shownRef}
          retriedRef={retriedRef}
          onSpawn={onSpawn}
          onRetry={again}
        />
      </section>
    );
  }
  return (
    <Recorded
      title={title}
      recording={recording}
      live={present}
      asking={workers === undefined ? asking : asking.filter((id) => workers.has(id))}
      absence={absence}
      feed={state}
      source={source}
      shownRef={shownRef}
      retriedRef={retriedRef}
      onRetry={again}
      onEarlier={loadEarlier}
      onOpenWorker={onOpenWorker}
    />
  );
}

interface RecordedProps {
  readonly title: string;
  readonly recording: Recording;
  readonly live: LiveWorkers;
  readonly asking: readonly string[];
  readonly absence: Absence | null;
  readonly feed: FeedState;
  readonly source: LogSource;
  readonly shownRef: React.RefObject<boolean>;
  /** Whether this is what reading the log again brought: from "Read It Again", or from the tab of a tear. */
  readonly retriedRef: React.RefObject<boolean>;
  readonly onRetry: () => void;
  readonly onEarlier: () => void;
  readonly onOpenWorker: (id: string) => void;
}

/** What the list shows, while it is open. */
interface Listed {
  readonly only: readonly Moment[] | null;
  readonly pages: number;
}

function Recorded({
  title,
  recording,
  live,
  asking,
  absence,
  feed,
  source,
  shownRef,
  retriedRef,
  onRetry,
  onEarlier,
  onOpenWorker,
}: RecordedProps): React.ReactElement {
  const now = usePresent(recording.now);
  const left = absence?.left ?? null;
  const input: DeckInput = { recording, now, live, asking, left };
  const [deck] = useState(() => new Deck(input, { from: opensAt(recording, left) }));
  const [listed, setListed] = useState<Listed | null>(null);
  const rootRef = useRef<HTMLElement>(null);
  const windowRef = useRef<HTMLDivElement>(null);
  const gripRef = useRef<HTMLDivElement>(null);
  const detailsRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLElement>(null);
  const focusedRef = useRef<Element>(null);
  const keysId = useId();
  const root = useBox(rootRef);
  const strip = useBox(windowRef);
  // In a window of one column it is pressed with a finger, and lanes that share a height are too low for one.
  const oneColumn = useAtomValue(oneColumnAtom);
  const slim = root.width > 0 && (root.width < GUTTER_FROM || oneColumn);
  const wide = root.width === 0 || root.width >= WIDE_FROM;

  useLayoutEffect(() => {
    deck.load({ recording, now, live, asking, left });
  }, [deck, recording, now, live, asking, left]);
  useLayoutEffect(() => deck.resize(strip.width), [deck, strip.width]);
  useEffect(() => () => deck.rest(), [deck]);

  const rows = useDeck(deck, (state) => state.rows);
  const shown = useDeck(deck, (state) => state.recording);
  const ruler = useRuler(deck, slim);
  const lanes = slim ? null : heightFor(rows.length, ruler.height, root.height);
  const layout = stageOf(shown, rows, {
    height: slim ? root.height : Math.max(STAGE_MIN, strip.height, lanes ?? 0),
    least: leastLane(root.height),
    ruler: ruler.height,
    slim,
  });
  const { earlier } = feed;
  const history =
    earlier === null ? null : <History recording={shown} feed={feed} onEarlier={onEarlier} />;
  const toStrip = () => (gripRef.current ?? listRef.current)?.focus({ preventScroll: true });
  const list = listed !== null;
  const picked = useDeck(deck, (state) => state.picked);

  // What is pressed can take itself off the page: a row that selects, a stretch
  // that opens, the last page of the log. A focus that went with it would be on
  // the document, where the strip's keys are dead, so it goes on from there.
  useLayoutEffect(() => {
    const had = focusedRef.current;
    if (had === null || had.isConnected || !isNowhere(document.activeElement)) return;
    if (picked !== null && detailsRef.current !== null) {
      detailsRef.current.focus({ preventScroll: true });
    } else toStrip();
  });

  // The button that had the log read again went with the strip it stood on.
  useLayoutEffect(() => {
    if (!retriedRef.current) return;
    retriedRef.current = false;
    const at = document.activeElement;
    // The title of a page has taken it already where it would have been nowhere.
    if (isNowhere(at) || at === rootRef.current?.querySelector("h1")) {
      gripRef.current?.focus({ preventScroll: true });
    }
  }, [retriedRef]);

  /** Escape lets go of what is selected, wherever in the recorder the focus is. */
  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    const { lit, lane } = deck.store.getState();
    // An open popover takes the key first.
    if ((lit === null && lane === null) || event.currentTarget.querySelector(":popover-open")) {
      return;
    }
    event.preventDefault();
    deck.clear();
    toStrip();
  };

  const tools = (
    <RecorderTools
      deck={deck}
      list={list}
      onList={(on) => setListed(on ? { only: null, pages: 1 } : null)}
    />
  );
  return (
    <section
      ref={rootRef}
      className="rec"
      data-slim={slim || undefined}
      aria-label={title}
      onKeyDown={onKeyDown}
      onFocus={(event) => {
        focusedRef.current = event.target;
      }}
      onBlur={({ currentTarget, relatedTarget }) => {
        if (relatedTarget !== null && !currentTarget.contains(relatedTarget)) {
          focusedRef.current = null;
        }
      }}
    >
      <div className="rec-page">
        <RecorderTitle
          title={title}
          range={[
            ...(shown.session === null ? [] : [escapeForDisplay(shown.session)]),
            rangeWords(shown.from, shown.to),
          ].join(", ")}
          note={history}
          shownRef={shownRef}
        >
          {slim ? undefined : tools}
        </RecorderTitle>
        {/* The head stays in view where the page scrolls, and these scroll with it. */}
        {slim && tools}
        <Brief
          deck={deck}
          absence={absence}
          room={slim ? 3 : wide ? 4 : 3}
          onOpenWorker={onOpenWorker}
          onList={(only) => setListed({ only, pages: 1 })}
        />
        {listed === null ? (
          <div
            className="rec-body"
            style={lanes === null ? undefined : { "--lanes": `${lanes}px` }}
          >
            <div ref={windowRef} className="rec-window">
              <Stage
                deck={deck}
                layout={layout}
                ruler={ruler}
                slim={slim}
                torn={earlier !== null}
                gripRef={gripRef}
                keysId={keysId}
                onEnter={() => detailsRef.current?.focus()}
                onReload={onRetry}
              />
            </div>
            <Transport deck={deck} slim={slim} keysId={keysId} toStrip={toStrip} />
            <LaneHeaders deck={deck} layout={layout} slim={slim} single={!wide} />
          </div>
        ) : (
          <ListView
            deck={deck}
            ref={listRef}
            only={listed.only}
            shown={listed.pages}
            onMore={() => setListed({ ...listed, pages: listed.pages + 1 })}
            onAll={() => setListed({ only: null, pages: 1 })}
            history={history}
          />
        )}
        {!slim && (
          <Desk
            deck={deck}
            source={source}
            wide={wide}
            detailsRef={detailsRef}
            onOpenWorker={onOpenWorker}
            onDone={toStrip}
          />
        )}
      </div>
      {slim && (
        <Dock
          deck={deck}
          source={source}
          layout={layout}
          stageRef={windowRef}
          detailsRef={detailsRef}
          onOpenWorker={onOpenWorker}
          onDone={toStrip}
        />
      )}
      <Keys id={keysId} />
      <Said deck={deck} />
    </section>
  );
}

/** Where the strip opens: at the time the person left, else on the newest night. */
function opensAt(recording: Recording, left: number | null): number | null {
  const { from, to } = recording;
  if (left !== null && left > from) return left < to ? left : null;
  return to - from <= DAY_MS ? null : newestStretch(recording);
}

/** That the log goes further back, and the way there. How many events lie before is not known. */
function History({
  recording,
  feed,
  onEarlier,
}: {
  readonly recording: Recording;
  readonly feed: FeedState;
  readonly onEarlier: () => void;
}): React.ReactElement {
  const count = PAGE_EVENTS.toLocaleString("en-US");
  const { earlierError, loadingEarlier } = feed;
  const { from } = recording.log;
  return (
    <>
      <span role={earlierError === null ? undefined : "alert"}>
        {earlierError === null
          ? `History Before ${day(from)}, ${clock(from)} Is Not Loaded`
          : "Earlier Events Could Not Be Read"}
      </span>{" "}
      <button
        type="button"
        className="rec-btn"
        aria-disabled={loadingEarlier || undefined}
        aria-busy={loadingEarlier || undefined}
        title={earlierError === null ? undefined : escapeForDisplay(earlierError)}
        onClick={() => !loadingEarlier && onEarlier()}
      >
        {loadingEarlier ? "Reading Earlier Events" : `Load Up To ${count} Earlier Events`}
      </button>
    </>
  );
}

/** The one polite live region: every step, fold, stretch and jump says itself here. */
function Said({ deck }: { readonly deck: Deck }): React.ReactElement {
  const said = useDeck(deck, (state) => state.said);
  return (
    <p className="sr-only" role="status">
      {said}
    </p>
  );
}

interface Box {
  readonly width: number;
  readonly height: number;
}

/** An element's size: read before the first paint, then observed. */
function useBox(ref: React.RefObject<HTMLElement | null>): Box {
  const [first, setFirst] = useState<Box>({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const element = ref.current;
    if (element !== null) setFirst({ width: element.clientWidth, height: element.clientHeight });
  }, [ref]);
  const seen = useResizeObserver({ ref });
  return { width: seen.width ?? first.width, height: seen.height ?? first.height };
}
