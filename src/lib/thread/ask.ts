// What a question asks for, whole: the text a person reads before Allow. It
// comes from the loaded recording, or, for a question the server lists and the
// loaded log does not hold, from the log by the event's own seq. Pure but for
// the reader that is passed in.

import type { DomainEvent } from "#lib/event-bus";
import { type LogSource, PAGE_EVENTS } from "#lib/recorder/feed";
import { fields, text } from "#lib/recorder/payload";
import { CODEX_ASKS, type PermissionRequest, type Recording } from "#lib/recorder/recording";

/** The whole input; Codex's patch joins it as `changes`. */
export type Evidence = Readonly<Record<string, unknown>>;

/** The tools whose `command` is a shell's. Another tool's field of that name means what that tool says. */
export const SHELLS: ReadonlySet<string> = new Set(["Bash", "PowerShell", "commandExecution"]);
/** Codex's request for a patch. It names only an item: what it would write is in that item's own call. */
const PATCH = "fileChange";

/** What is asked for, in the shell's words, and whether they leave open which tool it is. */
export function askedFor({ tool, input }: PermissionRequest): {
  readonly to: string;
  readonly named: boolean;
} {
  if (SHELLS.has(tool) && text(fields(input).command) !== null) {
    return { to: "To Run A Command", named: true };
  }
  if (tool === PATCH) return { to: "To Change Files", named: true };
  return { to: "For Permission", named: false };
}

function evidence(input: unknown): Evidence {
  return typeof input === "object" && input !== null ? { ...input } : { input };
}

/** The request with the changes of its call; null when the call says none, so that nobody allows a patch unseen. */
function patchEvidence(input: unknown, call: unknown): Evidence | null {
  const { changes } = fields(call);
  if (!Array.isArray(changes) || changes.length === 0) return null;
  return { ...evidence(input), changes };
}

/** The evidence as far as `recording` holds all of it; null when the log must be read. */
export function recordedEvidence(
  request: PermissionRequest,
  recording: Recording | null,
): Evidence | null {
  // A question made from the server's list may be cut at 64 KiB.
  const known = recording?.requests.get(request.seq);
  if (recording === null || known === undefined) return null;
  const { tool, input, worker } = known;
  if (tool !== PATCH) return evidence(input);
  const item = text(fields(input).itemId);
  const turns = recording.lanes.get(worker)?.turns ?? [];
  const call = turns.flatMap(({ calls }) => calls).findLast(({ id }) => id === item);
  return patchEvidence(input, call?.input);
}

function isCall({ type, payload }: DomainEvent, worker: string, item: string | null): boolean {
  const { workerId, toolUseId } = fields(payload);
  return type === "agent_tool_call" && workerId === worker && toolUseId === item;
}

/** The evidence read from the log. Rejects, in words a person can read, when any part is not there. */
export async function readEvidence(
  request: PermissionRequest,
  read: LogSource["read"],
): Promise<Evidence> {
  const { seq, worker, requestId } = request;
  const [event] = (await read(seq - 1, 1)).events;
  const asked = fields(event?.payload);
  if (
    event?.seq !== seq ||
    event.type !== "agent_permission_request" ||
    asked.workerId !== worker ||
    asked.requestId !== requestId
  ) {
    throw new Error("The Log Does Not Hold This Request");
  }
  if (asked.tool !== PATCH) return evidence(asked.input);
  const item = text(fields(asked.input).itemId);
  const { events } = await read(Math.max(0, seq - 1 - PAGE_EVENTS), PAGE_EVENTS);
  const call = events.findLast((one) => isCall(one, worker, item));
  const whole = patchEvidence(asked.input, fields(call?.payload).input);
  if (whole === null) throw new Error("The Log Does Not Hold The Patch");
  return whole;
}

/** Codex's fields that only say which request it is, and its reason, which the card says in words of its own. */
const CODEX_NAMES = new Set([
  "approvalId",
  "itemId",
  "reason",
  "startedAtMs",
  "threadId",
  "turnId",
]);

/**
 * Whether a field beside a command or a patch may be left out of the lines. The
 * card says a directory and a description. Another tool's field may bear one of
 * Codex's names and change what runs, so those count only in a request of
 * Codex's. Its `kind` is left out only for a command: `writeStdin` types into a
 * terminal that already runs. `alone`, the lines stand without a card, and say
 * the directory, the description and the reason too.
 */
function saidElsewhere(name: string, value: unknown, codex: boolean, alone: boolean): boolean {
  if (alone && name === "reason") return false;
  if (name === "cwd" || name === "description") return !alone && text(value) !== null;
  return codex && (CODEX_NAMES.has(name) || (name === "kind" && value === "command"));
}

/**
 * What Codex sends beside a command for the program that asks, and no answer here turns on: the answers
 * it takes, its own reading of the command, and the rule that an answer for good would add. This one is
 * allowed once. A name that is not here stays in full view.
 */
const FOR_PROGRAMS = new Set([
  "availableDecisions",
  "commandActions",
  "proposedExecpolicyAmendment",
]);

/** The place where a command runs is one of them only while it is this machine. */
const isForPrograms = (name: string, value: unknown): boolean =>
  FOR_PROGRAMS.has(name) || (name === "environmentId" && value === "local");

export interface Exact {
  readonly what: "Command" | "Patch" | "Request";
  /** As recorded: spell the invisible where it is drawn. */
  readonly lines: readonly string[];
  /** The lines of each field that says nothing to decide on: they stand folded, and are said to be there. */
  readonly folded: readonly (readonly string[])[];
}

/** A line break in a file's name would draw the rest of it as a change of its own. */
const oneLine = (value: string): string => value.replaceAll("\n", "\\n");
const linesOf = (value: string): string[] => value.replace(/\n$/, "").split("\n");
const shown = (value: unknown): string =>
  typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? String(value));

/** Whether every change names its file; any other list is shown field by field. */
function isPatch(changes: unknown): changes is readonly unknown[] {
  return Array.isArray(changes) && changes.every((change) => text(fields(change).path) !== null);
}

function changeLines(change: unknown): string[] {
  const { path, diff, kind } = fields(change);
  const { type, move_path } = fields(kind);
  const verb = text(type) ?? "change";
  const moved = text(move_path) === null ? "" : `, Moved To ${shown(move_path)}`;
  const name = `${verb.slice(0, 1).toUpperCase()}${verb.slice(1)} ${shown(path)}${moved}`;
  return [oneLine(name), ...linesOf(shown(diff ?? ""))];
}

/** Everything that `tool` would run or write, in one text whose last line is the last thing to read. */
export function exactOf(all: Evidence, tool: string, alone = false): Exact {
  const { command, changes } = fields(all);
  const codex = CODEX_ASKS.has(tool);
  const typed = text(command);
  const patch = tool === PATCH && isPatch(changes) ? changes : null;
  const first = typed !== null ? "command" : patch !== null ? "changes" : null;
  const folds = typed !== null && tool === "commandExecution" && !alone;
  const rest: string[] = [];
  const folded: string[][] = [];
  for (const [name, value] of Object.entries(all)) {
    if (value == null) continue;
    if (first !== null && (name === first || saidElsewhere(name, value, codex, alone))) continue;
    const lines = linesOf(`${name}: ${shown(value)}`);
    if (folds && isForPrograms(name, value)) folded.push(lines);
    else rest.push(...lines);
  }
  if (typed !== null) return { what: "Command", lines: [...linesOf(typed), ...rest], folded };
  if (patch !== null) {
    return { what: "Patch", lines: [...patch.flatMap(changeLines), ...rest], folded };
  }
  return { what: "Request", lines: rest, folded };
}
