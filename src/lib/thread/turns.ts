// A thread as turns: what was asked, what the agent did, what it said, how it
// ended. Every word comes from the log, or from the live tail that the log's
// next recording takes over. Pure.

import type { PermissionDecision } from "#lib/agent-events";
import { pluralize } from "#lib/format";
import { momentOf } from "#lib/recorder/as-of";
import {
  askedCall,
  count,
  fields,
  relativePath,
  SUBAGENT_TOOLS,
  text,
  unwrapped,
  wordsOf,
  writtenBy,
} from "#lib/recorder/payload";
import {
  CODEX_ASKS,
  isNeverAnswered,
  type Lane,
  onlyReceipt,
  type PermissionRequest,
  type Prompt,
  type Recording,
  type ToolCall,
  type Turn,
} from "#lib/recorder/recording";
import { SHELLS } from "#lib/thread/ask";
import {
  type Asked,
  copiesIn,
  fateOf,
  isNoTurns,
  pairTurns,
  recordedAnswers,
  sameWords,
  type Unstarted,
  type Wordless,
  wordlessOf,
  wordsOfMessage,
} from "#lib/thread/messages";
import type { AgentTranscript, AgentTranscriptItem, PermissionItem } from "#store/agent-sessions";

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
    }
  | {
      readonly kind: "step";
      readonly seq: number;
      readonly at: number;
      readonly step: StepKind;
      readonly call: ToolCall;
      /** False when denied, expired or, as far as is known, never answered: not run, and not counted. */
      readonly ran: boolean;
      /** The raw result, read only when the step is opened. */
      readonly result: () => unknown;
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
    };

export interface Receipt {
  /** Different files, each with a result that is no error. */
  readonly read: number;
  readonly edited: number;
  readonly searches: number;
  readonly tests: number;
  readonly commands: number;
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
  /** The files a result says it wrote, relative to the thread's worktree. */
  readonly files: readonly string[];
  readonly receipt: Receipt;
}

/** What this window knows of a thread's turns and its chat does not keep (`#store/heard-turns`). */
export interface HeardTurns {
  /** By turn, the message of this window that began it; null when none did. The first word on a turn stands. */
  readonly prompts: ReadonlyMap<string, string | null>;
  /** When a turn was first heard of while it ran, and when a message was sent that waited, by the id of each. */
  readonly at: ReadonlyMap<string, number>;
  /** The messages that waited when the session went and that no receipt was heard for, oldest first. No turn begins for one. */
  readonly left: readonly string[];
}

/** What this client heard that the recording, published every 250 ms, does not hold yet. */
export type LiveTail = Pick<AgentTranscript, "items" | "streaming"> &
  Partial<Pick<AgentTranscript, "turnBubbles" | "currentTurnId"> & HeardTurns> & {
    /** What this window answered, by the seq of the request: the log may not say it yet, or never. */
    readonly answers?: ReadonlyMap<number, PermissionDecision>;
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

export function stepKind(name: string, input: unknown): StepKind {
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

/** What `items` of `turn` did, counted. */
export function receiptOf(turn: Turn, items: readonly TurnItem[]): Receipt {
  const read = new Set<string>();
  const edited = new Set<string>();
  let started = 0;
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
    by[item.step] += 1;
    if (!landed(item.call)) continue;
    if (item.step === "thread") started += 1;
    if (item.step === "read") read.add(readTarget(item.call));
    if (item.step === "edit") {
      for (const path of writtenBy(item.call.name, item.call.input)) edited.add(path);
    }
  }
  return {
    read: read.size,
    edited: edited.size,
    searches: by.search,
    tests: by.test,
    commands: by.command,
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
  const { read, edited, searches, tests, commands, subagents, threads } = receipt;
  return [
    read > 0 && `Read ${pluralize("File", read)}`,
    searches > 0 && `Searched${times(searches)}`,
    edited > 0 && (read > 0 ? `Edited ${edited}` : `Edited ${pluralize("File", edited)}`),
    tests > 0 && `Ran The Tests${times(tests)}`,
    commands > 0 && `Ran ${pluralize("Command", commands)}`,
    subagents > 0 && `Asked ${pluralize("Subagent", subagents)}`,
    threads > 0 && `Started ${pluralize("Thread", threads)}`,
  ]
    .filter((part) => part !== false)
    .join(", ");
}

/** The ends of a request that do not say what was answered. There the word of the window that answered stands. */
const UNSAID: ReadonlySet<PermissionRequest["outcome"]> = new Set([
  "waiting",
  "abandoned",
  "unanswered",
  "unclear",
]);

/** What `answer`, sent from this window, says of `request` where the log does not say how it ended; null where it adds nothing. */
export const answerFor = (
  { outcome, by }: PermissionRequest,
  answer: PermissionDecision | null,
): PermissionDecision | null => (by === null && UNSAID.has(outcome) ? answer : null);

/** How a request ended when the call it held up did not run. */
const NOT_RUN: ReadonlySet<PermissionRequest["outcome"]> = new Set(["denied", "timedOut"]);
/** How one ended that the log gave up on: where nothing says by whom, its call may have run without a result. */
const GIVEN_UP: ReadonlySet<PermissionRequest["outcome"]> = new Set(["abandoned", "unanswered"]);

/** What Claude Code may run beside a call that waits for an answer. */
const BESIDE_OTHERS: ReadonlySet<string> = new Set([
  ...SEARCHES,
  ...SUBAGENT_TOOLS,
  "Read",
  "WebFetch",
]);
/**
 * Whether no later call of the turn begins before the one of `tool` that was asked about has a result.
 * Claude Code runs its calls one after the other, and Codex may run some at once.
 */
const goesFirst = (tool: string): boolean => !CODEX_ASKS.has(tool) && !BESIDE_OTHERS.has(tool);

/** Whether the result of `call` is what ended `request`, whose turn was stopped before anybody answered. */
const isRejected = (request: PermissionRequest, call: ToolCall | undefined): boolean =>
  request.outcome === "abandoned" && call?.endSeq != null && call.endSeq === request.endSeq;

/**
 * Whether the call that `request` held up was to run, by how it ended; null where only the call's own
 * result can tell: nobody knows an answer, or the provider withdrew the question.
 */
function mayRun(request: PermissionRequest, answer: PermissionDecision | null): boolean | null {
  const { by, outcome } = request;
  if (by !== null) return by === "provider" ? null : outcome === "allowed";
  const sent = answerFor(request, answer);
  if (sent !== null) return sent === "allow";
  return NOT_RUN.has(outcome) ? false : null;
}

/** The words of a thinking block: Claude Code names them `thinking`. */
function thoughtOf(content: unknown): string | null {
  return text(fields(content).thinking) ?? wordsOf(content);
}

/** Whether there is anything to read in `words`: a provider also reports blocks of nothing but a line break. */
const isSaid = (words: string | null): words is string => words !== null && words.trim() !== "";

const cutAt = (partial: unknown): { readonly cut?: true } =>
  partial === true ? { cut: true } : {};

type Answers = ReadonlyMap<number, PermissionDecision>;
const NO_ANSWERS: Answers = new Map();

/**
 * What the log holds of `turn`. A call whose question is still open is drawn by the question alone, and
 * so is one of which nothing says that it was answered, or what came of it.
 */
function recordedItems(recording: Recording, turn: Turn, answers: Answers): TurnItem[] {
  const { log, requests: all } = recording;
  const requests = turn.requests.flatMap((seq) => all.get(seq) ?? []);
  const holders = new Map(requests.map((request) => [request.call, request]));
  const items: TurnItem[] = [];
  /** The calls the provider refused by itself: its report bears the call's id. */
  const refused = new Set<string>();
  // Thoughts and reported denials are in no list of the fold.
  for (const { type, seq, payload } of log.between(turn.seq, turn.lastSeq)) {
    const p = fields(payload);
    if (p.workerId !== turn.worker || p.turnId !== turn.id) continue;
    const at = log.timeOf(seq);
    if (type === "agent_block" && p.kind === "thinking") {
      const thought = thoughtOf(p.content);
      if (isSaid(thought)) {
        items.push({ kind: "think", seq, at, text: thought, ...cutAt(p.partial) });
      }
    } else if (type === "agent_permission_request" && p.suggestedDecision === "deny") {
      const call = text(p.requestId);
      if (call !== null) refused.add(call);
      const tool = text(p.tool) ?? "A Tool";
      items.push({ kind: "refused", seq, at, tool, reason: text(p.message) });
    }
  }
  for (const { seq, text: words, partial } of turn.said) {
    if (!isSaid(words)) continue;
    items.push({ kind: "say", seq, at: log.timeOf(seq), text: words, ...cutAt(partial) });
  }
  const called = new Map(turn.calls.map((call) => [call.id, call]));
  const callOf = ({ call }: PermissionRequest) => called.get(call ?? "");
  const first = requests.find((one) => goesFirst(one.tool) && callOf(one)?.end === null);
  const firstSeq = (first && callOf(first)?.seq) ?? Number.POSITIVE_INFINITY;
  for (const call of turn.calls) {
    const held = holders.get(call.id);
    const outcome = held?.outcome;
    // It runs from the moment it was allowed, which an older log says only with the result, or never.
    const allowed = held === undefined ? null : mayRun(held, answers.get(held.seq) ?? null);
    if (outcome === "waiting" && allowed !== true) continue;
    if (outcome && GIVEN_UP.has(outcome) && allowed === null && call.end === null) continue;
    const { seq, at, endSeq } = call;
    const behind = call.end === null && seq > firstSeq;
    // It has not begun, and is drawn when it does, or when it never will.
    if (behind && (first?.outcome === "waiting" || turn.outcome === "open")) continue;
    const step = stepKind(call.name, call.input);
    const result = (): unknown =>
      endSeq === null ? undefined : fields(log.find(endSeq)?.payload).content;
    // An Allow stands above words that Claude Code also writes for a call it has begun.
    const ran =
      !behind && !refused.has(call.id) && (allowed ?? !(call.failed && isNeverAnswered(result())));
    items.push({ kind: "step", seq, at, step, call, ran, result });
  }
  for (const request of requests) {
    const answer = answers.get(request.seq) ?? null;
    const call = callOf(request);
    const untold =
      request.by === null
        ? answer === null && GIVEN_UP.has(request.outcome) && !isRejected(request, call)
        : request.by === "provider" && call?.end == null;
    items.push({ kind: "ask", seq: request.seq, at: request.at, request, answer, untold });
  }
  return items.sort((a, b) => a.seq - b.seq);
}

/** One turn's part of the live tail. */
interface TailTurn {
  /** This window's own message that it answers; null when it has none, or none that is known. */
  readonly copy: string | null;
  readonly items: TurnItem[];
  /** Whether anything of it is newer than the recording. */
  fresh: boolean;
}

/** A call as its question names it too: by its id, or, in an older build's, by the same tool and input. */
const callKeys = (turn: string, id: string | null, tool: string, input: unknown): string[] => [
  ...(id === null ? [] : [`${turn} ${id}`]),
  JSON.stringify([turn, tool, input]),
];
/** The key of the call that a question is about. */
const askedKey = ({ payload }: PermissionItem): string =>
  callKeys(payload.turnId, askedCall(payload), payload.tool, payload.input)[0] ?? "";
const keysOf = ({ payload }: CallRow): string[] =>
  callKeys(payload.turnId, payload.toolUseId, payload.name, payload.input);

/** Whether each call that was asked about was to run, where its question has ended. */
function decidedCalls(items: LiveTail["items"]): ReadonlyMap<string, boolean> {
  return new Map(
    items.flatMap((row) => {
      if (row.kind !== "permission") return [];
      const { state, by } = row;
      if (state === "allow" || state === "deny") return [[askedKey(row), state === "allow"]];
      return by === undefined || by === "provider" ? [] : [[askedKey(row), false]];
    }),
  );
}

/** What `row` shows until the recording has it; null for what only the recording draws. */
function tailItem(
  row: AgentTranscriptItem,
  at: number,
  decided: ReturnType<typeof decidedCalls>,
): TurnItem | null {
  const seq = Number(row.id);
  if (row.kind === "block") {
    const { kind, content } = row.payload;
    const words =
      kind === "thinking" ? thoughtOf(content) : kind === "text" ? wordsOf(content) : null;
    return isSaid(words)
      ? {
          kind: kind === "thinking" ? "think" : "say",
          seq,
          at,
          text: words,
          ...cutAt(row.payload.partial),
        }
      : null;
  }
  if (row.kind !== "tool_call") return null;
  const { toolUseId: id, name, input } = row.payload;
  const done = row.result === null ? null : at;
  const failed = row.result?.isError ?? false;
  const call = { id, seq, at, end: done, endSeq: null, name, input, failed };
  const step = stepKind(name, input);
  const known = keysOf(row).flatMap((key) => decided.get(key) ?? []);
  // As in the log: how the question ended stands above the words of the result.
  const ran = known[0] ?? !(failed && isNeverAnswered(row.result?.content));
  return { kind: "step", seq, at, step, call, ran, result: () => row.result?.content };
}

type CallRow = Extract<AgentTranscriptItem, { kind: "tool_call" }>;

/**
 * Whether a call of the chat has not begun: an open question holds it up, and stands for it, or it comes
 * after one that was asked about and has no result.
 */
function heldCalls(items: LiveTail["items"]): (row: CallRow) => boolean {
  const held = new Set<string>();
  /** By turn, the seq after which none has begun. */
  const since = new Map<string, number>();
  for (const asked of items) {
    if (asked.kind !== "permission") continue;
    const { state, payload } = asked;
    const { turnId, tool } = payload;
    const key = askedKey(asked);
    const waits = state === "pending" || state === "answering";
    if (waits) held.add(askedCall(payload) === null ? `${turnId} ${tool}` : key);
    if (!goesFirst(tool) || !(waits || state === "allow")) continue;
    const first = items.find(
      (row) => row.kind === "tool_call" && row.result === null && keysOf(row).includes(key),
    );
    if (first) since.set(turnId, Math.min(since.get(turnId) ?? Infinity, Number(first.id)));
  }
  return (row) => {
    const { turnId, toolUseId, name } = row.payload;
    if (row.result !== null) return false;
    return (
      held.has(`${turnId} ${name}`) ||
      held.has(`${turnId} ${toolUseId}`) ||
      Number(row.id) > (since.get(turnId) ?? Infinity)
    );
  };
}

/** A message of this window that no row of the log is loaded for. */
interface OwnMessage {
  readonly id: string;
  readonly text: string;
  readonly unstarted: Unstarted;
  /** The newest event of the thread that the chat had heard when it was sent. */
  readonly after: number;
}

/** The messages of the chat that are drawn from it: those that wait, and those that nobody can say more of. */
function ownMessages(
  items: LiveTail["items"],
  waiting: ReadonlySet<string>,
  named: ReadonlySet<string | null>,
  taken: ReadonlySet<string | null>,
): readonly OwnMessage[] {
  const messages: OwnMessage[] = [];
  let after = -1;
  for (const row of items) {
    if (row.kind !== "user") {
      const seq = Number(row.id);
      if (Number.isFinite(seq)) after = Math.max(after, seq);
      continue;
    }
    if (named.has(row.id) || taken.has(row.id)) continue;
    const unstarted = fateOf(row);
    if (unstarted === null || (unstarted === "waiting" && !waiting.has(row.id))) continue;
    messages.push({
      id: row.id,
      text: row.text,
      unstarted,
      after: Math.max(after, row.sentAfter ?? -1),
    });
  }
  return messages;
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
): { readonly turns: ReadonlyMap<string, TailTurn>; readonly messages: readonly OwnMessage[] } {
  const { items, streaming, currentTurnId = null } = tail;
  const newest = recording.log.seqAt(Number.POSITIVE_INFINITY);
  const named = new Set((lane?.prompts ?? []).map(({ client }) => client));
  const paired = pairTurns(tail, recordedAnswers(recording, recorded, tail), named);
  const receipts = unheardReceipts(tail, lane, paired.prompts);
  const prompts = new Map([...paired.prompts, ...receipts]);
  const isHeld = heldCalls(items);
  const decided = decidedCalls(items);
  /** A chat keeps no times: what it heard is as late as the newest recording, or else as its turn. */
  const timeOf = (turnId: string): number => Math.max(recording.now, tail.at?.get(turnId) ?? 0);
  const turns = new Map<string, TailTurn>();
  const turnOf = (id: string): TailTurn => {
    let turn = turns.get(id);
    if (turn === undefined) {
      turn = { copy: prompts.get(id) ?? null, items: [], fresh: false };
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
    if (row.kind === "permission" || Number(row.id) <= newest) continue;
    turn.fresh = true;
    if (row.kind === "tool_call" && isHeld(row)) continue;
    const item = tailItem(row, timeOf(turnId), decided);
    if (item !== null) turn.items.push(item);
  }
  // Of a chat that went with its worker only the messages are left.
  for (const [id, copy] of prompts) if (copy !== null && recorded.has(id)) turnOf(id);
  // Its start alone was heard: nothing of it is drawn yet but its message.
  if (currentTurnId !== null) turnOf(currentTurnId).fresh = true;
  let index = 0;
  for (const { turnId, kind, text: words } of streaming.values()) {
    // After everything that has a seq of its own.
    const seq = Number.MAX_SAFE_INTEGER - streaming.size + index;
    index += 1;
    // The log has what was said by its end, whole or cut.
    if (recorded.get(turnId)?.endSeq != null) continue;
    const turn = turnOf(turnId);
    const at = timeOf(turnId);
    turn.fresh = true;
    if (isSaid(words)) {
      turn.items.push({ kind: kind === "thinking" ? "think" : "say", seq, at, text: words });
    }
  }
  const waiting = new Set(paired.waiting.map(({ id }) => id));
  const messages = ownMessages(items, waiting, named, new Set(prompts.values()));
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

function filesOf(items: readonly TurnItem[], lane: Lane | undefined): string[] {
  const paths = items.flatMap((item) =>
    item.kind === "step" && item.ran && landed(item.call)
      ? writtenBy(item.call.name, item.call.input)
      : [],
  );
  return [...new Set(paths.map((path) => relativePath(path, lane?.root)))];
}

/**
 * Whether every turn of `lane` before the event `seq` is loaded: a thread's
 * first event is its spawn, and nothing after that may be missing.
 */
function isWhole({ tears }: Recording, lane: Lane | undefined, seq: number): boolean {
  const spawn = lane?.spawn ?? null;
  return spawn !== null && tears.every(({ fromSeq, toSeq }) => toSeq <= spawn || fromSeq >= seq);
}

/** Whether `old` still says all there is of `turn`: nothing new was heard, and no question moved. */
function stands(old: ThreadTurn, turn: Turn, recording: Recording, answers: Answers): boolean {
  return (
    old.turn === turn &&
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
): Map<Prompt, Unstarted> {
  return new Map(
    (lane?.prompts ?? []).flatMap((message) => {
      const { state, client } = message;
      if (state === "started") return [];
      const copy = copies.get(client ?? "");
      // The chat may have heard its end first.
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
          !(turnBubbles?.get(id) === "" && copies.has(client ?? ""))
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
  const messages = loggedMessages(lane, copies);
  const newest = recording.log.seqAt(Number.POSITIVE_INFINITY);
  const ownWords = (id: string | null | undefined): Asked | null => {
    const copy = copies.get(id ?? "");
    return copy === undefined ? null : { text: copy.text, seq: null, cutFrom: null, own: copy.id };
  };
  const drafts: Draft[] = recorded.map((turn) => {
    const message = recording.prompts.get(turn.prompt ?? -1);
    const prompt = message === undefined ? null : wordsOfMessage(message, copies);
    return { turn, prompt: prompt ?? ownWords(heard.turns.get(turn.id)?.copy), unstarted: null };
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
    return [{ turn: opened, prompt, unstarted: null }];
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
    put(after, { turn, prompt: { text: words, seq: null, cutFrom: null, own: id }, unstarted });
  }
  for (const { after, draft } of gone) {
    const next = drafts.findIndex(({ turn }) => (turn.prompt ?? turn.seq) > after);
    drafts.splice(next === -1 ? drafts.length : next, 0, draft);
  }
  return [...drafts, ...early, ...waiting];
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
  const known = new Map(previous.map((turn) => [turn.id, turn]));
  const answers = tail.answers ?? NO_ANSWERS;
  const recorded = new Map((lane?.turns ?? []).map((turn) => [turn.id, turn]));
  const heard = tailTurns(tail, recording, lane, recorded);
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
    const old = known.get(id);
    if (
      old !== undefined &&
      live.length === 0 &&
      old.number === number &&
      old.unstarted === unstarted &&
      old.wordless === wordless &&
      sameWords(old.prompt, prompt) &&
      (unstarted === null
        ? stands(old, turn, recording, answers)
        : old.turn.endSeq === turn.endSeq && old.turn.at === turn.at)
    ) {
      return old;
    }
    const items = [...(isRecorded ? recordedItems(recording, turn, answers) : []), ...live];
    return {
      id,
      number,
      prompt,
      wordless,
      unstarted,
      turn,
      items,
      files: filesOf(items, lane),
      receipt: receiptOf(turn, items),
    };
  });
  const same = previous.length === turns.length && turns.every((turn, i) => turn === previous[i]);
  return same ? previous : turns;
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
