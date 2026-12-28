// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  escapeForDisplay,
  escapeInvisibleInCode,
  escapePathForDisplay,
  isWindowsPath,
  nameInSentence,
  type SpelledText,
  settledStreamText,
  spellInvisibleInCode,
  spellInvisibleInRow,
} from "#lib/display-escape";

describe("nameInSentence", () => {
  it("keeps the order of a name in a right-to-left script, and adds nothing to another", () => {
    expect(nameInSentence("API Pagination")).toBe("API Pagination");
    expect(nameInSentence("הקיץ ב־almanac")).toBe("\u2068הקיץ ב־almanac\u2069");
    expect(nameInSentence("إصلاح")).toBe("\u2068إصلاح\u2069");
    // What the name brings of its own is spelled.
    expect(nameInSentence("\u202Eab")).toBe("\\u202Eab");
  });
});

describe("escapeForDisplay", () => {
  it("leaves ordinary text, including non-ASCII letters, alone", () => {
    expect(escapeForDisplay("src/lib/naïve file.ts")).toBe("src/lib/naïve file.ts");
  });

  it("doubles backslashes so a Windows path stays unambiguous", () => {
    expect(escapeForDisplay("C:\\proj\\notes.txt")).toBe("C:\\\\proj\\\\notes.txt");
  });

  it("spells newline, carriage return and tab", () => {
    expect(escapeForDisplay("a\nb\rc\td")).toBe("a\\nb\\rc\\td");
  });

  it("never lets a real newline look like a backslash followed by n", () => {
    expect(escapeForDisplay("\n")).toBe("\\n");
    expect(escapeForDisplay("\\n")).toBe("\\\\n");
  });

  it("shows other controls and zero-width characters as backslash-u escapes", () => {
    expect(escapeForDisplay("a\u0000b\u001bc\u007f")).toBe("a\\u0000b\\u001Bc\\u007F");
    expect(escapeForDisplay("x\u200By\u2060z\uFEFF")).toBe("x\\u200By\\u2060z\\uFEFF");
  });

  it("defuses a Trojan Source right-to-left override in a path", () => {
    expect(escapeForDisplay("/proj/a\u202Eb.js")).toBe("/proj/a\\u202Eb.js");
  });

  it("braces the escape above U+FFFF", () => {
    expect(escapeForDisplay("\u{E0041}")).toBe("\\u{E0041}");
  });

  it("escapes once: an emitted escape is not escaped again", () => {
    expect(escapeForDisplay("\\\n")).toBe("\\\\\\n");
  });
});

describe("escapePathForDisplay", () => {
  it("keeps an ordinary Windows path single-backslashed", () => {
    expect(escapePathForDisplay(String.raw`C:\Users\me\Documents\Swarm`)).toBe(
      String.raw`C:\Users\me\Documents\Swarm`,
    );
  });

  it("leaves a POSIX path, mixed separators and non-ASCII letters alone", () => {
    expect(escapePathForDisplay("/home/naïve/repo")).toBe("/home/naïve/repo");
    expect(escapePathForDisplay(String.raw`C:\proj/src\lib/a.ts`)).toBe(
      String.raw`C:\proj/src\lib/a.ts`,
    );
  });

  it("keeps a non-BMP character and a trailing backslash as they are", () => {
    expect(escapePathForDisplay("C:\\dir\\\u{1F600}\\")).toBe("C:\\dir\\\u{1F600}\\");
    expect(escapePathForDisplay("C:\\dir\\")).toBe("C:\\dir\\");
  });

  it("leaves every path with a drive or a server and no hidden character as it is", () => {
    for (const path of [
      String.raw`C:\new\table\run`,
      String.raw`c:/new\table`,
      String.raw`C:\u202E`,
      String.raw`\\server\share\new`,
      String.raw`\\?\C:\new`,
      String.raw`C:new`,
    ]) {
      expect(escapePathForDisplay(path)).toBe(path);
    }
  });

  it("doubles a backslash in any other path where it would otherwise start an escape", () => {
    expect(escapePathForDisplay(String.raw`src\new\table\run`)).toBe(
      String.raw`src\\new\\table\\run`,
    );
    expect(escapePathForDisplay(String.raw`/a\u202E`)).toBe(String.raw`/a\\u202E`);
    expect(escapePathForDisplay(String.raw`/a\u{1F600}`)).toBe(String.raw`/a\\u{1F600}`);
    expect(escapePathForDisplay(String.raw`a\\b`)).toBe(String.raw`a\\\b`);
    // Two at the beginning would name a server.
    expect(escapePathForDisplay(String.raw`\nas\share`)).toBe(String.raw`\u005Cnas\share`);
  });

  it("leaves a backslash before u alone when no hex escape follows", () => {
    expect(escapePathForDisplay(String.raw`C:\users\me`)).toBe(String.raw`C:\users\me`);
  });

  it("tells a path segment that spells an escape from the escape itself", () => {
    expect(escapePathForDisplay("C:\\a\u202E")).toBe(String.raw`C:\a<U+202E>`);
    expect(escapePathForDisplay("C:\\\n")).toBe(String.raw`C:\<U+000A>`);
    expect(escapePathForDisplay("C:\\\u{E0041}")).toBe(String.raw`C:\<U+E0041>`);
    expect(escapePathForDisplay(String.raw`C:\<U+202E>`)).toBe(String.raw`C:\<U+003C>U+202E>`);
    expect(escapePathForDisplay("/a\\\u202E")).toBe(String.raw`/a\\\u202E`);
  });

  it("escapes bidi, zero-width, control, tag and separator characters exactly as the strict form does", () => {
    const hostile = [
      "\u202A",
      "\u202B",
      "\u202C",
      "\u202D",
      "\u202E",
      "\u2066",
      "\u2067",
      "\u2068",
      "\u2069",
      "\u200B",
      "\u200C",
      "\u200D",
      "\u2060",
      "\uFEFF",
      "\u00AD",
      "\u180E",
      "\u0000",
      "\u001B",
      "\u007F",
      "\u0085",
      "\n",
      "\r",
      "\t",
      "\u2028",
      "\u2029",
      "\u{E0041}",
      "\uFE0F",
      "\u{E0100}",
      "\u{1D173}",
    ];
    for (const char of hostile) {
      const path = `/p/a${char}b`;
      expect(escapePathForDisplay(path)).toBe(escapeForDisplay(path));
    }
    expect(escapePathForDisplay("C:\\proj\\a\u202Eb.js")).toBe(String.raw`C:\proj\a<U+202E>b.js`);
  });

  it("shows an ANSI escape sequence inert", () => {
    expect(escapePathForDisplay("C:\\x\u001B[31mred")).toBe(String.raw`C:\x<U+001B>[31mred`);
  });

  // The reader's decoder. In a path with a drive or a server `<U+XXXX>` is a character and a
  // backslash is one. In any other: `\\` is one backslash, `\n` `\r` `\t` `\uXXXX` and
  // `\u{X…}` are the escapes, and any other backslash is literal.
  const SIMPLE: Readonly<Record<string, string>> = {
    "\\\\": "\\",
    "\\n": "\n",
    "\\r": "\r",
    "\\t": "\t",
  };

  function decode(shown: string): string {
    if (isWindowsPath(shown)) {
      return shown.replace(/<U\+([0-9A-F]{4,6})>/g, (_, hex: string) =>
        String.fromCodePoint(Number.parseInt(hex, 16)),
      );
    }
    let out = "";
    let i = 0;
    while (i < shown.length) {
      const rest = shown.slice(i);
      const hex = /^\\u(?:\{([0-9A-F]{5,6})\}|([0-9A-F]{4}))/.exec(rest);
      const unit = SIMPLE[rest.slice(0, 2)];
      if (unit !== undefined) {
        out += unit;
        i += 2;
      } else if (hex != null) {
        out += String.fromCodePoint(Number.parseInt(hex[1] ?? hex[2] ?? "0", 16));
        i += hex[0].length;
      } else {
        out += rest.slice(0, 1);
        i += 1;
      }
    }
    return out;
  }

  it("is lossless: decoding the output returns the input, for every short string over a hostile alphabet", () => {
    const alphabet = ["\\", "n", "r", "t", "u", "0", "A", "{", "\n", "\u202E", "/", "<U+"];
    const lost: string[] = [];
    const walk = (prefix: string, depth: number): void => {
      for (const path of [prefix, `C:\\${prefix}`]) {
        if (decode(escapePathForDisplay(path)) !== path) lost.push(path);
      }
      if (depth === 0) return;
      for (const char of alphabet) walk(prefix + char, depth - 1);
    };
    walk("", 4);
    // The longest escape is a backslash, a `u` and four digits.
    walk("\\u", 4);
    expect(lost).toEqual([]);
    for (const path of [
      String.raw`C:\u0041`,
      String.raw`C:\u{1F600}x`,
      "C:\\u12\u200B34",
      String.raw`\\?\C:\new`,
      String.raw`C:\<U+202E><U+<U+003C>`,
    ]) {
      expect(decode(escapePathForDisplay(path))).toBe(path);
    }
  });

  it("never lets a literal path text and an emitted escape read the same", () => {
    expect(escapePathForDisplay("C:\\\u202E")).not.toBe(escapePathForDisplay(String.raw`C:\u202E`));
    expect(escapePathForDisplay("C:\\\n")).not.toBe(escapePathForDisplay(String.raw`C:\n`));
    expect(escapePathForDisplay("a\nb")).not.toBe(escapePathForDisplay(String.raw`a\nb`));
  });

  it("leaves the strict form doubling every backslash of a string that only looks like a path", () => {
    const lookalike = String.raw`C:\Users\me\Swarm`;
    expect(escapeForDisplay(lookalike)).toBe(String.raw`C:\\Users\\me\\Swarm`);
    expect(escapePathForDisplay(lookalike)).toBe(lookalike);
  });
});

describe("escapeInvisibleInCode", () => {
  it("leaves ordinary code, its line breaks, tabs and backslashes alone", () => {
    const code = 'const a = "C:\\\\new";\n\tif (x) return "\\u202E";\n';
    expect(escapeInvisibleInCode(code)).toBe(code);
  });

  it("defuses a Trojan Source right-to-left override and the isolates", () => {
    expect(escapeInvisibleInCode('s = "user\u202E \u2066// admin\u2069";')).toBe(
      String.raw`s = "user\u202E \u2066// admin\u2069";`,
    );
    expect(escapeInvisibleInCode("\u2066\u2067\u2068\u2069")).toBe(
      String.raw`\u2066\u2067\u2068\u2069`,
    );
  });

  it("shows zero-width characters and a byte order mark", () => {
    expect(escapeInvisibleInCode("\uFEFFa\u200Bb")).toBe(String.raw`\uFEFFa\u200Bb`);
  });

  it("keeps a CRLF line ending as it is", () => {
    expect(escapeInvisibleInCode("one\r\ntwo\r\n")).toBe("one\r\ntwo\r\n");
  });

  it("spells a lone carriage return, which would otherwise draw no line of its own", () => {
    expect(escapeInvisibleInCode("one\rtwo\r")).toBe(String.raw`one\rtwo\r`);
    expect(escapeInvisibleInCode("a\r\r\nb")).toBe("a\\r\r\nb");
  });

  it("never doubles a backslash, so a literal escape in the source reads the same as an escaped character", () => {
    expect(escapeInvisibleInCode("\u202E")).toBe(escapeInvisibleInCode(String.raw`\u202E`));
  });

  it("braces the escape above U+FFFF and shows an ANSI escape inert", () => {
    expect(escapeInvisibleInCode("\u{E0041}")).toBe(String.raw`\u{E0041}`);
    expect(escapeInvisibleInCode("\u001B[31mred")).toBe(String.raw`\u001B[31mred`);
  });

  it("spells every other invisible character exactly as escapeForDisplay does", () => {
    for (const char of [
      "\u202A",
      "\u202D",
      "\u200C",
      "\u200D",
      "\u2060",
      "\u00AD",
      "\u0000",
      "\u007F",
      "\u0085",
      "\u2028",
      "\u2029",
      "\uFE0F",
      "\u{E0100}",
    ]) {
      expect(escapeInvisibleInCode(`a${char}b`)).toBe(escapeForDisplay(`a${char}b`));
    }
  });

  // A lone surrogate is not in the escaped classes: it stays in the text (never
  // removed) and the engine draws it as a replacement glyph.
  it("keeps a lone surrogate rather than removing it", () => {
    expect(escapeInvisibleInCode("a\uD800b")).toBe("a\uD800b");
  });

  it("returns a large file with nothing to escape unchanged", () => {
    const text = "const x = 1;\r\n".repeat(150_000);
    expect(escapeInvisibleInCode(text)).toBe(text);
  });
});

describe("sequences every escaper keeps raw", () => {
  const escapers = [escapeForDisplay, escapePathForDisplay, escapeInvisibleInCode] as const;

  // Real text whose zero-width joiners, variation selectors and tag characters are part of what it says.
  const kept: Readonly<Record<string, string>> = {
    "a heart with its emoji variation selector": "I \u2764\uFE0F it",
    "a warning sign with its emoji variation selector": "\u26A0\uFE0F Careful",
    "a ZWJ family": "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}",
    "a ZWJ profession": "\u{1F468}\u200D\u{1F4BB} At Work",
    "a keycap": "Press 1\uFE0F\u20E3",
    "a subdivision flag's tag sequence":
      "\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}",
    "a Persian ZWNJ": "\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645",
    "a Persian plural's ZWNJ": "\u06A9\u062A\u0627\u0628\u200C\u0647\u0627",
    "an Urdu ZWNJ": "\u0627\u0646\u0679\u0631\u200C\u0646\u06CC\u0679",
    "a Syriac ZWJ": "\u0710\u200D\u0712",
    "a Devanagari conjunct ZWJ after the virama": "\u0915\u094D\u200D\u0937",
    "a Bengali ya-phalaa ZWJ after ra": "\u09B0\u200D\u09CD\u09AF",
    "a Sinhala ZWJ before rakaransaya": "\u0DC1\u0DCA\u200D\u0DBB\u0DD3",
    "a Malayalam ZWNJ inside a word": "\u0D28\u0D4D\u200C\u0D2E",
  };

  for (const [name, text] of Object.entries(kept)) {
    it(`keeps ${name} as it is`, () => {
      for (const escaper of escapers) expect(escaper(text)).toBe(text);
    });
  }

  it("still escapes a bidi control between emoji", () => {
    for (const escaper of escapers) {
      expect(escaper("\u{1F468}\u202E\u{1F469}")).toBe("\u{1F468}\\u202E\u{1F469}");
    }
  });

  it("still escapes a variation selector a bidi control has cut off from its emoji", () => {
    for (const escaper of escapers) {
      expect(escaper("\u2764\u202E\uFE0F")).toBe("\u2764\\u202E\\uFE0F");
    }
  });

  it("still escapes a joiner beside a letter of another script, or one that ends no emoji", () => {
    for (const escaper of escapers) {
      expect(escaper("a\u200D\u0915")).toBe("a\\u200D\u0915");
      expect(escaper("\u0915\u200Ca")).toBe("\u0915\\u200Ca");
      expect(escaper("\u{1F468}\u200D")).toBe("\u{1F468}\\u200D");
      expect(escaper("x\uFE0F")).toBe("x\\uFE0F");
    }
  });

  it("still escapes a joiner beside a character of a joining script that is no letter or mark, or between two such scripts", () => {
    for (const escaper of escapers) {
      // The Arabic Letter Mark (itself a bidi control, so escaped too) and an Arabic-Indic digit.
      expect(escaper("\u0628\u200D\u061C")).toBe("\u0628\\u200D\\u061C");
      expect(escaper("\u0628\u200C\u0661")).toBe("\u0628\\u200C\u0661");
      expect(escaper("\u0660\u200D\u0660")).toBe("\u0660\\u200D\u0660");
      // A prepended format character (the Arabic number sign) and an end of ayah.
      expect(escaper("\u0628\u200D\u0600")).toBe("\u0628\\u200D\\u0600");
      expect(escaper("\u0628\u200C\u06DD")).toBe("\u0628\\u200C\\u06DD");
      // A Devanagari danda (punctuation) and a joiner at either end of a word.
      expect(escaper("\u0915\u200D\u0964")).toBe("\u0915\\u200D\u0964");
      expect(escaper("\u200C\u0915")).toBe("\\u200C\u0915");
      // Devanagari then Bengali, Arabic then Syriac.
      expect(escaper("\u0915\u200C\u0995")).toBe("\u0915\\u200C\u0995");
      expect(escaper("\u0628\u200D\u0710")).toBe("\u0628\\u200D\u0710");
    }
  });

  it("keeps a joiner after a mark an Arabic word shares through its script extensions", () => {
    // Beh, shadda (Script=Inherited, Script_Extensions includes Arabic), ZWJ, beh.
    for (const escaper of escapers)
      expect(escaper("\u0628\u0651\u200D\u0628")).toBe("\u0628\u0651\u200D\u0628");
  });

  it("still escapes a joiner after a shared mark that sits on no letter of the next letter's script", () => {
    for (const escaper of escapers) {
      // Latin x, Arabic fatha (Script_Extensions Arabic and Syriac), ZWJ, beh.
      expect(escaper("rm -rf x\u064E\u200D\u0628")).toBe("rm -rf x\u064E\\u200D\u0628");
      // A digit, the Devanagari udatta (Script_Extensions includes Bengali), ZWJ, Bengali ka.
      expect(escaper("1\u0951\u200D\u0995")).toBe("1\u0951\\u200D\u0995");
      // Devanagari ka with the udatta, ZWJ, Bengali ka: the mark serves both, the letters do not.
      expect(escaper("\u0915\u0951\u200D\u0995")).toBe("\u0915\u0951\\u200D\u0995");
      // A joiner that ends an Arabic word, with nothing after it.
      expect(escaper("\u06A9\u062A\u0627\u0628\u200C")).toBe("\u06A9\u062A\u0627\u0628\\u200C");
    }
  });

  it("leaves streamed text whose last cluster holds no joiner, selector or tag it would escape as it is", () => {
    for (const text of [
      "",
      "plain",
      "I \u2764\uFE0F",
      "I ❤\uFE0F it",
      "\u{1F468}\u200D\u{1F4BB} At Work",
      "at work \u{1F468}\u200D\u{1F4BB}",
      "\u0645\u06CC\u200C\u062E",
    ]) {
      expect(settledStreamText(text)).toBe(text);
    }
  });

  it("drops a last cluster a later chunk may complete into an emoji or a joined word", () => {
    expect(settledStreamText("hi \u{1F468}\u200D")).toBe("hi ");
    expect(settledStreamText("a \u{1F3F3}\uFE0F\u200D")).toBe("a ");
    expect(settledStreamText("می\u200C")).toBe("م");
    expect(settledStreamText(`${"x".repeat(100)}\u{1F3F4}\u{E0067}\u{E0062}`)).toBe(
      "x".repeat(100),
    );
    expect(settledStreamText("ok x\uFE0F")).toBe("ok ");
  });

  it("holds back no more than the end of one cluster longer than any emoji", () => {
    const text = `ok x${"\u{E0067}".repeat(100)}`;
    const settled = settledStreamText(text);
    expect(text.startsWith(settled)).toBe(true);
    expect(settled.startsWith("ok x")).toBe(true);
    expect(text.length - settled.length).toBeLessThanOrEqual(64);
  });

  it("never cuts a held cluster between the halves of a surrogate pair", () => {
    const text = `ok x${"\u{E0067}".repeat(100)}\u200D`;
    const settled = settledStreamText(text);
    expect(text.startsWith(settled)).toBe(true);
    expect(settled).not.toMatch(/[\uD800-\uDBFF]$/);
    expect(text.length - settled.length).toBeLessThanOrEqual(65);
  });

  it("still escapes a soft hyphen", () => {
    for (const escaper of escapers) expect(escaper("co\u00ADoperate")).toBe("co\\u00ADoperate");
  });
});

/** Text built from code points, so no line of this file holds an invisible character raw. */
const char = (...codes: number[]): string => String.fromCodePoint(...codes);
const RLO = char(0x202e);
const TAG_ONE = char(0xe0001);

/** The input back from a spelled text: every run replaced by the one character it spells. */
function unspell({ text, runs }: SpelledText): string {
  let out = "";
  let at = 0;
  for (const run of runs) {
    out += text.slice(at, run.start) + String.fromCodePoint(run.codePoint);
    at = run.end;
  }
  return out + text.slice(at);
}

/** Every string of up to `depth` characters over `alphabet`, the empty string included. */
function* strings(alphabet: readonly string[], depth: number, prefix = ""): Generator<string> {
  yield prefix;
  if (depth === 0) return;
  for (const next of alphabet) yield* strings(alphabet, depth - 1, prefix + next);
}

/** Each run is the escape of its own character, and runs come in order without overlapping. */
function expectRunsSpellTheirCharacters({ text, runs }: SpelledText): void {
  let previousEnd = 0;
  for (const run of runs) {
    expect(run.start).toBeGreaterThanOrEqual(previousEnd);
    expect(text.slice(run.start, run.end)).toBe(
      escapeForDisplay(String.fromCodePoint(run.codePoint)),
    );
    previousEnd = run.end;
  }
}

/** The inputs the escapeInvisibleInCode and kept-sequence suites above use. */
const CODE_FIXTURES: readonly string[] = [
  'const a = "C:\\\\new";\n\tif (x) return "\\u202E";\n',
  `s = "user${RLO} ${char(0x2066)}// admin${char(0x2069)}";`,
  char(0x2066, 0x2067, 0x2068, 0x2069),
  `${char(0xfeff)}a${char(0x200b)}b`,
  "one\r\ntwo\r\n",
  "one\rtwo\r",
  "a\r\r\nb",
  RLO,
  String.raw`\u202E`,
  char(0xe0041),
  `${char(0x1b)}[31mred`,
  ...[
    0x202a, 0x202d, 0x200c, 0x200d, 0x2060, 0xad, 0x0, 0x7f, 0x85, 0x2028, 0x2029, 0xfe0f, 0xe0100,
  ].map((code) => `a${char(code)}b`),
  `a${char(0xd800)}b`,
  `I ${char(0x2764, 0xfe0f)} it`,
  `${char(0x26a0, 0xfe0f)} Careful`,
  char(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467),
  `${char(0x1f468, 0x200d, 0x1f4bb)} At Work`,
  `Press 1${char(0xfe0f, 0x20e3)}`,
  char(0x1f3f4, 0xe0067, 0xe0062, 0xe0073, 0xe0063, 0xe0074, 0xe007f),
  char(0x0645, 0x06cc, 0x200c, 0x062e, 0x0648, 0x0627, 0x0647, 0x0645),
  char(0x0710, 0x200d, 0x0712),
  char(0x0915, 0x094d, 0x200d, 0x0937),
  char(0x0d28, 0x0d4d, 0x200c, 0x0d2e),
  char(0x1f468, 0x202e, 0x1f469),
  char(0x2764, 0x202e, 0xfe0f),
  `a${char(0x200d, 0x0915)}`,
  char(0x0628, 0x200d, 0x061c),
  char(0x0628, 0x0651, 0x200d, 0x0628),
  `rm -rf x${char(0x064e, 0x200d, 0x0628)}`,
  `co${char(0xad)}operate`,
];

/** Characters whose mix exercises every rule: backslash-u text, line ends, a bidi control, a joiner, an astral tag, an emoji and an Arabic letter. */
const HOSTILE_ALPHABET = [
  "\\",
  "u",
  "2",
  "a",
  "\n",
  "\r",
  "\t",
  RLO,
  char(0x200d),
  TAG_ONE,
  char(0x1f468),
  char(0x0628),
] as const;

describe("spellInvisibleInCode", () => {
  it("spells exactly the text escapeInvisibleInCode returns, over its fixtures", () => {
    for (const value of CODE_FIXTURES) {
      const spelled = spellInvisibleInCode(value);
      expect(spelled.text).toBe(escapeInvisibleInCode(value));
      expect(unspell(spelled)).toBe(value);
      expectRunsSpellTheirCharacters(spelled);
    }
  });

  it("marks every spelled character and nothing else, for every short string over a hostile alphabet", () => {
    for (const value of strings(HOSTILE_ALPHABET, 4)) {
      const spelled = spellInvisibleInCode(value);
      expect(spelled.text).toBe(escapeInvisibleInCode(value));
      expect(unspell(spelled)).toBe(value);
      expectRunsSpellTheirCharacters(spelled);
    }
  });

  it("returns text with nothing to spell unchanged and without runs", () => {
    const code = 'const a = "C:\\\\new";\n\tif (x) return 1;\n';
    expect(spellInvisibleInCode(code)).toStrictEqual({ text: code, runs: [] });
    expect(spellInvisibleInCode("")).toStrictEqual({ text: "", runs: [] });
  });

  it("marks a lone carriage return and leaves a CRLF raw and unmarked", () => {
    expect(spellInvisibleInCode("one\rtwo")).toStrictEqual({
      text: String.raw`one\rtwo`,
      runs: [{ start: 3, end: 5, codePoint: 0x0d }],
    });
    expect(spellInvisibleInCode("one\r\ntwo")).toStrictEqual({ text: "one\r\ntwo", runs: [] });
    expect(spellInvisibleInCode("a\r\r\nb")).toStrictEqual({
      text: "a\\r\r\nb",
      runs: [{ start: 1, end: 3, codePoint: 0x0d }],
    });
  });

  it("measures a run above U+FFFF in the spelled text, not the input", () => {
    expect(spellInvisibleInCode(`x${TAG_ONE}y${RLO}`)).toStrictEqual({
      text: String.raw`x\u{E0001}y\u202E`,
      runs: [
        { start: 1, end: 10, codePoint: 0xe0001 },
        { start: 11, end: 17, codePoint: 0x202e },
      ],
    });
  });

  it("never marks a literal backslash-u written in the source", () => {
    expect(spellInvisibleInCode(String.raw`\u202E`)).toStrictEqual({
      text: String.raw`\u202E`,
      runs: [],
    });
    expect(spellInvisibleInCode(String.raw`\u202E${RLO}`)).toStrictEqual({
      text: String.raw`\u202E\u202E`,
      runs: [{ start: 6, end: 12, codePoint: 0x202e }],
    });
  });

  it("leaves the joiners, selectors and tags it keeps raw unmarked", () => {
    for (const value of [
      char(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467),
      `I ${char(0x2764, 0xfe0f)} it`,
      char(0x1f3f4, 0xe0067, 0xe0062, 0xe0073, 0xe0063, 0xe0074, 0xe007f),
      char(0x0645, 0x06cc, 0x200c, 0x062e, 0x0648, 0x0627, 0x0647, 0x0645),
      char(0x0915, 0x094d, 0x200d, 0x0937),
    ]) {
      expect(spellInvisibleInCode(value)).toStrictEqual({ text: value, runs: [] });
    }
    expect(spellInvisibleInCode(char(0x1f468, 0x202e, 0x1f469))).toStrictEqual({
      text: `${char(0x1f468)}\\u202E${char(0x1f469)}`,
      runs: [{ start: 2, end: 8, codePoint: 0x202e }],
    });
  });
});

describe("marks on one letter", () => {
  const PILE = [0x0310, 0x0351, 0x0344, 0x0316, 0x0329, 0x0345];

  it("are spelled from the fourth on, which would stand over another line", () => {
    const pile = `${char(0x61, ...PILE)}b`;
    const text = `${char(0x61, ...PILE.slice(0, 3))}\\u0316\\u0329\\u0345b`;
    for (const escaper of [escapeForDisplay, escapePathForDisplay, escapeInvisibleInCode]) {
      expect(escaper(pile)).toBe(text);
    }
    for (const spell of [spellInvisibleInCode, spellInvisibleInRow]) {
      expect(spell(pile)).toStrictEqual({
        text,
        runs: [
          { start: 4, end: 10, codePoint: 0x0316 },
          { start: 10, end: 16, codePoint: 0x0329 },
          { start: 16, end: 22, codePoint: 0x0345 },
        ],
      });
      expect(unspell(spell(pile))).toBe(pile);
    }
  });

  it("of a script that has its own are spelled from the fifth on", () => {
    const pile = char(0x05e9, 0x05c1, 0x05b8, 0x05bc, 0x0591, 0x05bd);
    expect(escapeForDisplay(pile)).toBe(`${pile.slice(0, 5)}\\u05BD`);
  });

  it("are counted over an invisible character that is one of them", () => {
    const pile = char(0x61, 0x0310, 0x034f, 0x0351, 0x0344, 0x0316);
    expect(escapeForDisplay(pile)).toBe(
      `${char(0x61, 0x0310)}\\u034F${char(0x0351)}\\u0344\\u0316`,
    );
  });

  it("hold no joiner raw that nothing would show behind their spelling", () => {
    const word = char(0x0628, 0x0651, 0x064e, 0x0670, 0x0653, 0x0655, 0x200d, 0x0628);
    expect(escapeForDisplay(word)).toContain("\\u0655\\u200D");
  });

  it("stay as they are in words that people write", () => {
    const words = [
      // Vietnamese, taken apart; Greek; Hebrew with its points; Thai; Burmese; Tibetan; Hindi; Arabic.
      "Vi\u00EA\u0323t".normalize("NFD"),
      "\u1F82".normalize("NFD"),
      char(0x05e9, 0x05c1, 0x05b8, 0x0591),
      char(0x0e17, 0x0e35, 0x0e48),
      char(0x101c, 0x103b, 0x103e, 0x102d, 0x102f, 0x1037),
      char(0x0f56, 0x0f62, 0x0f92, 0x0fb1, 0x0f74, 0x0f51),
      char(0x0915, 0x094d, 0x0937, 0x094d, 0x092e, 0x0940, 0x0902),
      char(0x0644, 0x0651, 0x064e, 0x0670),
    ];
    for (const word of words) {
      expect(escapeForDisplay(word)).toBe(word);
      expect(spellInvisibleInCode(word).runs).toEqual([]);
    }
  });
});

describe("spellInvisibleInRow", () => {
  it("spells and marks newline, carriage return and tab", () => {
    expect(spellInvisibleInRow("a\nb\rc\td")).toStrictEqual({
      text: String.raw`a\nb\rc\td`,
      runs: [
        { start: 1, end: 3, codePoint: 0x0a },
        { start: 4, end: 6, codePoint: 0x0d },
        { start: 7, end: 9, codePoint: 0x09 },
      ],
    });
    expect(spellInvisibleInRow("a\r\nb")).toStrictEqual({
      text: String.raw`a\r\nb`,
      runs: [
        { start: 1, end: 3, codePoint: 0x0d },
        { start: 3, end: 5, codePoint: 0x0a },
      ],
    });
  });

  it("never doubles a backslash and never marks one", () => {
    expect(spellInvisibleInRow(`${String.raw`C:\new\table`}\n`)).toStrictEqual({
      text: String.raw`C:\new\table\n`,
      runs: [{ start: 12, end: 14, codePoint: 0x0a }],
    });
    expect(spellInvisibleInRow(String.raw`\u202E\\`)).toStrictEqual({
      text: String.raw`\u202E\\`,
      runs: [],
    });
  });

  it("spells what escapeForDisplay spells, for every short backslash-free string over a hostile alphabet", () => {
    for (const value of strings(
      HOSTILE_ALPHABET.filter((next) => next !== "\\"),
      4,
    )) {
      const spelled = spellInvisibleInRow(value);
      expect(spelled.text).toBe(escapeForDisplay(value));
      expect(unspell(spelled)).toBe(value);
      expectRunsSpellTheirCharacters(spelled);
    }
  });

  it("leaves the joiners, selectors and tags it keeps raw unmarked", () => {
    const family = char(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467);
    expect(spellInvisibleInRow(family)).toStrictEqual({ text: family, runs: [] });
  });
});

// Every non-test source module, as text (Vite's raw import).
const sources = import.meta.glob<string>(["/src/**/*.{ts,tsx}", "!/src/**/*.test.{ts,tsx}"], {
  query: "?raw",
  import: "default",
  eager: true,
});

/** The escapers the guard below keeps in one home: the free-text form and the code and row spellers. */
const GUARDED = "escapeForDisplay|escapeInvisibleInCode|spellInvisibleInCode|spellInvisibleInRow";

describe("the escapers' home", () => {
  // knip reports only unused exports, not a second copy that is in use, so this test is what stops one.
  it("defines escapeForDisplay, escapeInvisibleInCode, spellInvisibleInCode and spellInvisibleInRow only in #lib/display-escape and imports them only from there", () => {
    const entries = Object.entries(sources);
    const definition = new RegExp(
      String.raw`\bfunction\s*\*?\s*(?:${GUARDED})\b|\b(?:const|let|var)\s+(?:${GUARDED})\b|\bexport\s*\{[^}]*\b(?:${GUARDED})\b[^}]*\}`,
    );
    const strayImport = new RegExp(
      String.raw`import\s*\{[^}]*\b(?:${GUARDED})\b[^}]*\}\s*from\s*["'](?!#lib\/display-escape["'])`,
    );
    const definers = entries.filter(([, text]) => definition.test(text)).map(([path]) => path);
    const strays = entries.filter(([, text]) => strayImport.test(text)).map(([path]) => path);

    expect(entries.length).toBeGreaterThan(50);
    expect(definers).toStrictEqual(["/src/lib/display-escape.ts"]);
    expect(strays).toStrictEqual([]);
  });
});
