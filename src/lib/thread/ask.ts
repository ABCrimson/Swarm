// What a question asks for, whole: the text a person reads before Allow. It
// comes from the loaded recording, or, for a question the server lists and the
// loaded log does not hold, from the log by the event's own seq. Pure but for
// the reader that is passed in.

import { escapeForDisplay } from "#lib/display-escape";
import type { LogSource } from "#lib/recorder/feed";
import { fields, text } from "#lib/recorder/payload";
import {
  CODEX_ASKS,
  type PermissionRequest,
  type Recording,
  reasonOf,
  WHOSE_WORDS,
} from "#lib/recorder/recording";

/** What a tool is given. */
export type Input = Readonly<Record<string, unknown>>;

/** The whole of a question: the server's list may cut either. */
export interface Evidence {
  readonly input: Input;
  /** Why it is asked (`reasonOf`). */
  readonly reason: string | null;
}

/** The tools whose `command` is a shell's. Another tool's field of that name means what that tool says. */
export const SHELLS: ReadonlySet<string> = new Set(["Bash", "PowerShell", "commandExecution"]);
/** Codex's request for a patch, which is the `changes` of its input. */
const PATCH = "fileChange";

/** The command of an input; null where it is missing or blank, which would be drawn as nothing. */
function commandOf(input: unknown): string | null {
  const typed = text(fields(input).command);
  return typed?.trim() ? typed : null;
}

const runsCommand = (tool: string, input: unknown): boolean =>
  SHELLS.has(tool) && commandOf(input) !== null;

/**
 * What a request of Codex's leaves out of what it would do; null where it says it. Codex may leave the command
 * out, which is right only for one that names a host to reach instead, and a request about a patch has no
 * changes where the adapter knew of none: a sub-agent's, or one of an older build. Nobody may allow what is
 * not said.
 */
export function unsaidOf(tool: string, input: unknown): "Run" | "Change" | null {
  const { changes, networkApprovalContext } = fields(input);
  if (tool === PATCH) return Array.isArray(changes) && changes.length > 0 ? null : "Change";
  const isUnsaid =
    tool === "commandExecution" && commandOf(input) === null && networkApprovalContext == null;
  return isUnsaid ? "Run" : null;
}

/** What is asked for, in the shell's words. */
export function askedFor({ tool, input }: PermissionRequest): string {
  if (runsCommand(tool, input)) return "To Run A Command";
  return tool === PATCH ? "To Change Files" : "For Permission";
}

/** Whether those words say what the tool does. */
const isNamed = (tool: string, input: unknown): boolean =>
  tool === PATCH || runsCommand(tool, input);

/**
 * What is asked for, on the one line that a list has for it: the start of a command, or the name of a tool.
 * It says which question it is, and nobody answers by it.
 */
export function askedInShort({ tool, input }: PermissionRequest): string | null {
  if (tool === PATCH) return null;
  const command = SHELLS.has(tool) ? commandOf(input) : null;
  return (command ?? tool).slice(0, 400).trim().replace(/\s+/g, " ");
}

function inputOf(input: unknown): Input {
  return typeof input === "object" && input !== null ? { ...input } : { input };
}

/** The evidence as far as `recording` holds all of it; null when the log must be read. */
export function recordedEvidence(
  request: PermissionRequest,
  recording: Recording | null,
): Evidence | null {
  // A question made from the server's list may be cut: its input at 64 KiB, and why it is asked at 4.
  const known = recording?.requests.get(request.seq);
  if (known === undefined) return null;
  return { input: inputOf(known.input), reason: known.reason };
}

/** The evidence read from the log. Rejects, in words a person can read, when it is not there. */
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
  const { tool, input, message } = asked;
  return { input: inputOf(input), reason: reasonOf(text(tool) ?? "", input, text(message)) };
}

/** Codex's fields that only say which request it is. */
const CODEX_NAMES = new Set(["approvalId", "itemId", "startedAtMs", "threadId", "turnId"]);

/** The fields beside a shell's command, or a patch of Codex's, that a card says in words of its own. */
export type CardSays = ReadonlySet<"cwd" | "description" | "reason">;

/**
 * Whether a field beside a command or a patch may be left out of the lines: the
 * card says it, as text. A directory and a description say where a shell runs
 * and what the agent thinks of it; to another tool they are what it acts on.
 * Such a tool's field may bear one of Codex's names, too, and change what runs,
 * so those, and the reason, count only in a request of Codex's. Its `kind` is left out only for a command: `writeStdin` types into a
 * terminal that already runs.
 */
function saidElsewhere(name: string, value: unknown, tool: string, card: CardSays): boolean {
  const codex = CODEX_ASKS.has(tool);
  const isRemark = name === "cwd" || name === "description" ? SHELLS.has(tool) : codex;
  if (name === "cwd" || name === "description" || name === "reason") {
    return isRemark && card.has(name) && text(value) !== null;
  }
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

/**
 * A piece of a line. A `text` is as recorded: spell the invisible where it is drawn. A `label` is Swarm's word, and is
 * safe to draw. It is drawn as no text can be, so nothing that an agent writes looks like one.
 */
export type ExactPart = { readonly label: string } | { readonly text: string };

export interface ExactLine {
  /**
   * Whose it is: the name of the tool, bare as no field is, where the title of the card does not say what it does;
   * the command; a change of a patch; a field of the input; why it is asked; or the folder that is not stated.
   */
  readonly of: "tool" | "command" | "change" | "field" | "reason" | "folder";
  /** The first line of a change, of a field and of the reason begins with a label, and no other line does. */
  readonly parts: readonly ExactPart[];
}

/** A line as it is copied, and read out where it is no question any more. */
export const plain = ({ parts }: ExactLine): string =>
  parts.map((part) => ("label" in part ? part.label : part.text)).join("");

export interface Exact {
  readonly what: "Command" | "Patch" | "Request";
  readonly lines: readonly ExactLine[];
  /** The lines of each field that says nothing to decide on: they stand folded, and are said to be there. */
  readonly folded: readonly (readonly ExactLine[])[];
}

/** A line break in a file's name would draw the rest of it as a change of its own. */
const oneLine = (value: string): string => value.replaceAll("\n", "\\n");
/** `value` line by line, each `of` the same. The first stands behind `label`. */
const linesOf = (of: ExactLine["of"], value: string, label?: string): ExactLine[] =>
  value
    .replace(/\n$/, "")
    .split("\n")
    .map((text, index) => ({
      of,
      parts: index === 0 && label !== undefined ? [{ label }, { text }] : [{ text }],
    }));

/** The name of a field, on one line. One that is not a plain word is quoted, so that it is never a label of Swarm's own. */
const fieldLabel = (name: string): string =>
  /^[\w$.-]+$/.test(name)
    ? `${name}: `
    : `Field "${escapeForDisplay(name).replaceAll('"', '\\"')}": `;
const shown = (value: unknown): string =>
  typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? String(value));

/** Whether every change names its file; any other list is shown field by field. */
function isPatch(changes: unknown): changes is readonly unknown[] {
  return Array.isArray(changes) && changes.every((change) => text(fields(change).path) !== null);
}

function changeLines(change: unknown): ExactLine[] {
  const { path, diff, kind } = fields(change);
  const { type, move_path } = fields(kind);
  const verb = text(type) ?? "change";
  const moved = text(move_path);
  const label = escapeForDisplay(`${verb.slice(0, 1).toUpperCase()}${verb.slice(1)} `);
  const to = moved === null ? [] : [{ label: ", Moved To " }, { text: oneLine(moved) }];
  return [
    { of: "change", parts: [{ label }, { text: oneLine(shown(path)) }, ...to] },
    ...linesOf("change", shown(diff ?? "")),
  ];
}

const NOTHING: CardSays = new Set();

/**
 * Everything that `tool` would run or write, in one text whose last line is the last thing to read. Without
 * `card` the lines stand alone, beside a name of the tool.
 */
export function exactOf(all: Input, tool: string, card?: CardSays): Exact {
  const { changes } = fields(all);
  const typed = commandOf(all);
  const patch = tool === PATCH && isPatch(changes) ? changes : null;
  const first = typed !== null ? "command" : patch !== null ? "changes" : null;
  const folds = typed !== null && tool === "commandExecution" && card !== undefined;
  const name: readonly ExactLine[] =
    card === undefined || isNamed(tool, all)
      ? []
      : [{ of: "tool", parts: [{ text: oneLine(tool) }] }];
  const rest: ExactLine[] = [];
  const folded: ExactLine[][] = [];
  for (const [field, value] of Object.entries(all)) {
    // Codex writes null for a field that it leaves out. To any other tool null is what it is given.
    if (value === undefined || (value === null && CODEX_ASKS.has(tool)) || field === first)
      continue;
    if (first !== null && saidElsewhere(field, value, tool, card ?? NOTHING)) continue;
    const lines = linesOf("field", shown(value), fieldLabel(field));
    if (folds && isForPrograms(field, value)) folded.push(lines);
    else rest.push(...lines);
  }
  if (typed !== null) {
    return { what: "Command", lines: [...name, ...linesOf("command", typed), ...rest], folded };
  }
  if (patch !== null) {
    return { what: "Patch", lines: [...patch.flatMap(changeLines), ...rest], folded };
  }
  return { what: "Request", lines: [...name, ...rest], folded };
}

/** All of it is Swarm's: a folder can be called "Not Stated". */
const FOLDER_NOT_STATED: ExactLine = { of: "folder", parts: [{ label: "cwd: Not Stated" }] };

/** What the rail shows of a question. */
export interface ExactInRail extends Exact {
  /** Whether a shell of a provider that never names a folder would run it: the rail says so beside the lines. */
  readonly folderUnsaid: boolean;
}

/**
 * The rail has no room for words beside the lines, so the lines say everything but these: that a shell runs in
 * the thread's own folder (`place`), the agent's description of its command, which the card shows, what stands
 * folded, whose number the rail gives, and `folderUnsaid`. Whatever else is asked for makes the text longer
 * than one line, and a text of more than one line is opened before it can be allowed.
 *
 * Why it is asked stands last, wherever the request has it from: Claude Code says it beside the input, and there it is
 * "Why It Asks", also where the agent wrote the same words, or an agent that copied a warning would take it off the
 * rail. A field called `reason` in the input of a tool of Claude Code's is its agent's, and a field like any. The
 * reason that Codex gives may be the agent's words too, and its label says so (`reasonOf`).
 *
 * The folder that Codex leaves out, which names one by rule, is a line too. One for each command of Claude Code's,
 * which never names one, would teach people to press through.
 */
export function exactInRail(
  { input, reason }: Evidence,
  tool: string,
  place: string | null,
): ExactInRail {
  const { cwd } = fields(input);
  const isOwn = place !== null && cwd === place;
  const says: CardSays = new Set(["description", ...(isOwn ? (["cwd"] as const) : [])]);
  const asksByRule = CODEX_ASKS.has(tool);
  const { reason: sent, ...others } = input;
  const given = asksByRule ? text(sent) : null;
  const why = reason ?? given;
  // Codex has its reason in the input. It is said once.
  const isGiven = given !== null && given === why;
  const { what, lines, folded } = exactOf(isGiven ? others : input, tool, says);
  const isUnsaid = SHELLS.has(tool) && text(cwd) === null;
  // The command is among the lines.
  const isSaid = why === null || (!isGiven && why === commandOf(input));
  const label = asksByRule ? `Reason Given (${WHOSE_WORDS}): ` : "Why It Asks: ";
  return {
    what,
    lines: [
      ...lines,
      ...(isUnsaid && asksByRule ? [FOLDER_NOT_STATED] : []),
      ...(isSaid ? [] : linesOf("reason", why, label)),
    ],
    folded,
    folderUnsaid: isUnsaid && !asksByRule,
  };
}
