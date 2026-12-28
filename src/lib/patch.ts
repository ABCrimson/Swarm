// A unified diff as lines, and the words that changed in them. An agent chose
// every letter of it, so nothing here is a pattern over the whole text: one
// walk over the lines, and git's own counts say which of them are content.

/** How a line of the file ends. `none`: it is the last one, and no line end follows. */
type LineEnd = "lf" | "crlf" | "none";

export interface PatchLine {
  readonly kind: "same" | "add" | "del";
  /** Its number before and after; null on the side that does not have it, or where nobody recorded one. */
  readonly old: number | null;
  readonly new: number | null;
  /** The line as it is, without its end. */
  readonly text: string;
  readonly end: LineEnd;
  /** Changed words, [from, to) in `text`. Empty when the whole line changed, too. */
  readonly words: readonly (readonly [number, number])[];
}

export interface PatchHunk {
  readonly lines: readonly PatchLine[];
  /** What git names the place by, a function mostly; empty without one. */
  readonly place: string;
}

/** What git says of the file beside its lines. Null is "git did not say". */
export interface PatchFacts {
  readonly binary: boolean;
  /** Its mode before and after, as git writes it: "100755", or "120000" for a link. */
  readonly mode: { readonly from: string | null; readonly to: string | null };
}

const HUNK = /^@@ -(\d{1,9})(?:,(\d{1,9}))? \+(\d{1,9})(?:,(\d{1,9}))? @@/;

/** Longer lines are not compared word by word, and neither are more pairs than a person reads. */
const WORD_LINE = 2000;
/** Steps one comparison may take, and all of one patch together. */
const LINE_CELLS = 40_000;
const PATCH_CELLS = 2_000_000;
/** Steps that two texts may take, line by line. */
const TEXT_CELLS = 1_000_000;

/** How many places two lists have in common from their beginnings on, and before their ends. */
function equalEnds(a: readonly string[], b: readonly string[]): { head: number; tail: number } {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  ) {
    tail += 1;
  }
  return { head, tail };
}

/**
 * Where two lists agree, in order: pairs of places. Equal ends are taken first,
 * so an edit in a long list is cheap. Null when the rest needs more than
 * `cells` steps. A step compares two numbers, never two texts: long lines that
 * differ in their last letter alone would be read to it in each step.
 */
function agreeing(
  a: readonly string[],
  b: readonly string[],
  cells: number,
): readonly (readonly [number, number])[] | null {
  const { head, tail } = equalEnds(a, b);
  const rows = a.length - head - tail;
  const width = b.length - head - tail + 1;
  if (rows * width > cells) return null;
  const numbers = new Map<string, number>();
  const numbered = (texts: readonly string[]): Uint32Array =>
    Uint32Array.from(texts.slice(head, texts.length - tail), (text) => {
      const number = numbers.get(text) ?? numbers.size;
      numbers.set(text, number);
      return number;
    });
  const [ours, theirs] = [numbered(a), numbered(b)];
  const pairs: [number, number][] = [];
  for (let at = 0; at < head; at += 1) pairs.push([at, at]);
  // The length of the longest common rest from each pair of places on.
  const rest = new Uint32Array((rows + 1) * width);
  const from = (row: number, column: number): number => rest[row * width + column] ?? 0;
  for (let row = rows - 1; row >= 0; row -= 1) {
    for (let column = width - 2; column >= 0; column -= 1) {
      rest[row * width + column] =
        ours[row] === theirs[column]
          ? from(row + 1, column + 1) + 1
          : Math.max(from(row + 1, column), from(row, column + 1));
    }
  }
  let row = 0;
  let column = 0;
  while (row < rows && column < width - 1) {
    if (ours[row] === theirs[column]) {
      pairs.push([head + row, head + column]);
      row += 1;
      column += 1;
    } else if (from(row + 1, column) >= from(row, column + 1)) row += 1;
    else column += 1;
  }
  for (let at = tail; at > 0; at -= 1) pairs.push([a.length - at, b.length - at]);
  return pairs;
}

/** The equal ends of two lists as pairs of places, where what lies between is too much to compare. */
function endPairs(
  a: readonly string[],
  b: readonly string[],
): readonly (readonly [number, number])[] {
  const { head, tail } = equalEnds(a, b);
  return [
    ...Array.from({ length: head }, (_, at) => [at, at] as const),
    ...Array.from(
      { length: tail },
      (_, at) => [a.length - tail + at, b.length - tail + at] as const,
    ),
  ];
}

/** 0 for white space, 1 for what a word is made of, 2 for every other letter, which stands alone. */
function letterKind(code: number): 0 | 1 | 2 {
  if (code === 32 || code === 9) return 0;
  const word =
    code === 95 ||
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code > 127;
  return word ? 1 : 2;
}

function wordsIn(text: string): string[] {
  const words: string[] = [];
  let from = 0;
  for (let at = 1; at <= text.length; at += 1) {
    const kind = letterKind(text.charCodeAt(from));
    if (at < text.length && kind !== 2 && letterKind(text.charCodeAt(at)) === kind) continue;
    words.push(text.slice(from, at));
    from = at;
  }
  return words;
}

type Words = readonly (readonly [number, number])[];

/**
 * The stretches of `words` that are in no pair, as places in the text; two with
 * one space between them are one. Null when so little stayed that the line is a
 * new one, and marks in it would say nothing.
 */
function stretches(words: readonly string[], kept: ReadonlySet<number>): Words | null {
  const found: [number, number][] = [];
  let at = 0;
  let changed = 0;
  let whole = 0;
  for (const [index, word] of words.entries()) {
    const end = at + word.length;
    const solid = word.trim().length;
    whole += solid;
    if (!kept.has(index)) {
      changed += solid;
      const last = found.at(-1);
      const near =
        last !== undefined && (last[1] === at || (last[1] === at - 1 && words[index - 1] === " "));
      if (near) last[1] = end;
      else found.push([at, end]);
    }
    at = end;
  }
  return changed * 5 > whole * 3 ? null : found;
}

/** A line while it is read. */
interface Draft {
  kind: PatchLine["kind"];
  old: number | null;
  new: number | null;
  text: string;
  end: LineEnd;
  words: Words;
}

/**
 * Marks what changed in the lines that were replaced one for one. When more
 * lines were to come (`isCut`), nobody knows how many replaced the last ones.
 * Returns the steps it took.
 */
function markWords(lines: readonly Draft[], budget: number, isCut: boolean): number {
  let spent = 0;
  let at = 0;
  while (at < lines.length) {
    if (lines[at]?.kind !== "del") {
      at += 1;
      continue;
    }
    let mid = at;
    while (lines[mid]?.kind === "del") mid += 1;
    let end = mid;
    while (lines[end]?.kind === "add") end += 1;
    // Three lines for five are not three pairs: which one became which is a guess.
    if (mid - at === end - mid && !(isCut && end === lines.length)) {
      for (let i = 0; i < mid - at; i += 1) {
        const before = lines[at + i];
        const after = lines[mid + i];
        if (before === undefined || after === undefined) continue;
        if (before.text.length > WORD_LINE || after.text.length > WORD_LINE) continue;
        const a = wordsIn(before.text);
        const b = wordsIn(after.text);
        const cost = Math.min(a.length * b.length, LINE_CELLS);
        if (spent + cost > budget) return spent;
        spent += cost;
        const pairs = agreeing(a, b, LINE_CELLS);
        if (pairs === null) continue;
        const old = stretches(a, new Set(pairs.map(([one]) => one)));
        const now = stretches(b, new Set(pairs.map(([, other]) => other)));
        if (old === null || now === null) continue;
        before.words = old;
        after.words = now;
      }
    }
    at = Math.max(end, at + 1);
  }
  return spent;
}

const KINDS: ReadonlyMap<string, PatchLine["kind"]> = new Map([
  ["", "same"],
  [" ", "same"],
  ["-", "del"],
  ["+", "add"],
]);

/** Lines of the old and of the new file that a hunk still owes. */
interface Owed {
  old: number;
  new: number;
}

/** What `row` is in a hunk that owes `left`, and pays it. Null when it is no line of the hunk. */
function take(left: Owed, row: string): PatchLine["kind"] | null {
  const kind = KINDS.get(row.slice(0, 1));
  if (kind === undefined) return null;
  if ((kind !== "add" && left.old === 0) || (kind !== "del" && left.new === 0)) return null;
  if (kind !== "add") left.old -= 1;
  if (kind !== "del") left.new -= 1;
  return kind;
}

/**
 * The hunks of one file's patch. Git's counts decide what is content: a removed
 * line that reads "--- a/x" or "@@ -1 +1 @@" is a line like any other. A patch
 * that was cut ends where it ends, and what is no patch has no hunks.
 */
export function parsePatch(patch: string): readonly PatchHunk[] {
  const hunks: { lines: Draft[]; place: string; left: Owed }[] = [];
  let lines: Draft[] = [];
  let left: Owed = { old: 0, new: 0 };
  let at = { old: 0, new: 0 };
  let from = 0;
  while (from < patch.length) {
    const stop = patch.indexOf("\n", from);
    const to = stop === -1 ? patch.length : stop;
    const row = patch.slice(from, to);
    from = to + 1;
    if (row.startsWith("\\")) {
      const last = lines.at(-1);
      if (last === undefined) continue;
      // A "\r" is half of a line end only before a "\n", and none follows.
      if (last.end === "crlf") last.text += "\r";
      last.end = "none";
      continue;
    }
    const kind = take(left, row);
    if (kind !== null) {
      const crlf = row.endsWith("\r");
      lines.push({
        kind,
        old: kind === "add" ? null : at.old,
        new: kind === "del" ? null : at.new,
        text: row.slice(1, crlf ? -1 : undefined),
        end: crlf ? "crlf" : "lf",
        words: [],
      });
      if (kind !== "add") at.old += 1;
      if (kind !== "del") at.new += 1;
      continue;
    }
    // Not what the counts promised: a hunk that still owes lines ends here.
    left = { old: 0, new: 0 };
    const head = HUNK.exec(row);
    if (head === null) continue;
    const [whole, old = "0", olds = "1", next = "0", news = "1"] = head;
    left = { old: Number(olds), new: Number(news) };
    at = { old: Number(old), new: Number(next) };
    lines = [];
    hunks.push({ lines, place: row.slice(whole.length).trim(), left });
  }
  let budget = PATCH_CELLS;
  return hunks.map(({ lines, place, left }) => {
    budget -= markWords(lines, budget, left.old + left.new > 0);
    return { lines, place };
  });
}

/**
 * What git says beside the lines. A file that became a link, or the other way
 * round, is two patches behind each other: one takes the file away, one brings
 * the link. So the walk goes on behind a hunk, whose lines it counts and does
 * not read.
 */
export function patchFacts(patch: string): PatchFacts {
  let binary = false;
  let was: string | null = null;
  let is: string | null = null;
  let left: Owed = { old: 0, new: 0 };
  let from = 0;
  while (from < patch.length) {
    const stop = patch.indexOf("\n", from);
    const to = stop === -1 ? patch.length : stop;
    const row = patch.slice(from, to);
    from = to + 1;
    if (row.startsWith("\\") || take(left, row) !== null) continue;
    left = { old: 0, new: 0 };
    const head = HUNK.exec(row);
    if (head !== null) left = { old: Number(head[2] ?? "1"), new: Number(head[4] ?? "1") };
    else if (row.startsWith("Binary files ") || row === "GIT binary patch") binary = true;
    else if (row.startsWith("old mode ")) was = row.slice(9);
    else if (row.startsWith("new mode ")) is = row.slice(9);
    else if (row.startsWith("new file mode ")) is = row.slice(14);
    else if (row.startsWith("deleted file mode ")) was = row.slice(18);
    else if (row.startsWith("index ")) {
      // "index <before>..<after> <mode>": the mode stands there when it stayed.
      const mode = row.split(" ", 3)[2];
      if (mode !== undefined) {
        was = mode;
        is = mode;
      }
    }
  }
  return { binary, mode: { from: was, to: is } };
}

/** The lines of `text`. The last one keeps a "\n" of its own, which no other holds, when `isOpen` and none ends it. */
function rowsIn(text: string, isOpen: boolean): readonly string[] {
  if (text === "") return [];
  const rows = text.split("\n");
  const last = rows.pop() ?? "";
  if (!text.endsWith("\n")) rows.push(isOpen ? `${last}\n` : last);
  return rows;
}

/**
 * Two texts as lines, for an edit whose record holds what was replaced and with
 * what. Nobody recorded the numbers. A last line without its end is `none` only
 * where the other text has that end: with neither, the file goes on as it did.
 */
export function diffTexts(before: string, after: string): readonly PatchLine[] {
  const isOpen = before !== "" && after !== "" && before.endsWith("\n") !== after.endsWith("\n");
  const a = rowsIn(before, isOpen);
  const b = rowsIn(after, isOpen);
  const lines: Draft[] = [];
  const push = (kind: Draft["kind"], row: string): void => {
    const isLast = row.endsWith("\n");
    const crlf = row.endsWith("\r");
    const text = isLast || crlf ? row.slice(0, -1) : row;
    const end = isLast ? "none" : crlf ? "crlf" : "lf";
    lines.push({ kind, old: null, new: null, text, end, words: [] });
  };
  let i = 0;
  let j = 0;
  const pairs = agreeing(a, b, TEXT_CELLS) ?? endPairs(a, b);
  for (const [one, other] of [...pairs, [a.length, b.length] as const]) {
    for (const row of a.slice(i, one)) push("del", row);
    for (const row of b.slice(j, other)) push("add", row);
    const same = a[one];
    if (same !== undefined) push("same", same);
    i = one + 1;
    j = other + 1;
  }
  markWords(lines, PATCH_CELLS, false);
  return lines;
}
