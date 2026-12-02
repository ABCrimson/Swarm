// ── Terminal Escape Stripping ───────────────────────
// Plain-text views of PTY output (the worker detail preview) render the
// raw buffer; xterm.js interprets these sequences in the terminal view. The
// worker store's output buffer drops its head where no sequence is split.

// The pattern follows ECMA-48 and the VT500 transition table xterm.js parses
// with (`VT500_TRANSITION_TABLE` in @xterm/xterm's
// src/common/parser/EscapeSequenceParser.ts), and never ends a sequence later
// than xterm.js does: ending early shows a fragment, ending late loses the
// text after it. A character from U+00A0 up ends SOS, PM and a DCS or APC
// header there, as in xterm.js. Where xterm.js drops one after an ESC or
// inside a CSI or nF escape, or ignores one in a DCS header it ignores to the
// end (see `DCS`), the pattern ends the sequence at or before it instead.
// Output reaches the frontend as decoded text, so an 8-bit C1 control is the
// code point U+0080 to U+009F and opens the same sequence as its ESC form.

/**
 * What ends a sequence early in xterm.js: CAN or SUB cancels it and is
 * consumed; ESC or another C1 control starts the next sequence and is left
 * for it; the end of the text ends an incomplete sequence.
 */
const INTERRUPT = String.raw`[\u0018\u001a]|(?=[\u001b\u0080-\u009f])|$`;

/** ST, the string terminator: ESC `\` or the 8-bit U+009C. */
const ST = String.raw`\u001b\\|\u009c`;

/**
 * The C0 controls xterm.js runs inside an escape sequence without ending it
 * (its `EXECUTABLES`, in the ESCAPE, ESCAPE_INTERMEDIATE and CSI states):
 * every C0 control except CAN, SUB and ESC.
 */
const EXECUTED = String.raw`\u0000-\u0017\u0019\u001c-\u001f`;

/**
 * What xterm.js takes between an ESC and the byte that names the sequence (its
 * ESCAPE state): any run of C0 controls it runs and DELs it ignores.
 */
const ESC_GAP = String.raw`[${EXECUTED}\u007f]*`;

/**
 * OSC (titles, hyperlinks, clipboard): ESC `]` or U+009D, ended by BEL or ST.
 * The ESC's gap is captured, its controls kept; the controls in the string
 * are ignored by xterm.js and go with it. The lookahead gives the 8-bit form
 * an empty gap.
 */
const OSC = String.raw`(?:\u001b|(?=\u009d))(${ESC_GAP})[\]\u009d][^\u0007\u0018\u001a\u001b\u0080-\u009f]*(?:\u0007|${ST}|${INTERRUPT})`;

/**
 * A character from U+00A0 up, which xterm.js reads as one code point: a
 * surrogate pair whole, or one code unit.
 */
const NON_ASCII = String.raw`[\ud800-\udbff][\udc00-\udfff]|[\u00a0-\uffff]`;

/**
 * SOS (ESC `X`) and PM (ESC `^`), or U+0098 and U+009E: ended by ST, with a
 * BEL part of their data. xterm.js has no rule for a character from U+00A0 up
 * in them, so one ends the string there and is dropped with it (its ERROR
 * action, back to the ground state); it goes with the sequence. The ESC's gap
 * is captured as in {@link OSC}.
 */
const SOS_PM = String.raw`(?:\u001b|(?=[\u0098\u009e]))(${ESC_GAP})[X^\u0098\u009e][^\u0018\u001a\u001b\u0080-\uffff]*(?:${ST}|${NON_ASCII}|${INTERRUPT})`;

/**
 * DCS (ESC `P` or U+0090): header bytes 0x20-0x3F (C0 controls and DEL
 * ignored), a final byte 0x40-0x7E, then data ended by ST, with a BEL part of
 * it. A character from U+00A0 up ends the header and goes with it, as in
 * {@link SOS_PM}; in the data it is data. xterm.js ignores a DCS to its end
 * once its header has a 0x3C-0x3F byte after the first or a 0x30-0x3F byte
 * after an intermediate, and there swallows a character from U+00A0 up as
 * well; this pattern ends that DCS at such a character all the same, which
 * shows a fragment of it and never loses text. The ESC's gap is captured as
 * in {@link OSC}.
 */
const DCS = String.raw`(?:\u001b|(?=\u0090))(${ESC_GAP})[P\u0090][${EXECUTED} -?\u007f]*(?:[@-~][^\u0018\u001a\u001b\u0080-\u009f]*(?:${ST}|${INTERRUPT})|${NON_ASCII}|${INTERRUPT})`;

/**
 * APC (ESC `_` or U+009F, kitty graphics): intermediate bytes 0x20-0x2F (C0
 * controls and DEL ignored), a first data byte 0x30-0x7E, then data ended by
 * ST. A character from U+00A0 up before that first data byte ends it and goes
 * with it, as in {@link SOS_PM}; in the data it is data. The ESC's gap is
 * captured as in {@link OSC}.
 */
const APC = String.raw`(?:\u001b|(?=\u009f))(${ESC_GAP})[_\u009f][${EXECUTED} -/\u007f]*(?:[0-~][^\u0018\u001a\u001b\u0080-\u009f]*(?:${ST}|${INTERRUPT})|${NON_ASCII}|${INTERRUPT})`;

/**
 * CSI (colours, cursor moves, modes, bracketed paste markers): ESC `[` or
 * U+009B, parameter and intermediate bytes 0x20-0x3F (DEL ignored, a C0
 * control run in place), then a final byte 0x40-0x7E.
 */
const CSI = String.raw`(?:\u001b${ESC_GAP}\[|\u009b)[${EXECUTED} -?\u007f]*(?:[@-~]|${INTERRUPT})`;

/** nF escapes (charset designations such as ESC `(` `B`, ESC `#` `8`, ESC `%` `G`): ESC, intermediates 0x20-0x2F (DEL ignored, a C0 control run in place), then a final byte 0x30-0x7E. */
const NF = String.raw`\u001b${ESC_GAP}[ -/][${EXECUTED} -/\u007f]*(?:[0-~]|${INTERRUPT})`;

/**
 * The two-character Fp, Fe and Fs escapes xterm.js dispatches (ESC `7`, ESC
 * `8`, ESC `=`, ESC `M`, ESC `c`, ESC `\`, …): ESC plus 0x30-0x7E except the
 * string and CSI openers `P`, `X`, `[`, `]`, `^`, `_`. With nothing after it
 * that this or an earlier alternative takes, the ESC and its gap are removed
 * alone.
 */
const SHORT_ESCAPE = String.raw`\u001b${ESC_GAP}[0-OQ-WYZ\\\`-~]?`;

/** Everything but the controls xterm.js runs. */
const NOT_EXECUTED = new RegExp(`[^${EXECUTED}]+`, "g");

/**
 * Every escape sequence, longest form first. Each alternative is the ESC's gap
 * and the sequence's header and body, each a run of one character class that
 * the character after it cannot belong to, so a match never backtracks over
 * more than its own gap, header and body and a whole scan is linear.
 */
const ESCAPE_SEQUENCE = new RegExp([OSC, SOS_PM, DCS, APC, CSI, NF, SHORT_ESCAPE].join("|"), "g");

/** The same sequences, matched only at `lastIndex`. */
const ESCAPE_SEQUENCE_AT = new RegExp(ESCAPE_SEQUENCE.source, "y");

/** An ESC's gap, matched only at `lastIndex`. */
const ESC_GAP_AT = new RegExp(ESC_GAP, "y");

/** Where the last ESC or C1 control before `index` is, or -1 with none. */
function lastEscapeOrC1(text: string, index: number): number {
  for (let at = index - 1; at >= 0; at -= 1) {
    const code = text.charCodeAt(at);
    if (code === 0x1b || (code >= 0x80 && code <= 0x9f)) return at;
  }
  return -1;
}

/**
 * Where text cut at `index` can start so that it does not start inside an
 * escape sequence: the end of the sequence `index` falls inside, or `index`
 * itself. That sequence is the one the last ESC or C1 control before `index`
 * opens, since xterm.js leaves any earlier sequence at that byte, so the scan
 * back stops there however far back it is. A sequence the text ends inside
 * runs to the end of the text (see {@link openEscapeSequence}).
 */
export function escapeSequenceEnd(text: string, index: number): number {
  const at = lastEscapeOrC1(text, index);
  if (at === -1) return index;
  ESCAPE_SEQUENCE_AT.lastIndex = at;
  return ESCAPE_SEQUENCE_AT.test(text) ? Math.max(index, ESCAPE_SEQUENCE_AT.lastIndex) : index;
}

/**
 * The opener of the escape sequence `text` ends inside, such as ESC `]` for an
 * OSC still waiting for its terminator, ESC `[` for a CSI without its final
 * byte, an ESC alone, or the 8-bit opener; `undefined` when the text ends
 * outside a sequence or with one complete. Text that continues a sequence
 * after its opener is read as that sequence, so a caller that drops a
 * sequence's head prepends this to the next chunk to find where it ends. The
 * ESC's gap is left out: it goes with the sequence.
 */
export function openEscapeSequence(text: string): string | undefined {
  const at = lastEscapeOrC1(text, text.length);
  if (at === -1) return undefined;
  // A sequence the text ends inside takes one more printable character; a
  // complete one, or a C1 control that opens none, leaves it unmatched.
  const rest = `${text.slice(at)}x`;
  ESCAPE_SEQUENCE_AT.lastIndex = 0;
  if (!ESCAPE_SEQUENCE_AT.test(rest) || ESCAPE_SEQUENCE_AT.lastIndex < rest.length)
    return undefined;
  if (text.charCodeAt(at) !== 0x1b) return text.charAt(at);
  ESC_GAP_AT.lastIndex = at + 1;
  ESC_GAP_AT.test(text);
  return `\u001b${text.charAt(ESC_GAP_AT.lastIndex)}`;
}

/**
 * Removes terminal escape sequences and normalises CRLF line endings.
 *
 * A sequence the text ends inside (an OSC without its terminator, a CSI
 * without its final byte, a lone ESC) is removed to the end: a caller passes
 * a PTY stream's buffer while the stream runs, the next chunk usually
 * completes the sequence, and xterm.js shows nothing for it meanwhile either.
 * Controls outside a sequence (BEL, a lone CR, C1 controls such as NEL) are
 * left for the caller to show or spell out, and so is a C0 control that
 * xterm.js runs without ending the sequence around it: one after an ESC, or
 * inside a CSI or an nF escape, stays where the sequence was.
 */
export function stripAnsi(text: string): string {
  return text
    .replace(
      ESCAPE_SEQUENCE,
      (
        sequence: string,
        oscGap: string | undefined,
        sosPmGap: string | undefined,
        dcsGap: string | undefined,
        apcGap: string | undefined,
      ) => (oscGap ?? sosPmGap ?? dcsGap ?? apcGap ?? sequence).replace(NOT_EXECUTED, ""),
    )
    .replaceAll("\r\n", "\n");
}
