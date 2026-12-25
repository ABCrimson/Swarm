import { Glyph } from "#components/recorder/Glyph";
import { Button } from "#components/ui/Button";
import { useDeck } from "#hooks/useDeck";
import { pluralize } from "#lib/format";
import type { Absence } from "#lib/recorder/absence";
import type { LiveWorkers } from "#lib/recorder/as-of";
import { clock, DAY_MS, day, elapsed } from "#lib/recorder/clock";
import type { Deck } from "#lib/recorder/deck";
import { digest, type Need, newestStretch } from "#lib/recorder/digest";
import { keyOf, markOf } from "#lib/recorder/marks";
import type { Moment } from "#lib/recorder/recording";
import { askLine, dollars, needLine, providerName, workerName } from "#lib/recorder/words";

/**
 * The first thing read on return: who waits on the person, what else needs
 * them, and what the time away came to. It speaks for the end of the log,
 * never for the playhead, and it never says that all is well.
 */
export function Brief({
  deck,
  absence,
  partial,
  room,
  onOpenWorker,
  onList,
}: {
  readonly deck: Deck;
  readonly absence: Absence | null;
  /** Whether the log goes further back than what is loaded. */
  readonly partial: boolean;
  /** How many needs get a line of their own. */
  readonly room: number;
  readonly onOpenWorker: (id: string) => void;
  /** Opens the list with only these marks. */
  readonly onList: (only: readonly Moment[]) => void;
}): React.ReactElement {
  const needs = useDeck(deck, (state) => state.needs);
  const others = needs.others.length > room ? needs.others.slice(0, room - 1) : needs.others;
  const rest = needs.others.slice(others.length);
  return (
    <section className="rec-brief" aria-label="What Needs You">
      <Headline deck={deck} onOpenWorker={onOpenWorker} />
      {needs.others.length > 0 && (
        <ul className="rec-needs">
          {others.map((need) => (
            <li key={keyOf(need.moment)}>
              <NeedButton deck={deck} need={need} />
            </li>
          ))}
          {rest.length > 0 && (
            <li>
              <button
                type="button"
                onClick={() => onList(needs.others.map(({ moment }) => moment))}
              >
                And {rest.length} {rest.every(({ older }) => older) ? "Older Ones" : "More"}
              </button>
            </li>
          )}
        </ul>
      )}
      <Digest deck={deck} absence={absence} partial={partial} />
    </section>
  );
}

function isLive(live: LiveWorkers, id: string): boolean {
  return live === null || live.has(id);
}

function Headline({
  deck,
  onOpenWorker,
}: {
  readonly deck: Deck;
  readonly onOpenWorker: (id: string) => void;
}): React.ReactElement {
  const recording = useDeck(deck, (state) => state.recording);
  const { waiting } = useDeck(deck, (state) => state.needs);
  const { now } = useDeck(deck, (state) => state.present);
  const live = useDeck(deck, (state) => state.live);
  const [oldest] = waiting;
  if (oldest === undefined) {
    return <p className="rec-calm">Nothing Is Waiting On You</p>;
  }
  const { request } = oldest;
  const name = workerName(recording, request.worker);
  const ask = askLine(recording, request);
  const many = waiting.length > 1;
  return (
    <div className="rec-headline">
      <h2>
        <span className="rec-hatch" aria-hidden="true" />
        {many ? `${waiting.length} Workers Are Waiting On You` : `${name} Is Waiting On You`}
      </h2>
      <p>
        {many && `${name} The Longest, `}For {elapsed(now - request.at)}, {ask.words}{" "}
        {ask.quote !== null && <code>{ask.quote}</code>}
      </p>
      <div>
        {isLive(live, request.worker) && (
          <Button size="sm" onClick={() => onOpenWorker(request.worker)}>
            Open {name}
          </Button>
        )}
        <button type="button" className="rec-btn" data-quiet="" onClick={() => deck.nextWaiting()}>
          {many ? "Show Them" : "Show It"}
        </button>
      </div>
    </div>
  );
}

function NeedButton({
  deck,
  need,
}: {
  readonly deck: Deck;
  readonly need: Need;
}): React.ReactElement {
  const recording = useDeck(deck, (state) => state.recording);
  const present = useDeck(deck, (state) => state.present);
  const { glyph } = markOf(recording, need.moment, present);
  return (
    <button type="button" onClick={() => deck.pick(need.moment)}>
      <Glyph of={glyph} />
      {needLine(recording, need, present.now)}
    </button>
  );
}

/** "Last Night" where that is what it was, else since when. */
function sinceWords(from: number, to: number): string {
  const evening = new Date(from).getHours() >= 17;
  const morning = new Date(to).getHours() < 12;
  return evening && morning && day(from) !== day(to) && to - from < DAY_MS
    ? "Last Night"
    : `Since ${day(from)}, ${clock(from)}`;
}

function Digest({
  deck,
  absence,
  partial,
}: {
  readonly deck: Deck;
  readonly absence: Absence | null;
  readonly partial: boolean;
}): React.ReactElement {
  const recording = useDeck(deck, (state) => state.recording);
  if (absence !== null && absence.left >= recording.to) {
    return (
      <p className="rec-digest">
        You Were Away {elapsed(absence.back - absence.left)}. Nothing Was Recorded.
      </p>
    );
  }
  const away = absence;
  const from = away?.left ?? newestStretch(recording);
  const sum = digest(recording, from, away?.back);
  const known = new Set(
    recording.lanes
      .values()
      .filter(({ priced: known, turns }) => known === true && turns.length > 0)
      .map(({ provider }) => provider)
      .filter((provider) => provider !== null)
      .map(providerName),
  );
  // Money whose session start is not loaded has no provider to name.
  const priced = known.size === 0 && sum.dollars > 0 ? new Set(["Agents"]) : known;
  // The counts are of what is loaded, which can be the smaller part of the time away.
  const loaded = recording.log.from;
  const cut = partial && away !== null && away.left < loaded;
  // Without a rest that sets the newest stretch apart, it can have begun before what is loaded.
  const begun = partial && away === null && from === recording.from;
  const count = (key: string, list: readonly Moment[], words: string) => (
    <Count deck={deck} name={key} list={list} words={words} />
  );
  const shipped = sum.shipped.length > 0;
  const refused = sum.shipFailed.length > 0;
  return (
    <p className="rec-digest">
      {away !== null
        ? `You Were Away ${elapsed(away.back - away.left)}. `
        : begun
          ? `Since ${day(loaded)}, ${clock(loaded)}, Where The Loaded History Begins. `
          : `${sinceWords(from, recording.to)}. `}
      {cut && `Of That Only What Came After ${day(loaded)}, ${clock(loaded)} Is Loaded: `}
      {sum.finished.length + sum.unfinished.length === 0 && "No Turn Ended. "}
      {sum.finished.length > 0 && (
        <>
          {count("finished", sum.finished, pluralize("Turn", sum.finished.length))} Finished
          {sum.unfinished.length === 0 && ". "}
        </>
      )}
      {sum.unfinished.length > 0 && (
        <>
          {sum.finished.length > 0 ? " And " : ""}
          {count(
            "unfinished",
            sum.unfinished,
            sum.finished.length > 0
              ? String(sum.unfinished.length)
              : pluralize("Turn", sum.unfinished.length),
          )}{" "}
          Did Not{sum.finished.length === 0 && " Finish"}.{" "}
        </>
      )}
      {shipped && (
        <>{count("shipped", sum.shipped, pluralize("Ship", sum.shipped.length))} Went Out</>
      )}
      {refused && (
        <>
          {shipped ? ", " : ""}
          {count(
            "shipFailed",
            sum.shipFailed,
            shipped ? String(sum.shipFailed.length) : pluralize("Ship", sum.shipFailed.length),
          )}{" "}
          Did Not{!shipped && " Go Out"}
        </>
      )}
      {sum.commits.length > 0 && (
        <>
          {shipped || refused ? ", From " : ""}
          {count("commits", sum.commits, pluralize("Commit", sum.commits.length))}
          {!(shipped || refused) && " Made"}
        </>
      )}
      {(shipped || refused || sum.commits.length > 0) && ". "}
      {sum.asked.length > 0 && (
        <>
          You Were Asked{" "}
          {count("asked", sum.asked, sum.asked.length === 1 ? "Once" : `${sum.asked.length} Times`)}
          .{" "}
        </>
      )}
      {priced.size > 0 && (
        <>
          {[...priced].join(" And ")} Cost <b>{dollars(sum.dollars)}</b>
        </>
      )}
      {sum.unpriced.length > 0 &&
        `${priced.size > 0 ? "; " : ""}${sum.unpriced.map(providerName).join(" And ")} ${sum.unpriced.length === 1 ? "Reports" : "Report"} No Price`}
      {(priced.size > 0 || sum.unpriced.length > 0) && "."}
    </p>
  );
}

/** A number that walks its marks: the first press selects the first one, each later press the next. */
function Count({
  deck,
  name,
  list,
  words,
}: {
  readonly deck: Deck;
  readonly name: string;
  readonly list: readonly Moment[];
  readonly words: string;
}): React.ReactElement {
  const at = useDeck(deck, ({ walk }) => (walk?.key === name ? walk.index : null));
  return (
    <button
      type="button"
      className="rec-count"
      aria-pressed={at !== null}
      onClick={() => deck.walk(name, list)}
    >
      {at === null || list.length < 2 ? words : `${at + 1} Of ${list.length}`}
    </button>
  );
}
