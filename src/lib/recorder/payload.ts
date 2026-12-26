// Readers for the event payloads the recording folds. The log holds rows
// written by older builds and may hold types this build does not know, so a
// field is read as what it is found to be, never assumed: a missing or
// mistyped one is null, and the event becomes a plain mark.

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
  readonly worktreePath?: unknown;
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

const LOGIN_SHELL = /^(?:\/usr)?\/bin\/(?:ba|z)?sh -l?c '([\s\S]*)'$/;

/** The command a person would recognise: Codex wraps each one in a login shell. */
function bareCommand(command: string): string {
  return LOGIN_SHELL.exec(command)?.[1] ?? command;
}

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
  if (typed !== null) return { verb: "Running", object: bareCommand(typed) };
  if (path !== null) return { verb: "Reading", object: relativePath(path, root) };
  const sought = text(pattern) ?? text(query);
  if (sought !== null) return { verb: "Searching For", object: sought };
  const address = text(url);
  if (address !== null) return { verb: "Fetching", object: address };
  return { verb: "Using", object: name };
}
