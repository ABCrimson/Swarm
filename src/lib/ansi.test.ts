import { describe, expect, it } from "vitest";
import { openEscapeSequence, stripAnsi } from "#lib/ansi";
import { computed } from "#test/quick";

describe("stripAnsi", () => {
  it("removes SGR colour codes", () => {
    expect(stripAnsi("\u001b[1;31merror\u001b[0m: failed")).toBe("error: failed");
  });

  it("removes cursor movement and erase sequences", () => {
    expect(stripAnsi("\u001b[2K\u001b[1Gdone")).toBe("done");
  });

  it("removes OSC sequences ended by BEL or ST (window titles, hyperlinks)", () => {
    expect(stripAnsi("\u001b]0;title\u0007a\u001b]8;;https://x\u001b\\b")).toBe("ab");
  });

  it("removes 8-bit CSI and two-character ESC sequences", () => {
    expect(stripAnsi("\u009b32mok\u001b=\u001b>\u001b7")).toBe("ok");
  });

  it("normalises CRLF to LF and leaves plain text alone", () => {
    expect(stripAnsi("line 1\r\nline 2\n")).toBe("line 1\nline 2\n");
  });

  it.each([
    ["tput sgr0 (charset designation, then SGR reset)", "ok\u001b(B\u001b[mdone", "okdone"],
    [
      "cursor movement, positioning and DEC private modes",
      "\u001b[2A\u001b[10;20H\u001b[?25lx\u001b[?25h\u001b[3J",
      "x",
    ],
    [
      "SGR with colon sub-parameters (truecolour, curly underline)",
      "\u001b[38:2::255:0:0mred\u001b[4:3mcurly\u001b[0m",
      "redcurly",
    ],
    [
      "an OSC 8 hyperlink ended by BEL",
      "see \u001b]8;;https://example.com/a?b=c\u0007the docs\u001b]8;;\u0007.",
      "see the docs.",
    ],
    [
      "an OSC 8 hyperlink ended by ST",
      "see \u001b]8;id=1;https://example.com\u001b\\the docs\u001b]8;;\u001b\\.",
      "see the docs.",
    ],
    ["an OSC 52 clipboard write", "\u001b]52;c;aGVsbG8=\u0007after", "after"],
    ["a DCS request (DECRQSS) ended by ST", '\u001bP$q"p\u001b\\ok', "ok"],
    ["a DCS whose data holds a BEL, ended by ST", '\u001bP1$r0"p\u0007x\u001b\\ok', "ok"],
    ["an APC (kitty graphics) ended by ST", "\u001b_Gf=24,a=T;AAAA\u001b\\img", "img"],
    ["SOS and PM strings ended by ST", "a\u001bXsos\u001b\\b\u001b^pm\u001b\\c", "abc"],
    [
      "charset designations (G0 to G3, UTF-8 select, DEC line drawing)",
      "\u001b(0lqk\u001b(B\u001b)0\u001b*B\u001b+A\u001b%G\u001b#8|",
      "lqk|",
    ],
    ["ESC 7 and ESC 8 (save and restore cursor)", "\u001b7saved\u001b8", "saved"],
    ["reverse index, keypad modes and a full reset", "\u001bM\u001b=\u001b>\u001bcx", "x"],
    [
      "bracketed paste mode and its markers",
      "\u001b[?2004h\u001b[200~pasted\u001b[201~\u001b[?2004l",
      "pasted",
    ],
    ["an OSC cut short by the next escape", "\u001b]0;title\u001b[1mbold", "bold"],
    ["an OSC cancelled by CAN", "a\u001b]0;title\u0018b", "ab"],
    ["an OSC cut short by an 8-bit CSI", "\u001b]0;title\u009b31mred", "red"],
    ["a DEL inside a CSI", "\u001b[3\u007f1mx", "x"],
    ["a CSI around a newline, which xterm.js runs, keeping it", "a\u001b[1\n;2mb", "a\nb"],
    ["a CSI around a BEL and an EM, keeping both", "a\u001b[3\u00071\u0019mb", "a\u0007\u0019b"],
    ["a two-character escape around a newline, keeping it", "a\u001b\n7b", "a\nb"],
    ["a charset designation around a newline, keeping it", "a\u001b(\nBb", "a\nb"],
    [
      "a charset designation around a BEL and an EM after its ESC, keeping both",
      "a\u001b\u0007\u0019(Bb",
      "a\u0007\u0019b",
    ],
    ["a DEL after an ESC and inside a charset designation", "a\u001b\u007f(\u007fBb", "ab"],
    ["a CSI whose ESC and [ a newline separates, keeping it", "a\u001b\n[31mb", "a\nb"],
    ["an OSC whose ESC and ] a newline separates, keeping it", "a\u001b\n]0;title\u0007b", "a\nb"],
    ["a DCS whose ESC and P a tab separates, keeping it", "a\u001b\tP$q\u001b\\b", "a\tb"],
    ["8-bit CSI, OSC, DCS and ST", "\u009b1mbold\u009d0;title\u009c \u0090q\u009cend", "bold end"],
    ["a stray ESC before a complete sequence", "\u001b\u001b[31mx", "x"],
    [
      "a stray ST, as a tmux passthrough leaves",
      "a\u001bPtmux;\u001b\u001b]52;c;Zm9v\u0007\u001b\\b",
      "ab",
    ],
    ["a lone ST", "a\u001b\\b", "ab"],
    ["a CSI cut short by the next escape", "\u001b[38;5\u001b[0mx", "x"],
    ["a charset designation cancelled by SUB", "a\u001b(\u001ab", "ab"],
    ["an unterminated OSC at the end", "before\u001b]8;;https://example.com/pa", "before"],
    ["an unterminated CSI at the end", "before\u001b[38;5", "before"],
    ["an unterminated DCS at the end", "before\u001bP$q", "before"],
    ["an unfinished charset designation at the end", "before\u001b(", "before"],
    ["a lone ESC at the end", "before\u001b", "before"],
  ])("removes %s", (_name, input, visible) => {
    expect(stripAnsi(input)).toBe(visible);
  });

  describe("a non-ASCII character", () => {
    const ESC = String.fromCodePoint(0x1b);
    const PM_8BIT = String.fromCodePoint(0x9e);
    const E_ACUTE = String.fromCodePoint(0xe9);
    const REPLACEMENT = String.fromCodePoint(0xfffd);
    const EMOJI = String.fromCodePoint(0x1f600);

    it("ends a PM and goes with it, as xterm.js drops it", () => {
      expect(stripAnsi(`${ESC}^ab${E_ACUTE} cd`)).toBe(" cd");
    });

    it("ends a DCS header and goes with it", () => {
      expect(stripAnsi(`${ESC}P${E_ACUTE}cd`)).toBe("cd");
    });

    it.each([
      ["an SOS", `${ESC}X${REPLACEMENT}cd`],
      ["an 8-bit PM", `${PM_8BIT}ab${E_ACUTE}cd`],
      ["a DCS after its parameters, a surrogate pair whole", `${ESC}P1;2${EMOJI}cd`],
      ["a DCS after its intermediate", `${ESC}P$${REPLACEMENT}cd`],
      ["an APC header", `${ESC}_${E_ACUTE}cd`],
      ["an APC after its intermediates", `${ESC}_ !${REPLACEMENT}cd`],
    ])("ends %s", (_name, input) => {
      expect(stripAnsi(input)).toBe("cd");
    });

    it.each([
      ["a DCS's data", `${ESC}Pq${E_ACUTE}data${ESC}\\ok`],
      ["an APC's data", `${ESC}_G${E_ACUTE}${ESC}\\ok`],
      ["an OSC", `${ESC}]0;${E_ACUTE}${ESC}\\ok`],
    ])("stays inside %s", (_name, input) => {
      expect(stripAnsi(input)).toBe("ok");
    });

    it("ends a DCS whose header xterm.js ignores to its end, showing the rest", () => {
      // xterm.js shows only `ok`; ending early shows a fragment and never loses text.
      expect(stripAnsi(`${ESC}P?<${E_ACUTE}cd${ESC}\\ok`)).toBe("cdok");
    });
  });

  it("keeps controls that are not part of an escape sequence, for the preview to spell out", () => {
    expect(stripAnsi("a\u0007b\rc\u0085d")).toBe("a\u0007b\rc\u0085d");
  });

  it("strips 1 MB sequences in linear time", () => {
    const body = "a".repeat(1_000_000);
    const start = computed();
    expect(stripAnsi(`x\u001b]0;${body}`)).toBe("x");
    expect(stripAnsi(`x\u001bP${body}`)).toBe("x");
    expect(stripAnsi(`x\u001b[${"1;".repeat(500_000)}`)).toBe("x");
    expect(stripAnsi(`x${"\u001b]".repeat(500_000)}`)).toBe("x");
    expect(stripAnsi(`${"\u001b[1".repeat(300_000)}\u001b[mx`)).toBe("x");
    expect(stripAnsi(`x\u001b(${"\n".repeat(500_000)}`)).toBe(`x${"\n".repeat(500_000)}`);
    expect(stripAnsi(`x${"\u001b\n".repeat(500_000)}`)).toBe(`x${"\n".repeat(500_000)}`);
    // A linear scan takes a few hundred milliseconds, and about three times that under coverage on a
    // shared CI runner; a quadratic one walks on the order of 10^11 code units and takes minutes.
    expect(computed() - start).toBeLessThan(5000);
  });
});

describe("openEscapeSequence", () => {
  const ESC = String.fromCodePoint(0x1b);
  const BEL = String.fromCodePoint(0x07);
  const LF = String.fromCodePoint(0x0a);
  const CSI_8BIT = String.fromCodePoint(0x9b);
  const NEL = String.fromCodePoint(0x85);

  it.each([
    ["an OSC waiting for its terminator", `a${ESC}]0;title`, `${ESC}]`],
    ["a CSI without its final byte", `a${ESC}[31`, `${ESC}[`],
    ["an ESC alone", `a${ESC}`, ESC],
    ["a charset designation without its final byte, its gap left out", `a${ESC}${LF}(`, `${ESC}(`],
    ["a DCS cut inside its ST, as the ESC alone", `${ESC}Pdata${ESC}`, ESC],
    ["an 8-bit CSI without its final byte", `a${CSI_8BIT}31`, CSI_8BIT],
  ])("names the opener of %s", (_, text, opener) => {
    expect(openEscapeSequence(text)).toBe(opener);
  });

  it.each([
    ["an OSC ended by its terminator", `${ESC}]0;title${BEL}`],
    ["a complete CSI", `a${ESC}[31m`],
    ["a two-character escape", `${ESC}7`],
    ["a C1 control that opens no sequence", `a${NEL}`],
    ["a PM a non-ASCII character ended", `${ESC}^ab${String.fromCodePoint(0xe9)}`],
    ["text without an escape", "plain"],
  ])("is undefined for text that ends after %s", (_, text) => {
    expect(openEscapeSequence(text)).toBeUndefined();
  });
});
