import { act, render, screen } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DiffLines, FileDiff } from "#components/panel/FileDiff";
import { diffTexts, parsePatch } from "#lib/patch";
import type { ChangedFile } from "#lib/thread/changes";
import { within } from "#test/quick";

const file = (over: Partial<ChangedFile> = {}): ChangedFile => ({
  path: "harmonics/fit.py",
  previousPath: null,
  status: "modified",
  insertions: 1,
  deletions: 1,
  binary: false,
  untracked: false,
  withheld: null,
  ...over,
});
const draw = (patch: string, over: Partial<ChangedFile> = {}, truncated = false) =>
  render(<FileDiff file={file(over)} patch={patch} truncated={truncated} wide={false} />);
const lines = () =>
  [...document.querySelectorAll<HTMLElement>(".diff-line")].map((row) => {
    const { kind, old, new: next } = row.dataset;
    return [kind, old, next, row.textContent];
  });
const PATCH = "@@ -2,3 +2,3 @@ import math\n import numpy\n-x = 1\n+x = 2\n y\n";

describe("DiffLines", () => {
  it("tells added from removed without a colour", () => {
    draw(PATCH);
    expect(lines()).toEqual([
      ["same", "2", "2", "import numpy"],
      ["del", "3", undefined, "x = 1"],
      ["add", undefined, "3", "x = 2"],
      ["same", "4", "4", "y"],
    ]);
    expect(screen.getByRole("deletion")).toHaveTextContent("x = 1");
    expect(screen.getByRole("insertion")).toHaveTextContent("x = 2");
  });

  it("marks the word that changed, also behind a character that is spelled out", () => {
    draw("@@ -1 +1 @@\n-a\u202e b = one(c)\n+a\u202e b = two(c)\n");
    expect([...document.querySelectorAll(".diff-word")].map((one) => one.textContent)).toEqual([
      "one",
      "two",
    ]);
    expect(document.querySelectorAll("[data-escape]")).toHaveLength(2);
    expect(document.body.textContent).not.toContain("\u202e");
    expect(document.body).toHaveTextContent("a\\u202E b = two(c)");
  });

  it("says how many lines lie between two hunks, and what git calls the place", () => {
    draw("@@ -1 +1 @@\n-a\n+b\n@@ -20 +20 @@ def fit(\n-c\n+d\n");
    expect(screen.getByText("18 Unchanged Lines")).toBeInTheDocument();
    expect(screen.getByText("def fit(")).toBeInTheDocument();
  });

  it("counts lines before the first hunk, and claims none after the last", () => {
    draw(PATCH);
    expect(screen.getByText("1 Unchanged Line")).toBeInTheDocument();
    expect(screen.queryByText(/After|End Of File/)).toBeNull();
  });

  it("counts on behind a hunk that has lines on one side alone", () => {
    draw("@@ -1 +1 @@\n-a\n+b\n@@ -11,2 +10,0 @@\n-c\n-d\n@@ -21 +19 @@\n-e\n+f\n");
    expect(screen.getByText("9 Unchanged Lines")).toBeInTheDocument();
    expect(screen.getByText("8 Unchanged Lines")).toBeInTheDocument();
  });

  it("draws no numbers and no gap where nobody recorded any", () => {
    const lines = diffTexts("a\nb\n", "a\nc\n");
    render(<DiffLines hunks={[{ lines, place: "" }]} wide={false} cut={null} />);
    expect(document.querySelectorAll("[data-old], [data-new], .diff-gap")).toHaveLength(0);
  });

  it("draws nothing that acts: a link, a tag and an address are letters", () => {
    draw('@@ -0,0 +1,2 @@\n+<a href="javascript:alert(1)">x</a>\n+https://example.com/x\n');
    expect(document.querySelectorAll("a, button, img, script, iframe")).toHaveLength(0);
    expect(document.body).toHaveTextContent('<a href="javascript:alert(1)">x</a>');
  });

  it("holds every line, in pages that the browser may leave out", async () => {
    const patch = `@@ -0,0 +1,1150 @@\n${"+line\n".repeat(1150)}`;
    render(<DiffLines hunks={parsePatch(patch)} wide={false} cut={null} />);
    const lines = () => document.querySelectorAll(".diff-line").length;
    // Three steps, each after a frame, on a machine that is busy with other suites.
    await expect.poll(lines, { timeout: 4000 }).toBe(1150);
    expect(document.querySelectorAll(".diff-page")).toHaveLength(12);
  });
});

describe("a long patch", () => {
  const drawn = (lines: readonly string[]) => {
    const patch = `@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}\n`).join("")}`;
    return <DiffLines hunks={parsePatch(patch)} wide={false} cut={null} />;
  };

  it("keeps the room of the lines that are not drawn yet", () => {
    const first = renderToString(drawn(Array.from({ length: 1000 }, () => "a")));
    expect(first.match(/class="diff-line"/g)).toHaveLength(100);
    expect(first).toContain('style="block-size:18000px"');
  });

  it("begins a page after so many letters, also where they are few lines", async () => {
    render(drawn(Array.from({ length: 10 }, () => "a".repeat(5000))));
    expect(document.querySelectorAll(".diff-page")).toHaveLength(1);
    await expect.poll(() => document.querySelectorAll(".diff-page").length).toBe(2);
  });

  it("goes on once a frame has shown what stands there, and draws none of that again", async () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (next: FrameRequestCallback) => frames.push(next));
    const lines = Array.from({ length: 1000 }, () => "a");
    render(drawn(lines));
    const pages = () => [...document.querySelectorAll(".diff-page")];
    const rest = () => document.querySelector<HTMLElement>(".diff > div:last-child")?.style;
    const [first] = pages();
    await act(async () => {});
    expect(pages()).toHaveLength(1);
    const heights: (string | undefined)[] = [];
    for (let step = 0; step < 3; step += 1) {
      await act(async () => frames.shift()?.(0));
      heights.push(`${pages().length} ${rest()?.blockSize}`);
    }
    expect(heights).toEqual(["5 10000px", "9 2000px", "10 "]);
    expect(frames).toEqual([]);
    expect(pages()[0]).toBe(first);
  });

  it("lays out a line that turns round in smaller pieces", () => {
    render(drawn(["a".repeat(1500), "\u05d0b".repeat(750)]));
    const pieces = [...document.querySelectorAll(".diff-line")].map(
      (line) => line.querySelectorAll(".diff-piece").length,
    );
    expect(pieces).toEqual([0, 3]);
  });
});

describe("FileDiff", () => {
  it.each([
    [
      "empty",
      { status: "added", insertions: 0, deletions: 0 } as const,
      "new file mode 100644\n",
      "New, And Empty",
    ],
    [
      "renamed",
      { status: "renamed", previousPath: "a/old.py" } as const,
      "rename from a/old.py\n",
      "Renamed From a/old.py",
    ],
    [
      "renamed, untouched",
      { status: "renamed", previousPath: "a/old.py" } as const,
      "rename from a/old.py\n",
      "Its Text Is The Same",
    ],
    [
      "binary",
      { binary: true, insertions: null, deletions: null },
      "Binary files a/x and b/x differ\n",
      "Binary, Not Shown",
    ],
    ["binary, by the patch alone", {}, "Binary files a/x and b/x differ\n", "Binary, Not Shown"],
    [
      "renamed from a name that turns the words round",
      { status: "renamed", previousPath: "a/\u202eyp.exe" } as const,
      "rename from x\n",
      "Renamed From a/\\u202Eyp.exe",
    ],
    ["executable", {}, "old mode 100644\nnew mode 100755\n", "Made Executable"],
    ["not executable", {}, "old mode 100755\nnew mode 100644\n", "No Longer Executable"],
    [
      "new, executable",
      { status: "added" } as const,
      "new file mode 100755\n@@ -0,0 +1 @@\n+x\n",
      "New, Executable",
    ],
    [
      "link",
      { status: "added" } as const,
      "new file mode 120000\n@@ -0,0 +1 @@\n+../../x\n",
      "A Link, Not A File. It Leads To",
    ],
    [
      "link elsewhere",
      {},
      "index 1..2 120000\n@@ -1 +1 @@\n-a\n+b\n",
      "A Link, Not A File. It Leads To",
    ],
    [
      "no link any more",
      {},
      "deleted file mode 120000\n@@ -1 +0,0 @@\n-a\nnew file mode 100644\n@@ -0,0 +1 @@\n+b\n",
      "Was A Link, Is A File Now",
    ],
    ["windows", {}, "@@ -1 +1 @@\n-a\r\n+b\r\n", "Windows Line Ends"],
    ["only the end", {}, "@@ -1 +1 @@\n-a\r\n+a\n", "Line End Changed"],
    [
      "no last end",
      {},
      "@@ -1 +1 @@\n-a\n+b\n\\ No newline at end of file\n",
      "No Line End At The End",
    ],
  ])("says what it is: %s", (_, over, patch, words) => {
    draw(patch, over);
    expect(screen.getAllByText(words)[0]).toBeInTheDocument();
  });

  it.each(["added", "deleted"] as const)("leaves %s to the word of its row", (status) => {
    draw("@@ -1 +1 @@\n+a\n", { status });
    expect(document.querySelector(".diff-notes")).toBeNull();
  });

  it("misses no line end in a link, which has none", () => {
    draw("new file mode 120000\n@@ -0,0 +1 @@\n+x\n\\ No newline at end of file\n");
    expect(screen.queryByText("No Line End At The End")).toBeNull();
  });

  it("says where it was cut, and claims no end behind it", () => {
    draw("@@ -1,9 +1,9 @@\n a\n-b", {}, true);
    expect(screen.getByText(/^Cut Here, After 2 Lines\. The File Goes On\.$/)).toBeInTheDocument();
  });

  it("says so when it was cut before its first line, and calls that no empty file", () => {
    const { rerender } = draw(
      "diff --git a/x b/x\nnew file mode 100644\n",
      { status: "added", insertions: 0, deletions: 0 },
      true,
    );
    expect(
      screen.getByText("Cut Here, Before Its First Line. The File Goes On."),
    ).toBeInTheDocument();
    expect(screen.queryByText("New, And Empty")).toBeNull();
    const patch = "similarity index 90%\nrename from a/old.py\n";
    const renamed = file({ status: "renamed", previousPath: "a/old.py" });
    rerender(<FileDiff file={renamed} {...{ patch }} truncated wide={false} />);
    expect(screen.getByText("Renamed From a/old.py")).toBeInTheDocument();
    expect(screen.queryByText("Its Text Is The Same")).toBeNull();
  });

  it("names a change between a file and a link, and the end of a link", () => {
    draw(
      "deleted file mode 100644\n@@ -1,2 +0,0 @@\n-a\n-b\nnew file mode 120000\n@@ -0,0 +1 @@\n+x\n\\ No newline at end of file\n",
    );
    expect(screen.getByText("Was A File, Is A Link Now")).toBeInTheDocument();
    expect(screen.queryByText(/Unchanged|No Line End/)).toBeNull();
    draw("deleted file mode 120000\n@@ -1 +0,0 @@\n-x\n", { status: "deleted" });
    expect(screen.getByText("A Link, Not A File. It Led To")).toBeInTheDocument();
  });

  it("tells a file with Windows line ends in some lines from one with nothing else", () => {
    draw("@@ -1,2 +1,2 @@\n a\n-b\n+b\r\n");
    expect(screen.getByText("Windows Line Ends In Some Lines")).toBeInTheDocument();
    expect(screen.getByText("Line End Changed")).toBeInTheDocument();
  });

  it("spells a path and a place that would turn the words round", () => {
    draw("@@ -9 +9 @@ f\u202e(\n-a\n+b\n", { path: "a\u202eb.py" });
    expect(screen.getByRole("region", { name: "Changes Of a\\u202Eb.py" })).toBeInTheDocument();
    expect(screen.getByText(/^f/).textContent).toBe("f\\u202E(");
  });

  it("cuts no letter and no spelling of a line that is drawn in pieces", () => {
    const line = `x${"😀".repeat(3001)}${"e\u0301".repeat(3000)}${"\u202e".repeat(700)}`;
    draw(`@@ -0,0 +1 @@\n+${line}\n`);
    const pieces = [...document.querySelectorAll(".diff-piece")].map((one) => one.textContent);
    expect(pieces.length).toBeGreaterThan(5);
    expect(pieces.join("")).toBe(line.replaceAll("\u202e", "\\u202E"));
    for (const piece of pieces) {
      expect(piece.isWellFormed()).toBe(true);
      expect(piece).not.toMatch(/^(?:\u0301|u?2)|\\u?\d{0,3}$/);
    }
  });

  it("draws a patch of hostile letters without growing slow", () => {
    const rows = [
      `+${"\0".repeat(200_000)}`,
      `+${"a\u0301\u0301\u0301\u0301".repeat(20_000)}`,
      `+${"\u200d".repeat(100_000)}`,
    ];
    within(5000, () => draw(`@@ -0,0 +1,3 @@\n${rows.join("\n")}\n`).unmount());
    draw(`@@ -0,0 +1,3 @@\n${rows.join("\n")}\n`);
    expect(document.querySelectorAll("[data-escape]")).toHaveLength(1000);
  });

  it("says so when nothing in the patch can be read as lines", () => {
    draw("what is this\n");
    expect(screen.getByText("Git Sent No Lines For This File")).toBeInTheDocument();
  });
});
