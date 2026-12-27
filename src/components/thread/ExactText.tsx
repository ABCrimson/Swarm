// What a question asks for, drawn line by line, for the card and for the rail.

import { Fragment, type RefObject } from "react";
import { CodeText, MAX_MARKED_RUNS } from "#components/ui/CodeText";
import { type SpelledText, spellInvisibleInCode } from "#lib/display-escape";
import type { ExactLine } from "#lib/thread/ask";
import { directionRuns } from "#lib/thread/bidi";

/** The longest flag, with its value, that is kept on one line, where the line has room for it. */
const KEPT_LETTERS = 28;

/** A stretch of one direction (bidi.ts). */
interface Part {
  readonly text: SpelledText;
  readonly rightToLeft: boolean;
  /** How many invisible characters may still be marked: all lines share one budget. */
  readonly marks: number;
}

interface Piece {
  readonly parts: readonly Part[];
  /** `--apply` cut after its first dash would read as another command: a box of its own, which breaks only when it is longer than the line (shell.css). */
  readonly kept: boolean;
}

/** Where the words with a dash lie in `line`, a flag together with its value. */
function keptIn(line: string): { readonly start: number; readonly end: number }[] {
  const words = [...line.matchAll(/\S+/g)].map(({ 0: word, index }) => ({
    word,
    start: index,
    end: index + word.length,
  }));
  return words.flatMap(({ word, start, end }, index) => {
    if (!word.includes("-") || word.length > KEPT_LETTERS) return [];
    const value = words[index + 1];
    const together =
      word.startsWith("-") &&
      value !== undefined &&
      !/^[-\\]/.test(value.word) &&
      line.slice(end, value.start) === " " &&
      value.end - start <= KEPT_LETTERS;
    return [{ start, end: together ? value.end : end }];
  });
}

/** A part of a line: Swarm's own words, or the pieces of a recorded text. */
type Drawn = { readonly label: string } | { readonly pieces: readonly Piece[] };

/** The texts of `lines` with what is invisible spelled, each cut into the pieces that are kept whole and the rest. */
function drawnOf(lines: readonly ExactLine[]): readonly (readonly Drawn[])[] {
  let marks = MAX_MARKED_RUNS;
  const piecesOf = (line: string): readonly Piece[] => {
    const spelled = spellInvisibleInCode(line);
    const pieces: Piece[] = [];
    let run = 0;
    let at = 0;
    const part = (end: number, rightToLeft: boolean): Part => {
      const runs: SpelledText["runs"][number][] = [];
      for (let one = spelled.runs[run]; one !== undefined && one.start < end; ) {
        runs.push({ ...one, start: one.start - at, end: one.end - at });
        run += 1;
        one = spelled.runs[run];
      }
      const cut = { text: { text: spelled.text.slice(at, end), runs }, rightToLeft, marks };
      marks = Math.max(0, marks - runs.length);
      at = end;
      return cut;
    };
    const cut = (to: number, kept: boolean): void => {
      if (to <= at) return;
      const from = at;
      const runs = directionRuns(spelled.text.slice(from, to));
      pieces.push({
        parts: runs.map(({ end, rightToLeft }) => part(from + end, rightToLeft)),
        kept,
      });
    };
    for (const { start, end } of keptIn(spelled.text)) {
      cut(start, false);
      cut(end, true);
    }
    cut(spelled.text.length, false);
    return pieces;
  };
  return lines.map(({ parts }) =>
    parts.map((part) => ("label" in part ? part : { pieces: piecesOf(part.text) })),
  );
}

function ExactPiece({ parts, kept }: Piece): React.ReactNode {
  const drawn = parts.map(({ text: part, rightToLeft, marks }, index) => {
    const Direction = rightToLeft ? "bdi" : Fragment;
    return (
      // biome-ignore lint/suspicious/noArrayIndexKey: a part has no other name, and the parts of one text do not move
      <Direction key={index}>
        <CodeText text={part} maxMarked={marks} />
      </Direction>
    );
  });
  // Without a flag it is bare text: in thousands of lines, as many elements less.
  return kept ? <span className="exact-kept">{drawn}</span> : drawn;
}

/** So many lines are one block, which an engine lays out when it comes near the screen (shell.css). */
const BLOCK_LINES = 100;
/**
 * The last blocks are laid out at once. The height of another is a guess until
 * then, too low where lines wrap: at the end of a guessed text a person would
 * stand short of its real end. Two, because the last may be a single line, and
 * what grows over the ones on screen would push them down.
 */
const LAID_OUT_BLOCKS = 2;

/**
 * A part of a line. What Swarm says is a `term` to a screen reader too, which no text of a request can be.
 */
function ExactPart({ part }: { readonly part: Drawn }): React.ReactNode {
  if ("label" in part) return <dfn className="exact-label">{part.label}</dfn>;
  // biome-ignore lint/suspicious/noArrayIndexKey: a piece has no other name, and the pieces of one text do not move
  return part.pieces.map((piece, index) => <ExactPiece key={index} {...piece} />);
}

/**
 * All of what is asked for, a numbered line for each of its own. A line under the first one of a field, or of the
 * reason, begins further in than a label does (shell.css).
 */
export function ExactText({
  lines,
  startRef,
}: {
  readonly lines: readonly ExactLine[];
  /** Over the first line. */
  readonly startRef: RefObject<HTMLDivElement | null>;
}): React.ReactElement {
  const drawn = drawnOf(lines);
  const blocks = Array.from({ length: Math.ceil(drawn.length / BLOCK_LINES) }, (_, index) =>
    drawn.slice(index * BLOCK_LINES, (index + 1) * BLOCK_LINES),
  );
  return (
    <pre>
      <code>
        {blocks.map((block, index) => {
          const before = index * BLOCK_LINES;
          return (
            <span
              // biome-ignore lint/suspicious/noArrayIndexKey: a line has no other name, and the lines of one text do not move
              key={index}
              className={
                index < blocks.length - LAID_OUT_BLOCKS ? "exact-block exact-far" : "exact-block"
              }
              style={{ counterReset: `line ${before}`, "--lines": block.length }}
            >
              {block.map((line, at) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: as above
                <span key={at} className="exact-line" data-of={lines[before + at]?.of}>
                  {line.map((part, place) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: as above
                    <ExactPart key={place} part={part} />
                  ))}
                  {before + at < drawn.length - 1 ? "\n" : ""}
                  {before + at === 0 && (
                    <span ref={startRef} className="exact-start">
                      <i />
                      <i />
                    </span>
                  )}
                </span>
              ))}
            </span>
          );
        })}
      </code>
    </pre>
  );
}
