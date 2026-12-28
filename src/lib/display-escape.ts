// The one module that makes a model- or filesystem-controlled string safe to
// show (the SEC-4 escaping contract): escape such a string here rather than
// writing a second copy. Two forms share one escaper: `escapeForDisplay` for
// free text and `escapePathForDisplay` for a value the call site knows is a
// path, which spells a character of a Windows path in its own way. `escapeInvisibleInCode` spells the same invisible characters the same
// way in text shown as code, keeping its line structure and its backslashes;
// `spellInvisibleInCode` returns that text with the runs that are spellings,
// and `spellInvisibleInRow` the one-line form a log row shows, so a view can
// mark them. All of them keep raw the few invisible characters that are part
// of what real text says (`keptInvisibles`) and spell out every other one,
// and with them the marks that pile up on one letter (`PILED`).

/** Control, format, line/paragraph separator and default-ignorable characters (bidi, zero-width, tag, variation selector) that must never reach the screen raw, except where `keptInvisibles` keeps one. */
const INVISIBLE_CLASS = String.raw`[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]`;

const INVISIBLE = new RegExp(INVISIBLE_CLASS, "u");

/** The most combining marks that stay on one letter, when they may belong to any script: Greek writes three. */
const MAX_MARKS = 3;

/**
 * A mark on a letter that bears `MAX_MARKS` already, or one more where the
 * script has marks of its own, as Burmese and Hebrew do. An engine draws each
 * over the one before it, so a pile of them covers the lines above and below,
 * where nothing on the page can tell that they are hidden.
 */
const PILED = [
  String.raw`(?=\p{Script=Inherited})\p{Grapheme_Extend}(?<=\p{Grapheme_Extend}{${MAX_MARKS + 1}})`,
  String.raw`\p{Grapheme_Extend}(?<=\p{Grapheme_Extend}{${MAX_MARKS + 2}})`,
].join("|");

/** Every mark that `PILED` finds. */
const PILED_MARKS = new RegExp(PILED, "gu");

/** A backslash, an invisible character or a piled mark: what `escapeForDisplay` and `escapePathForDisplay` may change. */
const NEEDS_ESCAPE = new RegExp(String.raw`\\|${INVISIBLE_CLASS}|${PILED}`, "u");

/** What `spellInvisibleInCode` replaces: a lone carriage return, any invisible character except tab, newline and carriage return, or a piled mark. */
const INVISIBLE_IN_CODE = new RegExp(
  String.raw`\r(?!\n)|(?![\t\n\r])${INVISIBLE_CLASS}|${PILED}`,
  "gu",
);

/** What `spellInvisibleInRow` replaces: every invisible character, newline, carriage return and tab included, and a piled mark. */
const INVISIBLE_IN_ROW = new RegExp(`${INVISIBLE_CLASS}|${PILED}`, "gu");

/** What follows a backslash when it begins a `\uXXXX` or `\u{X…}` escape. */
const UNICODE_ESCAPE_TAIL = /^u(?:\{|[0-9A-Fa-f]{4})/;

const NAMED_ESCAPES: Readonly<Record<string, string>> = {
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
};

/** The `\n`, `\r`, `\t`, `\uXXXX` or `\u{XXXXX}` spelling of a character. */
function spellingOf(char: string): string {
  const named = NAMED_ESCAPES[char];
  if (named !== undefined) return named;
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

/** The scripts that write ZWNJ and ZWJ inside words (Persian and Urdu ZWNJ, Indic conjunct and half-form ZWJ). */
const JOINING_SCRIPTS = [
  "Arabic",
  "Syriac",
  "Devanagari",
  "Bengali",
  "Gurmukhi",
  "Gujarati",
  "Oriya",
  "Tamil",
  "Telugu",
  "Kannada",
  "Malayalam",
  "Sinhala",
] as const;

/** How many code units before a joiner `joinsOneWord` reads: a letter and up to `MAX_MARKS` marks, each at most two code units. */
const JOIN_LOOKBEHIND = 32;

/**
 * A joiner inside a word of one joining script, tested on the text up to and
 * including the code point after the joiner: one alternative per script S,
 * each a letter of S, up to `MAX_MARKS` marks of S on it, the joiner, and a
 * letter or mark of S. "Of S" means Script_Extensions holds S. That covers a
 * character's own Script and also the scripts a shared mark serves, so an
 * Arabic harakat (Script=Inherited) counts for Arabic, but only on a letter of
 * that script: a harakat after a Latin letter or a Devanagari udatta after a
 * digit does not make the joiner after it part of a word. Digits, punctuation
 * and format characters such as the Arabic Letter Mark never match. One
 * alternation keeps a joiner to one regex test.
 */
const JOINED_WORD = new RegExp(
  `(?:${JOINING_SCRIPTS.map(
    (script) =>
      String.raw`[\p{L}&&\p{scx=${script}}][\p{M}&&\p{scx=${script}}]{0,${MAX_MARKS}}[\u200C\u200D][[\p{L}\p{M}]&&\p{scx=${script}}]`,
  ).join("|")})$`,
  "v",
);

/** Whether the joiner at code unit `at` sits inside a word of one joining script: after a letter of it and up to `MAX_MARKS` marks on that letter, before a letter or mark of the same script. */
function joinsOneWord(value: string, at: number): boolean {
  const upToNext =
    value.slice(Math.max(0, at - JOIN_LOOKBEHIND), at + 1) + codePointFrom(value, at + 1);
  return JOINED_WORD.test(upToNext);
}

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** How many code units at the end of streamed text `settledStreamText` looks at: longer than any RGI emoji sequence. */
const STREAM_TAIL = 64;

/**
 * Streamed text without its last grapheme cluster when that cluster holds a
 * joiner, emoji variation selector or tag character that `keptInvisibles`
 * would not keep yet: the next chunk may complete it into an emoji or a word
 * whose invisibles stay raw, and escaping it now would flash an escape the
 * next chunk takes back. A complete emoji at the end is not held, and of a
 * cluster longer than `STREAM_TAIL` (no real text has one) only its last
 * `STREAM_TAIL` code units are. A view escapes this prefix while the stream
 * runs and the whole text once it ends, so nothing is ever shown raw.
 */
export function settledStreamText(text: string): string {
  const cut = Math.max(0, text.length - STREAM_TAIL);
  // Start on a code point, never between the halves of a surrogate pair.
  const low = text.charCodeAt(cut);
  const tailStart = cut > 0 && low >= 0xdc00 && low <= 0xdfff ? cut - 1 : cut;
  const tail = text.slice(tailStart);
  let last: Intl.SegmentData | undefined;
  for (const segment of GRAPHEMES.segment(tail)) last = segment;
  if (last === undefined) return text;
  const kept = keptInvisibles(tail);
  for (const { index } of last.segment.matchAll(KEEPABLE)) {
    if (!kept.has(last.index + index)) return text.slice(0, tailStart + last.index);
  }
  return text;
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
 * (2) a ZWNJ or ZWJ after a letter of one script among Arabic, Syriac and
 * the Indic scripts and up to `MAX_MARKS` marks on that letter, and before a letter or mark
 * of the same script (`joinsOneWord`; a mark shared through
 * Script_Extensions, such as an Arabic harakat, counts for each script it
 * extends to, but only on a letter of that script). Nothing else: a bidi control is never
 * kept, and since a control ends a grapheme cluster, no emoji cluster
 * contains one. Text with no joiner, variation selector or tag character
 * costs one regex scan.
 */
function keptInvisibles(value: string): ReadonlySet<number> {
  const kept = new Set<number>();
  const candidates = [...value.matchAll(KEEPABLE)];
  if (candidates.length === 0) return kept;
  const segments = GRAPHEMES.segment(value);
  let cluster: Intl.SegmentData | undefined;
  let clusterIsEmoji = false;
  for (const { 0: char, index: at } of candidates) {
    if ((char === "\u200C" || char === "\u200D") && joinsOneWord(value, at)) {
      kept.add(at);
      continue;
    }
    if (cluster === undefined || at >= cluster.index + cluster.segment.length) {
      cluster = segments.containing(at);
      clusterIsEmoji = cluster !== undefined && RGI_EMOJI.test(cluster.segment);
    }
    if (clusterIsEmoji) kept.add(at);
  }
  return kept;
}

/** `<U+202E>`: how a path of Windows spells a character, where a backslash is a separator. */
function spelledAsCodePoint(char: string): string {
  const hex = (char.codePointAt(0) ?? 0).toString(16).toUpperCase();
  return `<U+${hex.padStart(4, "0")}>`;
}

/** The walk that every form shares: which backslashes are doubled, by what follows them, and how a character is spelled. */
function escapeWith(
  value: string,
  isDoubled: (chars: readonly string[], next: number) => boolean,
  spell: (char: string) => string,
): string {
  // Most text holds neither: one native scan, and the walk below would return it unchanged.
  if (!NEEDS_ESCAPE.test(value)) return value;
  const kept = keptInvisibles(value);
  const piled = new Set([...value.matchAll(PILED_MARKS)].map(({ index }) => index));
  // biome-ignore lint/nursery/noMisusedSpread: the escaper works per code point on purpose; a grapheme split would hide a zero-width joiner, variation selector or tag character inside a cluster from the per-character escape, so `keptInvisibles` picks the clusters to keep instead.
  const chars = [...value];
  let out = "";
  let offset = 0;
  for (const [index, char] of chars.entries()) {
    if (char === "\\") out += isDoubled(chars, index + 1) ? "\\\\" : "\\";
    else {
      const spelled = !kept.has(offset) && (INVISIBLE.test(char) || piled.has(offset));
      out += spelled ? spell(char) : char;
    }
    offset += char.length;
  }
  return out;
}

/**
 * Makes a model- or filesystem-controlled string safe to show, in one pass so an escape
 * is never escaped again: a backslash becomes `\\`; newline, carriage
 * return and tab become `\n`, `\r`, `\t`; every other control,
 * format, line/paragraph separator or default-ignorable character, and every
 * combining mark that piles up on a letter (`PILED`), becomes a visible
 * `\uXXXX` (`\u{XXXXX}` above U+FFFF), except the joiners, emoji variation
 * selectors and tag characters that are part of an RGI emoji or of an Arabic,
 * Syriac or Indic word (`keptInvisibles`), which stay raw.
 * Because backslashes are doubled, every escape in the output is
 * unambiguous: a real newline (`\n`) never looks like the two characters
 * backslash and n (`\\n`).
 */
export function escapeForDisplay(value: string): string {
  return escapeWith(value, () => true, spellingOf);
}

/** A letter of a script that is written from right to left. */
const RIGHT_TO_LEFT =
  /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;

/**
 * A name in a sentence of Swarm's own, safe to show. One with letters of a right-to-left script
 * stands between isolates (U+2068, U+2069): the words around it would else change the order of its own.
 */
export function nameInSentence(name: string): string {
  const shown = escapeForDisplay(name);
  return RIGHT_TO_LEFT.test(shown) ? `\u2068${shown}\u2069` : shown;
}

/** `escapeForDisplay` for a text whose own lines stand where it is drawn (`white-space: pre-wrap`): only its line breaks stay. */
export const escapeLines = (value: string): string =>
  value.split("\n").map(escapeForDisplay).join("\n");

/** A path that only Windows has: it begins with a drive, or with a server and its share. */
const WINDOWS_PATH = /^(?:[A-Za-z]:|\\\\)/;

/** Whether `path` begins as only one of Windows does, in which `escapePathForDisplay` leaves each backslash as it is. */
export const isWindowsPath = (path: string): boolean => WINDOWS_PATH.test(path);

/**
 * The same escaping for a value the call site knows is a path (a worktree
 * path, a project root, a file path from the backend), so that a Windows path
 * reads as a person knows it, `C:\new\Swarm` and `\\server\share`.
 *
 * In a path with a drive or a server (`isWindowsPath`) a backslash is only ever a
 * separator, and none is doubled. What `escapeForDisplay` spells is spelled
 * `<U+202E>` there: no file name on Windows can hold `<` or `>`. A path that
 * holds the text `<U+` all the same shows that `<` as `<U+003C>`.
 *
 * Every other path is spelled as `escapeForDisplay` spells it, and a backslash
 * is doubled only where the character after it would make it read as the start
 * of an escape: before another backslash, `n`, `r` or `t`, before `u` plus four
 * hex digits or `{`, and before a character this function spells. At the
 * beginning, where two would name a server, that one is spelled `\u005C`.
 *
 * Both forms can be read back to the path itself, whatever it holds.
 */
export function escapePathForDisplay(value: string): string {
  if (isWindowsPath(value)) {
    return escapeWith(value.replaceAll("<U+", "<U+003C>U+"), () => false, spelledAsCodePoint);
  }
  return escapeWith(value, startsEscape, spellingOf).replace(/^\\\\/, "\\u005C");
}

/**
 * The escaping for text shown as code (a file's contents, a tool's input or
 * result), where line breaks and indentation are the content: newline and tab
 * stay as they are, and so does a carriage return directly before a newline
 * (a CRLF line ending). A lone carriage return becomes `\r`, and every other
 * control, format, bidi, zero-width, tag, variation-selector, separator or
 * default-ignorable character and every piled mark becomes `\uXXXX`
 * (`\u{XXXXX}` above U+FFFF), spelled as `escapeForDisplay` spells it.
 *
 * Backslashes are not doubled, so the output is readable code but not
 * lossless: a literal `\u202E` written in the source reads the same as an
 * escaped U+202E. What it guarantees is that no bidi control, zero-width or
 * other invisible character reorders or hides the text around it; letters of
 * a right-to-left script still lay out by the Unicode Bidirectional
 * Algorithm. It keeps the same joiners, emoji variation selectors and tag
 * characters raw as `escapeForDisplay` does. One native pass over the string
 * (a code-point regex replace); text with nothing to escape comes back
 * unchanged. It is `spellInvisibleInCode(value).text`, for text that stays a
 * string (an aria-label, a title, a toast).
 */
export function escapeInvisibleInCode(value: string): string {
  return spellInvisibleInCode(value).text;
}

/** One spelled character in a `SpelledText`: the code units `[start, end)` of `text` that spell `codePoint`. */
interface SpelledRun {
  readonly start: number;
  readonly end: number;
  readonly codePoint: number;
}

/** Escaped text and, in order, the runs in it that spell an invisible character or a piled mark (`#components/ui/CodeText` marks them). */
export interface SpelledText {
  readonly text: string;
  readonly runs: readonly SpelledRun[];
}

/** `value` with every `pattern` match that `keptInvisibles` does not keep spelled, and the runs those spellings fill. */
function spellWith(value: string, pattern: RegExp): SpelledText {
  const kept = keptInvisibles(value);
  const runs: SpelledRun[] = [];
  // How much longer the spelled text is than the input so far.
  let grown = 0;
  const text = value.replace(pattern, (char, offset: number) => {
    if (kept.has(offset)) return char;
    const spelled = spellingOf(char);
    const start = offset + grown;
    runs.push({ start, end: start + spelled.length, codePoint: char.codePointAt(0) ?? 0 });
    grown += spelled.length - char.length;
    return spelled;
  });
  return { text, runs };
}

/**
 * `escapeInvisibleInCode`'s text plus the `[start, end)` of every spelled run
 * in it, for a code view that marks each run. A run is only ever a spelled
 * character: a CRLF, the joiners, emoji variation selectors and tag
 * characters `escapeInvisibleInCode` keeps raw, and a literal backslash-u
 * written in the source are never runs.
 */
export function spellInvisibleInCode(value: string): SpelledText {
  return spellWith(value, INVISIBLE_IN_CODE);
}

/**
 * The log row form of `spellInvisibleInCode`: a row is one line, so newline,
 * carriage return and tab are spelled `\n`, `\r`, `\t` and marked too (both
 * halves of a CRLF). Backslashes are never doubled, so a run, not the text,
 * tells a spelled character from the same characters typed. On text without
 * a backslash the text equals `escapeForDisplay`'s.
 */
export function spellInvisibleInRow(value: string): SpelledText {
  return spellWith(value, INVISIBLE_IN_ROW);
}
