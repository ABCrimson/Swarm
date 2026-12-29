// What one event of a thread says on one line, in the transcript, on the spine
// and in the panel. Every word is safe to show. Pure.

import type { PermissionDecision } from "#lib/agent-events";
import { escapeForDisplay } from "#lib/display-escape";
import { pluralize } from "#lib/format";
import { clock } from "#lib/recorder/clock";
import { answerFor, askedOf } from "#lib/recorder/evidence";
import { titled } from "#lib/recorder/marks";
import { fields, text } from "#lib/recorder/payload";
import {
  type EndedBy,
  isStoppedRunning,
  isUnacknowledged,
  mayHaveRun,
  neverRan,
  type PermissionRequest,
  type Recording,
  type ToolCall,
} from "#lib/recorder/recording";
import { callLine, callRow } from "#lib/recorder/words";
import { isLimit } from "#lib/thread/status";
import {
  killedTurn,
  readTarget,
  type StepKind,
  type ThreadTurn,
  type TurnItem,
} from "#lib/thread/turns";

/** One step as a line: every word of it is safe to show. */
export interface Words {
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
export const own = (value: unknown, name: string): unknown =>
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

/** Of a call in a turn or a thread that is over: nothing says how far it came. */
export const NO_RESULT = "No Result Recorded";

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

/** Of words that were stopped in the middle. */
const CUT_OFF = "Cut Off";

/** Whether not all of a text is here: it was stopped in the middle, or this window did not hear all of it. */
function gapOf({ cut, breaks }: Extract<TurnItem, { kind: "say" | "think" }>): string | null {
  if (cut === true) return CUT_OFF;
  return breaks === undefined ? null : "Words May Be Missing";
}

/** As much of a text as one line can hold. The rest is there when the step is opened. */
const LINE_LETTERS = 240;
export const begin = (line: string): string => line.slice(0, LINE_LETTERS).toWellFormed();
/** Code, strong words, stressed words: a star in code, in a path or between numbers is none of them. */
const MARKED =
  /(`+)([^`]+)\1|(?<![\p{N}*/.])(\*{2,3})(?=[^\s*])([^*]+)(?<=[^\s/])\3(?![\p{N}*/]|\.[\p{L}\p{N}*/])|(?<![\p{L}\p{N}*/.])\*(?=[\p{L}\p{N}])([^*]+)(?<=\S)\*(?![\p{L}\p{N}*/.])/gu;
/** A line without the marks of its strong words and its code, which have no look on it. */
const unmarked = (line: string): string =>
  line.replaceAll(
    MARKED,
    (_, _ticks: string, code?: string, _stars?: string, strong?: string, stressed?: string) =>
      code ?? (strong ?? stressed ?? "").replaceAll(/`([^`]+)`/g, "$1"),
  );

/** `next`: it is a question that waits behind the one that is asked. */
export function wordsOf(item: TurnItem, root: string | null, live: boolean, next = false): Words {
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
      return { verb: "Thought", ...prose(escapeForDisplay(unmarked(line)), gapOf(item)) };
    }
  }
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
function endWords(outcome: ThreadTurn["turn"]["outcome"], limited: boolean): string | null {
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

/** What the turn's own events do not say of how it was over. */
export interface Over {
  /** Whether a kill of its worker ended it, or kept it from beginning: its process did not end by itself. */
  readonly killed: boolean;
  /** Whether it was another worker that killed it, and no person. */
  readonly foreign: boolean;
  /** Whether its thread has ended: then nothing of it runs, also when no end of the turn was recorded. */
  readonly ended: boolean;
  /** Whether the server is away: what ran when it was heard last may be over by now. */
  readonly away: boolean;
}

export const NOT_OVER: Over = { killed: false, foreign: false, ended: false, away: false };

/**
 * What the log says of the end of the thread `id`, for each of its turns. `ended`: it is not open any
 * more. `away`: the server is not heard now.
 */
export function overIn(
  recording: Recording | null,
  id: string,
  ended: boolean,
  away = false,
): (turn: ThreadTurn) => Over {
  const last = recording?.lanes.get(id)?.ends.at(-1);
  const over = last?.how === "killed";
  const foreign = over && last.by !== null;
  const killed = recording === null ? null : killedTurn(recording, id);
  return ({ id: turn, turn: of }) => ({
    killed: turn === killed || (over && neverRan(of)),
    foreign,
    ended,
    away,
  });
}

/** How a turn ended, or what became of a message, where that is no answer. */
export interface TurnEnd {
  readonly words: string;
  /** What it reported, where that stands in no words of the line. */
  readonly error: string | null;
  /** `stop`: a person or a worker ended it, or nothing says that it failed. `wait`: only a provider's limit did. */
  readonly tone: "stop" | "fail" | "wait";
  /** Whether it ran, so that what it left in the worktree is worth a word. */
  readonly ran: boolean;
}

/** Null for a turn that runs or that finished, and for a message that waits. */
export function endingOf(one: ThreadTurn, { killed, foreign, ended }: Over): TurnEnd | null {
  const { turn, unstarted } = one;
  if (unstarted !== null) {
    const message = messageEnding(one, ended);
    return message && { ...message, tone: "stop", ran: false };
  }
  const { outcome, error, cancelled } = turn;
  const never = neverRan(turn);
  const limited = isLimit(error);
  // A person ends a turn by a cancel or by a kill, and neither is a fault.
  const cut = outcome === "cut" && (killed || cancelled);
  const stopped = cut || outcome === "interrupted" || (killed && never);
  const words = never
    ? "This Message Was Not Sent."
    : mayHaveRun(turn)
      ? MAY_BE_TAKEN
      : stopped
        ? stoppedWords(turn, killed && foreign)
        : endWords(outcome, limited);
  if (words === null) return null;
  const failed = outcome === "failed" || outcome === "cut";
  const tone = !failed || stopped ? "stop" : limited ? "wait" : "fail";
  return { words, error: failed ? error : null, tone, ran: !never };
}

/** A line of marks alone: a rule across the page, the one under the head of a table, the fence of a block of code. */
const RULE = /^(?:[-*_|: \t]{3,}|[ \t]*`{3,}[^`\n]*)$/gm;
/** What a heading, a quote or an item of a list begins with. */
const LEAD = /^[ \t]*(?:>[ \t]?|#{1,6}[ \t]+|\*[ \t]+)+/gm;
/** The row of a table. A command that goes on in a pipe has no bar at its end. */
const ROW = /^[ \t]*\|.*\|[ \t]*$/gm;
/** Letters of a text that one line is made of. */
const READ = 400;

/** A text on one line, without the marks of Markdown: only where they are marks, for "C#" and a pipe are words. */
function line(value: string): string {
  const read = value.trimStart().slice(0, READ).toWellFormed();
  const said = read
    .replaceAll(RULE, "")
    .replaceAll(LEAD, "")
    .replaceAll(ROW, (row) => row.replaceAll("|", " "))
    .trim();
  // A text of nothing but such marks, as a rule across the page, still has a line.
  const words = (said === "" ? read.trim() : said).replaceAll(/\s+/g, " ");
  return begin(escapeForDisplay(unmarked(words)));
}

/** What became of a turn or a message at its last event. */
function endLine(one: ThreadTurn, over: Over): string {
  const { unstarted, turn } = one;
  const { error } = turn;
  if (unstarted === "unsent" && !isUnacknowledged(error)) {
    return error === null ? "Not Sent" : `Not Sent. ${line(error)}`;
  }
  return (endingOf(one, over)?.words ?? "The Turn Ended").replace(/\.$/, "");
}

type Ask = Extract<TurnItem, { kind: "ask" }>;

/** Whether Swarm declined it by itself in the moment it came: then no person was asked. */
const isDeclined = ({ request: { by, note } }: Ask): boolean => by === "provider" && note !== null;

const askedWords = ({ request, answer }: Ask): string =>
  askedOf(request, answer) === "open" ? "Asks You" : "Asked You";

/** As its row says it: one that is not known to have run is not said to have failed. */
function failedWords(item: TurnItem): string | null {
  if (item.kind !== "step" || item.ran !== true || !item.call.failed) return null;
  return isStoppedRunning(item.result()) ? "Stopped" : "Failed";
}

const itemAt = ({ items, later }: ThreadTurn, seq: number): TurnItem | undefined =>
  items.find((it) => it.seq === seq) ?? later.find((it) => it.seq === seq);

/** What a question or a failed call at `seq` was, where its line has no room; null for any other event. */
export function briefWords(one: ThreadTurn, seq: number): string | null {
  const item = itemAt(one, seq);
  if (item?.kind === "ask") return isDeclined(item) ? "Declined" : askedWords(item);
  return item === undefined ? null : failedWords(item);
}

/** The event at `seq` of `one` in one line; null when the turn holds no such event. */
export function eventWords(
  one: ThreadTurn,
  seq: number,
  root: string | null,
  over: Over = NOT_OVER,
): string | null {
  const { prompt, turn } = one;
  if (prompt?.seq === seq) return line(prompt.text);
  if (turn.endSeq === seq) return endLine(one, over);
  const item = itemAt(one, seq);
  if (item === undefined) return null;
  if (item.kind === "say" || item.kind === "think") {
    const gap = gapOf(item);
    return gap === null ? line(item.text) : `${line(item.text)}, ${gap}`;
  }
  const live = turn.outcome === "open" && !over.ended && !over.away;
  const { verb, target, more = 0 } = wordsOf(item, root, live);
  const rest = more > 0 ? `, ${pluralize("More Line", more)}` : "";
  if (item.kind === "ask") {
    const asks = isDeclined(item) ? "Declined By Swarm" : askedWords(item);
    return `${begin(`${asks}: ${target}`)}${rest}`;
  }
  const how = failedWords(item);
  return `${begin(`${verb} ${target}`)}${rest}${how === null ? "" : `, ${how}`}`;
}
