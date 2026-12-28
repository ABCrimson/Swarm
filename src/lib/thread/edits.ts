// What one call of an agent did to files, as far as the log holds it. Pure.

import { diffTexts, type PatchHunk, type PatchLine, parsePatch } from "#lib/patch";
import { fields, gitPath, text } from "#lib/recorder/payload";
import type { ToolCall } from "#lib/recorder/recording";

/** One file of one call. */
export interface FileEdit {
  /** As the call named it. */
  readonly path: string;
  /** Null when the record does not say: a file that was replaced whole, a change made in every place. */
  readonly added: number | null;
  readonly removed: number | null;
  /** The lines, when the record holds them; null for "Counted, Not Kept". */
  readonly lines: readonly PatchLine[] | null;
}

const linesIn = (value: string): number =>
  value === "" ? 0 : value.split("\n").length - (value.endsWith("\n") ? 1 : 0);

const tally = (path: string, lines: readonly PatchLine[]): FileEdit => ({
  path,
  added: lines.filter(({ kind }) => kind === "add").length,
  removed: lines.filter(({ kind }) => kind === "del").length,
  lines,
});

/** An edit that names its old and its new words. In every place at once, nobody recorded how many there were. */
function replaced(path: string, edit: unknown): FileEdit {
  const { old_string, new_string, replace_all } = fields(edit);
  if (typeof old_string !== "string" || typeof new_string !== "string") {
    return { path, added: null, removed: null, lines: null };
  }
  const one = tally(path, diffTexts(old_string, new_string));
  return replace_all === true ? { ...one, added: null, removed: null } : one;
}

/** All of one side of `parts` together. One that nobody counted leaves the sum unknown, and not smaller. */
const sum = (parts: readonly FileEdit[], side: "added" | "removed"): number | null =>
  parts.reduce<number | null>((all, part) => {
    const more = part[side];
    return all === null || more === null ? null : all + more;
  }, 0);

function joined(path: string, parts: readonly FileEdit[]): FileEdit {
  const lines = parts.flatMap((part) => part.lines ?? []);
  return {
    path,
    added: sum(parts, "added"),
    removed: sum(parts, "removed"),
    lines: lines.length > 0 ? lines : null,
  };
}

/**
 * Codex: a patch for a change, and for a file that is new or gone its text. The
 * kind is asked first: a new file may hold a patch.
 */
function codexChange(change: unknown): FileEdit | null {
  const { path, kind, diff } = fields(change);
  const name = text(path);
  if (name === null) return null;
  const unknown = { path: name, added: null, removed: null, lines: null };
  if (typeof diff !== "string") return unknown;
  const how = text(fields(kind).type);
  if (how === "add") return { path: name, added: linesIn(diff), removed: 0, lines: null };
  if (how === "delete") {
    return diff === "" ? unknown : { path: name, added: 0, removed: linesIn(diff), lines: null };
  }
  const lines = parsePatch(diff).flatMap((hunk) => hunk.lines);
  return lines.length > 0 ? tally(name, lines) : unknown;
}

/** The files `name` wrote with `input`; none for a tool that is not known to write. */
export function editsOf(name: string, input: unknown): readonly FileEdit[] {
  const { file_path, notebook_path, content, edits, changes } = fields(input);
  const path = text(file_path) ?? text(notebook_path);
  if (name === "fileChange") {
    return Array.isArray(changes) ? changes.map(codexChange).filter((one) => one !== null) : [];
  }
  if (path === null) return [];
  if (name === "Edit") return [replaced(path, input)];
  if (name === "MultiEdit") {
    const parts = Array.isArray(edits) ? edits.map((edit) => replaced(path, edit)) : [];
    return [
      parts.length > 0 ? joined(path, parts) : { path, added: null, removed: null, lines: null },
    ];
  }
  if (name === "Write") {
    // What stood there before is in no event, so nothing says what went.
    const added = typeof content === "string" ? linesIn(content) : null;
    return [{ path, added, removed: null, lines: null }];
  }
  return name === "NotebookEdit" ? [{ path, added: null, removed: null, lines: null }] : [];
}

/** Of each call that was looked at: its lines are compared once, and the turns are made anew for every event. */
const known = new WeakMap<object, { readonly name: string; readonly edits: readonly FileEdit[] }>();

function knownEdits(name: string, input: unknown): readonly FileEdit[] {
  if (typeof input !== "object" || input === null) return [];
  const was = known.get(input);
  if (was?.name === name) return was.edits;
  const edits = editsOf(name, input);
  known.set(input, { name, edits });
  return edits;
}

/** A call of a turn, as its step holds it. */
export interface EditCall {
  /** False or null: it did not run, or nobody knows that it did. */
  readonly ran: boolean | null;
  readonly call: Pick<ToolCall, "name" | "input" | "seq" | "end" | "failed">;
}

/** What one call did to one file. `path` is from the thread's worktree, and one outside of it whole. */
export interface CallEdit extends FileEdit {
  readonly seq: number;
  /** When its result came. */
  readonly at: number;
}

/** One file that a turn changed. */
export interface TurnFile extends Pick<FileEdit, "path" | "added" | "removed"> {
  /** What each call did to it, in their order. Never empty. */
  readonly calls: readonly CallEdit[];
}

interface Edits {
  readonly edits: readonly TurnFile[];
  readonly last: CallEdit | null;
}

/** What was found up to a call that wrote, by its input. */
const found = new WeakMap<
  object,
  { readonly seqs: string; readonly root: string | null; readonly all: Edits }
>();

/**
 * The files that `steps` changed, in the order in which they were first
 * written, and the last edit of all, where the log holds its lines. A call that
 * failed, or that has no result, is no edit. It is the same object as long as no
 * more is written: a turn that works is made anew for every event, and what
 * stands beside it is not drawn again for one that changed no file.
 */
export function editsIn(steps: Iterable<EditCall>, root: string | null): Edits {
  const wrote: {
    readonly edits: readonly FileEdit[];
    readonly seq: number;
    readonly at: number;
  }[] = [];
  let input: unknown;
  for (const { ran, call } of steps) {
    if (ran !== true || call.end === null || call.failed) continue;
    const edits = knownEdits(call.name, call.input);
    if (edits.length === 0) continue;
    wrote.push({ edits, seq: call.seq, at: call.end });
    ({ input } = call);
  }
  if (typeof input !== "object" || input === null) return NOTHING;
  const seqs = wrote.map(({ seq }) => seq).join();
  const was = found.get(input);
  if (was?.seqs === seqs && was.root === root) return was.all;
  const all = byFile(wrote, root);
  found.set(input, { seqs, root, all });
  return all;
}

const NOTHING: Edits = { edits: [], last: null };

function byFile(
  wrote: readonly {
    readonly edits: readonly FileEdit[];
    readonly seq: number;
    readonly at: number;
  }[],
  root: string | null,
): Edits {
  const files = new Map<string, CallEdit[]>();
  let last: CallEdit | null = null;
  for (const { edits, seq, at } of wrote) {
    for (const edit of edits) {
      const path = gitPath(edit.path, root);
      last = { ...edit, path, seq, at };
      const calls = files.get(path);
      if (calls === undefined) files.set(path, [last]);
      else calls.push(last);
    }
  }
  const edits = [...files].map(([path, calls]) => ({
    path,
    added: sum(calls, "added"),
    removed: sum(calls, "removed"),
    calls,
  }));
  return { edits, last: last?.lines == null ? null : last };
}

/** `lines` as the hunks they came in, as far as their numbers tell: where one is missing, lines lie between that no call named. */
export function hunksIn(lines: readonly PatchLine[]): readonly PatchHunk[] {
  const hunks: { lines: PatchLine[]; readonly place: string }[] = [];
  const next: { old: number | null; new: number | null } = { old: null, new: null };
  for (const line of lines) {
    const jumps = (["old", "new"] as const).some(
      (side) => next[side] !== null && line[side] !== null && line[side] !== next[side],
    );
    const hunk = hunks.at(-1);
    if (hunk === undefined || jumps) hunks.push({ lines: [line], place: "" });
    else hunk.lines.push(line);
    for (const side of ["old", "new"] as const) {
      const number = line[side];
      if (number !== null) next[side] = number + 1;
    }
  }
  return hunks;
}
