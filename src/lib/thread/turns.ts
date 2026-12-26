// A thread as turns: what was asked, what the agent did, what it said, how it
// ended. Every word comes from the log, or from the live tail that the log's
// next recording takes over. Pure.

import { pluralize } from "#lib/format";
import {
  bareCommand,
  count,
  fields,
  relativePath,
  SUBAGENT_TOOLS,
  text,
  wordsOf,
  writtenBy,
} from "#lib/recorder/payload";
import type { Lane, PermissionRequest, Recording, ToolCall, Turn } from "#lib/recorder/recording";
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
      /** False when denied, expired or never answered: not run, and not counted. */
      readonly ran: boolean;
      /** The raw result, read only when the step is opened. */
      readonly result: () => unknown;
    }
  | {
      readonly kind: "ask";
      readonly seq: number;
      readonly at: number;
      readonly request: PermissionRequest;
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
  /** Null reads "Message Not Recorded". `seq` is null for this client's own copy. */
  readonly prompt: { readonly text: string; readonly seq: number | null } | null;
  readonly turn: Turn;
  readonly items: readonly TurnItem[];
  /** The files a result says it wrote, relative to the thread's worktree. */
  readonly files: readonly string[];
  readonly receipt: Receipt;
}

/** What this client heard that the recording, published every 250 ms, does not hold yet. */
export type LiveTail = Pick<AgentTranscript, "items" | "streaming"> &
  Partial<Pick<AgentTranscript, "turnBubbles">>;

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

function posixLine(name: string, typed: string): string | null {
  const bare = bareCommand(name, typed);
  return name === "Bash" || bare !== typed ? bare.trim() : null;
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
    // Codex names no shell where it wrote no wrapper: then both must read a test runner there.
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
  const printed =
    typed === null ? undefined : PRINTS_LINES.exec(bareCommand(name, typed).trim())?.[1];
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

/** How a request ended when the call it held up did not run. */
const NOT_RUN: ReadonlySet<PermissionRequest["outcome"]> = new Set([
  "waiting",
  "denied",
  "timedOut",
  "abandoned",
  "unanswered",
]);

/** The words of a thinking block: Claude Code names them `thinking`. */
function thoughtOf(content: unknown): string | null {
  return text(fields(content).thinking) ?? wordsOf(content);
}

/** Whether there is anything to read in `words`: a provider also reports blocks of nothing but a line break. */
const isSaid = (words: string | null): words is string => words !== null && words.trim() !== "";

/** What the log holds of `turn`. A call whose question is still open is drawn by the question alone. */
function recordedItems(recording: Recording, turn: Turn): TurnItem[] {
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
  for (const call of turn.calls) {
    const outcome = holders.get(call.id)?.outcome;
    if (outcome === "waiting") continue;
    const { seq, at, endSeq } = call;
    const step = stepKind(call.name, call.input);
    const ran = !refused.has(call.id) && (outcome === undefined || !NOT_RUN.has(outcome));
    const result = (): unknown =>
      endSeq === null ? undefined : fields(log.find(endSeq)?.payload).content;
    items.push({ kind: "step", seq, at, step, call, ran, result });
  }
  for (const request of requests) {
    items.push({ kind: "ask", seq: request.seq, at: request.at, request });
  }
  return items.sort((a, b) => a.seq - b.seq);
}

/** One turn's part of the live tail. */
interface TailTurn {
  readonly prompt: ThreadTurn["prompt"];
  readonly items: TurnItem[];
  /** Whether anything of it is newer than the recording. */
  fresh: boolean;
}

/** What `row` shows until the recording has it; null for what only the recording draws. */
function tailItem(row: AgentTranscriptItem, at: number): TurnItem | null {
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
  const { toolUseId: id, name, input } = row.payload;
  const done = row.result === null ? null : at;
  const failed = row.result?.isError ?? false;
  const call = { id, seq, at, end: done, endSeq: null, name, input, failed };
  const step = stepKind(name, input);
  return { kind: "step", seq, at, step, call, ran: true, result: () => row.result?.content };
}

/** The tail by turn, in the order its turns began. A message no turn has begun for stands under its own id. */
function tailTurns(
  { items, streaming, turnBubbles }: LiveTail,
  recorded: ReadonlyMap<string, Turn>,
  newest: number,
  at: number,
): Map<string, TailTurn> {
  const turns = new Map<string, TailTurn>();
  const waiting: Extract<AgentTranscriptItem, { kind: "user" }>[] = [];
  const turnOf = (id: string): TailTurn => {
    let turn = turns.get(id);
    if (turn === undefined) {
      // A turn that ran already when the message was sent is another's: the
      // store then names no message for it, or the log knew it before.
      const before = (recorded.get(id)?.seq ?? newest + 1) <= (waiting[0]?.sentAfter ?? -1);
      const asked = before || turnBubbles?.get(id) === "" ? undefined : waiting.shift();
      const prompt = asked === undefined ? null : { text: asked.text, seq: null };
      turn = { prompt, items: [], fresh: false };
      turns.set(id, turn);
    }
    return turn;
  };
  for (const row of items) {
    if (row.kind === "user") {
      if (row.failure !== "unsent") waiting.push(row);
      continue;
    }
    const { turnId } = row.payload;
    const known = recorded.get(turnId);
    // A sub-agent's question names a turn that is none of this thread's.
    if (row.kind === "permission" && known === undefined) continue;
    const turn = turnOf(turnId);
    if (row.kind === "permission" || Number(row.id) <= newest) continue;
    turn.fresh = true;
    // A result alone stands here as a call without a name, though the log may hold that call.
    if (row.kind === "tool_call" && known?.calls.some(({ id }) => id === row.payload.toolUseId)) {
      continue;
    }
    const item = tailItem(row, at);
    if (item !== null) turn.items.push(item);
  }
  let index = 0;
  for (const { turnId, kind, text: words } of streaming.values()) {
    // After everything that has a seq of its own.
    const seq = Number.MAX_SAFE_INTEGER - streaming.size + index;
    index += 1;
    const turn = turnOf(turnId);
    turn.fresh = true;
    if (isSaid(words)) {
      turn.items.push({ kind: kind === "thinking" ? "think" : "say", seq, at, text: words });
    }
  }
  for (const { id, text: words } of waiting) {
    turns.set(id, { prompt: { text: words, seq: null }, items: [], fresh: true });
  }
  return turns;
}

/** A turn this window heard of before the recording did. */
function openTurn(id: string, worker: string, seq: number, at: number): Turn {
  return {
    id,
    worker,
    outcome: "open",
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
function stands(old: ThreadTurn, turn: Turn, recording: Recording): boolean {
  return (
    old.turn === turn &&
    old.items.every(
      (item) =>
        item.seq <= turn.lastSeq &&
        (item.kind !== "ask" || item.request === recording.requests.get(item.seq)),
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
  const recorded = new Map((lane?.turns ?? []).map((turn) => [turn.id, turn]));
  const heard: ReadonlyMap<string, TailTurn> =
    tail === null ? new Map() : tailTurns(tail, recorded, newest, recording.now);
  // A turn that only the tail names is new, or of a page that is not loaded: then nothing of it is newer.
  const early = [...heard].flatMap(([id, { prompt, items, fresh }]) =>
    recorded.has(id) || !fresh || (prompt === null && items.length === 0)
      ? []
      : [known.get(id)?.turn ?? openTurn(id, thread, newest + 1, recording.now)],
  );
  const turns = [...recorded.values(), ...early].map((turn, index): ThreadTurn => {
    const { id } = turn;
    const { prompt = null, items: live = [] } = heard.get(id) ?? {};
    const seq = recorded.has(id) ? turn.seq : Number.POSITIVE_INFINITY;
    const number = isWhole(recording, lane, seq) ? index + 1 : null;
    const old = known.get(id);
    if (
      old !== undefined &&
      live.length === 0 &&
      old.number === number &&
      old.prompt?.text === prompt?.text &&
      stands(old, turn, recording)
    ) {
      return old;
    }
    const items = [...(recorded.has(id) ? recordedItems(recording, turn) : []), ...live];
    const receipt = receiptOf(turn, items);
    return { id, number, prompt, turn, items, files: filesOf(items, lane), receipt };
  });
  const same = previous.length === turns.length && turns.every((turn, i) => turn === previous[i]);
  return same ? previous : turns;
}

/** Tokens in the window at the last settle; null for Claude Code, whose receipt holds only sums. */
export function contextOf(
  recording: Recording,
  thread: string,
): { readonly used: number; readonly window: number } | null {
  const settled = recording.lanes.get(thread)?.turns.findLast(({ endSeq }) => endSeq !== null);
  const event = settled?.endSeq == null ? undefined : recording.log.find(settled.endSeq);
  const { last, modelContextWindow } = fields(fields(event?.payload).usage);
  const used = count(fields(last).totalTokens);
  const size = count(modelContextWindow);
  return used === null || size === null ? null : { used, window: size };
}
