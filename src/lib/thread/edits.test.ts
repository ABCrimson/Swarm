import { describe, expect, it } from "vitest";
import { editsIn, editsOf, hunksIn } from "#lib/thread/edits";

const counts = (name: string, input: unknown) =>
  editsOf(name, input).map(({ path, added, removed, lines }) => [
    path,
    added,
    removed,
    lines?.length ?? null,
  ]);

describe("editsOf", () => {
  it("counts what an edit replaced", () => {
    const input = { file_path: "/w/a.py", old_string: "a\nb\n", new_string: "a\nc\nd\n" };
    expect(counts("Edit", input)).toEqual([["/w/a.py", 2, 1, 4]]);
    // Everywhere at once: the record does not say how often.
    expect(counts("Edit", { ...input, replace_all: true })).toEqual([["/w/a.py", null, null, 4]]);
  });

  it("adds up the parts of one call, and says nothing when one of them is not known", () => {
    const one = { old_string: "a", new_string: "b" };
    expect(counts("MultiEdit", { file_path: "a", edits: [one, one] })).toEqual([["a", 2, 2, 4]]);
    const all = { ...one, replace_all: true };
    expect(counts("MultiEdit", { file_path: "a", edits: [one, all] })).toEqual([
      ["a", null, null, 4],
    ]);
    expect(counts("MultiEdit", { file_path: "a" })).toEqual([["a", null, null, null]]);
  });

  it("does not say what a file held that was written whole", () => {
    expect(counts("Write", { file_path: "a", content: "x\ny\n" })).toEqual([["a", 2, null, null]]);
    expect(counts("NotebookEdit", { notebook_path: "n.ipynb" })).toEqual([
      ["n.ipynb", null, null, null],
    ]);
  });

  it("reads a Codex change by its patch, and counts a file that is new or gone", () => {
    const changes = [
      { path: "a.ts", kind: { type: "update" }, diff: "@@ -1 +1 @@\n-a\n+b\n" },
      { path: "b.ts", kind: { type: "add" }, diff: "x\ny\n" },
      { path: "c.ts", kind: { type: "delete" }, diff: "" },
      // The text of a new file, which happens to be a patch.
      { path: "fix.patch", kind: { type: "add" }, diff: "# notes\n@@ -1 +1 @@\n-a\n+b\n" },
      { path: "d.ts", kind: { type: "add" } },
      { path: 7 },
    ];
    expect(counts("fileChange", { changes })).toEqual([
      ["a.ts", 1, 1, 2],
      ["b.ts", 2, 0, null],
      ["c.ts", null, null, null],
      ["fix.patch", 4, 0, null],
      ["d.ts", null, null, null],
    ]);
  });

  it("writes nothing for a tool that is not known to", () => {
    for (const name of ["Bash", "Read", "constructor", "__proto__"]) {
      expect(editsOf(name, { file_path: "a", command: "rm a" })).toEqual([]);
    }
  });
});

describe("editsIn", () => {
  const edit = (path: string, seq: number, over: object = {}) => ({
    ran: true,
    call: {
      name: "Edit",
      input: { file_path: path, old_string: "a\n", new_string: "b\n" },
      seq,
      end: seq,
      failed: false,
      ...over,
    },
  });

  it("names a file on Windows once, as git spells it", () => {
    const { edits, last } = editsIn([edit("C:\\w\\src\\a.py", 1), edit("src/a.py", 2)], "C:\\w");
    expect(edits).toMatchObject([{ path: "src/a.py", added: 2, removed: 2 }]);
    expect(last).toMatchObject({ path: "src/a.py", seq: 2, at: 2 });
  });

  it("is the same as long as no more is written", () => {
    const calls = [edit("/w/a.py", 1), edit("/w/b.py", 2), edit("/w/c.py", 3, { end: null })];
    const read = edit("/w/a.py", 4, { name: "Read", input: { file_path: "/w/a.py" } });
    const was = editsIn(calls, "/w");
    expect(editsIn([...calls, read], "/w")).toBe(was);
    expect(editsIn(calls, "/")).not.toBe(was);
    // One before the last came back later, and the one that ran on came back.
    const late = [edit("/w/a.py", 1, { end: null }), calls[1] ?? read];
    expect(editsIn(late, "/w").edits.map(({ path }) => path)).toEqual(["b.py"]);
    expect(editsIn([calls[0] ?? read, ...late.slice(1)], "/w").edits).toHaveLength(2);
    expect(editsIn([...calls, edit("/w/a.py", 5)], "/w").edits[0]?.added).toBe(2);
  });

  it("has no last edit where the lines of the last one are not in the log", () => {
    const whole = { name: "Write", input: { file_path: "/w/b.py", content: "x\n" } };
    expect(editsIn([edit("/w/a.py", 1), edit("", 2, whole)], "/w").last).toBeNull();
  });
});

describe("hunksIn", () => {
  it("begins anew where a number is skipped, and nowhere without numbers", () => {
    const line = (old: number | null, now: number | null) =>
      ({ kind: "same", text: "x", words: [], end: "lf", old, new: now }) as const;
    const sizes = (...lines: Parameters<typeof hunksIn>[0]) =>
      hunksIn(lines).map(({ lines: { length } }) => length);
    expect(sizes(line(1, 1), line(2, null), line(null, 2), line(3, 3), line(9, 9))).toEqual([4, 1]);
    expect(sizes(line(null, null), line(null, null))).toEqual([2]);
    expect(sizes()).toEqual([]);
  });
});
