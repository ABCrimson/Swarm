import { Fragment, useLayoutEffect, useRef, useState } from "react";
import { Markdown } from "#components/thread/Markdown";
import { Output } from "#components/thread/Output";
import { PassingButton } from "#components/thread/PassingButton";
import { StatusMark } from "#components/thread/StatusMark";
import { StepRow } from "#components/thread/StepRow";
import { TurnMargin } from "#components/thread/TurnMargin";
import { CodeText } from "#components/ui/CodeText";
import { focusTile } from "#hooks/useHandOff";
import { useNow } from "#hooks/useNow";
import { escapeForDisplay, settledStreamText, spellInvisibleInCode } from "#lib/display-escape";
import { pluralize } from "#lib/format";
import { clock, clockSeconds, elapsed } from "#lib/recorder/clock";
import { askedOf } from "#lib/recorder/evidence";
import { spokenLabel } from "#lib/recorder/marks";
import { isRetry } from "#lib/recorder/payload";
import { isBeforeWriting, isUnacknowledged, mayHaveRun, neverRan } from "#lib/recorder/recording";
import { cutWords, dollars } from "#lib/recorder/words";
import { holdLine } from "#lib/thread/hold";
import { isLimit, lastHeard, type ThreadStatus } from "#lib/thread/status";
import {
  receiptLine,
  receiptOf,
  type StepKind,
  stepKind,
  type ThreadTurn,
  type TurnItem,
} from "#lib/thread/turns";
import { remaining, took } from "#lib/thread/words";
import { useLostAt } from "#store/link";

export interface TurnProps {
  readonly turn: ThreadTurn;
  /** The thread's state, for the turn it speaks of; null for every other. */
  readonly status: ThreadStatus | null;
  /** The worktree that paths are shown from. */
  readonly root: string | null;
  /** What runs its thread. */
  readonly provider?: string | null;
  /** The day, where it is another than the turn's before. */
  readonly day: string | null;
  /** Whether the tile may use the room beside the column. */
  readonly beside: boolean;
  /** Whether some of what the turn did may not be loaded. */
  readonly partial: boolean;
  /** Whether a kill of its worker ended it, or kept it from beginning: its process did not end by itself. */
  readonly killed?: boolean;
  /** Whether it was another worker that killed it, and no person. */
  readonly foreign?: boolean;
  /** Whether its thread has ended: then nothing of it runs, also when no end of the turn was recorded. */
  readonly ended?: boolean;
}

/** Nothing recorded for longer than this is worth a line. */
const QUIET_AFTER_MS = 5 * 60_000;

/** How long nothing was recorded, where that was long. */
export function Quiet({ from, to }: { readonly from: number; readonly to: number }) {
  if (to - from <= QUIET_AFTER_MS) return null;
  return <p className="hush">{`${elapsed(to - from)} Of Quiet`}</p>;
}

/** A step of a running turn stands in one of the last places, or folds. */
const STANDING = 4;

interface Entry {
  readonly item: TurnItem;
  /** Text keeps its key from its first letter to the recording, though its seq changes on the way. */
  readonly key: string;
  /** When everything before it was over. */
  readonly after: number;
}

const isSaid = ({ item }: Entry): boolean => item.kind === "say";

/** Whether nobody is known to have answered it, here or elsewhere. */
const isOpen = ({ item }: Pick<Entry, "item">): boolean =>
  item.kind === "ask" && askedOf(item.request, item.answer) === "open";

/** When `item` was over. */
function endOf(item: TurnItem): number {
  if (item.kind === "step") return item.call.end ?? item.at;
  if (item.kind === "ask") return item.request.answeredAt ?? item.at;
  return item.at;
}

/** Text that still streams, without a last letter that the next piece may change. */
function settled(item: TurnItem): TurnItem {
  return item.kind === "say" || item.kind === "think"
    ? { ...item, text: settledStreamText(item.text) }
    : item;
}

/** What stands in the transcript: not the question that is asked in the dock. */
function entriesOf({ items, turn }: ThreadTurn, status: ThreadStatus | null): readonly Entry[] {
  const asked = status?.kind === "needs_you" ? status.request.seq : null;
  const streams = turn.outcome === "open" ? items.at(-1) : undefined;
  const entries: Entry[] = [];
  let said = 0;
  let after = turn.start;
  for (const one of items) {
    const item = one === streams ? settled(one) : one;
    if (item.seq === asked) continue;
    if (item.kind === "say") said += 1;
    entries.push({ item, after, key: item.kind === "say" ? `say-${said}` : `${item.seq}` });
    after = Math.max(after, endOf(item));
  }
  return entries;
}

/** The words at the end are the answer; what is before them is the work, of which some folds. */
function partsOf(
  entries: readonly Entry[],
  running: boolean,
  held: readonly number[],
): {
  readonly folded: readonly Entry[];
  readonly standing: readonly Entry[];
  readonly answer: readonly Entry[];
} {
  const end = entries.findLastIndex((entry) => !isSaid(entry)) + 1;
  let cut = end;
  if (running) {
    cut = entries.length > STANDING + 1 ? Math.min(end, entries.length - STANDING) : 0;
    const first = entries.findIndex(({ item: { seq } }) => held.includes(seq));
    if (first >= 0) cut = Math.min(cut, first);
  }
  return {
    folded: entries.slice(0, cut),
    standing: entries.slice(cut, end),
    answer: entries.slice(end),
  };
}

const itemsOf = (entries: readonly Entry[]): TurnItem[] => entries.map(({ item }) => item);

/** Whether `item` is a question that stands alone for what it was about: the thread has no row of its call. */
function standsAlone(item: TurnItem, items: readonly TurnItem[]): boolean {
  if (item.kind !== "ask") return false;
  const { callSeq } = item.request;
  return items.every((one) => one.kind !== "step" || one.seq !== callSeq);
}

const hasWords = (items: readonly TurnItem[]): boolean => items.some(({ kind }) => kind === "say");

/** What a settled turn did, in one line; null when nothing of it was recorded. */
function didLine({ receipt, items, turn }: ThreadTurn): string | null {
  const line = receiptLine(receipt);
  if (line !== "") return line;
  // What was done, and what may have been.
  const steps = items.filter(
    (item) => item.kind === "step" || item.kind === "block" || standsAlone(item, items),
  ).length;
  if (steps > 0) return pluralize("Step", steps);
  if (items.some(({ kind }) => kind === "think")) return "Thought";
  return hasWords(items) ? spokenLabel(turn) : null;
}

/** How long a settled turn took and what it cost, as far as each is known. */
function costOf({ durationMs, dollars: price, tokens }: ThreadTurn["receipt"]): string[] {
  return [
    durationMs === null ? null : took(durationMs),
    price !== null ? dollars(price) : tokens !== null ? "No Price Reported" : null,
  ].filter((part) => part !== null);
}

/** Steps that change no file. A command, another tool or a subagent may, and the log does not say so. */
const CHANGES_NOTHING: ReadonlySet<StepKind> = new Set(["read", "search", "tasks"]);

/** Whether nothing says how much of an edit was written: it has no result, or one of a failure that may have come after a part of it. */
const isHalfWritten = ({ step, call, result }: Extract<TurnItem, { kind: "step" }>): boolean =>
  step === "edit" && (call.end === null || (call.failed && !isBeforeWriting(result())));

/** Whether what `item` is about may have changed a file: a question may have been allowed, and its call is then in no row. */
function mayHaveChanged(item: TurnItem, items: readonly TurnItem[]): boolean {
  if (item.kind === "block") return !item.reads;
  if (item.kind !== "ask" || !standsAlone(item, items)) return false;
  const { request, answer } = item;
  const { tool, input } = request;
  // What it is about had begun, whatever was answered.
  if (isRetry(tool, input)) return true;
  return askedOf(request, answer) !== "denied" && !CHANGES_NOTHING.has(stepKind(tool, input));
}

/** Whether `item` is a question about an edit. One of a sub-agent of Codex's names no files. */
const asksToEdit = (item: TurnItem): boolean =>
  item.kind === "ask" &&
  (item.request.tool === "fileChange" ||
    stepKind(item.request.tool, item.request.input) === "edit");

/** Whether `item` is a question to try a patch again that has failed in its sandbox: a part of it may be written. */
const isHalfPatched = (item: TurnItem): boolean =>
  item.kind === "ask" && asksToEdit(item) && isRetry(item.request.tool, item.request.input);

/** What is left of what a turn wrote. Where some of it is not known, nothing is said of the whole. */
function filesLine(
  { files: { length }, items: own, later, turn }: ThreadTurn,
  partial: boolean,
): string {
  const items = [...own, ...later];
  // Of a call that was only requested nobody knows that it did not run.
  const ran = items.flatMap((item) => (item.kind === "step" && item.ran !== false ? [item] : []));
  const may = items.filter((item) => mayHaveChanged(item, items));
  const unknown = partial || mayHaveRun(turn) || ran.some(isHalfWritten) || may.some(isHalfPatched);
  if (length > 0) {
    const atLeast = unknown || may.some(asksToEdit) ? "At Least " : "";
    return `${atLeast}${pluralize("Changed File", length)} Kept In The Worktree.`;
  }
  if (unknown) return "What It Changed Is Not Wholly Known.";
  return may.length > 0 || ran.some(({ step }) => step !== "edit" && !CHANGES_NOTHING.has(step))
    ? "No File Edits Were Recorded."
    : "Nothing Was Changed.";
}

/** Who or what stopped a turn that was stopped. "You" is whoever uses this Swarm, in any window. */
function stoppedWords({ end, outcome, cancelled }: ThreadTurn["turn"], foreign: boolean): string {
  const who = cancelled && !foreign ? "Stopped By You" : "Stopped";
  const words = end === null ? `${who}.` : `${who} At ${clock(end)}.`;
  return outcome === "cut" && cancelled ? `${words} The Agent's Process Was Ended.` : words;
}

/** Swarm's own whole sentences for a message that was not sent. Any other reason stands behind the line. */
const NOT_SENT = /(?:Before This Message Was Sent|This Message Was Not (?:Taken|Sent))$/;

/** Of a message that nothing proves unsent. */
const MAY_BE_TAKEN = "Swarm Does Not Know Whether The Agent Received This Message.";

/** What became of a message that no turn answers; null while it waits. */
function messageEnding(
  { unstarted, turn: { error } }: ThreadTurn,
  ended: boolean,
): { readonly words: string; readonly error: string | null } | null {
  if (unstarted === "waiting" && !ended) return null;
  // Sent again without a look, it may be done twice.
  const words = `${MAY_BE_TAKEN} Look For Its Work Before You Send It Again.`;
  if (unstarted !== "unsent") return { words, error: null };
  if (isUnacknowledged(error)) return { words, error };
  return error !== null && NOT_SENT.test(error)
    ? { words: `${escapeForDisplay(error)}.`, error: null }
    : { words: "This Message Was Not Sent.", error };
}

/** How a turn ended that did not finish and that nobody stopped. */
function endingOf(outcome: ThreadTurn["turn"]["outcome"], limited: boolean): string | null {
  switch (outcome) {
    case "cut":
      return "The Agent's Process Ended In The Middle Of This Turn.";
    case "lost":
      return "No End Was Recorded.";
    case "failed":
      return limited ? "A Provider's Limit Ended This Turn." : "The Turn Ended With An Error.";
    default:
      return null;
  }
}

/** Over an hour the seconds say nothing. */
const counted = (ms: number): string => (ms < 3_600_000 ? remaining(ms) : elapsed(ms));

/** A component of its own: it alone renders every second. */
function Since({
  since,
  words,
  form,
}: {
  readonly since: number;
  readonly words: string;
  readonly form: (ms: number) => string;
}): React.ReactElement {
  const now = useNow(1000);
  return <span>{`${words} ${form(now - since)}`}</span>;
}

/** Of a message that no turn has begun for. */
const QUEUED = (
  <p className="now">
    <StatusMark kind="queued" />
    <span>Queued</span>
  </p>
);

/** What an open turn is doing, in the words of the thread's state. */
function Now({
  ended,
  ...props
}: {
  readonly status: ThreadStatus;
  /** Whether the thread has no session any more: only a server that died leaves a turn open then. */
  readonly ended: boolean;
}): React.ReactElement | null {
  const heardAt = useLostAt();
  const status = lastHeard(props.status, heardAt);
  const { kind, since } = status;
  const words =
    kind === "working" ? (
      status.sinceKnown ? (
        <Since since={since} words="Working" form={counted} />
      ) : (
        <span>Working</span>
      )
    ) : kind === "needs_you" && heardAt !== null ? (
      <span>{`Last Heard ${clock(heardAt || since)}, Waiting For Your Answer.`}</span>
    ) : kind === "needs_you" ? (
      <Since since={since} words="Waiting For Your Answer" form={elapsed} />
    ) : kind === "waiting" ? (
      <Since
        since={since}
        words={`Waiting On ${pluralize("Thread", status.on.length)}`}
        form={elapsed}
      />
    ) : kind === "silent" ? (
      <span>
        {`Last Heard ${clock(since)}, In The Middle Of This Turn.`}
        {ended && " What It Was Writing Then, If Anything, Was Not Saved."}
      </span>
    ) : null;
  if (words === null) return null;
  return (
    <p className="now">
      <StatusMark kind={kind} />
      {words}
    </p>
  );
}

/** A request of more letters than this is cut until it is asked for. */
const LONG_PROMPT = 700;

/** What stands in the place of words that are not here. */
const WORDLESS: Readonly<Record<NonNullable<ThreadTurn["wordless"]>, string>> = {
  unsaved: "The Message For This Turn Was Not Saved",
  unloaded: "The Message For This Turn Is Not Loaded",
  nobody: "No Message Began This Turn",
};

function Prompt({
  turn: { prompt, wordless, unstarted },
}: {
  readonly turn: ThreadTurn;
}): React.ReactElement {
  const text = prompt?.text ?? null;
  const bytes = prompt?.cutFrom ?? null;
  const kept = cutWords({ text, truncated: bytes !== null, bytes });
  const headRef = useRef<HTMLHeadingElement>(null);
  const [whole, setWhole] = useState(false);
  const cut = text !== null && text.length > LONG_PROMPT && !whole;
  return (
    <>
      <h2
        ref={headRef}
        dir="auto"
        className="prompt"
        data-cut={cut ? "" : undefined}
        data-none={text === null ? "" : undefined}
      >
        {text === null ? (
          unstarted === null ? (
            WORDLESS[wordless ?? "unsaved"]
          ) : (
            "The Words Of This Message Were Not Saved"
          )
        ) : (
          <CodeText text={spellInvisibleInCode(text)} />
        )}
      </h2>
      {cut && (
        <PassingButton
          className="more"
          onClick={() => {
            if (headRef.current) holdLine(headRef.current);
            setWhole(true);
          }}
        >
          {kept === null ? "Show All Of It" : "Show All That Was Saved"}
        </PassingButton>
      )}
      {kept !== null && <p className="said">{kept}</p>}
    </>
  );
}

/** The end of a receipt that has no more to report (`stderr_snippet`, `agent/mod.rs`). */
const SAID_NOTHING = " (No Stderr Output)";

function Ending({
  words,
  limited,
  error,
  spoke,
  files,
}: {
  readonly words: string;
  /** Of a failure: whether it is only a provider's limit, which waits and is not broken. */
  readonly limited: boolean | null;
  readonly error: string | null;
  /** Whether the agent said anything in the turn. */
  readonly spoke: boolean;
  /** What is left of what the turn wrote; may be empty. */
  readonly files: string;
}): React.ReactElement {
  const silent = error?.endsWith(SAID_NOTHING) === true;
  return (
    <div className="ending" data-tone={limited === null ? undefined : limited ? "wait" : "fail"}>
      <p>
        <strong>{words}</strong> {files}
        {silent && !spoke && " The Agent Left No Message."}
      </p>
      {error !== null && !silent && (
        <details>
          {/* biome-ignore lint/a11y/noStaticElementInteractions: a summary is a button */}
          <summary onClick={({ currentTarget }) => holdLine(currentTarget)}>
            What It Reported
          </summary>
          <Output name="What It Reported" value={error} />
        </details>
      )}
    </div>
  );
}

/** What the agent said, where words of it may be missing, and that it was stopped in the middle of it. */
function Says({
  item,
  ended,
}: {
  readonly item: Extract<TurnItem, { kind: "say" | "think" }>;
  /** Whether nothing completes it any more. */
  readonly ended: boolean;
}): React.ReactElement {
  const { text, breaks = [] } = item;
  return (
    <>
      {breaks[0] !== 0 && <Markdown text={text.slice(0, breaks[0])} />}
      {breaks.map((from, i) => (
        <Fragment key={from}>
          {i < breaks.length - 1 ? (
            // On a line that comes and goes the last place says it for all of them.
            <p className="said">
              <span aria-hidden="true">… </span>
              <span className="sr-only">Words May Be Missing Here.</span>
            </p>
          ) : (
            <p className="said">
              Words May Be Missing Here.{!ended && " The Whole Text Comes When This Part Is Done."}
            </p>
          )}
          <Markdown text={text.slice(from, breaks[i + 1])} />
        </Fragment>
      ))}
      {item.cut === true && <p className="said">Cut Off Here</p>}
    </>
  );
}

/** One line that opens to the steps behind it. */
function Fold({
  words,
  facts,
  open,
  moves,
  onToggle,
  children,
}: {
  readonly words: string;
  readonly facts: readonly string[];
  readonly open: boolean;
  /** Whether it opens in sight, as after a press; one that was open where it stood before does not. */
  readonly moves: boolean;
  readonly onToggle: () => void;
  readonly children: React.ReactNode;
}): React.ReactElement {
  const bodyRef = useRef<HTMLDivElement>(null);
  /** What closes is drawn until it has closed. */
  const [drawn, setDrawn] = useState(open);
  if (open && !drawn) setDrawn(true);
  useLayoutEffect(() => {
    if (open || !drawn) return;
    const moving = bodyRef.current?.getAnimations?.() ?? [];
    if (moving.length === 0) {
      setDrawn(false);
      return;
    }
    let late = false;
    void Promise.allSettled(moving.map(({ finished }) => finished)).then(() => {
      if (!late) setDrawn(false);
    });
    return () => {
      late = true;
    };
  }, [open, drawn]);
  return (
    <>
      <button
        type="button"
        className="fold"
        aria-expanded={open}
        onClick={({ currentTarget }) => {
          holdLine(currentTarget);
          onToggle();
        }}
      >
        <FoldLine words={words} facts={facts} />
      </button>
      {drawn && (
        <div
          ref={bodyRef}
          className="body"
          data-open={open ? "" : undefined}
          data-moves={moves ? "" : undefined}
          inert={!open}
        >
          <div>{children}</div>
        </div>
      )}
    </>
  );
}

function FoldLine({ words, facts }: { readonly words: string; readonly facts: readonly string[] }) {
  return (
    <>
      <span className="did">{words}</span>
      {facts.length > 0 && (
        <span className="cost">
          {facts.map((fact) => (
            <span key={fact}>{fact}</span>
          ))}
        </span>
      )}
    </>
  );
}

const NOTHING: ReadonlySet<number> = new Set();

function changed(set: ReadonlySet<number>, seq: number, holds: boolean): ReadonlySet<number> {
  const next = new Set(set);
  if (holds) next.add(seq);
  else next.delete(seq);
  return next;
}

/** The seq of the step that `target` stands in. */
function stepAt(target: EventTarget): number | null {
  const step = target instanceof Element ? target.closest<HTMLElement>("[data-seq]") : null;
  const { seq } = step?.dataset ?? {};
  return seq === undefined ? null : Number(seq);
}

/**
 * One turn: what was asked, what was done for it, what the agent said and how
 * it ended. A settled one is a line and an answer; the steps are behind the
 * line, and not in the document until it is opened.
 */
export function Turn({
  turn,
  status,
  root,
  provider = null,
  day,
  beside,
  partial,
  killed = false,
  foreign = false,
  ended = false,
}: TurnProps): React.ReactElement {
  const articleRef = useRef<HTMLElement>(null);
  /** Whether the reader opened or closed the fold; null while it is as it came. */
  const [chosen, setChosen] = useState<boolean | null>(null);
  const [opened, setOpened] = useState(NOTHING);
  /** The steps the reader opened while they stood: they do not fold away under the eyes. */
  const [reading, setReading] = useState(NOTHING);
  /** The standing step that has the focus. */
  const [touched, setTouched] = useState<number | null>(null);

  const { outcome, start, error, cancelled } = turn.turn;
  const isTurn = turn.unstarted === null;
  const live = isTurn && outcome === "open";
  const entries = entriesOf(turn, status);
  // One question is asked at a time, below. Each other one that is open says so where it stands.
  const next = live && status?.kind === "needs_you" ? entries.filter(isOpen) : [];
  const held = [...reading, ...next.map(({ item }) => item.seq)];
  if (touched !== null) held.push(touched);
  const { folded, standing, answer } = partsOf(entries, live, held);
  const open = chosen ?? (!live && reading.size > 0);
  const asked = status?.kind === "needs_you" ? status.request.seq : null;

  // When the turn settles its standing steps go behind the line, and the focus of one with them.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the turn settles, and then only
  useLayoutEffect(() => {
    if (live || touched === null || document.activeElement !== document.body) return;
    const article = articleRef.current;
    const step = article?.querySelector<HTMLElement>(`[data-seq="${touched}"] button`);
    const line = step ?? article?.querySelector<HTMLElement>("button.fold");
    if (line) line.focus({ preventScroll: true });
    else focusTile(article);
  }, [live]);

  const ledger = (entries: readonly Entry[], stands: boolean): React.ReactNode =>
    entries.map(({ item, key, after }) => (
      <Fragment key={key}>
        {!partial && <Quiet from={after} to={item.at} />}
        {item.kind === "say" ? (
          <div className="says" data-seq={item.seq} data-kind="say">
            <Says item={item} ended={ended} />
          </div>
        ) : (
          <StepRow
            item={item}
            root={root}
            provider={provider}
            live={live && !ended}
            next={next.some((one) => one.item === item)}
            wasOpen={opened.has(item.seq)}
            onOpen={(seq, isOpen) => {
              setOpened((was) => changed(was, seq, isOpen));
              if (stands) setReading((was) => changed(was, seq, isOpen));
            }}
          />
        )}
      </Fragment>
    ));

  const early = pluralize("Earlier Step", folded.length);
  const never = neverRan(turn.turn);
  const did = live ? receiptLine(receiptOf(turn.turn, itemsOf(folded))) : (didLine(turn) ?? "");
  const facts = live ? (did === "" ? [] : [early]) : never || !isTurn ? [] : costOf(turn.receipt);
  // Of a turn that is not all here nobody can say that it had no step.
  const none = partial ? (folded.length > 0 ? "What Is Loaded" : "") : "No Step Recorded";
  const words = did === "" ? (live ? early : none) : did;
  // A person ends a turn by a cancel or by a kill, and neither is a fault.
  const limited = isLimit(error);
  const cut = outcome === "cut" && (killed || cancelled);
  const stopped = cut || outcome === "interrupted" || (killed && never);
  const message = isTurn ? null : messageEnding(turn, ended);
  const ending = !isTurn
    ? (message?.words ?? null)
    : never
      ? "This Message Was Not Sent."
      : mayHaveRun(turn.turn)
        ? MAY_BE_TAKEN
        : stopped
          ? stoppedWords(turn.turn, killed && foreign)
          : endingOf(outcome, limited);
  const failed = outcome === "failed" || outcome === "cut";

  return (
    <article ref={articleRef} className="turn" data-turn={turn.id}>
      <time className="at" dateTime={new Date(start).toISOString()} title={clockSeconds(start)}>
        {day !== null && <span className="at-day">{`${day}, `}</span>}
        {clock(start)}
      </time>
      <Prompt turn={turn} />
      <TurnMargin day={day} beside={beside} />
      {folded.length > 0 ? (
        <Fold
          words={words}
          facts={facts}
          open={open}
          moves={chosen !== null}
          onToggle={() => setChosen(!open)}
        >
          {ledger(folded, false)}
        </Fold>
      ) : (
        !live &&
        (did !== "" || facts.length > 0) && (
          <p className="fold">
            <FoldLine words={words} facts={facts} />
          </p>
        )
      )}
      {standing.length > 0 && (
        // biome-ignore lint/a11y/noStaticElementInteractions: it only hears where the focus is
        <div
          className="late"
          onFocus={({ target }) => setTouched(stepAt(target))}
          onBlur={({ relatedTarget, currentTarget }) => {
            if (!currentTarget.contains(relatedTarget)) setTouched(null);
          }}
        >
          {ledger(standing, true)}
        </div>
      )}
      {answer.length > 0 && (
        <div className="answer">
          {answer.map(({ item, key }) =>
            item.kind === "say" ? <Says key={key} item={item} ended={ended} /> : null,
          )}
        </div>
      )}
      {turn.unstarted === "waiting" && !ended && QUEUED}
      {live && status !== null && <Now status={status} ended={ended} />}
      {ending !== null && (
        <Ending
          words={ending}
          limited={failed && !stopped ? limited : null}
          error={message !== null ? message.error : failed ? error : null}
          spoke={hasWords(turn.items)}
          files={message !== null || never ? "" : filesLine(turn, partial)}
        />
      )}
      {turn.later.some(({ seq }) => seq !== asked) && (
        <div className="later">
          <p className="said">Asked After This Turn</p>
          {turn.later.map((item) =>
            item.seq === asked ? null : (
              <StepRow
                key={item.seq}
                item={item}
                root={root}
                provider={provider}
                next={asked !== null && isOpen({ item })}
              />
            ),
          )}
        </div>
      )}
    </article>
  );
}
