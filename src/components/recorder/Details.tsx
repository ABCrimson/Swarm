import { Glyph } from "#components/recorder/Glyph";
import { OpenWorker } from "#components/recorder/OpenWorker";
import { useCauses } from "#hooks/useCauses";
import { useDeck } from "#hooks/useDeck";
import type { CausalityWalkResult } from "#lib/causality-walk";
import { escapeForDisplay, escapePathForDisplay } from "#lib/display-escape";
import { pluralize } from "#lib/format";
import { clock, clockSeconds, day, elapsed } from "#lib/recorder/clock";
import type { Deck } from "#lib/recorder/deck";
import { recordedStates } from "#lib/recorder/evidence";
import type { LogSource } from "#lib/recorder/feed";
import { keyOf, markOf, titled } from "#lib/recorder/marks";
import {
  CODEX_ASKS,
  descriptionOf,
  type Moment,
  modelAt,
  partlyLoaded,
  type Recording,
  SILENT_AFTER_MS,
  subjectOf,
  type Turn,
  tornAfter,
  tornIn,
  WHOSE_WORDS,
} from "#lib/recorder/recording";
import type { Step } from "#lib/recorder/thread";
import {
  answerWords,
  askLine,
  callTold,
  cutWords,
  dollars,
  remedyWords,
  runsOn,
  spoken,
  stamp,
  tell,
  tokens,
  workerName,
} from "#lib/recorder/words";

/** The turn a moment belongs to. */
export function turnOf(recording: Recording, moment: Moment): Turn | null {
  const id = "turn" in moment ? moment.turn : null;
  return id === null ? null : (recording.turns.get(id) ?? null);
}

/** Everything the log holds about one moment, and what it leaves out, said. */
export function Details({
  deck,
  source,
  moment,
  ref,
  inside,
  onOpenWorker,
  onDone,
}: {
  readonly deck: Deck;
  /** The log the recording is of: a cause may lie before what is loaded. */
  readonly source: LogSource;
  readonly moment: Moment;
  readonly ref: React.Ref<HTMLElement>;
  /** Whether the turn's calls are listed here, because no column beside it does. */
  readonly inside: boolean;
  readonly onOpenWorker: (id: string) => void;
  readonly onDone: () => void;
}): React.ReactElement {
  const recording = useDeck(deck, (state) => state.recording);
  const live = useDeck(deck, (state) => state.live);
  const from = useDeck(deck, (state) => state.pickedFrom);
  const found = useDeck(deck, (state) => state.thread);
  const { worker } = moment;
  const name = workerName(recording, worker);
  const line = tell(recording, moment);
  const turn = turnOf(recording, moment);
  const spread = recording.to - recording.from;
  // As of the playhead the turn was still running, whatever is known of its end.
  const running =
    moment.kind === "running" && turn !== null && from !== null && ranAt(recording, turn, from);
  const title = running ? `This Turn, Still Running At ${stamp(from, spread)}` : line.words;
  const said = lastSaid(turn, running ? from : (turn?.end ?? moment.at));
  const lane = worker === null ? undefined : recording.lanes.get(worker);
  const model = lane === undefined ? null : modelAt(lane, moment.seq, turn?.id ?? null);
  const cutShort = turn !== null && tornIn(recording, turn.start, turn.end ?? recording.now);
  const close = () => {
    deck.clear();
    onDone();
  };
  return (
    <section
      ref={ref}
      className="rec-moment rec-card"
      aria-label={`${name}: ${title}`}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        close();
      }}
    >
      <header>
        <h2>
          {name}: {title}
        </h2>
        <p>
          {stamp(moment.at, spread, true)}
          {lane !== undefined && `, ${runsOn(lane)}`}
          {model !== null && ` On ${escapeForDisplay(model)}`}
        </p>
        <div className="rec-card-actions">
          {worker !== null && (live === null || live.has(worker)) && (
            <OpenWorker name={name} onOpen={() => onOpenWorker(worker)} />
          )}
          {found !== null && found.before.length + found.after.length > 0 && (
            <button type="button" className="rec-btn" onClick={() => deck.zoomToThread()}>
              Zoom To Thread
            </button>
          )}
          <button
            type="button"
            className="rec-btn"
            data-quiet=""
            aria-label="Close The Details"
            onClick={close}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M4 4l8 8M12 4l-8 8" />
            </svg>
          </button>
        </div>
      </header>
      <dl>
        {fieldsOf(recording, deck, moment, turn, running ? from : null).map(([term, value]) => (
          <div key={term}>
            <dt>{term}</dt>
            <dd title={typeof value === "string" ? value : undefined}>{value}</dd>
          </div>
        ))}
      </dl>
      <Chain deck={deck} source={source} />
      {said !== null && (
        <div className="rec-said">
          <h3>
            Last Thing It Said{cutShort && " That Is Loaded"}
            {said.partial && ", Cut Off"}
          </h3>
          <blockquote title={said.text}>{said.text}</blockquote>
        </div>
      )}
      {inside && turn !== null && turn.calls.length > 0 && <InsideTurn deck={deck} turn={turn} />}
    </section>
  );
}

/** Whether `turn` is known to have been running at `at`: its end came later, or it had been heard of lately. */
function ranAt(recording: Recording, turn: Turn, at: number): boolean {
  if (at < turn.start) return false;
  if (turn.end !== null) return turn.end > at;
  if (turn.last >= at) return true;
  return (
    turn.outcome === "open" &&
    at - turn.last <= SILENT_AFTER_MS &&
    !tornIn(recording, turn.last, at)
  );
}

function lastSaid(
  turn: Turn | null,
  by: number,
): { readonly text: string; readonly partial: boolean } | null {
  if (turn === null) return null;
  const said = turn.end === null || by >= turn.end ? turn.said.at(-1) : undefined;
  return said === undefined
    ? null
    : { text: escapeForDisplay(said.text), partial: said.partial === true };
}

type Field = readonly [string, React.ReactNode];

function fieldsOf(
  recording: Recording,
  deck: Deck,
  moment: Moment,
  turn: Turn | null,
  asOf: number | null,
): Field[] {
  const fields: Field[] = [];
  const line = tell(recording, moment);
  if (moment.kind === "asked") {
    const request = recording.requests.get(moment.seq);
    if (request !== undefined) {
      const { quote } = askLine(recording, request);
      if (quote !== null) fields.push(["Asked", <code key="asked">{quote}</code>]);
      const { reason, tool } = request;
      const description = descriptionOf(request.input);
      if (reason !== null && CODEX_ASKS.has(tool)) {
        fields.push(["Reason Given", escapeForDisplay(reason)], ["Whose Words", WHOSE_WORDS]);
      } else if (reason !== null) fields.push(["Reason", escapeForDisplay(reason)]);
      if (description !== null && description !== reason) {
        fields.push(["Description", escapeForDisplay(description)]);
      }
      const waiting = deck.store.getState().present.waiting.has(request.seq);
      fields.push(["Answer", answerWords(recording, request, waiting)]);
    }
  } else if (
    moment.kind === "shipped" ||
    moment.kind === "shipFailed" ||
    moment.kind === "shipStarted"
  ) {
    const ship = recording.ships.get(moment.ship);
    if (ship?.pushedRef != null) {
      fields.push(["Branch", <code key="branch">{escapeForDisplay(ship.pushedRef)}</code>]);
    }
    if (ship?.error != null) {
      if (ship.error.message !== null) {
        fields.push(["Error", escapeForDisplay(ship.error.message)]);
      }
      if (ship.error.remedy !== null) fields.push(["To Fix", remedyWords(ship.error.remedy)]);
    }
  } else if (moment.kind === "killed") {
    if (moment.kept !== null) {
      const why = moment.kept === "dirty" ? "Had Unsaved Changes" : "Was Not Safe For Git";
      fields.push(["Work", `Its Worktree ${why} And Was Kept`]);
    }
  } else if (moment.kind === "model") {
    if (moment.from !== null) {
      fields.push(["Before", <code key="before">{escapeForDisplay(moment.from)}</code>]);
    }
    fields.push(["Now", <code key="now">{escapeForDisplay(moment.to)}</code>]);
    if (moment.reason !== null) fields.push(["Reason", escapeForDisplay(moment.reason)]);
  } else if (moment.kind === "message") {
    fields.push(["Message", messageWords(moment.body)]);
  } else if (moment.kind === "sent") {
    const prompt = recording.prompts.get(moment.seq);
    const text = prompt?.text ?? null;
    const cut = prompt === undefined ? null : cutWords(prompt);
    fields.push(["Message", text === null ? "Not Recorded" : escapeForDisplay(text)]);
    if (cut !== null) fields.push(["Recorded", cut]);
  } else if (moment.kind === "unsent") {
    if (line.quote !== null) fields.push(["Reason", line.quote]);
  } else if (moment.kind === "failed") {
    if (turn?.error != null) fields.push(["Error", escapeForDisplay(turn.error)]);
  } else if (line.quote !== null && line.code) {
    fields.push([FIELD_NAMES[moment.kind] ?? "What", <code key="what">{line.quote}</code>]);
  }
  if (turn !== null) {
    const calls = asOf === null ? turn.calls : turn.calls.filter(({ at }) => at <= asOf);
    const until = asOf ?? turn.end;
    const partly = partlyLoaded(recording, turn);
    const length =
      until === null
        ? tornAfter(recording, turn.lastSeq)
          ? "Its End Is Not Loaded"
          : "No End Is Recorded"
        : `${elapsed(until - turn.start)}${turn.startKnown ? "" : " Or More, The Start Is Not Recorded"}`;
    fields.push([
      "Turn",
      `${length}, ${pluralize(partly ? "Loaded Tool Call" : "Tool Call", calls.length)}`,
    ]);
    if (asOf === null && turn.dollars !== null) fields.push(["Cost", dollars(turn.dollars)]);
    else if (asOf === null && turn.tokens !== null) fields.push(["Used", tokens(turn.tokens)]);
    const files = filesOf(recording, turn, asOf ?? turn.end ?? recording.to);
    if (files.length > 0)
      fields.push([partly ? "Files, As Loaded" : "Files", <FileNames key="files" paths={files} />]);
  }
  if (moment.kind === "chat") fields.push(["Prompt", "Prompts Are Not In The Log"]);
  return fields;
}

/** What a bus message carries: its text, or its fields as they are in the log. */
function messageWords(body: unknown): React.ReactNode {
  return typeof body === "string" ? (
    escapeForDisplay(body)
  ) : (
    <code>{escapeForDisplay(JSON.stringify(body) ?? "")}</code>
  );
}

const FIELD_NAMES: Partial<Record<Moment["kind"], string>> = {
  commit: "Commit",
  file: "File",
  input: "Typed",
  refused: "Asked",
  other: "Event",
};

function filesOf(recording: Recording, turn: Turn, to: number): string[] {
  const { files } = recording;
  const own = files.filter(
    ({ worker, at }) => worker === turn.worker && at >= turn.start && at <= to,
  );
  return [...new Set(own.map(({ path }) => path))];
}

function FileNames({ paths }: { readonly paths: readonly string[] }): React.ReactElement {
  const shown = paths.map(escapePathForDisplay);
  const [first] = shown;
  return (
    <span title={shown.join("\n")}>
      <code>{first}</code>
      {shown.length > 1 && ` And ${shown.length - 1} More`}
    </span>
  );
}

const LINKS: Readonly<Record<Step["link"], string>> = {
  recordedCause: "Caused",
  sameCall: "Same Call",
  sameTurn: "Same Turn",
  sameShip: "Same Ship",
  sameWorker: "Same Worker",
};

/** What stands where the walk back through unloaded history has not reached a root; null when it has. */
function gapBefore(causes: CausalityWalkResult | null): string | null {
  if (causes === null) return "Reading Its Cause";
  if (causes.failure !== null) return "Could Not Be Read";
  if (causes.incomplete) return "Not In The Log";
  return causes.truncated ? "More Before This" : null;
}

/** The way from the root to this moment and on: a solid link is recorded, a dashed one only shares an id. */
function Chain({
  deck,
  source,
}: {
  readonly deck: Deck;
  readonly source: LogSource;
}): React.ReactElement | null {
  const recording = useDeck(deck, (state) => state.recording);
  const present = useDeck(deck, (state) => state.present);
  const found = useDeck(deck, (state) => state.thread);
  const causes = useCauses(source, found?.missing ?? null);
  if (found === null) return null;
  const { before, moment, after, missing } = found;
  const spread = recording.to - recording.from;
  const box = (of: Moment, current = false) => (
    <button
      type="button"
      className="rec-node"
      aria-current={current || undefined}
      onClick={() => !current && deck.pick(of)}
    >
      <Glyph of={markOf(recording, of, present).glyph} />
      <span>
        <b>{markOf(recording, of, present).label}</b>
        <small>
          {/* The card names its worker; a step names one only when it is another's. */}
          {of.worker !== moment.worker && `${workerName(recording, of.worker)} `}
          {stamp(of.at, spread, true)}
        </small>
      </span>
    </button>
  );
  const link = (kind: Step["link"]) => (
    <span className="rec-link" data-joined={kind === "recordedCause" ? undefined : ""}>
      {LINKS[kind]}
    </span>
  );
  if (before.length + after.length === 0 && missing === null) {
    return (
      <p className="rec-alone">
        The Log Records No Cause For This Moment, And{" "}
        {tornAfter(recording, moment.seq)
          ? "What Came Of It May Be In What Could Not Be Read."
          : "Nothing That Came Of It."}
      </p>
    );
  }
  return (
    <ol className="rec-chain" aria-label="Why It Happened">
      {missing !== null && gapBefore(causes) !== null && (
        <li>
          <span className="rec-node" data-missing="">
            {gapBefore(causes)}
          </span>
          {link("recordedCause")}
        </li>
      )}
      {missing !== null &&
        causes?.rows.map((event) => (
          <li key={event.seq}>
            <span className="rec-node" data-missing="" title="Not Loaded On The Strip">
              <span>
                <b>{titled(event.type)}</b>
                <small>
                  {workerName(recording, subjectOf(event))} {day(event.ts)}, {clock(event.ts)}
                </small>
              </span>
            </span>
            {link("recordedCause")}
          </li>
        ))}
      {before.map((step) => (
        <li key={keyOf(step.moment)}>
          {box(step.moment)}
          {link(step.link)}
        </li>
      ))}
      <li>{box(moment, true)}</li>
      {after.map((step) => (
        <li key={keyOf(step.moment)}>
          {link(step.link)}
          {box(step.moment)}
        </li>
      ))}
    </ol>
  );
}

/** What a turn did, call by call, up to the playhead's time when it is still running there. */
export function InsideTurn({
  deck,
  turn,
}: {
  readonly deck: Deck;
  readonly turn: Turn;
}): React.ReactElement {
  const recording = useDeck(deck, (state) => state.recording);
  const root = recording.lanes.get(turn.worker)?.root ?? null;
  const states = recordedStates(recording, turn);
  const heading = `Inside This Turn${partlyLoaded(recording, turn) ? ", As Loaded" : ""}`;
  return (
    <section className="rec-inside" aria-labelledby={`inside-${turn.id}`}>
      <h2 id={`inside-${turn.id}`}>{heading}</h2>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a list that scrolls has to be reachable from the keyboard */}
      <ol tabIndex={0} aria-labelledby={`inside-${turn.id}`}>
        {turn.calls.map((call, index) => {
          const state = states[index] ?? "requested";
          const { words, quote } = callTold(call, state, root);
          return (
            <li
              key={call.seq}
              data-failed={(state === "ran" && call.failed) || undefined}
              title={spoken({ words, quote, code: true })}
            >
              <time>{clockSeconds(call.at)}</time>
              <span>
                {words} {quote !== null && <code>{quote}</code>}
              </span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
