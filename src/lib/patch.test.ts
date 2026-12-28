import { describe, expect, it } from "vitest";
import { diffTexts, type PatchHunk, parsePatch, patchFacts } from "#lib/patch";

const rows = (hunks: readonly PatchHunk[]) =>
  hunks.map(({ lines }) => lines.map((one) => [one.kind, one.old, one.new, one.text]));
/** The changed words of each line. */
const marked = (patch: string) =>
  parsePatch(patch).flatMap(({ lines }) =>
    lines.map(({ text, words }) => words.map(([from, to]) => text.slice(from, to))),
  );

describe("parsePatch", () => {
  // Mail and editors take a space from the end of a line, and here it was all there was.
  it("takes a row without its space for the empty line that it stands for", () => {
    const lines = parsePatch("@@ -1,3 +1,3 @@\n a\n\n-b\n+c\n")[0]?.lines;
    expect(lines?.map(({ kind, old, new: now, text }) => [kind, old, now, text])).toEqual([
      ["same", 1, 1, "a"],
      ["same", 2, 2, ""],
      ["del", 3, null, "b"],
      ["add", null, 3, "c"],
    ]);
  });

  it("numbers every line on the side that has it, over two hunks", () => {
    const patch = [
      "diff --git a/fit.py b/fit.py",
      "index 1111111..2222222 100644",
      "--- a/fit.py",
      "+++ b/fit.py",
      "@@ -2,3 +2,4 @@ import math",
      " import numpy as np",
      "+from . import nodal",
      " from .constituents import SPEEDS",
      " ",
      "@@ -40 +41 @@ def fit():",
      "-    return amp",
      "+    return amp, phase",
      "",
    ].join("\n");
    const hunks = parsePatch(patch);
    expect(hunks.map(({ place }) => place)).toEqual(["import math", "def fit():"]);
    expect(rows(hunks)).toEqual([
      [
        ["same", 2, 2, "import numpy as np"],
        ["add", null, 3, "from . import nodal"],
        ["same", 3, 4, "from .constituents import SPEEDS"],
        ["same", 4, 5, ""],
      ],
      [
        ["del", 40, null, "    return amp"],
        ["add", null, 41, "    return amp, phase"],
      ],
    ]);
  });

  it("takes a changed line that looks like a header for what it is", () => {
    const patch = "@@ -1,3 +1,3 @@\n--- a/x\n-@@ -9 +9 @@\n+++ b/x\n+diff --git a b\n same\n";
    expect(rows(parsePatch(patch))).toEqual([
      [
        ["del", 1, null, "-- a/x"],
        ["del", 2, null, "@@ -9 +9 @@"],
        ["add", null, 1, "++ b/x"],
        ["add", null, 2, "diff --git a b"],
        ["same", 3, 3, "same"],
      ],
    ]);
  });

  it("ends where a cut patch ends, and has nothing for what is no patch", () => {
    expect(rows(parsePatch("@@ -1,9 +1,9 @@\n a\n-b"))).toEqual([
      [
        ["same", 1, 1, "a"],
        ["del", 2, null, "b"],
      ],
    ]);
    for (const none of [
      "",
      "Binary files a/x and b/x differ\n",
      "@@ nonsense @@\n+a\n",
      "+a\n-b\n",
    ]) {
      expect(parsePatch(none)).toEqual([]);
    }
  });

  it("knows how each line ends", () => {
    const patch =
      "@@ -1,2 +1,2 @@\n-a\r\n+a\n-z\n\\ No newline at end of file\n+z\n\\ No newline at end of file\n";
    expect(parsePatch(patch)[0]?.lines.map(({ text, end }) => [text, end])).toEqual([
      ["a", "crlf"],
      ["a", "lf"],
      ["z", "none"],
      ["z", "none"],
    ]);
  });

  it("keeps a last letter that is only half of a line end", () => {
    const patch =
      "@@ -1 +1 @@\n-a\r\n\\ No newline at end of file\n+a\n\\ No newline at end of file\n";
    expect(parsePatch(patch)[0]?.lines.map(({ text, end }) => [text, end])).toEqual([
      ["a\r", "none"],
      ["a", "none"],
    ]);
  });

  it("marks the words that changed, and no word of a line that is new", () => {
    const one = '@@ -1 +1 @@\n-x = fit(hours, ["M2"])\n+x = fit(hours, ["M2"], mid_day=0)\n';
    expect(marked(one)).toEqual([[], [", mid_day=0"]]);
    expect(marked("@@ -1 +1 @@\n-const a = one(b);\n+const a = two(b);\n")).toEqual([
      ["one"],
      ["two"],
    ]);
    expect(marked("@@ -1 +1 @@\n-return amplitude\n+throw new Error(x)\n")).toEqual([[], []]);
    // Two lines for three: which became which is a guess.
    expect(marked("@@ -1,2 +1,3 @@\n-a 1\n-a 2\n+a 3\n+a 4\n+a 5\n")).toEqual([[], [], [], [], []]);
  });

  it("marks no word where the patch was cut inside the lines that came", () => {
    // Two came of three: whether they are two for two is not known.
    expect(marked("@@ -1,2 +1,3 @@\n-a = 1\n-b = 2\n+a = 3\n+b = 4\n")).toEqual([[], [], [], []]);
    // The lines before them are whole.
    expect(marked("@@ -1,9 +1,9 @@\n-a = 1\n+a = 3\n same\n-b\n")).toEqual([["1"], ["3"], [], []]);
  });

  it("never cuts a letter in two", () => {
    const [before, after] = parsePatch("@@ -1 +1 @@\n-ok 🌊 now\n+ok 🌋 now\n")[0]?.lines ?? [];
    for (const line of [before, after]) {
      for (const [from, to] of line?.words ?? []) {
        expect(line?.text.slice(from, to).isWellFormed()).toBe(true);
      }
    }
  });

  it("keeps a direction mark and a NUL as they came: spelling them is the page's work", () => {
    const text = "a\u202eb\u0000c\u2028d";
    expect(parsePatch(`@@ -1 +1 @@\n+${text}\n`)[0]?.lines[0]?.text).toBe(text);
    expect(parsePatch("@@ -1 +1 @@ f(\u2028)\n+a\n")[0]?.place).toBe("f(\u2028)");
  });
});

describe("patchFacts", () => {
  it("reads what stands above the lines, and no line", () => {
    expect(patchFacts("old mode 100644\nnew mode 100755\n").mode).toEqual({
      from: "100644",
      to: "100755",
    });
    expect(patchFacts("index 1111111..2222222 120000\n@@ -1 +1 @@\n-a\n+b\n").mode).toEqual({
      from: "120000",
      to: "120000",
    });
    expect(patchFacts("new file mode 100644\nBinary files /dev/null and b/x differ\n").binary).toBe(
      true,
    );
    expect(patchFacts("@@ -1 +1 @@\n Binary files a and b differ\n").binary).toBe(false);
    expect(patchFacts("@@ -0,0 +1 @@\n+a\n+new file mode 120000\n").mode.to).toBeNull();
    expect(
      patchFacts("@@ -1,2 +1,2 @@\n-old mode 100644\n+new mode 120000\n new file mode 1\n").mode,
    ).toEqual({ from: null, to: null });
  });

  it("reads both halves of a file that became a link", () => {
    const patch = [
      "diff --git a/run b/run",
      "deleted file mode 100755",
      "index 1111111..0000000",
      "--- a/run",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-new file mode 100644",
      "-exit 1",
      "diff --git a/run b/run",
      "new file mode 120000",
      "index 0000000..2222222",
      "--- /dev/null",
      "+++ b/run",
      "@@ -0,0 +1 @@",
      "+../bin/run",
      "\\ No newline at end of file",
      "",
    ].join("\n");
    expect(patchFacts(patch).mode).toEqual({ from: "100755", to: "120000" });
    expect(rows(parsePatch(patch))).toEqual([
      [
        ["del", 1, null, "new file mode 100644"],
        ["del", 2, null, "exit 1"],
      ],
      [["add", null, 1, "../bin/run"]],
    ]);
  });
});

describe("diffTexts", () => {
  it("compares two texts without inventing a number", () => {
    const lines = diffTexts("a\nb = 1\nc\n", "a\nb = 2\nc\nd\n");
    expect(lines.map(({ kind, text }) => [kind, text])).toEqual([
      ["same", "a"],
      ["del", "b = 1"],
      ["add", "b = 2"],
      ["same", "c"],
      ["add", "d"],
    ]);
    expect(lines.every((line) => line.old === null && line.new === null)).toBe(true);
    expect(diffTexts("", "a").map(({ kind }) => kind)).toEqual(["add"]);
  });

  it("does not hide that the last line end came or went", () => {
    const ends = (before: string, after: string) =>
      diffTexts(before, after).map(({ kind, text, end }) => [kind, text, end]);
    expect(ends("a\nb\n", "a\nb")).toEqual([
      ["same", "a", "lf"],
      ["del", "b", "lf"],
      ["add", "b", "none"],
    ]);
    expect(ends("b\r", "b\r\n")).toEqual([
      ["del", "b\r", "none"],
      ["add", "b", "crlf"],
    ]);
    // A piece of a line on both sides: nobody recorded how the file goes on.
    expect(ends("a", "b")).toEqual([
      ["del", "a", "lf"],
      ["add", "b", "lf"],
    ]);
  });

  it("keeps the lines around a change that is too large to compare", () => {
    const many = (row: string) => `${row}\n`.repeat(2000);
    const kinds = diffTexts(`head\n${many("a")}tail\n`, `head\n${many("b")}tail\n`).map(
      ({ kind }) => kind,
    );
    expect(kinds).toHaveLength(4002);
    expect([kinds.at(0), kinds.at(-1)]).toEqual(["same", "same"]);
    expect(kinds.filter((kind) => kind === "same")).toHaveLength(2);
  });
});

/** An agent, or whoever wrote the file it changed, chooses every letter. */
const LETTERS = 200_000;
const HOSTILE: ReadonlyMap<string, string> = new Map([
  ["nothing but @", "@".repeat(LETTERS)],
  ["a hunk after each other", "@@ -1 +1 @@\n".repeat(LETTERS / 12)],
  ["a number without end", `@@ -${"1".repeat(LETTERS)}`],
  ["spaces behind a header", `@@ -1 +1 @@${" ".repeat(LETTERS)}`],
  ["nothing but line ends", "\r".repeat(LETTERS)],
  ["no line end, over and over", "@@ -1 +1 @@\n+a\n".concat("\\\n".repeat(LETTERS / 2))],
  [
    "two lines of words that never agree",
    `@@ -1 +1 @@\n-${"a b ".repeat(LETTERS / 8)}\n+${"b a ".repeat(LETTERS / 8)}\n`,
  ],
  [
    "pairs that never agree",
    `@@ -1,99999 +1,99999 @@\n${"-a.b.c.d.e.f\n+f.e.d.c.b.a\n".repeat(LETTERS / 26)}`,
  ],
  [
    "one block",
    `@@ -1,999999 +1,999999 @@\n${"-\n".repeat(LETTERS / 4)}${"+\n".repeat(LETTERS / 4)}`,
  ],
]);

describe("a hostile patch", () => {
  it.each([...HOSTILE])("%s is read in one walk", { timeout: 2_000 }, (_, patch) => {
    const began = performance.now();
    parsePatch(patch);
    patchFacts(patch);
    expect(performance.now() - began).toBeLessThan(500);
  });

  // The most that the server sends: 1 MiB, or 20,000 lines, cut behind a line.
  const PATCH = 1024 * 1024;
  const full = (rows: string) => {
    const patch = "@@ -1,999999 +1,999999 @@\n".concat(
      rows.repeat(Math.ceil(PATCH / rows.length)).slice(0, PATCH),
    );
    return patch.slice(0, patch.lastIndexOf("\n") + 1);
  };
  it.each([
    ["many short lines", `@@ -1,99999 +1,99999 @@\n${"-a.b\n+b.a\n".repeat(10_000)}`],
    [
      "lines of pairs as long as are compared",
      full(`-${"a b ".repeat(499)}\n+${"b a ".repeat(499)}\n`),
    ],
    // Each pair is as dear as one may be, and there are thousands.
    ["pairs of two hundred words", full(`-${"a b ".repeat(50)}\n+${"b a ".repeat(50)}\n`)],
    ["one line on each side", full(`-${"a ".repeat(PATCH / 4)}\n+${"b ".repeat(PATCH / 5)}\n`)],
    ["a hunk in every second line", full("@@ -1 +1 @@\n-a b\n")],
  ])("%s, cut at the limit of the read, are lines in one walk", { timeout: 3_000 }, (_, patch) => {
    const began = performance.now();
    const lines = parsePatch(patch).flatMap((hunk) => hunk.lines);
    patchFacts(patch);
    expect(performance.now() - began).toBeLessThan(500);
    const drawn = patch.split("\n").filter((row) => /^[-+]/.test(row));
    expect(lines).toHaveLength(drawn.length);
  });

  it("long lines that differ in their last letter alone are compared once", {
    timeout: 2_000,
  }, () => {
    const rows = (end: string) =>
      Array.from({ length: 990 }, (_, at) => `${"x".repeat(1000)}${at}${end}\n`).join("");
    const [before, after] = [rows("a"), rows("b")];
    const began = performance.now();
    diffTexts(before, after);
    expect(performance.now() - began).toBeLessThan(500);
  });

  it("two texts that never agree are compared in bounded steps", { timeout: 2_000 }, () => {
    const began = performance.now();
    diffTexts("a\n".repeat(LETTERS / 2), "b\na\n".repeat(LETTERS / 4));
    expect(performance.now() - began).toBeLessThan(500);
  });
});
