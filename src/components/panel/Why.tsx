import { useState } from "react";
import { Lack, type LackProps } from "#components/panel/Lack";
import { Markdown } from "#components/thread/Markdown";
import { Output } from "#components/thread/Output";
import { useCauses } from "#hooks/useCauses";
import type { ThreadTurns } from "#hooks/useThreadTurns";
import type { CausalityWalkResult } from "#lib/causality-walk";
import { escapeForDisplay } from "#lib/display-escape";
import { clockSeconds, day } from "#lib/recorder/clock";
import { appLog } from "#lib/recorder/feed";
import { type Moment, type Recording, subjectOf } from "#lib/recorder/recording";
import { spoken, tell, workerName } from "#lib/recorder/words";
import { rowAt } from "#lib/thread/spine";
import { eventWords, type Over, overIn } from "#lib/thread/step-words";
import type { ThreadRow } from "#lib/thread/threads";
import type { ThreadTurn } from "#lib/thread/turns";
import { type Place, placeOf, type WayEntry, wayOf } from "#lib/thread/way";
import { useLostAt } from "#store/link";

/** What joins two entries where the log names no cause. */
const JOINED: Readonly<Record<Exclude<WayEntry["link"], "recordedCause">, string>> = {
  sameCall: "Same Call",
  sameTurn: "Same Turn",
  sameShip: "Same Ship",
  sameWorker: "Same Thread",
};
const LETTERS = 400;
const ROW_LETTERS = 6000;
const FOLLOWED = 6;
const NUMBER = new Intl.NumberFormat("en-US");

/** How the thread's log is read: what is not here of it, and how that is asked for. */
type Reading = Pick<
  ThreadTurns,
  "earlier" | "loadingEarlier" | "earlierError" | "loadEarlier" | "error" | "closing" | "retry"
>;

/** What is said of a thing that is not here, by why it is not. Each is another matter, and they are never merged. */
interface Words {
  readonly away: string;
  readonly reading: string;
  readonly failed: string;
  readonly before: string;
}

const HERE: Words = {
  away: "This Event Is Not Loaded, And The Server Is Away.",
  reading: "Reading This Event",
  failed: "This Event Could Not Be Read.",
  before: "This Event Is Not In What Is Loaded.",
};
/** Of a cause that the log names. */
const CAUSE: Words = {
  away: "Its Cause Is Not Loaded, And The Server Is Away.",
  reading: "Reading Its Cause",
  failed: "Its Cause Could Not Be Read.",
  before: "Its Cause Lies Before What Is Loaded.",
};
/** Where the turn begins in what is not loaded: whether a cause was recorded there is not known. */
const BEGINNING: Words = {
  away: "What Came Before Is Not Loaded, And The Server Is Away.",
  reading: "Reading What Came Before",
  failed: "What Came Before Could Not Be Read.",
  before: "What Came Before Is Not Loaded.",
};

/** Something of this thread that lies at `place`, and what brings it here. */
function lackAt(words: Words, place: Place, log: Reading): LackProps {
  if (place === "between") {
    // It is read by itself until that fails.
    if (log.closing) return { words: words.reading };
    const press = { label: "Read It Again", onPress: log.retry };
    return { words: words.failed, failed: true, press };
  }
  const { earlier, loadingEarlier: busy, earlierError } = log;
  const failed = earlierError !== null;
  const press = { label: "Load Earlier Turns", busy, onPress: () => log.loadEarlier() };
  return { words: failed ? words.failed : words.before, failed, press: earlier ? press : null };
}

/** The selected event is not here. */
function eventLack(
  seq: number,
  recording: Recording | null,
  log: Reading,
  isAway: boolean,
): LackProps {
  if (isAway) return { words: HERE.away };
  if (recording === null) {
    if (log.error === null) return { words: HERE.reading };
    const press = { label: "Read It Again", onPress: log.retry };
    return { words: HERE.failed, failed: true, press };
  }
  const place = placeOf(recording, seq);
  // Nothing is missing where it would stand: it is newer than what is here, or in no log at all.
  return place === null ? { words: HERE.before } : lackAt(HERE, place, log);
}

/** What of the log names the cause of the first entry, and is not here; null where nothing does. */
function causeLack(
  missing: number,
  causes: CausalityWalkResult | null,
  { thread, recording, log, onGo }: WhyProps & { readonly recording: Recording },
): LackProps | null {
  if (causes === null) return { words: CAUSE.reading };
  const cause = causes.rows.at(-1);
  if (cause === undefined && causes.failure !== null) return null;
  if (cause === undefined && causes.incomplete) {
    return { words: "Its Cause Is Not In The Log Any More." };
  }
  const worker = cause === undefined ? null : subjectOf(cause);
  if (worker !== null && worker !== thread.id) {
    // No page of this thread brings it: the other one reads itself back to it.
    const press = { label: "Go To Its Cause", onPress: () => onGo(worker, missing) };
    return { words: "Its Cause Lies In Another Thread.", press };
  }
  const place = placeOf(recording, missing);
  return place === null
    ? { words: "Its Cause Is No Event Of This Thread." }
    : lackAt(CAUSE, place, log);
}

/**
 * What stands over the first entry when the log names a cause of it that is not here. The walk finds out
 * where that lies.
 */
function Cause({
  missing,
  ...props
}: WhyProps & { readonly recording: Recording; readonly missing: number }): React.ReactElement {
  const isAway = useLostAt() !== null;
  const [attempt, setAttempt] = useState(0);
  const causes = useCauses(appLog, isAway ? null : missing, attempt);
  if (isAway) return <Lack words={CAUSE.away} />;
  const again = {
    label: "Read It Again",
    busy: causes === null,
    onPress: () => setAttempt((n) => n + 1),
  };
  const lack = causeLack(missing, causes, props);
  if (lack === null) return <Lack words={CAUSE.failed} failed press={again} />;
  // The button stays under the finger while it reads.
  return <Lack {...lack} press={causes === null && attempt > 0 ? again : (lack.press ?? null)} />;
}

interface WhyProps {
  readonly thread: ThreadRow;
  readonly seq: number | null;
  /** What the turns are made of, as the tile has it (`useThreadTurns`). */
  readonly recording: Recording | null;
  readonly turns: readonly ThreadTurn[];
  readonly log: Reading;
  readonly onGo: (thread: string, seq: number | null) => void;
}

interface Known {
  readonly thread: ThreadRow;
  readonly recording: Recording;
  readonly turns: readonly ThreadTurn[];
  readonly root: string | null;
  readonly overOf: (turn: ThreadTurn) => Over;
  /** Whether the beginning of the turn that the way starts with is not loaded. */
  readonly partial: boolean;
}

/** The start of a turn of this thread whose message was not recorded: it has no row and no mark. */
const isBare = ({ moment }: Pick<WayEntry, "moment">, { thread, turns }: Known): boolean =>
  (moment.kind === "running" || moment.kind === "chat") &&
  (moment.worker ?? thread.id) === thread.id &&
  turns.find(({ id }) => id === moment.turn)?.prompt?.seq == null;

const cut = (text: string, letters = LETTERS): string =>
  text.length > letters ? `${text.slice(0, letters).toWellFormed()}…` : text;

/** What stands for a message that the log does not have here: this window's own copy, or why there is none. */
function bareWords({ seq }: Moment, { turns, partial }: Known): string {
  const one = turns.find(({ turn }) => turn.seq === seq);
  if (one?.prompt) return escapeForDisplay(cut(one.prompt.text));
  if (one?.wordless === "nobody") return "No Message Began This Turn";
  return partial || one?.wordless === "unloaded" ? "Message Not Loaded" : "Message Not Recorded";
}

function wordsAt({ moment }: Pick<WayEntry, "moment">, known: Known): string {
  const { recording, turns, root, overOf } = known;
  if (moment.kind === "sent") {
    const said = recording.prompts.get(moment.seq)?.text ?? null;
    if (said !== null) return escapeForDisplay(cut(said));
  }
  if (isBare({ moment }, known)) return bareWords(moment, known);
  const at = rowAt(turns, moment.seq);
  const turn = turns.find(({ id }) => id === at?.turn);
  const words = turn === undefined ? null : eventWords(turn, moment.seq, root, overOf(turn));
  return words ?? spoken(tell(recording, moment));
}

function Entry({
  entry,
  known,
  on,
  here = false,
  onGo,
}: {
  readonly entry: Pick<WayEntry, "moment" | "name">;
  readonly known: Known;
  /** The day of the event that is asked about: a time of another one says which. */
  readonly on: string;
  readonly here?: boolean;
  readonly onGo: (thread: string, seq: number | null) => void;
}): React.ReactElement {
  const { thread, recording } = known;
  const { moment, name } = entry;
  const { worker, at, seq } = moment;
  const of = day(at);
  const other = worker !== null && worker !== thread.id;
  const inside = (
    <>
      <span className="chain-head">
        <span dir="auto">{other ? `${workerName(recording, worker)}, ${name}` : name}</span>
        <time dateTime={new Date(at).toISOString()}>
          {of === on ? clockSeconds(at) : `${of}, ${clockSeconds(at)}`}
        </time>
      </span>
      <span className="chain-text" dir="auto">
        {wordsAt(entry, known)}
      </span>
    </>
  );
  return isBare(entry, known) ? (
    <div className="chain">{inside}</div>
  ) : (
    <button
      type="button"
      className="chain"
      aria-current={here ? "true" : undefined}
      onClick={() => onGo(worker ?? thread.id, seq)}
    >
      {inside}
    </button>
  );
}

/** What was said last before the event `seq`, in its turn. */
function saidBefore(turns: readonly ThreadTurn[], seq: number): string | null {
  const at = rowAt(turns, seq);
  const items = turns.find(({ id }) => id === at?.turn)?.items ?? [];
  const last = items.findLast(
    (item) => (item.kind === "say" || item.kind === "think") && item.seq < seq,
  );
  return last?.kind === "say" || last?.kind === "think" ? cut(last.text) : null;
}

/** What led to the selected event, what followed, and the row of the log. */
export function Why(props: WhyProps): React.ReactElement {
  const { thread, seq, recording, turns, log, onGo } = props;
  const isAway = useLostAt() !== null;
  if (seq === null) {
    return (
      <p className="hollow">
        <strong>Nothing Selected.</strong> Press A Step Of The Thread, Or A Mark Beside It.
      </p>
    );
  }
  const way = recording === null ? null : wayOf(recording, seq);
  if (recording === null || way === null) {
    return <Lack {...eventLack(seq, recording, log, isAway)} />;
  }
  const { before, here, after, missing, begins, unloaded } = way;
  const known: Known = {
    thread,
    recording,
    turns,
    root: recording.lanes.get(thread.id)?.root ?? null,
    overOf: overIn(recording, thread.id, thread.open === false, isAway),
    partial: unloaded !== null,
  };
  const on = day(here.moment.at);
  const said = saidBefore(turns, seq);
  const rest = after.length - FOLLOWED;
  const row = JSON.stringify(recording.log.find(seq), null, 2) ?? "";
  return (
    <>
      <h3>What Led To This</h3>
      {missing !== null ? (
        <Cause key={missing} {...props} recording={recording} missing={missing} />
      ) : unloaded !== null ? (
        <Lack {...(isAway ? { words: BEGINNING.away } : lackAt(BEGINNING, unloaded, log))} />
      ) : (
        !begins && <p className="said">Cause Not Recorded. The Chain Starts Here.</p>
      )}
      <ol>
        {before.map((entry) => (
          <li key={`${entry.moment.kind}-${entry.moment.seq}`}>
            <Entry {...{ entry, known, on, onGo }} />
            {entry.link !== "recordedCause" && (
              <p className="said">
                {entry.cited ? JOINED[entry.link] : `Cause Not Recorded, ${JOINED[entry.link]}`}
              </p>
            )}
          </li>
        ))}
        <li>
          <Entry entry={here} {...{ known, on, onGo }} here />
        </li>
      </ol>
      {said !== null && (
        <>
          <h3>What It Said Just Before</h3>
          <div className="chain-said">
            <Markdown text={said} />
          </div>
        </>
      )}
      {after.length > 0 && (
        <>
          <h3>What Followed</h3>
          <ol>
            {after.slice(0, FOLLOWED).map((entry) => (
              <li key={`${entry.moment.kind}-${entry.moment.seq}`}>
                <Entry {...{ entry, known, on, onGo }} />
              </li>
            ))}
          </ol>
          {rest > 0 && <p className="said">{`And ${NUMBER.format(rest)} More`}</p>}
        </>
      )}
      <details key={seq}>
        <summary>{`Event ${NUMBER.format(seq)}`}</summary>
        <Output name="The Recorded Event" value={cut(row, ROW_LETTERS)} />
      </details>
    </>
  );
}
