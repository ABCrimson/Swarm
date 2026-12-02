// ── Terminal Escape Stripping ───────────────────────
// Plain-text views of PTY output (the worker detail preview) render the
// raw buffer; xterm.js interprets these sequences in the terminal view.

// The pattern follows ECMA-48 and the VT500 transition table xterm.js parses
// with (`VT500_TRANSITION_TABLE` in @xterm/xterm's
// src/common/parser/EscapeSequenceParser.ts). Output reaches the frontend as
// decoded text, so an 8-bit C1 control is the code point U+0080 to U+009F and
// opens the same sequence as its ESC form.

/**
 * What ends a sequence early in xterm.js: CAN or SUB cancels it and is
 * consumed; ESC or another C1 control starts the next sequence and is left
 * for it; the end of the text ends an incomplete sequence.
 */
const INTERRUPT = String.raw`[\u0018\u001a]|(?=[\u001b\u0080-\u009f])|$`;

/** ST, the string terminator: ESC `\` or the 8-bit U+009C. */
const ST = String.raw`\u001b\\|\u009c`;

/** OSC (titles, hyperlinks, clipboard): ESC `]` or U+009D, ended by BEL or ST. */
const OSC = String.raw`(?:\u001b\]|\u009d)[^\u0007\u0018\u001a\u001b\u0080-\u009f]*(?:\u0007|${ST}|${INTERRUPT})`;

/** DCS (ESC `P`), SOS (ESC `X`), PM (ESC `^`) and APC (ESC `_`), or their 8-bit forms, ended by ST only; a BEL is part of their data. */
const CONTROL_STRING = String.raw`(?:\u001b[PX^_]|[\u0090\u0098\u009e\u009f])[^\u0018\u001a\u001b\u0080-\u009f]*(?:${ST}|${INTERRUPT})`;

/**
 * The C0 controls xterm.js runs inside a CSI without ending it (its
 * `EXECUTABLES`): every C0 control except CAN, SUB and ESC.
 */
const CSI_EXECUTED = String.raw`\u0000-\u0017\u0019\u001c-\u001f`;

/**
 * CSI (colours, cursor moves, modes, bracketed paste markers): ESC `[` or
 * U+009B, parameter and intermediate bytes 0x20-0x3F (DEL ignored, a C0
 * control run in place), then a final byte 0x40-0x7E. The body is captured
 * so the controls run inside it are kept.
 */
const CSI = String.raw`(?:\u001b\[|\u009b)([${CSI_EXECUTED} -?\u007f]*)(?:[@-~]|${INTERRUPT})`;

/** Everything in a CSI body but the controls xterm.js runs. */
const CSI_NOT_EXECUTED = new RegExp(`[^${CSI_EXECUTED}]+`, "g");

/** nF escapes (charset designations such as ESC `(` `B`, ESC `#` `8`, ESC `%` `G`): ESC, intermediates 0x20-0x2F, then a final byte 0x30-0x7E. */
const NF = String.raw`\u001b[ -/]+(?:[0-~]|${INTERRUPT})`;

/**
 * The two-character Fp, Fe and Fs escapes xterm.js dispatches (ESC `7`, ESC
 * `8`, ESC `=`, ESC `M`, ESC `c`, ESC `\`, …): ESC plus 0x30-0x7E except the
 * string and CSI openers `P`, `X`, `[`, `]`, `^`, `_`. With nothing after it
 * that this or an earlier alternative takes, the ESC is removed alone.
 */
const SHORT_ESCAPE = String.raw`\u001b[0-OQ-WYZ\\\`-~]?`;

/**
 * Every escape sequence, longest form first. Each alternative is a run of one
 * character class followed by a fixed terminator, so a match never
 * backtracks over more than its own body and a whole scan is linear.
 */
const ESCAPE_SEQUENCE = new RegExp([OSC, CONTROL_STRING, CSI, NF, SHORT_ESCAPE].join("|"), "g");

/**
 * Removes terminal escape sequences and normalises CRLF line endings.
 *
 * A sequence the text ends inside (an OSC without its terminator, a CSI
 * without its final byte, a lone ESC) is removed to the end: a caller passes
 * a PTY stream's buffer while the stream runs, the next chunk usually
 * completes the sequence, and xterm.js shows nothing for it meanwhile either.
 * Controls outside a sequence (BEL, a lone CR, C1 controls such as NEL) are
 * left for the caller to show or spell out, and so is a C0 control inside a
 * CSI, which xterm.js runs without ending the CSI: it stays where the CSI was.
 */
export function stripAnsi(text: string): string {
  return text
    .replace(
      ESCAPE_SEQUENCE,
      (_sequence: string, csiBody: string | undefined) =>
        csiBody?.replace(CSI_NOT_EXECUTED, "") ?? "",
    )
    .replaceAll("\r\n", "\n");
}
