// Readers for the event payloads the recording folds. The log holds rows
// written by older builds and may hold types this build does not know, so a
// field is read as what it is found to be, never assumed: a missing or
// mistyped one is null, and the event becomes a plain mark.

import { mayBeResultOf } from "#lib/agent-events";
import type { DomainEvent } from "#lib/event-bus";

/** Every payload field the fold looks at, across all event types. */
interface Payload {
  readonly workerId?: unknown;
  readonly fromWorker?: unknown;
  readonly toWorker?: unknown;
  readonly name?: unknown;
  readonly provider?: unknown;
  readonly model?: unknown;
  readonly cwd?: unknown;
  readonly sessionKey?: unknown;
  readonly from?: unknown;
  readonly to?: unknown;
  readonly scope?: unknown;
  readonly capabilities?: unknown;
  readonly nativeCost?: unknown;
  readonly trustTier?: unknown;
  readonly worktreePath?: unknown;
  readonly branch?: unknown;
  readonly repoRoot?: unknown;
  readonly baseCommit?: unknown;
  readonly disposition?: unknown;
  readonly turnId?: unknown;
  readonly kind?: unknown;
  readonly content?: unknown;
  readonly text?: unknown;
  readonly toolUseId?: unknown;
  readonly input?: unknown;
  readonly isError?: unknown;
  readonly requestId?: unknown;
  readonly clientRequestId?: unknown;
  readonly prompt?: unknown;
  readonly promptBytes?: unknown;
  readonly truncated?: unknown;
  readonly tool?: unknown;
  readonly itemId?: unknown;
  readonly threadId?: unknown;
  readonly agentThreadId?: unknown;
  readonly agentsStates?: unknown;
  readonly suggestedDecision?: unknown;
  readonly expiresAtMs?: unknown;
  readonly by?: unknown;
  readonly decision?: unknown;
  readonly note?: unknown;
  readonly message?: unknown;
  readonly reason?: unknown;
  readonly status?: unknown;
  readonly error?: unknown;
  readonly remedy?: unknown;
  readonly costUsd?: unknown;
  readonly usage?: unknown;
  readonly durationMs?: unknown;
  readonly cancelled?: unknown;
  readonly partial?: unknown;
  readonly total?: unknown;
  readonly totalTokens?: unknown;
  readonly last?: unknown;
  readonly modelContextWindow?: unknown;
  readonly thinking?: unknown;
  readonly input_tokens?: unknown;
  readonly cache_creation_input_tokens?: unknown;
  readonly cache_read_input_tokens?: unknown;
  readonly output_tokens?: unknown;
  readonly exitCode?: unknown;
  readonly state?: unknown;
  readonly preview?: unknown;
  readonly path?: unknown;
  readonly topic?: unknown;
  readonly payload?: unknown;
  readonly shipId?: unknown;
  readonly step?: unknown;
  readonly detail?: unknown;
  readonly sha?: unknown;
  readonly seqFrom?: unknown;
  readonly seqTo?: unknown;
  readonly prUrl?: unknown;
  readonly pushedRef?: unknown;
  readonly file_path?: unknown;
  readonly notebook_path?: unknown;
  readonly command?: unknown;
  readonly pattern?: unknown;
  readonly query?: unknown;
  readonly url?: unknown;
  readonly description?: unknown;
  readonly changes?: unknown;
  readonly diff?: unknown;
  readonly type?: unknown;
  readonly move_path?: unknown;
  readonly networkApprovalContext?: unknown;
  readonly approvalId?: unknown;
}

const NOTHING: Payload = {};

function isPayload(value: unknown): value is Payload {
  return typeof value === "object" && value !== null;
}

/** The fields of `value`; an empty record when it is not an object. */
export function fields(value: unknown): Payload {
  return isPayload(value) ? value : NOTHING;
}

/** A non-empty string, or null. */
export function text(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** A finite number, or null. */
export function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** The words in a content value: Claude Code's bare string or block list, or a `{ text }` object. */
export function wordsOf(content: unknown): string | null {
  if (Array.isArray(content)) {
    const parts = content.map((part) => text(fields(part).text)).filter((part) => part !== null);
    return parts.length > 0 ? parts.join("\n") : null;
  }
  return text(content) ?? text(fields(content).text);
}

/**
 * The provider's id of the call that a question is about: its own field, or what Codex puts in the
 * input. Null where the row names none, as those of older builds do not for Claude Code.
 */
export const askedCall = (ask: {
  readonly toolUseId?: unknown;
  readonly input?: unknown;
}): string | null => text(ask.toolUseId) ?? text(fields(ask.input).itemId);

/** A call that a question may name, wherever it is read from. */
interface Nameable {
  readonly id: string;
  readonly seq: number;
  /** The seq of its result; null while it has none. */
  readonly endSeq: number | null;
  readonly input: unknown;
}

/**
 * The index of the one of `calls`, those of one turn in their order, that the result `content` of the call
 * `id` belongs to; -1 where it is of a call that is not here. Several can share an id: it is the newest one's
 * that has no result yet and names no other command and no other files.
 */
export const openCall = (calls: readonly Nameable[], id: string, content: unknown): number =>
  calls.findLastIndex(
    (call) => call.id === id && call.endSeq === null && mayBeResultOf(call.input, content),
  );

/** A question that names a call by its id. */
interface Naming {
  readonly seq: number;
  readonly input: unknown;
}

/** Whether Codex asks again about something that it had begun: a retry outside the sandbox names a question of its own, and that of a patch, which cannot, gives its reason. */
function isAgain(input: unknown): boolean {
  const { approvalId, command, reason } = fields(input);
  return text(approvalId) !== null || (text(command) === null && text(reason) !== null);
}

/** Those of `calls` that have the id and had begun when the question came, and those of them that still waited. */
function calledBefore<T extends Nameable>(calls: readonly T[], id: string, asked: number) {
  const before = calls.filter((call) => call.id === id && call.seq < asked);
  const open = before.filter(({ endSeq }) => endSeq === null || endSeq > asked);
  return { before, open };
}

/**
 * The one of `calls` that the question `ask` is about, which names it by `id`; undefined where that is
 * not here. `calls` are those of the turn that asks, in their order. A model service can give one id to
 * several of them. A provider asks about one that waits, so it is one that had no result when it was
 * asked, if there is any, names no other command than the question, and is not among those that an earlier
 * question was about (`taken`, by seq), unless this one asks again; of several the newest. One that began later
 * is never it. Where several are left this is a guess: what stands beside Allow comes from {@link patchCall}.
 */
export function namedCall<T extends Nameable>(
  calls: readonly T[],
  id: string,
  { seq, input }: Naming,
  taken: ReadonlySet<number>,
): T | undefined {
  const { before, open } = calledBefore(calls, id, seq);
  const among = open.length > 0 ? open : before;
  const alike = among.filter((call) => mayBeResultOf(call.input, input));
  const fits = alike.length > 0 ? alike : among;
  const again = isAgain(input);
  return fits.findLast((call) => taken.has(call.seq) === again) ?? fits.at(-1);
}

/**
 * The one of `calls` whose patch the last of `asks` is about, which are the questions of a turn that name `id`,
 * in their order. Such a question says nothing of the patch, so this is no guess: `several` where more than one
 * waited when it was asked, but for those that an earlier question was alone with, and undefined where none did.
 */
export function patchCall<T extends Nameable>(
  calls: readonly T[],
  id: string,
  asks: readonly Naming[],
): T | "several" | undefined {
  const known = new Set<T>();
  let about: T | "several" | undefined;
  for (const { seq, input } of asks) {
    const { open } = calledBefore(calls, id, seq);
    const fresh = isAgain(input) ? [] : open.filter((call) => !known.has(call));
    const left = fresh.length > 0 ? fresh : open;
    about = left.length > 1 ? "several" : left[0];
    if (about !== undefined && about !== "several") known.add(about);
  }
  return about;
}

/** What is said of a patch where {@link patchCall} finds `several`. */
export const SEVERAL_PATCHES = "Several File Changes Share One Id, So Nobody Can Say Which This Is";

/** Where a question stands in the log, and the call that it names. */
interface AskedAt {
  readonly seq: number;
  readonly worker: string;
  readonly turn: unknown;
  readonly call: string | null;
  readonly input: unknown;
}

/** The event of the call whose patch the question `ask` is about, among the `events` of the log, by {@link patchCall}. */
export function patchIn(
  events: readonly DomainEvent[],
  ask: AskedAt,
): DomainEvent | "several" | undefined {
  const calls: (Nameable & { readonly event: DomainEvent })[] = [];
  const asks: Naming[] = [];
  const { call: id } = ask;
  if (id === null) return undefined;
  for (const event of events) {
    const { type, seq } = event;
    const p = fields(event.payload);
    if (seq >= ask.seq || p.workerId !== ask.worker || p.turnId !== ask.turn) continue;
    if (type === "agent_permission_request" && askedCall(p) === id) {
      asks.push({ seq, input: p.input });
    }
    if (p.toolUseId !== id) continue;
    if (type === "agent_tool_call") calls.push({ event, id, seq, endSeq: null, input: p.input });
    if (type !== "agent_tool_result") continue;
    const index = openCall(calls, id, p.content);
    const call = calls[index];
    if (call !== undefined) calls[index] = { ...call, endSeq: seq };
  }
  const about = patchCall(calls, id, [...asks, ask]);
  return about === "several" ? about : about?.event;
}

const WINDOWS_PATH = /^(?:[a-z]:|\\\\)/i;

/** `path` from `root`, written in one way: Windows takes either slash, and either case of a drive. One from the home folder stays so. */
function wholePath(path: string, root: string | null, windows: boolean): string {
  const plain = (one: string): string => (windows ? one.replaceAll("\\", "/") : one);
  const typed = plain(path);
  const whole =
    /^(?:(?:[a-z]:)?|~)\//i.test(typed) || root === null ? typed : `${plain(root)}/${typed}`;
  const parts: string[] = [];
  for (const part of whole.split("/")) {
    if (part === "..") parts.pop();
    // What stands before the first slash of a whole path is empty, and tells it from a short one.
    else if ((part !== "" || parts.length === 0) && part !== ".") parts.push(part);
  }
  const clean = parts.join("/");
  return windows ? clean.replace(/^[a-z]:/i, (drive) => drive.toLowerCase()) : clean;
}

/** Whether `short` is written from the home folder, and `whole` may be the same file. */
const isAtHome = (short: string, whole: string): boolean =>
  short.startsWith("~/") && /^(?:[a-z]:)?\//.test(whole) && whole.endsWith(short.slice(1));

/** Whether both name one file, from the folder `root`; where that is not known, a short one is the end of the whole one. So is one from the home folder, which no log names. */
function samePath(a: string, b: string, root: string | null): boolean {
  const windows = [a, b, root ?? ""].some((path) => WINDOWS_PATH.test(path));
  const one = wholePath(a, root, windows);
  const other = wholePath(b, root, windows);
  if (one === other || isAtHome(one, other) || isAtHome(other, one)) return true;
  return one.endsWith(`/${other}`) || other.endsWith(`/${one}`);
}

/** Whether two JSON values are equal. The log writes object keys sorted, so equal values print the same. */
const sameValue = (a: unknown, b: unknown): boolean =>
  a === b || JSON.stringify(a) === JSON.stringify(b);

/**
 * Whether a question and a call of the same tool have the same input. Claude Code asks with the
 * whole path of a file, where its call holds the path as it was typed in the worker's folder `root`.
 */
export function sameInput(a: unknown, b: unknown, root: string | null): boolean {
  if (sameValue(a, b)) return true;
  const { file_path: file, notebook_path: notebook, ...rest } = fields(a);
  const { file_path: otherFile, notebook_path: otherNotebook, ...others } = fields(b);
  const path = text(file) ?? text(notebook);
  const other = text(otherFile) ?? text(otherNotebook);
  return path !== null && other !== null && sameValue(rest, others) && samePath(path, other, root);
}

const LOGIN_SHELL = /^(?:\/usr)?\/bin\/(?:ba|z)?sh -l?c (?=\S)/;
/** Where Windows and the installers of PowerShell put a shell. */
const SHELL_PLACES = [
  String.raw`Windows\\(?:System32|SysWOW64)(?:\\WindowsPowerShell\\v1\.0)?`,
  String.raw`Program Files(?: \(x86\))?\\PowerShell\\(?!\.)[^\\]+`,
  String.raw`Program Files\\WindowsApps\\(?!\.)[^\\]+`,
  String.raw`Users\\(?!\.)[^\\]+\\AppData\\Local\\Microsoft\\WindowsApps`,
].join("|");
/**
 * A shell of Windows, by its bare name or in one of those places. A program that bears its name
 * anywhere else may do anything, so the line that starts it stays whole.
 */
const WINDOWS_SHELL = new RegExp(
  String.raw`^(?:[a-z]:\\(?:${SHELL_PLACES})\\)?(?:(cmd)|pwsh|powershell)\.exe$`,
  "i",
);
/** How each takes a command (Codex's `derive_exec_args`). */
const TAKES_COMMAND = { cmd: / \/c (?=\S)/y, powershell: / (?:-NoProfile )?-Command (?=\S)/y };
/** The pieces that Rust's shlex writes one word in, and the `\'` that a shell's own quoting has. */
const PIECE = /'([^']*)'|"([^"$`\\]*(?:\\["$`\\][^"$`\\]*)*)"|\\(')|([\w+./:@\]-]+)/gy;

/** The word of `line` that begins at `start`, without its quotes, and where it ends. */
function wordAt(line: string, start: number): { readonly word: string; readonly end: number } {
  let word = "";
  let end = start;
  for (const [piece, single, double, quote, plain] of line.slice(start).matchAll(PIECE)) {
    word += single ?? double?.replaceAll(/\\(.)/g, "$1") ?? quote ?? plain ?? "";
    end += piece.length;
  }
  return { word, end };
}

/**
 * The command that Codex put in a shell, and whether a POSIX shell reads it; null for any other line.
 * Codex records the whole line, joined by the POSIX rule on Windows too, with the command as its last
 * word. A quote that ends early hands the rest to the outer shell, so a line that is not wholly that
 * one word says no command.
 */
export function unwrapped(
  tool: string,
  line: string,
): { readonly command: string; readonly posix: boolean } | null {
  if (tool !== "commandExecution") return null;
  let start = LOGIN_SHELL.exec(line)?.[0].length ?? 0;
  const posix = start > 0;
  if (!posix) {
    const { word, end } = wordAt(line, 0);
    const shell = WINDOWS_SHELL.exec(word);
    if (shell === null) return null;
    const takes = TAKES_COMMAND[shell[1] === undefined ? "powershell" : "cmd"];
    takes.lastIndex = end;
    if (!takes.test(line)) return null;
    start = takes.lastIndex;
  }
  const { word, end } = wordAt(line, start);
  return end === line.length ? { command: word, posix } : null;
}

/** What `tool` ran, as a person would recognise it: another tool's line is the one that was typed. */
export const bareCommand = (tool: string, line: string): string =>
  unwrapped(tool, line)?.command ?? line;

const WORKTREE = /^.*?[\\/]\.swarm[\\/]worktrees[\\/][^\\/]+[\\/][^\\/]+[\\/]/;

/**
 * `path` relative to `root`, its worker's worktree. A root the loaded log does
 * not name is recognised by the place Swarm puts worktrees; any other path
 * stays whole.
 */
export function relativePath(path: string, root: string | null = null): string {
  if (root !== null && path.startsWith(root) && /^[\\/]./.test(path.slice(root.length))) {
    return path.slice(root.length + 1);
  }
  return path.replace(WORKTREE, "");
}

const WRITERS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit", "fileChange"]);
/** The tool names that start a subagent. */
export const SUBAGENT_TOOLS: ReadonlySet<string> = new Set(["Agent", "Task"]);

/** The paths a tool call writes when it succeeds; none for a tool that is not known to write files. */
export function writtenBy(name: string, input: unknown): string[] {
  if (!WRITERS.has(name)) return [];
  const { changes, file_path, notebook_path } = fields(input);
  if (Array.isArray(changes)) {
    return changes.map((change) => text(fields(change).path)).filter((path) => path !== null);
  }
  const path = text(file_path) ?? text(notebook_path);
  return path === null ? [] : [path];
}

/** What a tool call does: a Title Case verb for the page, and its object exactly as recorded. */
export interface Action {
  readonly verb: string;
  readonly object: string;
}

/** Words for a tool call. A tool this build does not know is named, not guessed at. */
export function describeCall(name: string, input: unknown, root: string | null = null): Action {
  const { command, file_path, notebook_path, pattern, query, url, description } = fields(input);
  const path = text(file_path) ?? text(notebook_path);
  const written = writtenBy(name, input);
  if (written.length > 0) {
    return { verb: "Editing", object: written.map((file) => relativePath(file, root)).join(", ") };
  }
  if (SUBAGENT_TOOLS.has(name)) return { verb: "Subagent", object: text(description) ?? "" };
  const typed = text(command);
  if (typed !== null) return { verb: "Running", object: bareCommand(name, typed) };
  if (path !== null) return { verb: "Reading", object: relativePath(path, root) };
  const sought = text(pattern) ?? text(query);
  if (sought !== null) return { verb: "Searching For", object: sought };
  const address = text(url);
  if (address !== null) return { verb: "Fetching", object: address };
  return { verb: "Using", object: name };
}
