// The one module that makes a model- or filesystem-controlled string safe to
// show (the SEC-4 escaping contract): escape such a string here rather than
// writing a second copy. Two forms share one escaper: `escapeForDisplay` for
// free text and `escapePathForDisplay` for a value the call site knows is a
// path. `escapeInvisibleInCode` spells the same invisible characters the same
// way in text shown as code, keeping its line structure and its backslashes.
// All three keep raw the few invisible characters that are part of what real
// text says (`keptInvisibles`) and spell out every other one.

/** Control, format, line/paragraph separator and default-ignorable characters (bidi, zero-width, tag, variation selector) that must never reach the screen raw, except where `keptInvisibles` keeps one. */
const INVISIBLE_CLASS = String.raw`[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]`;

const INVISIBLE = new RegExp(INVISIBLE_CLASS, "u");

/** What `escapeInvisibleInCode` replaces: a lone carriage return, or any invisible character except tab, newline and carriage return. */
const INVISIBLE_IN_CODE = new RegExp(String.raw`\r(?!\n)|(?![\t\n\r])${INVISIBLE_CLASS}`, "gu");

/** What follows a backslash when it begins a `\uXXXX` or `\u{X…}` escape. */
const UNICODE_ESCAPE_TAIL = /^u(?:\{|[0-9A-Fa-f]{4})/;

const NAMED_ESCAPES: Readonly<Record<string, string>> = {
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
};

/** The `\n`, `\r`, `\t`, `\uXXXX` or `\u{XXXXX}` spelling of an invisible character, or `undefined` for a visible one. */
function invisibleEscape(char: string): string | undefined {
  const named = NAMED_ESCAPES[char];
  if (named !== undefined) return named;
  if (!INVISIBLE.test(char)) return undefined;
  const code = char.codePointAt(0) ?? 0;
  const hex = code.toString(16).toUpperCase();
  return code > 0xffff ? `\\u{${hex}}` : `\\u${hex.padStart(4, "0")}`;
}

/** Whether a literal backslash followed by `chars[next]…` would read as the start of an escape the output also uses. */
function startsEscape(chars: readonly string[], next: number): boolean {
  const char = chars[next];
  if (char === undefined) return false;
  if (char === "\\" || char === "n" || char === "r" || char === "t") return true;
  if (INVISIBLE.test(char)) return true;
  return char === "u" && UNICODE_ESCAPE_TAIL.test(chars.slice(next, next + 5).join(""));
}

/** The invisible characters that can be part of real text: the two joiners, the emoji variation selector and the tag characters. */
const KEEPABLE = /\u200C|\u200D|\uFE0F|[\u{E0020}-\u{E007F}]/gu;

/** A grapheme cluster that is wholly one RGI emoji (a ZWJ sequence, a keycap, a tag flag, an emoji presentation sequence). */
const RGI_EMOJI = /^\p{RGI_Emoji}$/v;

/** A code point of a script that writes ZWNJ and ZWJ inside words (Persian and Urdu ZWNJ, Indic conjunct and half-form ZWJ). */
const JOINING_SCRIPT =
  /^[\p{sc=Arabic}\p{sc=Syriac}\p{sc=Devanagari}\p{sc=Bengali}\p{sc=Gurmukhi}\p{sc=Gujarati}\p{sc=Oriya}\p{sc=Tamil}\p{sc=Telugu}\p{sc=Kannada}\p{sc=Malayalam}\p{sc=Sinhala}]$/v;

/** A nonspacing mark those scripts use (their own, or a shared one such as an Arabic harakat), after which a ZWJ is also kept. */
const JOINING_SCRIPT_MARK =
  /^[\p{Mn}&&[\p{scx=Arabic}\p{scx=Syriac}\p{scx=Devanagari}\p{scx=Bengali}\p{scx=Gurmukhi}\p{scx=Gujarati}\p{scx=Oriya}\p{scx=Tamil}\p{scx=Telugu}\p{scx=Kannada}\p{scx=Malayalam}\p{scx=Sinhala}]]$/v;

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** The code point that ends just before code unit `end`, or `""` at the start. */
function codePointBefore(value: string, end: number): string {
  const low = value.charCodeAt(end - 1);
  const high = value.charCodeAt(end - 2);
  const pair = low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff;
  return value.slice(Math.max(0, end - (pair ? 2 : 1)), end);
}

/** The code point that starts at code unit `start`, or `""` at the end. */
function codePointFrom(value: string, start: number): string {
  const code = value.codePointAt(start);
  return code === undefined ? "" : String.fromCodePoint(code);
}

/**
 * The code-unit offsets of the invisible characters that are part of what the
 * text says, which every escaper keeps raw: (1) a zero-width joiner, emoji
 * variation selector (U+FE0F) or tag character inside a grapheme cluster that
 * is wholly one RGI emoji (a ZWJ family, a keycap, a subdivision flag, a heart with U+FE0F);
 * (2) a ZWNJ or ZWJ whose neighbours on both sides are code points of Arabic,
 * Syriac or an Indic script, and a ZWJ after a nonspacing mark of those
 * scripts. Nothing else: a bidi control is never kept, and since a control
 * ends a grapheme cluster, no emoji cluster contains one. Text with no joiner,
 * variation selector or tag character costs one regex scan.
 */
function keptInvisibles(value: string): ReadonlySet<number> {
  const kept = new Set<number>();
  const candidates = [...value.matchAll(KEEPABLE)];
  if (candidates.length === 0) return kept;
  const segments = GRAPHEMES.segment(value);
  let cluster: Intl.SegmentData | undefined;
  let clusterIsEmoji = false;
  for (const { 0: char, index: at } of candidates) {
    if (char === "\u200C" || char === "\u200D") {
      const before = codePointBefore(value, at);
      const joinsBefore =
        JOINING_SCRIPT.test(before) || (char === "\u200D" && JOINING_SCRIPT_MARK.test(before));
      if (joinsBefore && JOINING_SCRIPT.test(codePointFrom(value, at + 1))) {
        kept.add(at);
        continue;
      }
    }
    if (cluster === undefined || at >= cluster.index + cluster.segment.length) {
      cluster = segments.containing(at);
      clusterIsEmoji = cluster !== undefined && RGI_EMOJI.test(cluster.segment);
    }
    if (clusterIsEmoji) kept.add(at);
  }
  return kept;
}

function escapeWith(value: string, pathAware: boolean): string {
  const kept = keptInvisibles(value);
  // biome-ignore lint/nursery/noMisusedSpread: the escaper works per code point on purpose; a grapheme split would hide a zero-width joiner, variation selector or tag character inside a cluster from the per-character escape, so `keptInvisibles` picks the clusters to keep instead.
  const chars = [...value];
  let out = "";
  let offset = 0;
  for (const [index, char] of chars.entries()) {
    if (char === "\\") out += !pathAware || startsEscape(chars, index + 1) ? "\\\\" : "\\";
    else out += kept.has(offset) ? char : (invisibleEscape(char) ?? char);
    offset += char.length;
  }
  return out;
}

/**
 * Makes a model- or filesystem-controlled string safe to show, in one pass so an escape
 * is never escaped again: a backslash becomes `\\`; newline, carriage
 * return and tab become `\n`, `\r`, `\t`; every other control,
 * format, line/paragraph separator or default-ignorable character becomes a visible
 * `\uXXXX` (`\u{XXXXX}` above U+FFFF), except the joiners, emoji variation
 * selectors and tag characters that are part of an RGI emoji or of an Arabic,
 * Syriac or Indic word (`keptInvisibles`), which stay raw.
 * Because backslashes are doubled, every escape in the output is
 * unambiguous: a real newline (`\n`) never looks like the two characters
 * backslash and n (`\\n`).
 */
export function escapeForDisplay(value: string): string {
  return escapeWith(value, false);
}

/**
 * The same escaping for a value the call site knows is a path (a worktree
 * path, a project root, a file path from the backend), so a Windows path
 * reads `C:\Users\me\Swarm` instead of `C:\\Users\\me\\Swarm`. Every control,
 * format, bidi, zero-width, tag, variation-selector, separator and other
 * default-ignorable character is spelled exactly as `escapeForDisplay` spells it.
 *
 * The rule that keeps the output unambiguous: a literal backslash is doubled
 * only where the character after it would make it read as the start of an
 * escape, that is, when it is followed by another backslash, by `n`, `r` or
 * `t`, by `u` plus four hex digits or `{`, or by a character this function
 * itself escapes (whose escape begins with a backslash). Any other backslash,
 * including one at the end of the value, stays single. A reader decodes `\\`
 * as one backslash, `\n`, `\r`, `\t`, `\uXXXX` and `\u{X…}` as the escapes,
 * and every other backslash as itself, which recovers the input exactly: the
 * directory `new` in `C:\new` shows as `C:\\new`, never as `C:` plus a
 * newline, and a literal `C:\u202E` shows as `C:\\u202E`, never as a
 * right-to-left override. The call site chooses this form; the function never
 * guesses from the content whether a string is a path.
 */
export function escapePathForDisplay(value: string): string {
  return escapeWith(value, true);
}

/**
 * The escaping for text shown as code (a file's contents, a tool's input or
 * result), where line breaks and indentation are the content: newline and tab
 * stay as they are, and so does a carriage return directly before a newline
 * (a CRLF line ending). A lone carriage return becomes `\r`, and every other
 * control, format, bidi, zero-width, tag, variation-selector, separator or
 * default-ignorable character becomes `\uXXXX` (`\u{XXXXX}` above U+FFFF),
 * spelled as `escapeForDisplay` spells it.
 *
 * Backslashes are not doubled, so the output is readable code but not
 * lossless: a literal `\u202E` written in the source reads the same as an
 * escaped U+202E. What it guarantees is that no bidi control, zero-width or
 * other invisible character reorders or hides the text around it; letters of
 * a right-to-left script still lay out by the Unicode Bidirectional
 * Algorithm. It keeps the same joiners, emoji variation selectors and tag
 * characters raw as `escapeForDisplay` does. One native pass over the string
 * (a code-point regex replace); text with nothing to escape comes back
 * unchanged.
 */
export function escapeInvisibleInCode(value: string): string {
  const kept = keptInvisibles(value);
  return value.replace(INVISIBLE_IN_CODE, (char, offset: number) =>
    kept.has(offset) ? char : (invisibleEscape(char) ?? char),
  );
}
