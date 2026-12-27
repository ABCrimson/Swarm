import { useState } from "react";
import { Markdown } from "#components/thread/Markdown";
import { Output } from "#components/thread/Output";
import { Prose } from "#components/thread/Prose";
import type { PermissionDecision } from "#lib/agent-events";
import { escapeForDisplay } from "#lib/display-escape";
import { pluralize } from "#lib/format";
import { clockSeconds } from "#lib/recorder/clock";
import { answerFor } from "#lib/recorder/evidence";
import { titled } from "#lib/recorder/marks";
import { count, fields, text } from "#lib/recorder/payload";
import {
  type EndedBy,
  isStoppedRunning,
  type PermissionRequest,
  type ToolCall,
} from "#lib/recorder/recording";
import { callLine, callRow } from "#lib/recorder/words";
import { exactOf, plain } from "#lib/thread/ask";
import { holdLine } from "#lib/thread/hold";
import { readTarget, type StepKind, type TurnItem } from "#lib/thread/turns";
import { endedWords, took } from "#lib/thread/words";

/** One step as a line: every word of it is safe to show. */
interface Words {
  readonly verb: string;
  readonly target: string;
  /** Whether the target is a command, a path or a name, and not prose. */
  readonly code: boolean;
  /** What stands behind the target and gives way first. */
  readonly note: string | null;
  /** How many lines the command has besides the one that is shown. */
  readonly more?: number;
}

/** What it does, what it did, and what it is where the target alone does not tell. */
type Verbs = readonly [doing: string, done: string, what?: string];

const VERBS: Readonly<Record<StepKind, Verbs>> = {
  read: ["Reading", "Read", "Read"],
  search: ["Searching", "Searched", "Search"],
  edit: ["Editing", "Edited", "Edit"],
  test: ["Running", "Ran"],
  command: ["Running", "Ran"],
  subagent: ["Asking", "Asked"],
  thread: ["Starting", "Started", "New Thread"],
  tasks: ["Planning", "Planned", "Plan"],
  tool: ["Using", "Used"],
};
/** Tools with a word of their own. */
const NAMED: ReadonlyMap<string, Verbs> = new Map<string, Verbs>([
  ["Write", ["Writing", "Wrote", "Write"]],
  ["WebFetch", ["Fetching", "Fetched", "Fetch"]],
]);

const code = (target: string, note: string | null = null) => ({ target, code: true, note });
const prose = (target: string, note: string | null = null) => ({ target, code: false, note });

/** A field that only a provider's own tools have. */
const own = (value: unknown, name: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, name) : undefined;

/** The one that is being done of a list of tasks, and how many are. */
function taskWords(input: unknown): Omit<Words, "verb"> {
  const todos = own(input, "todos");
  const all = Array.isArray(todos) ? todos.map(fields) : [];
  const done = all.filter(({ status }) => status === "completed").length;
  const now = text(all.find(({ status }) => status === "in_progress")?.content);
  const total = pluralize("Task", all.length);
  return prose(`${done} Of ${total} Done`, now === null ? null : escapeForDisplay(now));
}

function objectOf(call: ToolCall, step: StepKind, root: string | null): Omit<Words, "verb"> {
  const { name, input } = call;
  const { name: called, description } = fields(input);
  const line = callRow(name, input, root);
  const { more } = line;
  switch (step) {
    case "read":
      return code(callLine("Read", { file_path: readTarget(call) }, root).quote ?? "");
    case "subagent":
      return prose("A Subagent", escapeForDisplay(text(description) ?? ""));
    case "thread":
      return prose(escapeForDisplay(text(own(input, "title")) ?? text(called) ?? "A Thread"));
    case "tasks":
      return taskWords(input);
    case "tool":
      if (name === "WebFetch") return code(line.quote ?? "");
      // It is named, and what it was given stands beside it: its fields mean what that tool says.
      return { ...code(escapeForDisplay(name), line.words === "Using" ? null : line.quote), more };
    default:
      return { ...code(line.quote ?? escapeForDisplay(name)), more };
  }
}

function callWords(
  { step, call, ran }: Extract<TurnItem, { kind: "step" }>,
  root: string | null,
  live: boolean,
): Words {
  const [doing, done, what] = NAMED.get(call.name) ?? VERBS[step];
  const words = objectOf(call, step, root);
  // Nobody knows whether it has begun, so its verb says neither.
  if (ran === null) return { verb: "Requested", ...words, note: what ?? words.note };
  const verb = !ran ? "Not Run" : call.end !== null ? done : live ? doing : "Began";
  return { verb, ...words };
}

/** How a request ended, or, where the log does not say it, what that looks like. One of which nothing says it was only asked. */
const ANSWERS: Readonly<Record<PermissionRequest["outcome"], string>> = {
  allowed: "Allowed",
  denied: "Denied",
  timedOut: "Auto-Denied",
  abandoned: "Not Answered",
  unanswered: "Not Answered",
  unclear: "Asked",
  waiting: "Asked",
};

const DECIDED: Readonly<Record<PermissionDecision, string>> = {
  allow: ANSWERS.allowed,
  deny: ANSWERS.denied,
};

/** What ended a question that nobody answered. */
const OVER: Partial<Record<EndedBy, readonly [verb: string, note: string | null]>> = {
  provider: ["Withdrawn", null],
  turn_cancelled: [ANSWERS.abandoned, "The Turn Was Stopped"],
  turn_ended: [ANSWERS.abandoned, "The Turn Ended"],
  session_closed: [ANSWERS.abandoned, "The Agent's Process Ended"],
};

/** The verb of a question, and what its line says beside it. */
function askWords({
  answer,
  request,
  untold,
}: Extract<TurnItem, { kind: "ask" }>): readonly [verb: string, note: string | null] {
  const { by, outcome, note } = request;
  // A line has no room for a second one.
  const says = note && escapeForDisplay(note.trim().replaceAll(/\s+/g, " "));
  if (by === "provider" && says) return ["Declined", says];
  if (by !== null) return OVER[by] ?? [ANSWERS[outcome], says];
  if (untold) return ["No Answer Recorded", null];
  // An older log says it with the result of the call, or never; this window knows what it sent.
  const sent = answerFor(request, answer);
  return [sent ? DECIDED[sent] : ANSWERS[outcome], null];
}

/** Of a question behind the one that is asked. */
const NEXT = "Answer The Question Below First";

/** What a provider did itself was about: the fields that say it, in the order in which they do. */
function aboutBlock(content: unknown): string | null {
  const { query, path, prompt, input } = fields(content);
  const saved = own(content, "savedPath");
  return text(query) ?? text(path) ?? text(saved) ?? text(prompt) ?? text(fields(input).query);
}

/** Of a thought that was stopped in the middle. */
const CUT_OFF = "Cut Off";

/** As much of a text as one line can hold. The rest is there when the step is opened. */
const LINE_LETTERS = 240;
const begin = (line: string): string => line.slice(0, LINE_LETTERS).toWellFormed();
/** A thought's line without the marks of its strong words and its code, which have no look on it. */
const unmarked = (line: string): string =>
  line.replaceAll(/\*\*(?=\S)([^*]+)(?<=\S)\*\*/g, "$1").replaceAll(/`([^`]+)`/g, "$1");

function wordsOf(item: TurnItem, root: string | null, live: boolean, next: boolean): Words {
  switch (item.kind) {
    case "step":
      return callWords(item, root, live);
    case "ask": {
      const { tool, input } = item.request;
      const { quote, more } = callRow(tool, input, root);
      const [verb, note] = next ? ["Asks", NEXT] : askWords(item);
      return { verb, ...code(quote ?? escapeForDisplay(tool), note), more };
    }
    case "refused": {
      const { tool, reason } = item;
      return {
        verb: "Refused",
        ...code(escapeForDisplay(tool), reason && escapeForDisplay(reason)),
      };
    }
    case "block": {
      const about = aboutBlock(item.content);
      return {
        verb: "Recorded",
        ...prose(titled(item.name), about && escapeForDisplay(about)),
      };
    }
    case "model": {
      const { from, to, once, reason } = item;
      const note = [from && `From ${from}`, once && "For This Turn Only", reason]
        .filter((part) => typeof part === "string")
        .join(", ");
      return { verb: "Moved To", ...code(escapeForDisplay(to), escapeForDisplay(note)) };
    }
    default: {
      const line = begin(item.text.trim().replaceAll(/\s+/g, " "));
      const missing = item.breaks === undefined ? null : "Words May Be Missing";
      const note = item.cut === true ? CUT_OFF : missing;
      return { verb: "Thought", ...prose(escapeForDisplay(unmarked(line)), note) };
    }
  }
}

/** The text of `content`; anything but text as JSON, so that no part of it is dropped. */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  // A command of Codex's comes back whole, with what it printed in it.
  const printed = own(content, "aggregatedOutput");
  if (typeof printed === "string" || printed === null) return printed ?? "";
  if (Array.isArray(content)) {
    const parts = content.map((part) => text(fields(part).text));
    if (parts.every((part) => part !== null)) return parts.join("\n");
  }
  // A patch of Codex's comes back with the changes that stand above it.
  const { changes, ...rest } = fields(content);
  return JSON.stringify(Array.isArray(changes) ? rest : content, null, 2) ?? "";
}

const given = (input: unknown, tool: string): string =>
  exactOf(typeof input === "object" && input !== null ? { ...input } : { input }, tool)
    .lines.map(plain)
    .join("\n");

/** Under a result of which the log's page brought only the beginning (`TOOL_RESULT_CAP` in `log.rs`). */
const ONLY_FIRST = "Only The First 32 KB Are Here";

/**
 * Puts that sentence, which stands in `said`, behind what is copied when the selection ends where
 * the result does: whoever pastes it would take it for the whole. A selection that ends sooner is
 * a part by choice, and one that goes on has the sentence in it.
 */
function sayInCopies(said: HTMLElement | null): (() => void) | undefined {
  if (said === null) return undefined;
  const onCopy = (event: ClipboardEvent): void => {
    const selection = getSelection();
    // What is copied out of a field is no part of the page's selection.
    const inField = event.target instanceof Element && event.target.closest("input, textarea");
    if (inField || selection === null || selection.isCollapsed) return;
    const { endContainer, endOffset } = selection.getRangeAt(0);
    const rest = document.createRange();
    rest.selectNodeContents(said);
    rest.setStart(endContainer, endOffset);
    if (rest.toString().trim() !== ONLY_FIRST) return;
    event.clipboardData?.setData(
      "text/plain",
      `${selection.toString().trimEnd()}\n\n${ONLY_FIRST}`,
    );
    event.preventDefault();
  };
  document.addEventListener("copy", onCopy);
  return () => document.removeEventListener("copy", onCopy);
}

/** Of a call in a turn or a thread that is over: nothing says how far it came. */
const NO_RESULT = "No Result Recorded";

/**
 * What was run and what came back. The result is read from the log here, and not before. What the
 * step's own line says is not said again: a narrow one leaves the time to this.
 */
function CallDetail({
  item,
  live,
}: {
  readonly item: Extract<TurnItem, { kind: "step" }>;
  readonly live: boolean;
}) {
  const { call } = item;
  const result = item.result();
  const back = call.end === null ? null : resultText(result).replace(/\n$/, "");
  const exit = count(fields(result).exitCode);
  return (
    <>
      <Output name="What Was Run" value={given(call.input, call.name)} />
      {back !== null && back !== "" ? (
        <Output name="What Came Back" value={back} />
      ) : back !== null ? (
        <p className="said">No Output</p>
      ) : (
        live && <p className="said">No Output Recorded Yet</p>
      )}
      {item.cut() && (
        <p ref={sayInCopies} className="said">
          {ONLY_FIRST}
        </p>
      )}
      {exit !== null && exit !== 0 && <p className="said">{`Exit Code ${exit}`}</p>}
      <p className="said when">{clockSeconds(call.at)}</p>
    </>
  );
}

/** What was asked for, and who or what ended the question. */
function AskDetail({
  request,
  provider,
}: {
  readonly request: PermissionRequest;
  readonly provider: string | null;
}): React.ReactElement {
  const words = endedWords(request, provider);
  return (
    <>
      <Output name="What Was Asked For" value={given(request.input, request.tool)} />
      {words !== null && (
        <p className="said" dir="auto">
          {words}
        </p>
      )}
    </>
  );
}

function Detail({
  item,
  live,
  provider,
}: {
  readonly item: TurnItem;
  readonly live: boolean;
  readonly provider: string | null;
}): React.ReactElement {
  switch (item.kind) {
    case "step":
      return <CallDetail item={item} live={live} />;
    case "ask":
      return <AskDetail request={item.request} provider={provider} />;
    case "refused":
      return <Prose text={item.reason ?? "The Provider Gave No Reason"} />;
    case "block":
      return (
        <Output name="What Was Recorded" value={JSON.stringify(item.content, null, 2) ?? ""} />
      );
    case "model": {
      const { from, to, once, reason } = item;
      const change = { from, to, scope: once ? "turn" : "session", reason };
      return <Output name="What Was Recorded" value={JSON.stringify(change, null, 2)} />;
    }
    default:
      return <Markdown text={item.text} />;
  }
}

/**
 * One step on one line, which opens to all of it. `item` is never a `say`: that
 * kind shares its member with `think`, so the type cannot leave it out.
 */
export function StepRow({
  item,
  root,
  provider = null,
  live = false,
  next = false,
  wasOpen = false,
  onOpen,
}: {
  readonly item: TurnItem;
  /** The worktree that paths are shown from. */
  readonly root: string | null;
  /** What runs its thread. */
  readonly provider?: string | null;
  /** Whether its turn runs, so that a call that began and has no result still does. */
  readonly live?: boolean;
  /** Whether it is a question that waits behind the one that is asked. */
  readonly next?: boolean;
  /** Whether it was open where it stood before: a step moves into its turn's fold. */
  readonly wasOpen?: boolean;
  readonly onOpen?: (seq: number, open: boolean) => void;
}): React.ReactElement {
  const [open, setOpen] = useState(wasOpen);
  const { kind, seq, at } = item;
  const { verb, target, code: isCode, note, more = 0 } = wordsOf(item, root, live, next);
  // One that is not known to have run is not said to have failed, or to have taken time.
  const call = kind === "step" && item.ran === true ? item.call : null;
  const failed = kind === "step" && call?.failed === true;
  const lost = kind === "step" && item.ran !== false && item.call.end === null && !live;
  const rest = more > 0 && <span className="rest">{pluralize("More Line", more)}</span>;
  const lasted = call === null || call.end === null ? 0 : call.end - call.at;
  return (
    <div className="step" data-seq={seq} data-kind={kind} data-open={open ? "" : undefined}>
      <button
        type="button"
        className="step-line"
        aria-expanded={open}
        onClick={({ currentTarget }) => {
          holdLine(currentTarget);
          setOpen(!open);
          onOpen?.(seq, !open);
        }}
      >
        <span className="verb">{verb}</span>
        <span className="what">
          <span className="target" dir={isCode ? "ltr" : "auto"}>
            {isCode ? <code>{begin(target)}</code> : begin(target)}
          </span>
          {kind === "ask" && rest}
          {note !== null && note !== "" && (
            <span className="note" dir="auto">
              {begin(note)}
            </span>
          )}
          {kind !== "ask" && rest}
          {failed && (
            <span className="failed">{isStoppedRunning(item.result()) ? "Stopped" : "Failed"}</span>
          )}
          {lost && <span className="lost">{NO_RESULT}</span>}
        </span>
        <time dateTime={new Date(at).toISOString()}>{clockSeconds(at)}</time>
        {lasted >= 1000 && <span className="lasted">{took(lasted)}</span>}
      </button>
      {open && (
        <div className="detail">
          <Detail item={item} live={live} provider={provider} />
        </div>
      )}
    </div>
  );
}
