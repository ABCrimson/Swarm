// The one module that makes a model- or filesystem-controlled string safe to
// show (the SEC-4 escaping contract): escape such a string here rather than
// writing a second copy. Two forms share one escaper: `escapeForDisplay` for
// free text and `escapePathForDisplay` for a value the call site knows is a
// path. `escapeInvisibleInCode` spells the same invisible characters the same
// way in text shown as code, keeping its line structure and its backslashes.

/** Control, format, line/paragraph separator and default-ignorable characters (bidi, zero-width, tag, variation selector) that must never reach the screen raw. */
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

function escapeWith(value: string, pathAware: boolean): string {
  // biome-ignore lint/nursery/noMisusedSpread: the escaper works per code point on purpose; a grapheme split would hide a zero-width joiner, variation selector or tag character inside a cluster from the per-character escape.
  const chars = [...value];
  let out = "";
  for (const [index, char] of chars.entries()) {
    if (char === "\\") out += !pathAware || startsEscape(chars, index + 1) ? "\\\\" : "\\";
    else out += invisibleEscape(char) ?? char;
  }
  return out;
}

/**
 * Makes a model- or filesystem-controlled string safe to show, in one pass so an escape
 * is never escaped again: a backslash becomes `\\`; newline, carriage
 * return and tab become `\n`, `\r`, `\t`; every other control,
 * format, line/paragraph separator or default-ignorable character becomes a visible
 * `\uXXXX` (`\u{XXXXX}` above U+FFFF).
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
 * escaped U+202E. What it guarantees is that no character reorders or hides
 * the text around it. One native pass over the string (a code-point regex
 * replace); text with nothing to escape comes back unchanged.
 */
export function escapeInvisibleInCode(value: string): string {
  return value.replace(INVISIBLE_IN_CODE, (char) => invisibleEscape(char) ?? char);
}
