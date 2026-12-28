import { useState } from "react";
import { type Earlier, OnlyPart, useRows } from "#components/panel/Rest";
import { Detail } from "#components/thread/StepRow";
import { pluralize } from "#lib/format";
import { clock, day } from "#lib/recorder/clock";
import { count, fields } from "#lib/recorder/payload";
import { isStoppedRunning } from "#lib/recorder/recording";
import { callRow } from "#lib/recorder/words";
import { NO_RESULT, wordsOf } from "#lib/thread/step-words";
import type { ThreadTurn, TurnItem } from "#lib/thread/turns";
import { useLostAt } from "#store/link";

type Step = Extract<TurnItem, { kind: "step" }>;
type Ask = Extract<TurnItem, { kind: "ask" }>;

/** The words of a question that nobody allowed, whoever did not. */
const REFUSED: ReadonlySet<string> = new Set(["Denied", "Auto-Denied", "Declined"]);

/** Letters of a command that stand at the end of its line, whatever has no room before them. */
const TAIL = 24;
/** Letters before them that one line can hold. */
const HEAD = 240;

type Line = { readonly quote: string; readonly more: number };

/** Of each call that was looked at: every line of it is read for this, and the turns are made anew for every event. */
const lines = new WeakMap<object, { readonly name: string; readonly line: Line | null }>();

/** The line of a call that runs a command; null for any other call. */
function lineOf(name: string, input: unknown): Line | null {
  if (typeof input !== "object" || input === null) return null;
  const known = lines.get(input);
  if (known?.name === name) return known.line;
  const { words, quote, more } = callRow(name, input, null);
  const line = words === "Running" ? { quote: quote ?? "", more } : null;
  lines.set(input, { name, line });
  return line;
}

interface Command extends Line {
  readonly item: Step | Ask;
  /** Whether its turn runs. */
  readonly live: boolean;
  /** What a question about it came to, where nobody allowed it. */
  readonly refusal: string | null;
}

/** The commands of `turns`, the newest first. A command and the question that held it are one. */
function commandsIn(turns: readonly ThreadTurn[], isOver: boolean): readonly Command[] {
  const commands: Command[] = [];
  for (const { items, later, turn } of turns) {
    const live = !isOver && turn.outcome === "open";
    const all = [...items, ...later];
    const refusals = new Map<number | null, string>();
    const calls = new Set<number>();
    for (const item of all) {
      if (item.kind === "step") calls.add(item.call.seq);
      if (item.kind !== "ask") continue;
      const { verb } = wordsOf(item, null, live);
      if (REFUSED.has(verb)) refusals.set(item.request.callSeq ?? -item.seq, verb);
    }
    for (const item of all) {
      if (item.kind === "step") {
        const line = lineOf(item.call.name, item.call.input);
        const refusal = refusals.get(item.call.seq) ?? null;
        if (line !== null) commands.push({ ...line, item, live, refusal });
      } else if (item.kind === "ask") {
        const { tool, input, callSeq } = item.request;
        const refusal = refusals.get(callSeq ?? -item.seq);
        if (refusal === undefined || (callSeq !== null && calls.has(callSeq))) continue;
        const line = lineOf(tool, input);
        if (line !== null) commands.push({ ...line, item, live, refusal });
      }
    }
  }
  return commands.sort((a, b) => b.item.seq - a.item.seq);
}

/** How a command ended, and whether that is a failure. No number stands for one that did not run. */
function endOf({
  item,
  live,
  refusal,
}: Command): readonly [words: string, tone: "fail" | undefined] {
  if (refusal !== null || item.kind === "ask") return [refusal ?? "", undefined];
  if (item.ran === null) return ["Requested", undefined];
  if (!item.ran) return ["Not Run", undefined];
  if (item.call.end === null) return [live ? "Running" : NO_RESULT, undefined];
  const result = item.result();
  const exit = count(fields(result).exitCode);
  if (exit !== null) return [`Exit ${exit}`, exit === 0 ? undefined : "fail"];
  if (isStoppedRunning(result)) return ["Stopped", undefined];
  return item.call.failed ? ["Failed", "fail"] : ["Ended", undefined];
}

/** The two parts of a line, of which the first gives way. Neither begins or ends within a letter. */
function partsOf(quote: string): readonly [head: string, tail: string] {
  if (quote.length <= TAIL) return ["", quote];
  let at = quote.length - TAIL;
  if (/[\uDC00-\uDFFF]/.test(quote.charAt(at))) at += 1;
  const head = quote.slice(0, at);
  return [
    head.length > HEAD ? `${head.slice(0, HEAD).toWellFormed()}\u2026` : head,
    quote.slice(at),
  ];
}

function CommandRow({
  command,
  today,
  provider,
  onStep,
}: {
  readonly command: Command;
  /** The day on which a time stands alone. */
  readonly today: string;
  readonly provider: string | null;
  readonly onStep: (seq: number) => void;
}): React.ReactElement {
  const [open, setOpen] = useState(false);
  const { quote, more, item, live } = command;
  const { at, seq } = item;
  const [words, tone] = endOf(command);
  const [head, tail] = partsOf(quote);
  return (
    <li>
      <button
        type="button"
        className="changed ran"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <code className="ran-line" dir="ltr">
          <span>{head}</span>
          <span>{tail}</span>
        </code>
        {more > 0 && <span className="changed-word">{` ${pluralize("More Line", more)}`}</span>}
        <span className="changed-word ran-end" data-tone={tone}>
          {words}
        </span>
        <time className="changed-word" dateTime={new Date(at).toISOString()}>
          {day(at) === today ? clock(at) : `${day(at)}, ${clock(at)}`}
        </time>
      </button>
      {open && (
        <div className="ran-detail">
          <Detail item={item} live={live} provider={provider} />
          <p className="changed-edits">
            <button type="button" onClick={() => onStep(seq)}>
              Show Its Step
            </button>
          </p>
        </div>
      )}
    </li>
  );
}

/** What the thread ran, or asked to run, and how that ended. */
export function Commands({
  turns,
  provider,
  isEnded,
  today,
  isPart,
  earlier = null,
  onStep,
}: {
  readonly turns: readonly ThreadTurn[];
  /** What runs the thread. */
  readonly provider: string | null;
  /** Whether the thread has ended: then none of it runs. */
  readonly isEnded: boolean;
  /** The day of the last thing recorded. */
  readonly today: string;
  /** Whether a part of the thread's log is not here. */
  readonly isPart: boolean;
  readonly earlier?: Earlier | null;
  /** To the step at `seq`. */
  readonly onStep: (seq: number) => void;
}): React.ReactElement {
  const isAway = useLostAt() !== null;
  // What ran when the server was heard last may be over by now.
  const commands = commandsIn(turns, isEnded || isAway);
  const [rows, more] = useRows(commands.length);
  return (
    <>
      <h3>Commands In This Thread</h3>
      {commands.length === 0 && !isPart && <p className="hollow">No Commands Were Run</p>}
      <ul className="told-list">
        {commands.slice(0, rows).map((command) => (
          <CommandRow key={command.item.seq} {...{ command, today, provider, onStep }} />
        ))}
      </ul>
      {more}
      {isPart && <OnlyPart isEmpty={commands.length === 0} earlier={earlier} />}
    </>
  );
}
