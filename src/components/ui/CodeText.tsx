import type { SpelledText } from "#lib/display-escape";

/** One highlighted token of a painted line: its text, drawn in a CSS colour, with utility classes, or plain. */
export interface PaintToken {
  readonly value: string;
  /** A CSS colour (a design-token `var()` or an OKLCH literal), drawn through `text-(--token-color)`. */
  readonly color?: string;
  /** Utility classes for the token's text. */
  readonly className?: string;
}

/**
 * A marked escape: amber text in the mono face and a 1 px dotted amber
 * underline 3 px below, kept on one line. `font-mono` sets the family and the
 * mono feature settings on every surface, so in chat prose and thinking text
 * the spelling `\u202E` never reads as `\u2O2E` in DM Sans; where the text is
 * already mono it changes nothing. The size is inherited. It adds no padding,
 * margin or border, so a run takes exactly the cells of its spelling and the
 * columns after it stay aligned.
 *
 * `leading-0` keeps the mark from growing its line. JetBrains Mono's ascent
 * and descent are 1.02 and 0.3 em, DM Sans's 0.992 and 0.31, so at an equal
 * line height the run's inline box reaches 0.019 em above the prose's.
 * Chromium 161 and Playwright's WebKit 2416 round each face's ascent and
 * descent to whole pixels, which hides that at the chat's sizes; WebKit 2417
 * keeps the fractions, and there an inherited line height makes a 12 px line
 * at leading 1.5 measure 18.21875 px instead of 18. At zero the box has no
 * height and lies inside the line's own strut, so the surrounding text alone
 * sets the line's height and baseline in every engine, also when the run is
 * alone on its line; the glyphs and the underline hang from that baseline as
 * before. The strut is the parent's, so a run needs a block or inline parent:
 * as a flex or grid item it would have no height.
 */
const ESCAPE =
  "whitespace-nowrap font-mono leading-0 text-amber underline decoration-amber decoration-dotted decoration-1 underline-offset-3";

/**
 * The most runs one paint marks; a surface that paints one line in several
 * calls shares one budget across them. WebKit lays out a line of many inline
 * boxes superlinearly: in Playwright's WebKit a bare 400 px wrapped `<pre>`
 * holding 50,000 spelled NULs on one line (350,000 characters) took 151 ms to
 * lay out with 1,000 of them marked, 237 ms with 2,000 and 500 ms with 4,000,
 * while Chromium stayed near 30 ms. A container that sizes the line from its
 * intrinsic width costs far more (the tool-call card in `AIChat`'s bubble:
 * 1.23 to 1.31 s at 1,000 marks), so a caller in one keeps such a line out of
 * that measure with `contain: inline-size`, as the tool-call card does for a
 * line over 1,000 characters. A whole file is one paint, and its marks still cost in WebKit
 * when they are spread over many lines: in the file viewer's markup at 600 by
 * 400 px, a 100,000-line file with a U+202E on every 50th line (2,000 runs)
 * took 0.98 to 1.11 s to render and lay out with 1,000 marked and 0.74 to
 * 0.86 s with none, while Chromium took 0.30 to 0.39 s either way. Past this
 * the text stays spelled, only unmarked, inside its token's piece, so nothing
 * invisible reaches the screen raw.
 */
export const MAX_MARKED_RUNS = 1000;

/** Reads a token's colour from the `--token-color` property its style sets. */
const TOKEN_COLOR = "text-(--token-color)";

const NAMED_CHARACTERS: ReadonlyMap<number, string> = new Map([
  [0x09, "Tab"],
  [0x0a, "Line Feed"],
  [0x0d, "Carriage Return"],
]);

/** One that can be seen, and is spelled because too many stood on one letter. */
const MARK = /^[\p{Grapheme_Extend}--\p{Default_Ignorable_Code_Point}]$/v;

/** `Line Feed U+000A`, `Carriage Return U+000D`, `Tab U+0009`, `Combining Mark U+XXXX` or `Invisible Character U+XXXX` (at least four hex digits). */
function escapeTitle(codePoint: number): string {
  const name =
    NAMED_CHARACTERS.get(codePoint) ??
    (MARK.test(String.fromCodePoint(codePoint)) ? "Combining Mark" : "Invisible Character");
  return `${name} U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;
}

/** `value`, the part of `token` that starts at code unit `at`, in the token's colour or classes. */
function paintPiece(token: PaintToken, value: string, at: number): React.ReactNode {
  const { color, className } = token;
  if (color === undefined) {
    return className === undefined ? (
      value
    ) : (
      <span key={`t${at}`} className={className}>
        {value}
      </span>
    );
  }
  return (
    <span
      key={`t${at}`}
      className={className === undefined ? TOKEN_COLOR : `${TOKEN_COLOR} ${className}`}
      style={{ "--token-color": color }}
    >
      {value}
    </span>
  );
}

/**
 * Paints a highlighted line or block of spelled text (`spellInvisibleInCode`
 * or `spellInvisibleInRow`) from the tokens a highlighter cut from that same
 * text, in order. The runs are cut out first: each is one marked escape span,
 * a sibling of the token spans and never inside one, even where the
 * tokenizer split it across tokens (`\u{E0001}` outside a string is four
 * JSON tokens). The stretches around the runs keep their token's colour or
 * classes, and a token with neither is plain text. The joined `textContent`
 * is the spelled text, so line counts and selection are unchanged. When the
 * tokens do not spell the text, it is painted without them: the runs are
 * still marked and nothing is coloured. Only the first `maxMarked` runs
 * (`MAX_MARKED_RUNS` unless the caller passes what is left of a budget it
 * shares across several paints on one line) are marked; any after them are
 * painted as their token's text.
 */
export function paintSpelled(
  spelled: SpelledText,
  tokens: readonly PaintToken[],
  maxMarked = MAX_MARKED_RUNS,
): React.ReactNode[] {
  const { text } = spelled;
  const runs = spelled.runs.slice(0, Math.max(0, maxMarked));
  const painted = tokens.map((token) => token.value).join("") === text ? tokens : [{ value: text }];
  const nodes: React.ReactNode[] = [];
  let runIndex = 0;
  let tokenIndex = 0;
  let tokenStart = 0;
  let at = 0;
  while (at < text.length) {
    const run = runs[runIndex];
    if (run?.start === at) {
      nodes.push(
        <span key={`e${at}`} data-escape="" title={escapeTitle(run.codePoint)} className={ESCAPE}>
          {text.slice(run.start, run.end)}
        </span>,
      );
      at = run.end;
      runIndex += 1;
      continue;
    }
    let token = painted[tokenIndex];
    while (token !== undefined && tokenStart + token.value.length <= at) {
      tokenStart += token.value.length;
      tokenIndex += 1;
      token = painted[tokenIndex];
    }
    if (token === undefined) break;
    const stop = run !== undefined && run.start > at ? run.start : text.length;
    const end = Math.min(tokenStart + token.value.length, stop);
    nodes.push(paintPiece(token, text.slice(at, end), at));
    at = end;
  }
  return nodes;
}

/**
 * Spelled text in a code view: each run that spells a character
 * (`spellInvisibleInCode`, `spellInvisibleInRow`) is drawn marked, up to
 * `maxMarked` (`MAX_MARKED_RUNS` unless a caller painting one line in several
 * calls passes what is left of their shared budget), every other stretch as
 * plain text. A highlighted surface paints its tokens with `paintSpelled`
 * instead.
 *
 * Amber is also the number-token colour (`#lib/syntax-highlight`'s
 * `TOKEN_COLORS.number`, `AIMessageStream`'s `TOKEN_CLASSES.number`) and the
 * `run_command` pill's colour, so the dotted underline is the cue that does
 * not depend on colour. The run's `title` names the character (`Invisible
 * Character U+202E`): in Chromium 159's accessibility tree the span is role
 * `generic` with no name and that title as its description, and a screen
 * reader reads the spelled characters. A selection copies the spelled text,
 * never the invisible character.
 */
export function CodeText({
  text,
  maxMarked = MAX_MARKED_RUNS,
}: {
  readonly text: SpelledText;
  /** The most runs this text marks; defaults to `MAX_MARKED_RUNS`. */
  readonly maxMarked?: number;
}): React.ReactElement {
  return <>{paintSpelled(text, [{ value: text.text }], maxMarked)}</>;
}
