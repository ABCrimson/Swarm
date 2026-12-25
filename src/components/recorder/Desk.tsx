import { Details, InsideTurn, turnOf } from "#components/recorder/Details";
import { useDeck, useSwarmAt } from "#hooks/useDeck";
import { escapePathForDisplay } from "#lib/display-escape";
import { pluralize } from "#lib/format";
import type { Deck } from "#lib/recorder/deck";
import type { LogSource } from "#lib/recorder/feed";
import { keyOf } from "#lib/recorder/marks";
import { search, tornIn } from "#lib/recorder/recording";
import { dollars, providerName, since, spoken, stamp, tell, workerName } from "#lib/recorder/words";

const FILES = 5;
/** The stylesheet shows as many of these as its desk has the height for. */
const MOMENTS = 7;

/** What the playhead is on: the money, the moment and the files. */
export function Desk({
  deck,
  source,
  wide,
  detailsRef,
  onOpenWorker,
  onDone,
}: {
  readonly deck: Deck;
  readonly source: LogSource;
  /** Whether there is a third column. */
  readonly wide: boolean;
  readonly detailsRef: React.RefObject<HTMLElement | null>;
  readonly onOpenWorker: (id: string) => void;
  /** The details are closed: focus goes back to the strip. */
  readonly onDone: () => void;
}): React.ReactElement {
  const picked = useDeck(deck, (state) => state.picked);
  const recording = useDeck(deck, (state) => state.recording);
  const turn = picked === null ? null : turnOf(recording, picked);
  const inside = turn !== null && turn.calls.length > 0;
  return (
    <div className="rec-desk">
      <Totals deck={deck} />
      {picked === null ? (
        <JustBefore deck={deck} />
      ) : (
        <Details
          key={keyOf(picked)}
          deck={deck}
          source={source}
          moment={picked}
          ref={detailsRef}
          inside={!wide}
          onOpenWorker={onOpenWorker}
          onDone={onDone}
        />
      )}
      {wide && (inside ? <InsideTurn deck={deck} turn={turn} /> : <Files deck={deck} />)}
    </div>
  );
}

/** The heading balances its lines, which would otherwise break inside a date. */
const unbroken = (words: string): string => words.replaceAll(" ", "\u00a0");

/** The sums at the playhead. They are of what is loaded, and say from when that is where it is not all. */
export function Totals({ deck }: { readonly deck: Deck }): React.ReactElement {
  const swarm = useSwarmAt(deck, "desk");
  const recording = useDeck(deck, (state) => state.recording);
  const { earlier: partial, lanes, log } = recording;
  const started = [...lanes.values()].filter(({ turns }) => turns.length > 0);
  const names = (of: typeof started) => [
    ...new Set(of.flatMap(({ provider }) => (provider === null ? [] : [providerName(provider)]))),
  ];
  const paid = swarm.lanes.filter((lane) => lane.dollars > 0).map(({ lane }) => lane);
  const priced = names(paid);
  // Money whose session start is not loaded has no provider to name.
  if (paid.some(({ provider }) => provider === null)) {
    priced.push(priced.length > 0 ? "Other Agents" : "Agents");
  }
  const unpriced = names(started.filter((lane) => lane.priced === false));
  const spread = recording.to - log.from;
  const start = unbroken(stamp(log.from, spread));
  const by = unbroken(stamp(swarm.at, spread));
  // The heading, when there is one, has said the time.
  const counted = priced.length > 0 ? "Since Then" : `Since ${start}`;
  return (
    <section className="rec-totals" aria-label="Totals At The Playhead">
      {priced.length > 0 && (
        <>
          <h2>
            Spent On {priced.join(" And ")} {partial ? `From ${start} To` : "By"} {by}
          </h2>
          <strong>{dollars(swarm.dollars)}</strong>
        </>
      )}
      {priced.length === 0 && started.some((lane) => lane.priced === true) && (
        <p>
          No Cost {partial ? "Loaded" : "Recorded"} By {by}
        </p>
      )}
      {unpriced.length > 0 && (
        <p>
          {unpriced.join(" And ")} {unpriced.length === 1 ? "Reports" : "Report"} No Price
        </p>
      )}
      <p>
        {pluralize("File", swarm.files)} Written{partial && ` ${counted}`}
      </p>
      {tornIn(recording, recording.from, swarm.at) && <p>Without What Could Not Be Read</p>}
    </section>
  );
}

function JustBefore({ deck }: { readonly deck: Deck }): React.ReactElement {
  const recording = useDeck(deck, (state) => state.recording);
  const at = useDeck(deck, (state) => state.desk.at);
  const { moments } = recording;
  const upTo = search(moments.length, (i) => (moments[i]?.at ?? at) <= at);
  const near = moments.slice(Math.max(0, upTo - MOMENTS), upTo).reverse();
  const torn = tornIn(recording, near[0]?.at ?? recording.from, at);
  return (
    <section className="rec-moment" aria-labelledby="rec-before">
      <h2 id="rec-before">Just Before The Playhead</h2>
      {torn && <p>What Came Right Before This Could Not Be Read</p>}
      {near.length === 0 && !torn && (
        <p>Nothing Is {recording.earlier ? "Loaded" : "Recorded"} Before This</p>
      )}
      <ol className="rec-just">
        {near.map((moment) => {
          const line = tell(recording, moment);
          return (
            <li key={keyOf(moment)}>
              <button type="button" onClick={() => deck.pick(moment)} title={spoken(line)}>
                <time>{since(moment.at, at, true)}</time>
                <span>{workerName(recording, moment.worker)}</span>
                <span>
                  {line.words}
                  {line.quote !== null && (
                    <>
                      {" "}
                      <q data-code={line.code || undefined}>{line.quote}</q>
                    </>
                  )}
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function Files({ deck }: { readonly deck: Deck }): React.ReactElement {
  const recording = useDeck(deck, (state) => state.recording);
  const at = useDeck(deck, (state) => state.desk.at);
  const { files } = recording;
  const upTo = search(files.length, (i) => (files[i]?.at ?? at) <= at);
  // The newest writing of each path, newest first.
  const last = new Map<string, number>();
  for (let i = upTo - 1; i >= 0 && last.size < FILES; i--) {
    const file = files[i];
    if (file !== undefined && !last.has(file.path)) last.set(file.path, file.at);
  }
  return (
    <section className="rec-files" aria-labelledby="rec-files">
      <h2 id="rec-files">Last Files Written</h2>
      {last.size === 0 && (
        <p>
          {recording.earlier || tornIn(recording, recording.from, at) ? "None Loaded" : "None Yet"}
        </p>
      )}
      <ol>
        {[...last].map(([path, when]) => {
          const shown = escapePathForDisplay(path);
          return (
            <li key={path}>
              <code title={shown}>
                <bdi>{shown}</bdi>
              </code>
              <time>{since(when, at)}</time>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
