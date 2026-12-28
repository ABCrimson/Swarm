import { useSetAtom } from "jotai";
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
import { settledStreamText, spellInvisibleInCode } from "#lib/display-escape";
import { pluralize } from "#lib/format";
import { clock, clockSeconds, day as dayOf, elapsed } from "#lib/recorder/clock";
import { askedOf } from "#lib/recorder/evidence";
import { spokenLabel } from "#lib/recorder/marks";
import { isRetry } from "#lib/recorder/payload";
import { isBeforeWriting, mayHaveRun } from "#lib/recorder/recording";
import { cutWords, dollars } from "#lib/recorder/words";
import { holdLine } from "#lib/thread/hold";
import {
  endingMark,
  foldLine,
  markProps,
  marksOf,
  onLines,
  type RowMark,
  rowMarks,
} from "#lib/thread/spine";
import { lastHeard, type ThreadStatus } from "#lib/thread/status";
import { endingOf, type Over, type TurnEnd } from "#lib/thread/step-words";
import {
  askedAt,
  receiptLine,
  receiptOf,
  type StepKind,
  stepKind,
  type ThreadTurn,
  type TurnItem,
} from "#lib/thread/turns";
import { remaining, took } from "#lib/thread/words";
import { useLink, useLostAt } from "#store/link";
import { selectedEventAtom } from "#store/selection";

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
  /** The newest event that was there when the thread was last left; null in one that never was. */
  readonly seen: number | null;
  /** The selected event, where it stands in this turn. */
  readonly picked: number | null;
  /** Whether the way from the selected event back to its message is drawn. */
  readonly way: boolean;
  /** When the thread was last left, where what came since begins inside this turn; else null. */
  readonly since: number | null;
  /** The newest event that had come when it was opened again: what comes under the eyes is not new. Null as `since`. */
  readonly upTo: number | null;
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

/** Where the part begins that came since the thread was last left, at `at`. `of`: when its first event was. */
export function NewSince({
  at,
  of,
}: {
  readonly at: number;
  readonly of: number;
}): React.ReactElement {
  // A time alone would be read as one of the day on which it stands.
  const when = dayOf(at) === dayOf(of) ? clock(at) : `${dayOf(at)}, ${clock(at)}`;
  return <p className="new-since">{`New Since ${when}`}</p>;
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
  markAt,
  ...props
}: {
  readonly status: ThreadStatus;
  /** Whether the thread has no session any more: only a server that died leaves a turn open then. */
  readonly ended: boolean;
  readonly markAt: (seq: number) => RowMark;
}): React.ReactElement | null {
  const heardAt = useLostAt();
  const status = lastHeard(props.status, heardAt);
  const { kind, since } = status;
  // The question that the dock asks has its place in the record here.
  const asked = kind === "needs_you" ? status.request.seq : null;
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
    <p {...(asked !== null && markAt(asked))} className="now" data-seq={asked ?? undefined}>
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
  markAt,
}: {
  readonly turn: ThreadTurn;
  readonly markAt: (seq: number) => RowMark;
}): React.ReactElement {
  const seq = prompt?.seq ?? null;
  const text = prompt?.text ?? null;
  const bytes = prompt?.cutFrom ?? null;
  const kept = cutWords({ text, truncated: bytes !== null, bytes });
  const headRef = useRef<HTMLHeadingElement>(null);
  const [whole, setWhole] = useState(false);
  const cut = text !== null && text.length > LONG_PROMPT && !whole;
  return (
    <>
      <h2
        {...(seq !== null && markAt(seq))}
        ref={headRef}
        dir="auto"
        className="prompt"
        data-seq={seq ?? undefined}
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
  tone,
  error,
  spoke,
  files,
  seq,
  markAt,
}: Omit<TurnEnd, "ran"> & {
  /** Whether the agent said anything in the turn. */
  readonly spoke: boolean;
  /** What is left of what the turn wrote; may be empty. */
  readonly files: string;
  /** The event that ended it; null where none was recorded. */
  readonly seq: number | null;
  readonly markAt: (seq: number) => RowMark;
}): React.ReactElement {
  const silent = error?.endsWith(SAID_NOTHING) === true;
  return (
    <div
      {...(seq !== null && markAt(seq))}
      className="ending"
      data-seq={seq ?? undefined}
      data-tone={tone === "stop" ? undefined : tone}
    >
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

/** The marks of a closed fold, on as many lines as its text is high; what fails or waits is drawn over the rest. */
function Packed({
  turn,
  over,
  seqs,
  seen,
}: {
  readonly turn: ThreadTurn;
  readonly over: Over;
  /** The events in the fold. */
  readonly seqs: ReadonlySet<number>;
  readonly seen: number | null;
}): React.ReactElement | null {
  const marks = marksOf([turn], () => over).filter(({ seq }) => seqs.has(seq));
  if (marks.length === 0) return null;
  const lines = onLines(
    marks.map((mark) => ({ mark })),
    (_, index) => foldLine(index, marks.length),
  );
  return (
    <span className="packed" aria-hidden="true">
      {[...lines].map(([line, { mark }]) => {
        const { style, ...props } = markProps(mark, seen);
        return <i key={line} {...props} style={{ ...style, "--line": `${line * 4}px` }} />;
      })}
    </span>
  );
}

/** One line that opens to the steps behind it. */
function Fold({
  words,
  facts,
  packed,
  open,
  moves,
  onToggle,
  children,
}: {
  readonly words: string;
  readonly facts: readonly string[];
  /** The marks of what it holds, while its rows are not there to draw their own. */
  readonly packed: React.ReactNode;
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
        {!drawn && packed}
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
  seen,
  picked,
  way,
  since,
  upTo,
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

  /** The selected event for which a fold was opened last: the reader may close it again. */
  const [shown, setShown] = useState<number | null>(null);

  const setSelected = useSetAtom(selectedEventAtom);
  /** The step that is read is the one that is selected. Its row is under the pointer, so nothing scrolls for it. */
  const select = (seq: number): void => setSelected({ thread: turn.turn.worker, seq });

  const { outcome, endSeq } = turn.turn;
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
  if (picked !== shown) {
    setShown(picked);
    if (picked !== null && folded.some(({ item }) => item.seq === picked)) setChosen(true);
  }

  // What ran may be over by now. Only a turn that runs asks: a long thread is not drawn anew for a loss.
  const away = useLink(({ link }) => live && link.kind === "away");
  const over = { killed, foreign, ended, away };
  const markAt = rowMarks(turn, seen, picked, over);
  const askedSeq = turn.prompt?.seq ?? null;
  const sent = askedAt(turn);
  const isNew = ({ seq }: { readonly seq: number }): boolean =>
    since !== null && seen !== null && upTo !== null && seq > seen && seq <= upTo;
  const dock = live && status?.kind === "needs_you" ? status.request : null;
  /** What is unseen, from top to bottom: rows, the question of the dock, the end, what was asked after it. */
  const firstNew =
    [
      ...entries.map(({ item }) => item),
      ...(dock === null ? [] : [dock]),
      ...[endingMark(turn, over)].filter((mark) => mark !== null),
      ...turn.later,
    ].find(isNew) ?? null;
  /** The line over the row of `seq`, where what is unseen begins with it. */
  const newAt = (seq: number | null): React.ReactNode =>
    since !== null &&
    firstNew !== null &&
    firstNew.seq === seq && <NewSince at={since} of={firstNew.at} />;
  const unseen = open ? 0 : folded.filter(({ item }) => isNew(item)).length;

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
        {newAt(item.seq)}
        {item.kind === "say" ? (
          <div {...markAt(item.seq)} className="says" data-seq={item.seq} data-kind="say">
            <Says item={item} ended={ended} />
          </div>
        ) : (
          <StepRow
            item={item}
            mark={markAt(item.seq)}
            root={root}
            provider={provider}
            live={live && !ended && !away}
            next={next.some((one) => one.item === item)}
            wasOpen={opened.has(item.seq)}
            onOpen={(seq, isOpen) => {
              select(seq);
              setOpened((was) => changed(was, seq, isOpen));
              if (stands) setReading((was) => changed(was, seq, isOpen));
            }}
          />
        )}
      </Fragment>
    ));

  const early = pluralize("Earlier Step", folded.length);
  const ending = endingOf(turn, over);
  const did = live ? receiptLine(receiptOf(turn.turn, itemsOf(folded))) : (didLine(turn) ?? "");
  // A message that was not sent took no time and cost nothing.
  const costs = live
    ? did === ""
      ? []
      : [early]
    : !isTurn || ending?.ran === false
      ? []
      : costOf(turn.receipt);
  const facts = unseen > 0 ? [`${unseen} New`, ...costs] : costs;
  // Of a turn that is not all here nobody can say that it had no step.
  const none = partial ? (folded.length > 0 ? "What Is Loaded" : "") : "No Step Recorded";
  const words = did === "" ? (live ? early : none) : did;

  /** What the way from the message leads to, whose first line stands so far under its upper edge (spine.css). */
  const wayTo =
    picked === asked
      ? "now"
      : picked === endSeq || answer.some(({ item }) => item.seq === picked)
        ? "end"
        : entries.some(({ item }) => item.seq === picked && item.kind === "say")
          ? "says"
          : "step";

  return (
    <article
      ref={articleRef}
      className="turn"
      data-turn={turn.id}
      // A line to a message that nobody recorded would lead to none.
      data-way={
        way && picked !== null && askedSeq !== null && picked !== askedSeq ? wayTo : undefined
      }
    >
      {/* A message that waited was sent long before its turn began. */}
      <time className="at" dateTime={new Date(sent).toISOString()} title={clockSeconds(sent)}>
        {day !== null && <span className="at-day">{`${day}, `}</span>}
        {clock(sent)}
      </time>
      <Prompt turn={turn} markAt={markAt} />
      <TurnMargin day={day} beside={beside} />
      {folded.length > 0 ? (
        <Fold
          words={words}
          facts={facts}
          packed={
            <Packed
              turn={turn}
              over={over}
              seqs={new Set(folded.map(({ item }) => item.seq))}
              seen={seen}
            />
          }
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
            item.kind === "say" ? (
              <Fragment key={key}>
                {newAt(item.seq)}
                {/* A box of its own for each text: its mark stands where its first line does. */}
                <div {...markAt(item.seq)} className="md" data-seq={item.seq}>
                  <Says item={item} ended={ended} />
                </div>
              </Fragment>
            ) : null,
          )}
        </div>
      )}
      {turn.unstarted === "waiting" && !ended && QUEUED}
      {dock !== null && newAt(dock.seq)}
      {live && status !== null && <Now status={status} ended={ended} markAt={markAt} />}
      {ending !== null && newAt(endSeq)}
      {ending !== null && (
        <Ending
          {...ending}
          spoke={hasWords(turn.items)}
          files={ending.ran ? filesLine(turn, partial) : ""}
          seq={endSeq}
          markAt={markAt}
        />
      )}
      {turn.later.length > 0 && (
        <div className="later">
          {turn.later.some(({ seq }) => seq !== asked) && (
            <p className="said">Asked After This Turn</p>
          )}
          {turn.later.map((item) => (
            <Fragment key={item.seq}>
              {newAt(item.seq)}
              {item.seq === asked && status !== null ? (
                // The dock asks it. Its place in the record is here.
                <Now status={status} ended={ended} markAt={markAt} />
              ) : (
                <StepRow
                  item={item}
                  mark={markAt(item.seq)}
                  root={root}
                  provider={provider}
                  next={asked !== null && isOpen({ item })}
                  onOpen={select}
                />
              )}
            </Fragment>
          ))}
        </div>
      )}
    </article>
  );
}
