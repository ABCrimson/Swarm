// A thread as turns: what was asked, what the agent did, what it said, how it
// ended. Every word comes from the log, or from the live tail that the log's
// next recording takes over. Pure.

import type { PermissionDecision } from "#lib/agent-events";
import { pluralize } from "#lib/format";
import { momentOf } from "#lib/recorder/as-of";
import {
  type Answers,
  askedOf,
  asksAhead,
  type CallState,
  callStates,
  type HeardAsks,
  heardCalls,
  type KnownCall,
  NO_ANSWERS,
  type QuestionState,
  recordedCalls,
  refusalsIn,
} from "#lib/recorder/evidence";
import {
  count,
  fields,
  gitPath,
  SUBAGENT_TOOLS,
  text,
  unwrapped,
  wordsOf,
  writtenBy,
} from "#lib/recorder/payload";
import {
  type Lane,
  onlyReceipt,
  type PermissionRequest,
  type Prompt,
  partlyLoaded,
  type Recording,
  type ToolCall,
  type Turn,
  turnOutcome,
} from "#lib/recorder/recording";
import { alike } from "#lib/thread/alike";
import { SHELLS } from "#lib/thread/ask";
import {
  type Asked,
  copiesIn,
  fateOf,
  isNoTurns,
  pairTurns,
  recordedAnswers,
  sameWords,
  sentAfter,
  type Unstarted,
  type Wordless,
  wordlessOf,
  wordsOfMessage,
} from "#lib/thread/messages";
import { type AgentTranscript, bubbleOfTurn } from "#store/agent-sessions";

export type StepKind =
  "read" | "search" | "edit" | "test" | "command" | "subagent" | "thread" | "tasks" | "tool";

export type TurnItem =
  | {
      readonly kind: "say" | "think";
      readonly seq: number;
      readonly at: number;
      readonly text: string;
      /** The turn ended before it was all said. */
      readonly cut?: true;
      /** Where in `text`, which still streams, words may be missing: this window did not hear them. */
      readonly breaks?: readonly number[];
    }
  | {
      readonly kind: "step";
      readonly seq: number;
      readonly at: number;
      readonly step: StepKind;
      readonly call: ToolCall;
      /** Whether it ran, or has begun. Null where nobody knows, and then it is not counted either (`callStates`). */
      readonly ran: boolean | null;
      /** The raw result, read only when the step is opened. */
      readonly result: () => unknown;
      /** Whether only the beginning of that result is here. */
      readonly cut: () => boolean;
    }
  | {
      readonly kind: "ask";
      readonly seq: number;
      readonly at: number;
      readonly request: PermissionRequest;
      /** What this window answered; null when nobody here did, or before the answer was sent. */
      readonly answer: PermissionDecision | null;
      /**
       * Whether it is over and nothing says what came of its call: the provider withdrew it, or the log is of
       * a build that did not record how a question ended, and another window may have allowed it.
       */
      readonly untold: boolean;
    }
  | {
      readonly kind: "refused";
      readonly seq: number;
      readonly at: number;
      readonly tool: string;
      readonly reason: string | null;
    }
  /** What a provider did itself and reports only once it is over: a search of the web, a picture, a message to a sub-agent. */
  | {
      readonly kind: "block";
      readonly seq: number;
      readonly at: number;
      /** What the provider calls it. */
      readonly name: string;
      readonly content: unknown;
      /** Whether it is of a kind that changes nothing. */
      readonly reads: boolean;
    }
  /** The provider moved to another model, in its own words why. */
  | {
      readonly kind: "model";
      readonly seq: number;
      readonly at: number;
      readonly from: string | null;
      readonly to: string;
      /** Whether only this turn did. */
      readonly once: boolean;
      readonly reason: string | null;
    };

type Step = Extract<TurnItem, { kind: "step" }>;
type Ask = Extract<TurnItem, { kind: "ask" }>;

export interface Receipt {
  /** Different files, each with a result that is no error. */
  readonly read: number;
  readonly edited: number;
  readonly searches: number;
  readonly tests: number;
  readonly commands: number;
  /** Commands and tests that began and have no result: nobody knows that they ran to an end. */
  readonly begun: number;
  readonly subagents: number;
  readonly threads: number;
  /** Null for a settlement the adapter wrote for a dead process. */
  readonly durationMs: number | null;
  readonly dollars: number | null;
  readonly tokens: number | null;
}

export interface ThreadTurn {
  readonly id: string;
  /** Null when a turn before it may not be loaded. */
  readonly number: number | null;
  /** The message it answers; null where nothing here has its words, and `wordless` says why. */
  readonly prompt: Asked | null;
  readonly wordless: Wordless | null;
  /** What became of a message that no turn answers, whose own id `id` is then; null for a turn. */
  readonly unstarted: Unstarted | null;
  readonly turn: Turn;
  readonly items: readonly TurnItem[];
  /** The questions that came after it, of a sub-agent that went on: no turn of the thread is theirs. */
  readonly later: readonly Ask[];
  /** What the chat alone has heard of the questions about its recorded calls. */
  readonly ahead: HeardAsks;
  /** The files a result says it wrote, relative to the thread's worktree. */
  readonly files: readonly string[];
  readonly receipt: Receipt;
}

/** When the words over a turn were sent, as far as that is known. */
export const askedAt = ({ prompt, turn }: ThreadTurn): number => prompt?.at ?? turn.start;

/** What this window knows of a thread's turns and its chat does not keep (`#store/heard-turns`). */
export interface HeardTurns {
  /** By turn, the message of this window that began it; null when none did. The first word on a turn stands. */
  readonly prompts: ReadonlyMap<string, string | null>;
  /** When a turn was first heard of while it ran, and when a message was sent that waited, by the id of each. */
  readonly at: ReadonlyMap<string, number>;
  /** The messages that waited when the session went and that no receipt was heard for, oldest first. No turn begins for one. */
  readonly left: readonly string[];
  /** Those of them that no turn ran ahead of: nobody knows whether they were taken. */
  readonly unknown: readonly string[];
}

/** What this client heard that the recording, published every 250 ms, does not hold yet. */
export type LiveTail = Pick<AgentTranscript, "items" | "streaming"> &
  Partial<Pick<AgentTranscript, "turnBubbles" | "currentTurnId"> & HeardTurns> & {
    /** What this window answered, by the seq of the request: the log may not say it yet, or never. */
    readonly answers?: Answers;
    /** Whether the log is not read now: then this window alone says how a turn ended. */
    readonly unread?: boolean;
  };

/**
 * A flag, and the value of one that takes a value. An agent writes the command, so no text may match in
 * two ways: a run of `-F` that did would take twice as long with each one more.
 */
const FLAG = String.raw`(?:--filter|--dir|-[FC])(?:=\S+|[ ][^\s-]\S*)|-(?![FC])\w`;
/** The letters of a line in which a test runner is looked for. */
const READ_FOR_TESTS = 4096;
/** A test runner where a shell takes a command's name: a file or a message that names one is none. */
const TESTS = new RegExp(
  [
    String.raw`(?:^|[\n;&|(])[ \t]*(?:\w+=\S*[ \t]+)*(?:`,
    String.raw`(?:pnpm|npm|yarn|bun)(?:\s+(?:run|${FLAG}))*\s+test(?::\S+)?|`,
    String.raw`(?:(?:pnpm|npx|npm|yarn|bun|bunx|uv|python3?)(?:\s+(?:exec|dlx|run|${FLAG}))*\s+)?`,
    String.raw`(?:vitest|jest|pytest|cargo\s+(?:\+\S+\s+)?(?:nextest|test)|node\s+--test)`,
    String.raw`)(?=$|[\s;&|)])`,
  ].join(""),
);
/** Where a here-document begins, and the word that ends it. */
const HEREDOC = /<<(-?)[ \t]*(?:'(\w+)'|"(\w+)"|(\w+))/y;
/** Where a pattern, a list or a function stands in the place of a command. */
const NO_COMMAND = /\[\[|case\s/y;
/** What leads to a file, before its name. */
const FILE = /[<>&|]+[ \t]*/y;

/**
 * `line` as far as a shell reads it in one way, without what it does not run:
 * its strings, its comments and its here-documents. Null when it ends inside a
 * string, which no shell runs. One pass, because an agent writes the line, and
 * no further than `READ_FOR_TESTS`.
 */
function spokenLine(line: string, posix: boolean): string | null {
  /** The words that end the here-documents that begin on this line. */
  let documents: { readonly tabs: boolean; readonly word: string }[] = [];
  let spoken = "";
  let last = "";
  let at = 0;
  const say = (letters: string): void => {
    spoken += letters;
    last = letters.slice(-1);
  };
  while (at < line.length) {
    const letter = line[at] ?? "";
    const next = line[at + 1] ?? "";
    const begins = last === "" || /[\s;&|()]/.test(last);
    NO_COMMAND.lastIndex = at;
    const unclear =
      spoken.length >= READ_FOR_TESTS ||
      letter === "`" ||
      (letter === "$" && (next === "'" || next === '"')) ||
      (letter === "=" && next === "(") ||
      (begins && NO_COMMAND.test(line));
    if (unclear) return `${spoken}_`;
    if (letter === "\\" && posix) {
      if (next !== "\n") say("_");
      at += 2;
    } else if (letter === "'" || letter === '"') {
      const string = stringAt(line, at, posix);
      if (string === null) return null;
      say("_");
      if (!string.plain) return spoken;
      at = string.end;
    } else if (letter === "#" && begins) {
      const end = line.indexOf("\n", at);
      at = end === -1 ? line.length : end;
    } else if (letter === "<" && next === "<" && line[at + 2] !== "<") {
      HEREDOC.lastIndex = at;
      const found = posix ? HEREDOC.exec(line) : null;
      if (found === null) return `${spoken}_`;
      const [whole, tabs, ...words] = found;
      documents.push({ tabs: tabs === "-", word: words.find((word) => word !== undefined) ?? "" });
      say("_");
      at += whole.length;
    } else if (letter === ">" || letter === "<") {
      // What stands behind it is a file, also behind `>&` and `>|`.
      FILE.lastIndex = at;
      at += FILE.exec(line)?.[0].length ?? 1;
      say(" _");
    } else if (letter === "\n" && documents.length > 0) {
      const end = documentsEnd(line, at + 1, documents);
      say("\n");
      if (end === null) return spoken;
      documents = [];
      at = end;
    } else {
      say(letter);
      at += 1;
    }
  }
  return spoken;
}

/** The string that begins at `start`: where it ends, and whether nothing in it is run. Null when it has no end. */
function stringAt(
  line: string,
  start: number,
  posix: boolean,
): { readonly end: number; readonly plain: boolean } | null {
  const quote = line[start];
  for (let at = start + 1; at < line.length; at += 1) {
    const letter = line[at];
    if (letter === quote) return { end: at + 1, plain: true };
    if (quote === "'") continue;
    // What a string runs may hold quotes of its own.
    if (letter === "`" || (letter === "$" && line[at + 1] === "("))
      return { end: at, plain: false };
    if (letter === "\\" && posix) at += 1;
  }
  return null;
}

/** Where the line behind the last of `documents` begins; null when one of them has no end. */
function documentsEnd(
  line: string,
  start: number,
  documents: readonly { readonly tabs: boolean; readonly word: string }[],
): number | null {
  let at = start;
  for (const { tabs, word } of documents) {
    for (let ended = false; !ended; ) {
      if (at >= line.length) return null;
      const end = line.indexOf("\n", at);
      const row = line.slice(at, end === -1 ? line.length : end);
      ended = (tabs ? row.replace(/^\t+/, "") : row) === word;
      at = end === -1 ? line.length : end + 1;
    }
  }
  return at;
}

/** Whether a shell that reads `line` runs a test runner. */
const runsTests = (line: string, posix: boolean): boolean =>
  TESTS.test(spokenLine(line, posix) ?? "");

/** Another tool's `pattern` or `query` means what that tool says. */
const SEARCHES = new Set(["Grep", "Glob", "WebSearch", "ToolSearch"]);
/**
 * A line of a shell is a reading or a search only in a form that a POSIX shell can read in one way, and
 * that way is harmless. Everything else is a command, and stands in the thread whole. So a bare word has
 * no letter that a shell expands, and a quoted one is no flag.
 *
 * Codex has no reading tool: it prints lines with sed, which can also write and run.
 */
const PRINTS_LINES =
  /^sed -n (?:\d+(?:,\d+)?p|"\d+(?:,\d+)?p"|'\d+(?:,(?:\d+|\$))?p') ([\p{L}\p{N}_./@+%=,:][\p{L}\p{N}_./@+%=,:-]*)$/u;
/** One ripgrep, without the two flags that make it run a program. */
const SEARCHES_FILES =
  /^rg(?!.*\s--(?:pre|hostname-bin))(?:[ \t]+(?:[\p{L}\p{N}_./@+%=,:-]+|'(?!-)[^']*'|"(?!-)(?:[^"$`\\]|\\[^\n])*"))+$/su;

/** The line that a POSIX shell reads: Claude Code's Bash, or what Codex put in its login shell. */
function posixLine(name: string, typed: string): string | null {
  if (name === "Bash") return typed.trim();
  const inner = unwrapped(name, typed);
  return inner?.posix === true ? inner.command.trim() : null;
}

/** Of each call that was looked at: to find a test runner every letter of a command is read, and the turns are made anew for every event. */
const kinds = new WeakMap<object, { readonly name: string; readonly kind: StepKind }>();

export function stepKind(name: string, input: unknown): StepKind {
  if (typeof input !== "object" || input === null) return kindOf(name, input);
  const known = kinds.get(input);
  if (known?.name === name) return known.kind;
  const kind = kindOf(name, input);
  kinds.set(input, { name, kind });
  return kind;
}

function kindOf(name: string, input: unknown): StepKind {
  if (writtenBy(name, input).length > 0) return "edit";
  if (SUBAGENT_TOOLS.has(name)) return "subagent";
  if (name.endsWith("spawn_worker")) return "thread";
  if (name === "TodoWrite") return "tasks";
  if (name === "Read") return "read";
  if (SEARCHES.has(name)) return "search";
  const typed = text(fields(input).command);
  if (typed !== null && SHELLS.has(name)) {
    const line = posixLine(name, typed);
    if (line !== null && PRINTS_LINES.test(line)) return "read";
    if (line !== null && SEARCHES_FILES.test(line)) return "search";
    // Codex names no shell where it wrote no wrapper: then both must read a test runner there. In a
    // shell of Windows neither does: the line begins with that shell's name.
    const tests =
      line !== null
        ? runsTests(line, true)
        : runsTests(typed, false) && (name === "PowerShell" || runsTests(typed, true));
    return tests ? "test" : "command";
  }
  return "tool";
}

/** What a reading step read: the file, or the one that sed printed. */
export function readTarget({ name, input }: ToolCall): string {
  const { file_path, command } = fields(input);
  const typed = text(command);
  const printed = typed === null ? undefined : PRINTS_LINES.exec(posixLine(name, typed) ?? "")?.[1];
  return text(file_path) ?? printed ?? JSON.stringify(input);
}

/** Whether a result says that the call did what it was for: a failed one read, wrote and started nothing. */
const landed = ({ end, failed }: ToolCall): boolean => end !== null && !failed;

/** What `items` of `turn` did, counted, in a thread whose folder is `root`. */
export function receiptOf(turn: Turn, items: readonly TurnItem[], root: string | null): Receipt {
  const read = new Set<string>();
  const edited = new Set<string>();
  let started = 0;
  let begun = 0;
  const by: Record<StepKind, number> = {
    read: 0,
    search: 0,
    edit: 0,
    test: 0,
    command: 0,
    subagent: 0,
    thread: 0,
    tasks: 0,
    tool: 0,
  };
  for (const item of items) {
    if (item.kind !== "step" || !item.ran) continue;
    if (item.call.end === null && item.step !== "subagent") {
      if (item.step === "command" || item.step === "test") begun += 1;
      continue;
    }
    by[item.step] += 1;
    if (!landed(item.call)) continue;
    if (item.step === "thread") started += 1;
    if (item.step === "read") read.add(gitPath(readTarget(item.call), root));
    if (item.step === "edit") {
      for (const path of writtenBy(item.call.name, item.call.input)) {
        edited.add(gitPath(path, root));
      }
    }
  }
  return {
    read: read.size,
    edited: edited.size,
    searches: by.search,
    tests: by.test,
    commands: by.command,
    begun,
    subagents: by.subagent,
    threads: started,
    durationMs: turn.startKnown && turn.end !== null ? turn.end - turn.start : null,
    dollars: turn.dollars,
    tokens: turn.tokens,
  };
}

const times = (n: number): string => (n === 1 ? "" : n === 2 ? " Twice" : ` ${n} Times`);

/** "Read 6 Files, Edited 3, Ran The Tests Twice"; empty when the turn only spoke. */
export function receiptLine(receipt: Receipt): string {
  const { read, edited, searches, tests, commands, begun, subagents, threads } = receipt;
  return [
    read > 0 && `Read ${pluralize("File", read)}`,
    searches > 0 && `Searched${times(searches)}`,
    edited > 0 && (read > 0 ? `Edited ${edited}` : `Edited ${pluralize("File", edited)}`),
    tests > 0 && `Ran The Tests${times(tests)}`,
    commands > 0 && `Ran ${pluralize("Command", commands)}`,
    begun > 0 && `Began ${pluralize("Command", begun)}`,
    subagents > 0 && `Asked ${pluralize("Subagent", subagents)}`,
    threads > 0 && `Started ${pluralize("Thread", threads)}`,
  ]
    .filter((part) => part !== false)
    .join(", ");
}

/** How a call reads in the thread: whether it ran, or null where nobody knows. */
const RAN: Readonly<Record<CallState, boolean | null>> = {
  ran: true,
  stopped: true,
  began: true,
  requested: null,
  notRun: false,
  held: null,
};

/** The steps of `calls`, which are those of one turn, from the seq after `newest` on. A question that is open stands for its call. */
function stepsOf(
  calls: readonly KnownCall[],
  provider: string | null,
  partial: boolean,
  newest = -1,
): Step[] {
  const states = callStates(calls, provider, partial, newest);
  const told = calls.filter(({ call }) => call.seq > newest);
  return told.flatMap(({ call, result, cut }, index) => {
    const state = states[index] ?? "requested";
    const { seq, at, name, input } = call;
    if (state === "held") return [];
    const step = stepKind(name, input);
    return [{ kind: "step", seq, at, step, call, ran: RAN[state], result, cut }];
  });
}

/** Of a question that is over: whether neither it nor its call says what was answered. */
function isUntold(
  request: PermissionRequest,
  asked: QuestionState | null,
  step: Step | undefined,
): boolean {
  if (asked !== "untold" || step?.ran === false) return false;
  return request.by === null || step?.call.end == null;
}

/** The words of a thinking block: Claude Code names them `thinking`. */
function thoughtOf(content: unknown): string | null {
  return text(fields(content).thinking) ?? wordsOf(content);
}

/** Whether there is anything to read in `words`: a provider also reports blocks of nothing but a line break. */
const isSaid = (words: string | null): words is string => words !== null && words.trim() !== "";

const cutAt = (partial: unknown): { readonly cut?: true } =>
  partial === true ? { cut: true } : {};

/** What a provider does itself that changes nothing, by the names of its blocks and, for Claude's `server_tool_use`, of its tools. */
const BLOCKS_THAT_READ: ReadonlySet<string> = new Set([
  "webSearch",
  "web_search",
  "web_search_tool_result",
  "web_fetch",
  "web_fetch_tool_result",
  "imageView",
  "contextCompaction",
  "redacted_thinking",
]);

/** What a block says, or that it stands there; null for one of nothing, and for a call, which has a row of its own. */
function blockItem(seq: number, at: number, payload: unknown): TurnItem | null {
  const { kind, content, partial } = fields(payload);
  if (kind === "text" || kind === "thinking") {
    const words = kind === "text" ? wordsOf(content) : thoughtOf(content);
    if (!isSaid(words)) return null;
    const said = kind === "text" ? "say" : "think";
    return { kind: said, seq, at, text: words, ...cutAt(partial) };
  }
  if (kind === "tool_use") return null;
  const called = kind === "server_tool_use" ? text(fields(content).name) : null;
  const name = called ?? text(kind) ?? "unknown";
  return { kind: "block", seq, at, name, content, reads: BLOCKS_THAT_READ.has(name) };
}

/** The row of an `agent_model_changed`. */
function modelItem(seq: number, at: number, payload: unknown): TurnItem | null {
  const { from, to, scope, reason } = fields(payload);
  const model = text(to);
  if (model === null) return null;
  const once = scope === "turn";
  return { kind: "model", seq, at, from: text(from), to: model, once, reason: text(reason) };
}

/** What the log holds of `turn`. */
function recordedItems(
  recording: Recording,
  turn: Turn,
  answers: Answers,
  provider: string | null,
  ahead: HeardAsks,
): TurnItem[] {
  const { log } = recording;
  const items: TurnItem[] = [];
  for (const { type, seq, payload } of log.between(turn.seq, turn.lastSeq)) {
    const { workerId, turnId, kind } = fields(payload);
    if (workerId !== turn.worker || turnId !== turn.id) continue;
    const at = log.timeOf(seq);
    // What was said is in a list of the fold, below.
    const isBlock = type === "agent_block" && kind !== "text";
    const item = isBlock
      ? blockItem(seq, at, payload)
      : type === "agent_model_changed"
        ? modelItem(seq, at, payload)
        : null;
    if (item !== null) items.push(item);
  }
  const refusals = refusalsIn(recording, turn);
  for (const { seq, tool, reason } of refusals) {
    items.push({ kind: "refused", seq, at: log.timeOf(seq), tool, reason });
  }
  for (const { seq, text: words, partial } of turn.said) {
    if (!isSaid(words)) continue;
    items.push({ kind: "say", seq, at: log.timeOf(seq), text: words, ...cutAt(partial) });
  }
  const calls = recordedCalls(recording, turn, answers, refusals, ahead);
  const steps = new Map(
    stepsOf(calls, provider, partlyLoaded(recording, turn)).map((one) => [one.seq, one]),
  );
  for (const seq of turn.requests) {
    const request = recording.requests.get(seq);
    if (request === undefined) continue;
    const answer = answers.get(seq) ?? null;
    const asked = askedOf(request, answer);
    const step = steps.get(request.callSeq ?? -1);
    const untold = isUntold(request, asked, step);
    items.push({ kind: "ask", seq, at: request.at, request, answer, untold });
    // While nothing came back, the question alone tells of a call that nobody is known to have allowed.
    // One that had begun when it was asked about again has its row.
    const tells = asked === "untold" || (asked === "denied" && request.outcome === "waiting");
    if (step?.call.end === null && step.ran !== true && tells) steps.delete(step.seq);
  }
  return [...items, ...steps.values()].sort((a, b) => a.seq - b.seq);
}

/**
 * The questions of `lane` that came between its turns, by the turn under which each stands: the one
 * before it, or the last one while it waits for an answer, as the card that asks it does. One whose
 * turn before it is not loaded has none.
 */
function laterAsks(
  lane: Lane | undefined,
  answers: Answers,
): ReadonlyMap<string | undefined, readonly Ask[]> {
  const loose = (lane?.requests ?? []).filter(({ turn }) => turn === null);
  return Map.groupBy(
    loose.map((request): Ask => {
      const { seq, at } = request;
      const answer = answers.get(seq) ?? null;
      const untold = isUntold(request, askedOf(request, answer), undefined);
      return { kind: "ask", seq, at, request, answer, untold };
    }),
    ({ request, answer, seq }) =>
      askedOf(request, answer) === "open"
        ? lane?.turns.at(-1)?.id
        : lane?.turns.findLast((turn) => turn.seq < seq)?.id,
  );
}

const NONE_LATER: readonly Ask[] = [];

/** One turn's part of the live tail. */
interface TailTurn {
  /** This window's own message that it answers; null when it has none, or none that is known. */
  readonly copy: string | null;
  readonly items: TurnItem[];
  /** Whether anything of it is newer than the recording. */
  fresh: boolean;
  /** Its end, where this window heard it and the log cannot tell it. */
  settled: Settled | null;
}

/** The end of a turn as the chat has it. */
type Settled = Extract<AgentTranscript["items"][number], { kind: "settled" }>;

/** A message of this window that no row of the log is loaded for. */
interface OwnMessage {
  readonly id: string;
  readonly text: string;
  readonly unstarted: Unstarted;
  /** The newest event of the thread that the chat had heard when it was sent. */
  readonly after: number;
}

/** The messages of the chat that are drawn from it: those that wait, and those that nobody can say more of. `began` has the first event of each turn, by its message. */
function ownMessages(
  { items, unknown = [] }: LiveTail,
  waiting: ReadonlySet<string>,
  named: ReadonlySet<string | null>,
  began: ReadonlyMap<string | null, number>,
): readonly OwnMessage[] {
  const sent = sentAfter(items, began);
  return items.flatMap((row) => {
    if (row.kind !== "user" || named.has(row.id) || began.has(row.id)) return [];
    const { id, text: words } = row;
    const fate = fateOf(row);
    const unstarted = fate === "waiting" && unknown.includes(id) ? "lost" : fate;
    if (unstarted === null || (unstarted === "waiting" && !waiting.has(id))) return [];
    return [{ id, text: words, unstarted, after: sent.get(id) ?? -1 }];
  });
}

/**
 * The receipts of the log that this window did not hear, with the message that each is for: the chat of
 * a worker that was killed hears nothing any more, and an older log names no message.
 */
function unheardReceipts(
  { left = [] }: LiveTail,
  lane: Lane | undefined,
  prompts: HeardTurns["prompts"],
): ReadonlyMap<string, string> {
  const killed = lane?.ends.findLast(({ how }) => how === "killed")?.seq;
  if (lane === undefined || killed === undefined) return new Map();
  const taken = new Set(prompts.values());
  const unsent = left.filter((id) => !taken.has(id));
  const receipts = lane.turns.filter(
    (turn) =>
      turn.seq > killed &&
      turn.prompt === null &&
      prompts.get(turn.id) == null &&
      onlyReceipt(turn),
  );
  return new Map(
    receipts.flatMap(({ id }, index) => {
      const copy = unsent[index];
      return copy === undefined ? [] : [[id, copy]];
    }),
  );
}

/** The tail by turn, in the order its turns began, and the messages that only it has. */
function tailTurns(
  tail: LiveTail,
  recording: Recording,
  lane: Lane | undefined,
  recorded: ReadonlyMap<string, Turn>,
  ahead: ReadonlyMap<string, HeardAsks>,
): { readonly turns: ReadonlyMap<string, TailTurn>; readonly messages: readonly OwnMessage[] } {
  const { items, streaming, currentTurnId = null } = tail;
  const newest = recording.log.seqAt(Number.POSITIVE_INFINITY);
  const named = new Set((lane?.prompts ?? []).map(({ client }) => client));
  const paired = pairTurns(tail, recordedAnswers(recording, recorded, tail), named);
  const receipts = unheardReceipts(tail, lane, paired.prompts);
  const prompts = new Map([...paired.prompts, ...receipts]);
  /** A chat keeps no times: what it heard is as late as the newest recording, or else as its turn. */
  const timeOf = (turnId: string): number => Math.max(recording.now, tail.at?.get(turnId) ?? 0);
  const answers = tail.answers ?? NO_ANSWERS;
  // Only a turn with a call that the recording does not have yet is read here.
  const fresh = new Set(
    items.flatMap((row) =>
      row.kind === "tool_call" && Number(row.id) > newest && !isNoTurns(row)
        ? row.payload.turnId
        : [],
    ),
  );
  const heard = heardCalls(
    items.filter((row) => !isNoTurns(row)),
    lane?.root ?? null,
    { holds: (id) => fresh.has(id), timeOf, answers },
  );
  const steps = new Map(
    [...heard].flatMap(([id, calls]) => {
      const turn = recorded.get(id);
      const here = new Set(calls.map(({ call }) => call.seq));
      // The chat may have come in the middle of the turn, and one that it missed can be open.
      const before =
        turn === undefined ? [] : recordedCalls(recording, turn, answers, [], ahead.get(id));
      const missed = before.filter(({ call }) => !here.has(call.seq));
      const known = [...missed, ...calls];
      const partial = turn !== undefined && partlyLoaded(recording, turn);
      return stepsOf(known, lane?.provider ?? null, partial, newest).map((step) => [
        step.seq,
        step,
      ]);
    }),
  );
  const turns = new Map<string, TailTurn>();
  const turnOf = (id: string): TailTurn => {
    let turn = turns.get(id);
    if (turn === undefined) {
      turn = { copy: prompts.get(id) ?? null, items: [], fresh: false, settled: null };
      turns.set(id, turn);
    }
    return turn;
  };
  for (const row of items) {
    // What came back for a call that was not heard here is the log's to tell.
    if (row.kind === "user" || isNoTurns(row)) continue;
    const { turnId } = row.payload;
    // A sub-agent's question names a turn that is none of this thread's.
    if (row.kind === "permission" && !recorded.has(turnId)) continue;
    const turn = turnOf(turnId);
    const seq = Number(row.id);
    if (row.kind === "permission" || seq <= newest) continue;
    turn.fresh = true;
    if (row.kind === "settled" && tail.unread === true) turn.settled = row;
    const at = timeOf(turnId);
    const item =
      row.kind === "block"
        ? blockItem(seq, at, row.payload)
        : row.kind === "model"
          ? modelItem(seq, at, row.payload)
          : (steps.get(seq) ?? null);
    if (item !== null) turn.items.push(item);
  }
  // Of a chat that went with its worker only the messages are left.
  for (const [id, copy] of prompts) if (copy !== null && recorded.has(id)) turnOf(id);
  // Its start alone was heard: nothing of it is drawn yet but its message.
  if (currentTurnId !== null) turnOf(currentTurnId).fresh = true;
  let index = 0;
  for (const { turnId, kind, text: words, breaks = [] } of streaming.values()) {
    // After everything that has a seq of its own.
    const seq = Number.MAX_SAFE_INTEGER - streaming.size + index;
    index += 1;
    // The log has what was said by its end, whole or cut.
    if (recorded.get(turnId)?.endSeq != null) continue;
    const turn = turnOf(turnId);
    const at = timeOf(turnId);
    turn.fresh = true;
    if (isSaid(words)) {
      const item = { kind: kind === "thinking" ? "think" : "say", seq, at, text: words } as const;
      turn.items.push(breaks.length === 0 ? item : { ...item, breaks });
    }
  }
  const waiting = new Set(paired.waiting.map(({ id }) => id));
  const began = new Map([...prompts].map(([id, copy]) => [copy, recorded.get(id)?.seq ?? -1]));
  const messages = ownMessages(tail, waiting, named, began);
  return { turns, messages };
}

/** A turn this window heard of before the recording did. */
function openTurn(id: string, worker: string, seq: number, at: number): Turn {
  return {
    id,
    worker,
    prompt: null,
    outcome: "open",
    cancelled: false,
    seq,
    at,
    start: at,
    startKnown: false,
    lastSeq: seq,
    last: at,
    end: null,
    endSeq: null,
    error: null,
    dollars: null,
    tokens: null,
    said: [],
    calls: [],
    requests: [],
  };
}

/** `turn` as it ended, where only this window heard that. A chat keeps no times, so it has none. */
function endedTurn(turn: Turn, settled: Settled | null | undefined): Turn {
  if (settled == null) return turn;
  const { status, error = null, cancelled: stopped } = settled.payload;
  const cancelled = stopped === true;
  const outcome = turnOutcome(status, error, cancelled);
  return { ...turn, outcome, error, cancelled, endSeq: Number(settled.id) };
}

function filesOf(items: readonly TurnItem[], root: string | null): string[] {
  const paths = items.flatMap((item) =>
    item.kind === "step" && item.ran && landed(item.call)
      ? writtenBy(item.call.name, item.call.input)
      : [],
  );
  return [...new Set(paths.map((path) => gitPath(path, root)))];
}

/**
 * Whether every turn of `lane` before the event `seq` is loaded: a thread's
 * first event is its spawn, and nothing after that may be missing.
 */
function isWhole({ tears }: Recording, lane: Lane | undefined, seq: number): boolean {
  const spawn = lane?.spawn ?? null;
  return spawn !== null && tears.every(({ fromSeq, toSeq }) => toSeq <= spawn || fromSeq >= seq);
}

const NONE_AHEAD: HeardAsks = new Map();

const sameAsks = (a: HeardAsks, b: HeardAsks): boolean =>
  a.size === b.size && [...a].every(([call, asked]) => b.get(call) === asked);

/** Whether `old` still says all there is of `turn`: nothing new was heard, and no question moved. */
function stands(
  old: ThreadTurn,
  turn: Turn,
  later: readonly Ask[],
  ahead: HeardAsks,
  recording: Recording,
  answers: Answers,
): boolean {
  return (
    old.turn === turn &&
    sameAsks(old.ahead, ahead) &&
    old.later.length === later.length &&
    old.later.every(
      ({ request, answer }, index) =>
        request === later[index]?.request && answer === later[index].answer,
    ) &&
    old.items.every(
      (item) =>
        item.seq <= turn.lastSeq &&
        (item.kind !== "ask" ||
          (item.request === recording.requests.get(item.seq) &&
            item.answer === (answers.get(item.seq) ?? null))),
    )
  );
}

/** One row of a thread, before it is known whether anything of it changed. */
interface Draft {
  readonly turn: Turn;
  readonly prompt: Asked | null;
  readonly unstarted: Unstarted | null;
}

/** The messages of the log that no turn answers yet, oldest first, each with what became of it. */
function loggedMessages(
  lane: Lane | undefined,
  copies: ReturnType<typeof copiesIn>,
  items: LiveTail["items"],
): Map<Prompt, Unstarted> {
  // The chat may have heard its end first, also of a message that another window sent.
  const over = new Set(
    items.flatMap((row) =>
      row.kind === "settled" && row.unsent === true ? (row.payload.requestId ?? []) : [],
    ),
  );
  return new Map(
    (lane?.prompts ?? []).flatMap((message) => {
      const { id, state, client } = message;
      if (state === "started") return [];
      if (state === "waiting" && over.has(id)) return [[message, "unsent"]];
      const copy = copies.get(client ?? "");
      const heard = state !== "waiting" || copy === undefined ? null : fateOf(copy);
      return [[message, heard ?? state]];
    }),
  );
}

/** The message that a turn answers which the recording does not have yet: its own, or the oldest one that waits. */
function takeMessage(
  messages: Map<Prompt, Unstarted>,
  id: string,
  { copy }: TailTurn,
  { at, turnBubbles }: LiveTail,
  copies: ReturnType<typeof copiesIn>,
): Prompt | null {
  const began = at?.get(id) ?? Number.POSITIVE_INFINITY;
  for (const [message, unstarted] of messages) {
    const { client } = message;
    const fits =
      copy === null
        ? unstarted === "waiting" &&
          message.at <= began &&
          // The chat knows that it is no message of this window.
          !(bubbleOfTurn(turnBubbles, id) === null && copies.has(client ?? ""))
        : client === copy;
    if (!fits) continue;
    messages.delete(message);
    return message;
  }
  return null;
}

/** The rows of a thread: its turns in their order, a message that no turn answers where it was sent, and last what waits. */
function draftsOf(
  recording: Recording,
  thread: string,
  tail: LiveTail,
  heard: ReturnType<typeof tailTurns>,
  known: ReadonlyMap<string, ThreadTurn>,
): readonly Draft[] {
  const lane = recording.lanes.get(thread);
  const recorded = lane?.turns ?? [];
  const copies = copiesIn(tail.items);
  const messages = loggedMessages(lane, copies, tail.items);
  const newest = recording.log.seqAt(Number.POSITIVE_INFINITY);
  const ownWords = (id: string | null | undefined): Asked | null => {
    const copy = copies.get(id ?? "");
    return copy === undefined
      ? null
      : { text: copy.text, seq: null, at: null, cutFrom: null, own: copy.id };
  };
  const drafts: Draft[] = recorded.map((turn) => {
    const message = recording.prompts.get(turn.prompt ?? -1);
    const prompt = message === undefined ? null : wordsOfMessage(message, copies);
    const { copy, settled } = heard.turns.get(turn.id) ?? {};
    return { turn: endedTurn(turn, settled), prompt: prompt ?? ownWords(copy), unstarted: null };
  });
  // A turn that only the tail names is new, or of a page that is not loaded: then nothing of it is newer.
  const ids = new Set(recorded.map(({ id }) => id));
  const early = [...heard.turns].flatMap(([id, turn]): Draft[] => {
    if (ids.has(id) || !turn.fresh) return [];
    const message = takeMessage(messages, id, turn, tail, copies);
    const prompt = message === null ? ownWords(turn.copy) : wordsOfMessage(message, copies);
    if (message === null && prompt === null && turn.items.length === 0) return [];
    const at = tail.at?.get(id) ?? recording.now;
    const opened = known.get(id)?.turn ?? openTurn(id, thread, newest + 1, at);
    return [{ turn: endedTurn(opened, turn.settled), prompt, unstarted: null }];
  });

  const waiting: Draft[] = [];
  const gone: { readonly after: number; readonly draft: Draft }[] = [];
  const put = (after: number, draft: Draft): void => {
    if (draft.unstarted === "waiting") waiting.push(draft);
    else gone.push({ after, draft });
  };
  for (const [message, unstarted] of messages) {
    const prompt = wordsOfMessage(message, copies);
    const { seq, at, end, endSeq, error, cancelled } = message;
    // Its row keeps its place on screen when the log takes it over.
    const blank = openTurn(prompt?.own ?? message.id, thread, seq, at);
    const turn = { ...blank, prompt: seq, end, endSeq, error, cancelled };
    put(seq, { turn, prompt, unstarted });
  }
  for (const { id, text: words, unstarted, after } of heard.messages) {
    const turn =
      known.get(id)?.turn ?? openTurn(id, thread, newest + 1, tail.at?.get(id) ?? recording.now);
    put(after, {
      turn,
      prompt: { text: words, seq: null, at: null, cutFrom: null, own: id },
      unstarted,
    });
  }
  // From the last one on, so that two that were sent after the same event keep their order.
  for (const { after, draft } of gone.toReversed()) {
    const next = drafts.findIndex(({ turn }) => (turn.prompt ?? turn.seq) > after);
    drafts.splice(next === -1 ? drafts.length : next, 0, draft);
  }
  return [...drafts, ...early, ...waiting];
}

/** `items`, of which every one that `before` has already is the same object, whose result is read from the same call: an event costs its own row and no other. */
function keptOf(items: readonly TurnItem[], before: readonly TurnItem[] = []): TurnItem[] {
  let at = 0;
  return items.map((item) => {
    // Both are in the order of their events, but for what waits at the end.
    while ((before[at]?.seq ?? Number.POSITIVE_INFINITY) < item.seq) at += 1;
    const was = before[at];
    return was !== undefined && alike(was, item) ? was : item;
  });
}

/** What a recording has of one turn, and what this window said and heard of its questions besides. */
interface Logged {
  readonly turn: Turn;
  readonly answers: Answers;
  readonly ahead: HeardAsks;
  readonly items: readonly TurnItem[];
}

/** By turn. A chat hears many events for each recording that is published, and none of them changes what that one has. */
const logged = new WeakMap<Recording, Map<string, Logged>>();

/** The rows of `turn` in `recording`, read once for as long as nothing else is known of its questions. */
function loggedItems(
  recording: Recording,
  turn: Turn,
  answers: Answers,
  ahead: HeardAsks,
  before: readonly TurnItem[] | undefined,
): readonly TurnItem[] {
  const turns = logged.get(recording) ?? new Map<string, Logged>();
  logged.set(recording, turns);
  const was = turns.get(turn.id);
  const stands =
    was?.turn === turn &&
    sameAsks(was.ahead, ahead) &&
    turn.requests.every((seq) => was.answers.get(seq) === answers.get(seq));
  if (stands) return was.items;
  const provider = recording.lanes.get(turn.worker)?.provider ?? null;
  const items = keptOf(recordedItems(recording, turn, answers, provider, ahead), before);
  turns.set(turn.id, { turn, answers, ahead, items });
  return items;
}

const NO_TAIL: LiveTail = { items: [], streaming: new Map() };

/** `previous` keeps the identity of every turn that did not change, and the list's when none did. */
export function turnsOf(
  recording: Recording,
  thread: string,
  heardHere: LiveTail | null,
  previous: readonly ThreadTurn[] = [],
): readonly ThreadTurn[] {
  const tail = heardHere ?? NO_TAIL;
  const lane = recording.lanes.get(thread);
  const root = lane?.root ?? null;
  const known = new Map(previous.map((turn) => [turn.id, turn]));
  const answers = tail.answers ?? NO_ANSWERS;
  const recorded = new Map((lane?.turns ?? []).map((turn) => [turn.id, turn]));
  const aheads = asksAhead(recording, recorded, tail.items, root, answers);
  const heard = tailTurns(tail, recording, lane, recorded, aheads);
  const asks = laterAsks(lane, answers);
  let count = 0;
  const turns = draftsOf(recording, thread, tail, heard, known).map((draft): ThreadTurn => {
    const { turn, prompt, unstarted } = draft;
    const { id } = turn;
    const isRecorded = recorded.has(id);
    // A message that never became a turn is none, and one that waits will be.
    const counts = unstarted === null || unstarted === "waiting";
    if (counts) count += 1;
    const seq = isRecorded ? turn.seq : Number.POSITIVE_INFINITY;
    const number = counts && isWhole(recording, lane, seq) ? count : null;
    const wordless = prompt === null ? wordlessOf(recording, turn) : null;
    const live = heard.turns.get(id)?.items ?? [];
    const later = asks.get(id) ?? NONE_LATER;
    const ahead = aheads.get(id) ?? NONE_AHEAD;
    const old = known.get(id);
    if (
      old !== undefined &&
      live.length === 0 &&
      old.number === number &&
      old.unstarted === unstarted &&
      old.wordless === wordless &&
      sameWords(old.prompt, prompt) &&
      (unstarted === null
        ? stands(old, turn, later, ahead, recording, answers)
        : old.turn.endSeq === turn.endSeq && old.turn.at === turn.at)
    ) {
      return old;
    }
    const read = isRecorded ? loggedItems(recording, turn, answers, ahead, old?.items) : [];
    const items = keptOf([...read, ...live], old?.items);
    return {
      id,
      number,
      prompt,
      wordless,
      unstarted,
      turn,
      items,
      later,
      ahead,
      files: filesOf(items, root),
      receipt: receiptOf(turn, items, root),
    };
  });
  const same = previous.length === turns.length && turns.every((turn, i) => turn === previous[i]);
  return same ? previous : turns;
}

/**
 * One turn by itself, for whoever tells of an event of another thread and shows none of its turns.
 * Nothing of the turns around it is looked at, so its `number` says nothing.
 */
export function turnAlone(recording: Recording, id: string): ThreadTurn | null {
  const turn = recording.turns.get(id);
  const lane = turn && recording.lanes.get(turn.worker);
  if (turn === undefined || lane === undefined) return null;
  const lanes = new Map([[lane.id, { ...lane, turns: [turn], prompts: [] }]]);
  return turnsOf({ ...recording, lanes }, lane.id, null)[0] ?? null;
}

/** The turn of `thread` that a kill of its worker ended; null when none did. */
export function killedTurn(recording: Recording, thread: string): string | null {
  const kill = recording.lanes.get(thread)?.ends.findLast(({ how }) => how === "killed");
  const moment = kill === undefined ? null : momentOf(recording, kill.seq);
  return moment?.kind === "killed" ? moment.turn : null;
}

/** Tokens in the window at the last settle of a turn that ran; null for Claude Code, whose receipt holds only sums. */
export function contextOf(
  recording: Recording,
  thread: string,
): { readonly used: number; readonly window: number } | null {
  const settled = recording.lanes
    .get(thread)
    ?.turns.findLast((turn) => turn.endSeq !== null && !onlyReceipt(turn));
  const event = settled?.endSeq == null ? undefined : recording.log.find(settled.endSeq);
  const { last, modelContextWindow } = fields(fields(event?.payload).usage);
  const used = count(fields(last).totalTokens);
  const size = count(modelContextWindow);
  return used === null || size === null ? null : { used, window: size };
}
