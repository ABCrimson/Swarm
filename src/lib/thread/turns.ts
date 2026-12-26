// A thread as turns: what was asked, what the agent did, what it said, how it
// ended. Every word comes from the log, or from the live tail that the log's
// next recording takes over. Pure.

import type { PermissionDecision } from "#lib/agent-events";
import { pluralize } from "#lib/format";
import { momentOf } from "#lib/recorder/as-of";
import {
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
  isReceipt,
  type Lane,
  onlyReceipt,
  type PermissionRequest,
  type Recording,
  type ToolCall,
  type Turn,
} from "#lib/recorder/recording";
import { SHELLS } from "#lib/thread/ask";
import type { AgentTranscript, AgentTranscriptItem } from "#store/agent-sessions";

export type StepKind =
  "read" | "search" | "edit" | "test" | "command" | "subagent" | "thread" | "tasks" | "tool";

export type TurnItem =
  | {
      readonly kind: "say" | "think";
      readonly seq: number;
      readonly at: number;
      readonly text: string;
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
      /** Whether it is over and nothing says how: its call may have run, as after an answer of another window. */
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
  /** Null when nothing holds the message. `seq` is null for this client's own copy. */
  readonly prompt: { readonly text: string; readonly seq: number | null } | null;
  /** A message that waits: no turn has begun for it, and `id` is the message's own. */
  readonly queued: boolean;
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
  /** The messages that waited when the session went and have no receipt yet, oldest first. No turn begins for one. */
  readonly left: readonly string[];
}

/** What this client heard that the recording, published every 250 ms, does not hold yet. */
export type LiveTail = Pick<AgentTranscript, "items" | "streaming"> &
  Partial<Pick<AgentTranscript, "turnBubbles"> & HeardTurns> & {
    /** What this window answered, by the seq of the request: no event says it. */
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

/** What `answer`, sent from this window, says of `request` where the log names none; null where it adds nothing. */
export const answerFor = (
  { outcome }: PermissionRequest,
  answer: PermissionDecision | null,
): PermissionDecision | null => (UNSAID.has(outcome) ? answer : null);

/** How a request ended when the call it held up did not run. */
const NOT_RUN: ReadonlySet<PermissionRequest["outcome"]> = new Set(["denied", "timedOut"]);
/** How one ended that the log gave up on: no event says an answer, so its call may have run without a result. */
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

/** The words of a thinking block: Claude Code names them `thinking`. */
function thoughtOf(content: unknown): string | null {
  return text(fields(content).thinking) ?? wordsOf(content);
}

/** Whether there is anything to read in `words`: a provider also reports blocks of nothing but a line break. */
const isSaid = (words: string | null): words is string => words !== null && words.trim() !== "";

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
      if (isSaid(thought)) items.push({ kind: "think", seq, at, text: thought });
    } else if (type === "agent_permission_request" && p.suggestedDecision === "deny") {
      const call = text(p.requestId);
      if (call !== null) refused.add(call);
      const tool = text(p.tool) ?? "A Tool";
      items.push({ kind: "refused", seq, at, tool, reason: text(p.message) });
    }
  }
  for (const { seq, text: words } of turn.said) {
    if (isSaid(words)) items.push({ kind: "say", seq, at: log.timeOf(seq), text: words });
  }
  const called = new Map(turn.calls.map((call) => [call.id, call]));
  const callOf = ({ call }: PermissionRequest) => called.get(call ?? "");
  const first = requests.find((one) => goesFirst(one.tool) && callOf(one)?.end === null);
  const firstSeq = (first && callOf(first)?.seq) ?? Number.POSITIVE_INFINITY;
  for (const call of turn.calls) {
    const held = holders.get(call.id);
    const outcome = held?.outcome;
    // It runs from the moment it was allowed, which the log says only with the result, or never.
    const answer = held === undefined ? null : answerFor(held, answers.get(held.seq) ?? null);
    if (outcome === "waiting" && answer !== "allow") continue;
    if (outcome && GIVEN_UP.has(outcome) && answer === null && call.end === null) continue;
    const { seq, at, endSeq } = call;
    const behind = call.end === null && seq > firstSeq;
    // It has not begun, and is drawn when it does, or when it never will.
    if (behind && first?.outcome === "waiting") continue;
    const step = stepKind(call.name, call.input);
    const result = (): unknown =>
      endSeq === null ? undefined : fields(log.find(endSeq)?.payload).content;
    // An Allow that was sent stands above words that Claude Code also writes for a call it has begun.
    const stopped = answer === null && call.failed && isNeverAnswered(result());
    const allowed = answer === null ? !(outcome && NOT_RUN.has(outcome)) : answer === "allow";
    const ran = allowed && !behind && !stopped && !refused.has(call.id);
    items.push({ kind: "step", seq, at, step, call, ran, result });
  }
  for (const request of requests) {
    const answer = answers.get(request.seq) ?? null;
    const untold =
      answer === null && GIVEN_UP.has(request.outcome) && !isRejected(request, callOf(request));
    items.push({ kind: "ask", seq: request.seq, at: request.at, request, answer, untold });
  }
  return items.sort((a, b) => a.seq - b.seq);
}

/** One turn's part of the live tail. */
interface TailTurn {
  readonly prompt: ThreadTurn["prompt"];
  readonly queued: boolean;
  readonly items: TurnItem[];
  /** Whether anything of it is newer than the recording. */
  fresh: boolean;
}

/** A call as its question names it too. */
const callKey = (turn: string, tool: string, input: unknown): string =>
  JSON.stringify([turn, tool, input]);

/** The calls that this window allowed. */
function allowedCalls(items: LiveTail["items"]): ReadonlySet<string> {
  return new Set(
    items.flatMap((row) =>
      row.kind === "permission" && row.state === "allow"
        ? [callKey(row.payload.turnId, row.payload.tool, row.payload.input)]
        : [],
    ),
  );
}

/** What `row` shows until the recording has it; null for what only the recording draws. */
function tailItem(
  row: AgentTranscriptItem,
  at: number,
  allowed: ReturnType<typeof allowedCalls>,
): TurnItem | null {
  const seq = Number(row.id);
  if (row.kind === "block") {
    const { kind, content } = row.payload;
    const words =
      kind === "thinking" ? thoughtOf(content) : kind === "text" ? wordsOf(content) : null;
    return isSaid(words)
      ? { kind: kind === "thinking" ? "think" : "say", seq, at, text: words }
      : null;
  }
  if (row.kind !== "tool_call") return null;
  const { turnId, toolUseId: id, name, input } = row.payload;
  const done = row.result === null ? null : at;
  const failed = row.result?.isError ?? false;
  const call = { id, seq, at, end: done, endSeq: null, name, input, failed };
  const step = stepKind(name, input);
  // As in the log: an Allow that was sent here stands above those words.
  const ran =
    !failed || !isNeverAnswered(row.result?.content) || allowed.has(callKey(turnId, name, input));
  return { kind: "step", seq, at, step, call, ran, result: () => row.result?.content };
}

type UserRow = Extract<AgentTranscriptItem, { kind: "user" }>;

/**
 * Which message of this window began each turn: the oldest one that waited when
 * the turn was first heard of. `prompts` is what was known before, and stands,
 * because a chat forgets it when the turn settles. The scheduler's receipt for a message takes the
 * oldest one that was `left` when the session went.
 */
export function pairTurns(
  {
    items,
    streaming,
    turnBubbles,
    prompts: known = new Map(),
    left = [],
    currentTurnId = null,
  }: LiveTail & { readonly currentTurnId?: string | null },
  recorded: ReadonlyMap<string, Pick<Turn, "seq">> = new Map(),
): { readonly prompts: HeardTurns["prompts"]; readonly waiting: readonly UserRow[] } {
  const prompts = new Map(known);
  const taken = new Set(known.values());
  const waiting: UserRow[] = [];
  const unsent = left.filter((id) => !taken.has(id));
  const meet = (turn: string, seq = Number.POSITIVE_INFINITY, receipt = false): void => {
    if (prompts.has(turn)) return;
    // A turn that ran already when the message was sent is another's: the log, its event's seq or the chat says so.
    const began = Math.min(seq, recorded.get(turn)?.seq ?? seq);
    const before = began <= (waiting[0]?.sentAfter ?? -1);
    const asked = before || turnBubbles?.get(turn) === "" ? undefined : waiting.shift();
    prompts.set(turn, asked?.id ?? (receipt ? unsent.shift() : null) ?? null);
  };
  for (const row of items) {
    if (row.kind === "user") {
      const gone = row.failure === "unsent" || left.includes(row.id);
      if (!gone && !taken.has(row.id)) waiting.push(row);
      // A sub-agent's question names a turn that is none of this thread's.
    } else if (row.kind !== "permission" || recorded.has(row.payload.turnId)) {
      const receipt = row.kind === "settled" && isReceipt(row.payload.error);
      meet(row.payload.turnId, Number(row.id), receipt);
    }
  }
  for (const { turnId } of streaming.values()) meet(turnId);
  if (currentTurnId !== null) meet(currentTurnId);
  return { prompts, waiting };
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
    const { turnId, tool, input } = payload;
    const waits = state === "pending" || state === "answering";
    if (waits) held.add(`${turnId} ${tool}`);
    if (!goesFirst(tool) || !(waits || state === "allow")) continue;
    const key = callKey(turnId, tool, input);
    const first = items.find(
      (row) =>
        row.kind === "tool_call" &&
        row.result === null &&
        callKey(row.payload.turnId, row.payload.name, row.payload.input) === key,
    );
    if (first) since.set(turnId, Math.min(since.get(turnId) ?? Infinity, Number(first.id)));
  }
  return ({ id, result, payload: { turnId, name } }) =>
    result === null &&
    (held.has(`${turnId} ${name}`) || Number(id) > (since.get(turnId) ?? Infinity));
}

/** The tail by turn, in the order its turns began. A message no turn has begun for stands under its own id. */
function tailTurns(
  tail: LiveTail,
  recorded: ReadonlyMap<string, Turn>,
  newest: number,
  now: number,
): Map<string, TailTurn> {
  const { items, streaming } = tail;
  const { prompts, waiting } = pairTurns(tail, recorded);
  const typed = new Map(items.flatMap((row) => (row.kind === "user" ? [[row.id, row]] : [])));
  const isHeld = heldCalls(items);
  const allowed = allowedCalls(items);
  /** A chat keeps no times: what it heard is as late as the newest recording, or else as its turn. */
  const timeOf = (turnId: string): number => Math.max(now, tail.at?.get(turnId) ?? 0);
  const turns = new Map<string, TailTurn>();
  const turnOf = (id: string): TailTurn => {
    let turn = turns.get(id);
    if (turn === undefined) {
      const asked = typed.get(prompts.get(id) ?? "");
      const prompt = asked === undefined ? null : { text: asked.text, seq: null };
      turn = { prompt, queued: false, items: [], fresh: false };
      turns.set(id, turn);
    }
    return turn;
  };
  for (const row of items) {
    if (row.kind === "user") continue;
    const { turnId } = row.payload;
    const known = recorded.get(turnId);
    const at = timeOf(turnId);
    // A sub-agent's question names a turn that is none of this thread's.
    if (row.kind === "permission" && known === undefined) continue;
    const turn = turnOf(turnId);
    if (row.kind === "permission" || Number(row.id) <= newest) continue;
    turn.fresh = true;
    if (row.kind === "tool_call") {
      // A result alone stands here as a call without a name, though the log may hold that call.
      if (known?.calls.some(({ id }) => id === row.payload.toolUseId)) continue;
      if (isHeld(row)) continue;
    }
    const item = tailItem(row, at, allowed);
    if (item !== null) turn.items.push(item);
  }
  // Of a chat that went with its worker only the messages are left.
  for (const [id, asked] of prompts) if (asked !== null && recorded.has(id)) turnOf(id);
  let index = 0;
  for (const { turnId, kind, text: words } of streaming.values()) {
    // After everything that has a seq of its own.
    const seq = Number.MAX_SAFE_INTEGER - streaming.size + index;
    index += 1;
    const turn = turnOf(turnId);
    const at = timeOf(turnId);
    turn.fresh = true;
    if (isSaid(words)) {
      turn.items.push({ kind: kind === "thinking" ? "think" : "say", seq, at, text: words });
    }
  }
  for (const { id, text: words } of waiting) {
    turns.set(id, { prompt: { text: words, seq: null }, queued: true, items: [], fresh: true });
  }
  return turns;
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

/** `previous` keeps the identity of every turn that did not change, and the list's when none did. */
export function turnsOf(
  recording: Recording,
  thread: string,
  tail: LiveTail | null,
  previous: readonly ThreadTurn[] = [],
): readonly ThreadTurn[] {
  const lane = recording.lanes.get(thread);
  const newest = recording.log.seqAt(Number.POSITIVE_INFINITY);
  const known = new Map(previous.map((turn) => [turn.id, turn]));
  const answers = tail?.answers ?? NO_ANSWERS;
  const recorded = new Map((lane?.turns ?? []).map((turn) => [turn.id, turn]));
  const heard: ReadonlyMap<string, TailTurn> =
    tail === null ? new Map() : tailTurns(tail, recorded, newest, recording.now);
  // A turn that only the tail names is new, or of a page that is not loaded: then nothing of it is newer.
  const early = [...heard].flatMap(([id, { prompt, items, fresh }]) =>
    recorded.has(id) || !fresh || (prompt === null && items.length === 0)
      ? []
      : [
          known.get(id)?.turn ??
            openTurn(id, thread, newest + 1, tail?.at?.get(id) ?? recording.now),
        ],
  );
  const turns = [...recorded.values(), ...early].map((turn, index): ThreadTurn => {
    const { id } = turn;
    const { prompt = null, queued = false, items: live = [] } = heard.get(id) ?? {};
    const seq = recorded.has(id) ? turn.seq : Number.POSITIVE_INFINITY;
    const number = isWhole(recording, lane, seq) ? index + 1 : null;
    const old = known.get(id);
    if (
      old !== undefined &&
      live.length === 0 &&
      old.number === number &&
      old.prompt?.text === prompt?.text &&
      stands(old, turn, recording, answers)
    ) {
      return old;
    }
    const items = [...(recorded.has(id) ? recordedItems(recording, turn, answers) : []), ...live];
    const receipt = receiptOf(turn, items);
    return { id, number, prompt, queued, turn, items, files: filesOf(items, lane), receipt };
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
