import { Fragment, startTransition, useEffect, useState } from "react";
import "#styles/diff.css";
import { CodeText, MAX_MARKED_RUNS, type PaintToken, paintSpelled } from "#components/ui/CodeText";
import { escapePathForDisplay, type SpelledText, spellInvisibleInCode } from "#lib/display-escape";
import {
  type PatchFacts,
  type PatchHunk,
  type PatchLine,
  parsePatch,
  patchFacts,
} from "#lib/patch";
import type { ChangedFile } from "#lib/thread/changes";

/** The most lines and letters in one page: what the browser may leave unlaid until it comes near. */
const PAGE_LINES = 100;
const PAGE_LETTERS = 20_000;
/**
 * A longer line is laid out in pieces of this many letters. An engine takes minutes for one line of a
 * million that changes its direction with each of them. Words are only marked in shorter ones (`patch.ts`).
 */
const PIECE = 2000;
/** WebKit paints one of 2,000 such letters in two seconds, and four of 500 in no time. */
const TURNING_PIECE = 500;
/** A letter that is written from right to left. */
const TURNS = /[\u05BE-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;
/** How many pages one step draws. The first draws one, which is higher than a window. */
const STEP_PAGES = 4;
/** The height of a line, as the sheet has it. */
const LINE_HEIGHT = 20;

const NUMBER = new Intl.NumberFormat("en-US");

/** The modes that git gives a link and an executable file. */
const LINK = "120000";
const EXECUTABLE = "100755";

const counted = (count: number, what: string): string =>
  `${NUMBER.format(count)} ${what}${count === 1 ? "" : "s"}`;

/** The words that changed, placed in the spelled text: spelling a character makes the text behind it move. */
function painted({ text, words }: PatchLine): readonly [SpelledText, readonly PaintToken[]] {
  const spelled = spellInvisibleInCode(text);
  let run = 0;
  let grown = 0;
  const place = (at: number): number => {
    for (let next = spelled.runs[run]; next !== undefined; next = spelled.runs[run]) {
      if (next.start - grown >= at) break;
      grown += next.end - next.start - (next.codePoint > 0xffff ? 2 : 1);
      run += 1;
    }
    return at + grown;
  };
  const tokens: PaintToken[] = [];
  let from = 0;
  for (const [start, end] of words) {
    const begin = place(start);
    const stop = place(end);
    if (begin > from) tokens.push({ value: spelled.text.slice(from, begin) });
    tokens.push({ value: spelled.text.slice(begin, stop), className: "diff-word" });
    from = stop;
  }
  tokens.push({ value: spelled.text.slice(from) });
  return [spelled, tokens];
}

/** What stands on the letter before it, or is half of one: no line is cut there. */
const LEANS = /^(?:\p{Grapheme_Extend}|\u200D|[\uDC00-\uDFFF])/u;

/** Some of the letters of a line. */
interface Piece {
  readonly from: number;
  readonly spelled: SpelledText;
  readonly tokens: readonly PaintToken[];
  /** The most characters of it that are marked, of what the whole file may have. */
  readonly budget: number;
}

/** A line as it is drawn, in one piece, or a long one in several. */
function piecesOf(line: PatchLine, budget: number): readonly Piece[] {
  const [spelled, tokens] = painted(line);
  const size = TURNS.test(line.text) ? TURNING_PIECE : PIECE;
  if (line.text.length <= size) return [{ from: 0, spelled, tokens, budget }];
  const { text, runs } = spelled;
  const pieces: Piece[] = [];
  let run = 0;
  for (let from = 0; from < text.length; ) {
    let to = Math.min(from + size, text.length);
    for (
      let back = 0;
      back < 64 && to < text.length && LEANS.test(text.slice(to, to + 2));
      back++
    ) {
      to -= 1;
    }
    const first = run;
    while ((runs[run]?.end ?? Number.POSITIVE_INFINITY) <= to) run += 1;
    // A character that is spelled out stays whole.
    to = Math.min(to, runs[run]?.start ?? to);
    const value = text.slice(from, to);
    const own = runs
      .slice(first, run)
      .map(({ start, end, codePoint }) => ({ start: start - from, end: end - from, codePoint }));
    const left = Math.max(0, budget - first);
    pieces.push({ from, spelled: { text: value, runs: own }, tokens: [{ value }], budget: left });
    from = to;
  }
  return pieces;
}

/** The added lines that say what the line they replaced says, and end otherwise. */
function endsChanged(lines: readonly PatchLine[]): ReadonlySet<PatchLine> {
  const found = new Set<PatchLine>();
  let removed: PatchLine[] = [];
  let at = 0;
  for (const line of lines) {
    if (line.kind === "add") {
      const before = removed[at];
      at += 1;
      if (before?.text === line.text && before.end !== line.end) found.add(line);
    } else {
      if (at > 0 || line.kind === "same") removed = [];
      at = 0;
      if (line.kind === "del") removed.push(line);
    }
  }
  return found;
}

/** Lines that lie before a hunk and are not in the patch, and git's name of the place. */
interface Gap {
  readonly lines: number;
  readonly place: SpelledText;
}

/** One line as it is drawn. */
interface Row {
  readonly index: number;
  readonly gap: Gap | null;
  readonly line: PatchLine;
  readonly pieces: readonly Piece[];
  readonly endChanged: boolean;
}

/**
 * How many lines lie before each hunk, by the side that has numbers there. The other side goes on by as
 * many: a hunk that only takes away says nothing of the numbers after it.
 */
function gapsOf(hunks: readonly PatchHunk[]): readonly number[] {
  const at = { old: 0, new: 0 };
  return hunks.map(({ lines }) => {
    const next = lines.find((line) => line.new !== null)?.new;
    const old = lines.find((line) => line.old !== null)?.old;
    const gap = Math.max(0, next != null ? next - at.new - 1 : (old ?? 0) - at.old - 1);
    at.old = lines.findLast((line) => line.old !== null)?.old ?? at.old + gap;
    at.new = lines.findLast((line) => line.new !== null)?.new ?? at.new + gap;
    return gap;
  });
}

function rowsOf(hunks: readonly PatchHunk[]): readonly Row[] {
  const rows: Row[] = [];
  const gaps = gapsOf(hunks);
  let budget = MAX_MARKED_RUNS;
  for (const [index, { lines, place }] of hunks.entries()) {
    const changed = endsChanged(lines);
    const before = gaps[index] ?? 0;
    for (const [at, line] of lines.entries()) {
      const pieces = piecesOf(line, budget);
      rows.push({
        index: rows.length,
        gap: at === 0 && before > 0 ? { lines: before, place: spellInvisibleInCode(place) } : null,
        line,
        pieces,
        endChanged: changed.has(line),
      });
      for (const { spelled } of pieces) budget = Math.max(0, budget - spelled.runs.length);
    }
  }
  return rows;
}

function pagesOf(rows: readonly Row[]): readonly (readonly Row[])[] {
  const pages: Row[][] = [];
  let page: Row[] = [];
  let letters = 0;
  for (const row of rows) {
    if (page.length === 0 || page.length === PAGE_LINES || letters > PAGE_LETTERS) {
      page = [];
      letters = 0;
      pages.push(page);
    }
    page.push(row);
    for (const { spelled } of row.pieces) letters += spelled.text.length;
  }
  return pages;
}

/** How many digits the longest number has. */
function digitsOf(hunks: readonly PatchHunk[]): number {
  let most = 0;
  for (const { lines } of hunks)
    for (const line of lines) most = Math.max(most, line.old ?? 0, line.new ?? 0);
  return String(most).length;
}

const paint = ({ spelled, tokens, budget }: Piece): React.ReactNode[] =>
  paintSpelled(spelled, tokens, budget);

const ELEMENTS = { add: "ins", del: "del", same: "span" } as const;

/** Some of the lines that follow each other. */
function Page({ rows }: { readonly rows: readonly Row[] }): React.ReactElement {
  return (
    <div className="diff-page">
      {rows.map(({ index, gap, line, pieces, endChanged }) => {
        const { kind, old, new: next, end } = line;
        const Element = ELEMENTS[kind];
        return (
          <Fragment key={index}>
            {gap !== null && (
              <p className="diff-gap">
                <span>{counted(gap.lines, "Unchanged Line")}</span>
                {gap.place.text !== "" && (
                  <code>
                    <CodeText text={gap.place} maxMarked={0} />
                  </code>
                )}
              </p>
            )}
            <div
              className="diff-line"
              data-kind={kind}
              data-old={old ?? undefined}
              data-new={next ?? undefined}
            >
              <Element>
                {pieces.length === 1
                  ? pieces.map(paint)
                  : pieces.map((piece) => (
                      <span key={piece.from} className="diff-piece">
                        {paint(piece)}
                      </span>
                    ))}
                {endChanged && <span className="diff-end">Line End Changed</span>}
              </Element>
            </div>
            {end === "none" && <p className="diff-note">No Line End At The End</p>}
          </Fragment>
        );
      })}
    </div>
  );
}

/**
 * The pages from `from` on: some of them, and the rest once a frame has shown those. Without that frame
 * React draws two steps in one. Each step holds the next one, so none draws again what stands there.
 */
function Steps({
  pages,
  from,
}: {
  readonly pages: readonly (readonly Row[])[];
  readonly from: number;
}): React.ReactElement {
  const [goesOn, setGoesOn] = useState(false);
  const to = from === 0 ? 1 : from + STEP_PAGES;
  const next = pages[to]?.[0]?.index;
  const isLast = next === undefined;
  useEffect(() => {
    if (isLast) return;
    const shown = requestAnimationFrame(() => startTransition(() => setGoesOn(true)));
    return () => cancelAnimationFrame(shown);
  }, [isLast]);
  const lines = (pages.at(-1)?.at(-1)?.index ?? -1) + 1;
  return (
    <>
      {pages.slice(from, to).map((page) => (
        <Page key={page[0]?.index} rows={page} />
      ))}
      {!isLast &&
        (goesOn ? (
          <Steps pages={pages} from={to} />
        ) : (
          <div style={{ blockSize: (lines - next) * LINE_HEIGHT }} />
        ))}
    </>
  );
}

/** The lines of a patch, told apart by sign, bar and element. */
export function DiffLines({
  hunks,
  wide,
  cut,
}: {
  readonly hunks: readonly PatchHunk[];
  /** Whether there is room for both numbers of a line. */
  readonly wide: boolean;
  /** What the last line says when the patch was cut. */
  readonly cut: string | null;
}): React.ReactElement {
  return (
    <div className="diff" dir="ltr" data-wide={wide} style={{ "--diff-digits": digitsOf(hunks) }}>
      <Steps pages={pagesOf(rowsOf(hunks))} from={0} />
      {cut !== null && <p className="diff-note">{cut}</p>}
    </div>
  );
}

/** What stands over the lines: what became of the file, beside them, and beside the word of its row. */
function notesOf(
  { status, previousPath, insertions, deletions }: ChangedFile,
  { mode: { from, to } }: PatchFacts,
  lines: readonly PatchLine[],
  isWhole: boolean,
): readonly string[] {
  const notes: string[] = [];
  /** Whether it is said why there is no line. */
  let isTold = lines.length > 0 || !isWhole;
  const isEmpty = lines.length === 0 && isWhole;
  if (status === "added") {
    const isNothing = isEmpty && insertions === 0;
    if (isNothing) notes.push("New, And Empty");
    if (to === EXECUTABLE) notes.push(isNothing ? "Executable" : "New, Executable");
    isTold ||= isNothing;
  }
  if (status === "deleted") {
    const wasNothing = isEmpty && deletions === 0;
    if (wasNothing) notes.push("Deleted, It Was Empty");
    isTold ||= wasNothing;
  }
  if (status === "renamed" && previousPath !== null) {
    notes.push(`Renamed From ${escapePathForDisplay(previousPath)}`);
    if (isEmpty) notes.push("Its Text Is The Same");
    isTold = true;
  }
  if (from === LINK && to === null) notes.push("A Link, Not A File. It Led To");
  else if (from === LINK && to !== LINK) notes.push("Was A Link, Is A File Now");
  else if (to === LINK && from !== null && from !== LINK) notes.push("Was A File, Is A Link Now");
  else if (to === LINK) notes.push("A Link, Not A File. It Leads To");
  else if (from !== null && to === EXECUTABLE && from !== EXECUTABLE) notes.push("Made Executable");
  else if (from === EXECUTABLE && to !== null && to !== EXECUTABLE) {
    notes.push("No Longer Executable");
  }
  isTold ||= from !== null && to !== null && from !== to;
  if (!isTold) notes.push("Git Sent No Lines For This File");
  // What the file is now, or was when it went.
  const now = lines.filter(({ kind }) => kind !== "del");
  const ended = (now.length > 0 ? now : lines).filter(({ end }) => end !== "none");
  if (ended.some(({ end }) => end === "crlf")) {
    const isAll = ended.every(({ end }) => end === "crlf");
    notes.push(isAll ? "Windows Line Ends" : "Windows Line Ends In Some Lines");
  }
  return notes;
}

/** A link has no line end at its end, and that is no news. */
function withoutLinkEnds(
  hunks: readonly PatchHunk[],
  { from, to }: PatchFacts["mode"],
): readonly PatchHunk[] {
  if (from !== LINK && to !== LINK) return hunks;
  const isOfLink = ({ kind }: PatchLine): boolean =>
    (kind !== "add" && from === LINK) || (kind !== "del" && to === LINK);
  return hunks.map(({ lines, place }) => ({
    place,
    lines: lines.map((line) =>
      line.end === "none" && isOfLink(line) ? { ...line, end: "lf" as const } : line,
    ),
  }));
}

/** One file of a thread's changes: its lines, and what is to be said of it beside them. */
export function FileDiff({
  file,
  patch,
  truncated,
  wide,
}: {
  readonly file: ChangedFile;
  readonly patch: string;
  /** Whether the file goes on where the patch ends. */
  readonly truncated: boolean;
  readonly wide: boolean;
}): React.ReactElement {
  const facts = patchFacts(patch);
  const hunks = withoutLinkEnds(parsePatch(patch), facts.mode);
  const lines = hunks.flatMap((hunk) => hunk.lines);
  const isBinary = file.binary || facts.binary;
  const said = notesOf(file, facts, lines, !truncated && !isBinary);
  const notes = isBinary ? [...said, "Binary, Not Shown"] : said;
  const cut =
    lines.length === 0
      ? "Cut Here, Before Its First Line. The File Goes On."
      : `Cut Here, After ${counted(lines.length, "Line")}. The File Goes On.`;
  return (
    <section className="file-diff" aria-label={`Changes Of ${escapePathForDisplay(file.path)}`}>
      {notes.length > 0 && (
        <div className="diff-notes">
          {notes.map((note) => (
            <p key={note}>{note}</p>
          ))}
        </div>
      )}
      {(lines.length > 0 || truncated) && !isBinary && (
        <DiffLines hunks={hunks} wide={wide} cut={truncated ? cut : null} />
      )}
    </section>
  );
}
