import { Glyph } from "#components/recorder/Glyph";
import { OpenWorker } from "#components/recorder/OpenWorker";
import { useDeck } from "#hooks/useDeck";
import { pluralize } from "#lib/format";
import type { Absence } from "#lib/recorder/absence";
import type { LiveWorkers } from "#lib/recorder/as-of";
import { clock, DAY_MS, day, elapsed } from "#lib/recorder/clock";
import type { Deck } from "#lib/recorder/deck";
import { digest, type Need, newestStretch } from "#lib/recorder/digest";
import { keyOf, markOf } from "#lib/recorder/marks";
import { type Moment, type Recording, tornAfter, tornIn } from "#lib/recorder/recording";
import {
  askLine,
  calmWords,
  dollars,
  needLine,
  providerName,
  since,
  workerName,
} from "#lib/recorder/words";

/**
 * The first thing read on return: who waits on the person, what else needs
 * them, and what the time away came to. It speaks for the end of the log,
 * never for the playhead, and it never says that all is well.
 */
export function Brief({
  deck,
  absence,
  room,
  onOpenWorker,
  onList,
}: {
  readonly deck: Deck;
  readonly absence: Absence | null;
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
      <InChat deck={deck} onOpenWorker={onOpenWorker} />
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
      <Digest deck={deck} absence={absence} />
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
}): React.ReactElement | null {
  const recording = useDeck(deck, (state) => state.recording);
  const needs = useDeck(deck, (state) => state.needs);
  const { now } = useDeck(deck, (state) => state.present);
  const live = useDeck(deck, (state) => state.live);
  const inChat = useDeck(deck, (state) => state.asking.length > 0);
  const { waiting, unread } = needs;
  const [oldest] = waiting;
  if (oldest === undefined) {
    // Who asks in a chat is named instead.
    if (inChat) return null;
    return <p className="rec-calm">{calmWords(recording, needs)}</p>;
  }
  const { request } = oldest;
  const name = workerName(recording, request.worker);
  const ask = askLine(recording, request);
  const many = waiting.length > 1;
  const who = request.subagent === null ? name : `${name}'s Subagent`;
  // What followed may have answered it.
  const torn = (seq: number) => tornAfter(recording, seq);
  const verb = waiting.some((each) => torn(each.request.seq)) ? "Were" : "Are";
  return (
    <div className="rec-headline">
      <h2>
        <span className="rec-hatch" aria-hidden="true" />
        {many
          ? `${unread ? "At Least " : ""}${waiting.length} Threads ${verb} Waiting On You`
          : `${who} ${torn(request.seq) ? "Was" : "Is"} Waiting On You`}
      </h2>
      <p>
        {many && `${name} The Longest${unread ? " Of These" : ""}, `}
        {torn(request.seq) ? `Since ${since(request.at, now)}` : `For ${elapsed(now - request.at)}`}
        , {ask.words} {ask.quote !== null && <code>{ask.quote}</code>}
        {torn(request.seq) && ". What Followed Could Not Be Read"}
      </p>
      <div>
        {isLive(live, request.worker) && (
          <OpenWorker name={name} onOpen={() => onOpenWorker(request.worker)} />
        )}
        <button type="button" className="rec-btn" data-quiet="" onClick={() => deck.nextWaiting()}>
          {many ? "Show Them" : "Show It"}
        </button>
      </div>
    </div>
  );
}

/** Who asks in a chat for what the log does not count as waiting: a webview chat's approvals are never in it. */
function InChat({
  deck,
  onOpenWorker,
}: {
  readonly deck: Deck;
  readonly onOpenWorker: (id: string) => void;
}): React.ReactElement | null {
  const recording = useDeck(deck, (state) => state.recording);
  const asking = useDeck(deck, (state) => state.asking);
  const [first] = asking;
  if (first === undefined) return null;
  const name = workerName(recording, first);
  const many = asking.length > 1;
  const partly = recording.earlier || recording.tears.length > 0;
  return (
    <div className="rec-headline">
      <h2>
        <span className="rec-hatch" aria-hidden="true" />
        {many ? `${asking.length} Threads Ask You In Their Chats` : `${name} Asks You In Its Chat`}
      </h2>
      <p>
        The {partly && "Loaded "}Log Holds No Open Request Of {many ? "Theirs" : "Its Own"}
      </p>
      <div>
        <OpenWorker name={name} onOpen={() => onOpenWorker(first)} />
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
function sinceWords(from: number, to: number, now: number): string {
  const evening = new Date(from).getHours() >= 17;
  const morning = new Date(to).getHours() < 12;
  const night = evening && morning && day(from) !== day(to) && to - from < DAY_MS;
  return night && day(to) === day(now) ? "Last Night" : `Since ${day(from)}, ${clock(from)}`;
}

/** What to say of an absence in which nothing loaded happened; false when something did. */
function nothingIn(recording: Recording, { left, back }: Absence): string | false {
  if (recording.earlier && back < recording.log.from) return "Nothing Of That Is Loaded.";
  if (left < recording.to && back >= recording.from) return false;
  return tornIn(recording, left, back)
    ? "What Was Recorded Then Could Not Be Read."
    : "Nothing Was Recorded.";
}

function Digest({
  deck,
  absence,
}: {
  readonly deck: Deck;
  readonly absence: Absence | null;
}): React.ReactElement {
  const recording = useDeck(deck, (state) => state.recording);
  const { now } = useDeck(deck, (state) => state.present);
  const { earlier: partial } = recording;
  const loaded = recording.log.from;
  const nothing = absence !== null && nothingIn(recording, absence);
  if (absence !== null && nothing !== false) {
    return (
      <p className="rec-digest">
        You Were Away {elapsed(absence.back - absence.left)}. {nothing}
      </p>
    );
  }
  const away = absence;
  const from = away?.left ?? newestStretch(recording);
  const sum = digest(recording, from, away?.back);
  const paid = sum.priced.filter((provider) => provider !== null).map(providerName);
  // Money whose session start is not loaded has no provider to name.
  if (paid.length < sum.priced.length) paid.push(paid.length > 0 ? "Other Agents" : "Agents");
  const unpaid = [
    sum.uncosted > 0 && `${pluralize("Turn", sum.uncosted)} Gave No Cost`,
    sum.unpriced.length > 0 &&
      `${sum.unpriced.map(providerName).join(" And ")} ${sum.unpriced.length === 1 ? "Reports" : "Report"} No Price`,
  ]
    .filter((words) => words !== false)
    .join("; ");
  // The counts are of what is loaded, which can be the smaller part of the time away.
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
          : `${sinceWords(from, recording.to, now)}. `}
      {cut &&
        `Of That Only What Came After ${day(loaded)}, ${clock(loaded)} Is Loaded${sum.torn ? ". " : ": "}`}
      {sum.torn && "Part Of It Could Not Be Read: "}
      {sum.finished.length + sum.unfinished.length === 0 &&
        (sum.torn || sum.endless ? "No Turn Is Known To Have Ended. " : "No Turn Ended. ")}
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
      {sum.unsent.length > 0 && (
        <>
          {count("unsent", sum.unsent, pluralize("Message", sum.unsent.length))}{" "}
          {sum.unsent.length === 1 ? "Was" : "Were"} Not Sent.{" "}
        </>
      )}
      {sum.unknown.length > 0 && (
        <>
          What Became Of {count("unknown", sum.unknown, pluralize("Message", sum.unknown.length))}{" "}
          Is Not Known.{" "}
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
      {paid.length > 0 && (
        <>
          {paid.join(" And ")} Cost <b>{dollars(sum.dollars)}</b>
          {unpaid === "" ? "." : "; "}
        </>
      )}
      {unpaid !== "" && `${unpaid}.`}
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
