import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { TurnMargin } from "#components/thread/TurnMargin";
import { type EditCall, editsIn } from "#lib/thread/edits";

const AT = new Date(2026, 11, 24, 7, 41).getTime();
const ROOT = "/w";
let seq = 0;
/** A call that wrote, with its result. */
const call = (name: string, input: unknown, over: Partial<EditCall["call"]> = {}): EditCall => {
  seq += 10;
  return { ran: true, call: { name, input, seq, end: AT, failed: false, ...over } };
};
const edit = (path: string, before: string, after: string, over?: Partial<EditCall["call"]>) =>
  call("Edit", { file_path: `${ROOT}/${path}`, old_string: before, new_string: after }, over);
const draw = (...items: readonly EditCall[]) =>
  render(<TurnMargin day={null} beside {...editsIn(items, ROOT)} />);
const files = () =>
  [...document.querySelectorAll(".turn-file")].map(({ textContent }) => textContent);

describe("TurnMargin", () => {
  it("names the day, beside the turn or under its request as it is told", () => {
    const { rerender } = render(<TurnMargin day="Dec 23" beside edits={[]} last={null} />);
    const margin = screen.getByRole("complementary", { name: "About This Turn" });
    expect(margin).toHaveTextContent(/^Dec 23$/);
    expect(margin).toHaveAttribute("data-beside", "true");
    rerender(<TurnMargin day="Dec 23" beside={false} edits={[]} last={null} />);
    expect(margin).toHaveAttribute("data-beside", "false");
  });

  it("is not there at all when it has nothing to say", () => {
    const { container } = render(<TurnMargin day={null} beside edits={[]} last={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("adds up the edits of one file and leaves out a call that failed", () => {
    draw(
      edit("harmonics/fit.py", "a\n", "b\nc\n"),
      edit("nodal.py", "a\n", "b\n"),
      edit("harmonics/fit.py", "x\n", "y\n"),
      edit("harmonics/fit.py", "x\n", "z\n", { failed: true }),
      edit("late.py", "x\n", "z\n", { end: null }),
      { ...edit("refused.py", "x\n", "z\n"), ran: false },
    );
    expect(files()).toEqual(["harmonics/fit.py+3 \u22122", "nodal.py+1 \u22121"]);
    const [fit] = document.querySelectorAll<HTMLElement>(".turn-file");
    expect(fit).toHaveAccessibleName("fit.py In harmonics, 3 Added, 2 Removed");
    expect(fit?.dataset).toMatchObject({ opens: "changes", path: "harmonics/fit.py" });
  });

  it("spells the name of the last edit", () => {
    draw(edit("a/\u202eyp.exe", "a\n", "b\n"));
    expect(screen.getByRole("button", { name: /^Last Edit \\u202Eyp\.exe/ })).toBeVisible();
    expect(document.body.textContent).not.toContain("\u202e");
  });

  it("one count that is not known makes the file's count Not Counted, not smaller", () => {
    draw(
      edit("a.py", "a\n", "b\n"),
      call("Write", { file_path: `${ROOT}/a.py`, content: "x\ny\n" }),
      edit("a.py", "a\n", "b\n"),
    );
    expect(files()).toEqual(["a.pyNot Counted"]);
    expect(screen.getByRole("button", { name: "a.py, Not Counted" })).toBeVisible();
  });

  it("shows five lines from the first that changed, and leads to the rest", async () => {
    const lines = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, i) => `line ${from + i}\n`).join("");
    const item = edit(
      "harmonics/fit.py",
      `${lines(0, 4)}old\n${lines(4, 11)}`,
      `${lines(0, 4)}new\n${lines(4, 11)}`,
    );
    draw(edit("nodal.py", "a\n", "b\n"), item);
    const figure = screen.getByRole("figure");
    expect(await screen.findByRole("insertion")).toHaveTextContent("new");
    const drawn = [...figure.querySelectorAll(".diff-line")].map(({ textContent }) => textContent);
    expect(drawn).toEqual(["old", "new", "line 4", "line 5", "line 6"]);
    const step = screen.getByRole("button", { name: "Last Edit fit.py 07:41" });
    expect(step.dataset).toMatchObject({ opens: "step", event: `${item.call.seq}` });
    const more = screen.getByRole("button", { name: "4 More Lines" });
    expect(more.dataset).toMatchObject({ opens: "changes", path: "harmonics/fit.py" });
  });

  it("draws the lines alone: no number, no gap and no note would keep five of them five", async () => {
    const diff = "@@ -40,2 +40,2 @@ def fit(\n-a\n+b\n c\n\\ No newline at end of file\n";
    draw(call("fileChange", { changes: [{ path: "a.py", kind: { type: "update" }, diff }] }));
    await screen.findByRole("insertion");
    expect(document.querySelector(".diff-gap, .diff-note")).toBeNull();
    expect(screen.queryByRole("button", { name: /More Line/ })).toBeNull();
  });

  it("draws no figure of a last edit whose lines nobody kept", () => {
    draw(edit("a.py", "a\n", "b\n"), call("Write", { file_path: "b.py", content: "x\n" }));
    expect(files()).toEqual(["a.py+1 \u22121", "b.pyNot Counted"]);
    expect(screen.queryByRole("figure")).toBeNull();
  });

  it("names eight files, and how many more there are", () => {
    draw(...Array.from({ length: 11 }, (_, i) => edit(`${i}.py`, "a\n", "b\n")));
    expect(files()).toHaveLength(9);
    expect(files().at(-1)).toBe("3 More Files");
  });

  it("a path outside the worktree is shown whole", () => {
    const input = { file_path: "/etc/\u202Ehosts", old_string: "a\n", new_string: "b\n" };
    draw(call("Edit", input));
    expect(files()).toEqual(["/etc/\\u202Ehosts+1 \u22121"]);
    expect(screen.getByTitle("/etc/\\u202Ehosts")).toBeInTheDocument();
  });

  it("with the panel open it is the day alone, and nothing without a day", () => {
    const known = editsIn([edit("a.py", "a\n", "b\n")], ROOT);
    const { container, rerender } = render(<TurnMargin day="Dec 23" beside={false} {...known} />);
    expect(container).toHaveTextContent(/^Dec 23$/);
    rerender(<TurnMargin day={null} beside={false} {...known} />);
    expect(container).toBeEmptyDOMElement();
  });
});
