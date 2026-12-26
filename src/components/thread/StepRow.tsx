import { useState } from "react";
import { Markdown } from "#components/thread/Markdown";
import { Output } from "#components/thread/Output";
import { Prose } from "#components/thread/Prose";
import type { PermissionDecision } from "#lib/agent-events";
import { escapeForDisplay } from "#lib/display-escape";
import { pluralize } from "#lib/format";
import { clockSeconds } from "#lib/recorder/clock";
import { count, fields, text } from "#lib/recorder/payload";
import type { PermissionRequest, ToolCall } from "#lib/recorder/recording";
import { callLine } from "#lib/recorder/words";
import { exactOf } from "#lib/thread/ask";
import { holdLine } from "#lib/thread/hold";
import { answerFor, readTarget, type StepKind, type TurnItem } from "#lib/thread/turns";
import { took } from "#lib/thread/words";

/** One step as a line: every word of it is safe to show. */
interface Words {
  readonly verb: string;
  readonly target: string;
  /** Whether the target is a command, a path or a name, and not prose. */
  readonly code: boolean;
  /** What stands behind the target and gives way first. */
  readonly note: string | null;
}

/** What it does, and what it did. */
const VERBS: Readonly<Record<StepKind, readonly [doing: string, done: string]>> = {
  read: ["Reading", "Read"],
  search: ["Searching", "Searched"],
  edit: ["Editing", "Edited"],
  test: ["Running", "Ran"],
  command: ["Running", "Ran"],
  subagent: ["Asking", "Asked"],
  thread: ["Starting", "Started"],
  tasks: ["Planning", "Planned"],
  tool: ["Using", "Used"],
};
/** Tools with a word of their own. */
const NAMED: ReadonlyMap<string, readonly [doing: string, done: string]> = new Map([
  ["Write", ["Writing", "Wrote"]],
  ["WebFetch", ["Fetching", "Fetched"]],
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
  const line = callLine(name, input, root);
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
      return code(escapeForDisplay(name), line.words === "Using" ? null : line.quote);
    default:
      return code(line.quote ?? escapeForDisplay(name));
  }
}

function callWords(
  { step, call, ran }: Extract<TurnItem, { kind: "step" }>,
  root: string | null,
  live: boolean,
): Words {
  const [doing, done] = NAMED.get(call.name) ?? VERBS[step];
  const verb = !ran ? "Not Run" : call.end !== null ? done : live ? doing : "Began";
  return { verb, ...objectOf(call, step, root) };
}

/** How a request ended. One whose answer the log does not name was only asked. */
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

/** As much of a text as one line can hold. The rest is there when the step is opened. */
const LINE_LETTERS = 240;
const begin = (line: string): string => line.slice(0, LINE_LETTERS).toWellFormed();
/** A thought's line without the marks of its strong words and its code, which have no look on it. */
const unmarked = (line: string): string =>
  line.replaceAll(/\*\*(?=\S)([^*]+)(?<=\S)\*\*/g, "$1").replaceAll(/`([^`]+)`/g, "$1");

function wordsOf(item: TurnItem, root: string | null, live: boolean): Words {
  switch (item.kind) {
    case "step":
      return callWords(item, root, live);
    case "ask": {
      const { answer, request, untold } = item;
      const { tool, input, outcome } = request;
      const { quote } = callLine(tool, input, root);
      // The log says it with the result of the call, or never; this window knows what it sent.
      const sent = answerFor(request, answer);
      const verb = untold ? "No Answer Recorded" : sent ? DECIDED[sent] : ANSWERS[outcome];
      return { verb, ...code(quote ?? escapeForDisplay(tool)) };
    }
    case "refused": {
      const { tool, reason } = item;
      return {
        verb: "Refused",
        ...code(escapeForDisplay(tool), reason && escapeForDisplay(reason)),
      };
    }
    default: {
      const line = begin(item.text.trim().replaceAll(/\s+/g, " "));
      return { verb: "Thought", ...prose(escapeForDisplay(unmarked(line))) };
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
  exactOf(
    typeof input === "object" && input !== null ? { ...input } : { input },
    tool,
    true,
  ).lines.join("\n");

/** Of a call in a turn or a thread that is over: nothing says how far it came. */
const NO_RESULT = "No Result Recorded";

/** What was run and what came back. The result is read from the log here, and not before. */
function CallDetail({
  item,
  live,
}: {
  readonly item: Extract<TurnItem, { kind: "step" }>;
  readonly live: boolean;
}) {
  const { call, ran } = item;
  const result = item.result();
  const back = call.end === null ? null : resultText(result).replace(/\n$/, "");
  const exit = count(fields(result).exitCode);
  const lasted = call.end === null || !ran ? null : took(call.end - call.at);
  return (
    <>
      <Output name="What Was Run" value={given(call.input, call.name)} />
      {back === null || back === "" ? (
        <p className="said">
          {back !== null ? "No Output" : live ? "No Output Recorded Yet" : NO_RESULT}
        </p>
      ) : (
        <Output name="What Came Back" value={back} />
      )}
      <p className="said">
        {`${clockSeconds(call.at)}${lasted === null ? "" : `, ${call.failed ? "Failed" : "Ended"} After ${lasted}`}${exit === null || exit === 0 ? "" : `, Exit Code ${exit}`}`}
      </p>
    </>
  );
}

function Detail({
  item,
  live,
}: {
  readonly item: TurnItem;
  readonly live: boolean;
}): React.ReactElement {
  switch (item.kind) {
    case "step":
      return <CallDetail item={item} live={live} />;
    case "ask":
      return (
        <Output name="What Was Asked For" value={given(item.request.input, item.request.tool)} />
      );
    case "refused":
      return <Prose text={item.reason ?? "The Provider Gave No Reason"} />;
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
  live = false,
  wasOpen = false,
  onOpen,
}: {
  readonly item: TurnItem;
  /** The worktree that paths are shown from. */
  readonly root: string | null;
  /** Whether its turn runs, so that a call without a result still does. */
  readonly live?: boolean;
  /** Whether it was open where it stood before: a step moves into its turn's fold. */
  readonly wasOpen?: boolean;
  readonly onOpen?: (seq: number, open: boolean) => void;
}): React.ReactElement {
  const [open, setOpen] = useState(wasOpen);
  const { kind, seq, at } = item;
  const { verb, target, code: isCode, note } = wordsOf(item, root, live);
  // One that was not run neither failed nor took time.
  const call = kind === "step" && item.ran ? item.call : null;
  const failed = call?.failed === true;
  const lost = call?.end === null && !live;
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
          {note !== null && note !== "" && (
            <span className="note" dir="auto">
              {begin(note)}
            </span>
          )}
          {failed && <span className="failed">Failed</span>}
          {lost && <span className="lost">{NO_RESULT}</span>}
        </span>
        <time dateTime={new Date(at).toISOString()}>{clockSeconds(at)}</time>
        {lasted >= 1000 && <span className="lasted">{took(lasted)}</span>}
      </button>
      {open && (
        <div className="detail">
          <Detail item={item} live={live} />
        </div>
      )}
    </div>
  );
}
