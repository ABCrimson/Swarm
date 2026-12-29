import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Changes } from "#components/panel/Changes";
import type { Changes as ThreadChanges } from "#hooks/useChanges";
import type { FileWrite, Recording } from "#lib/recorder/recording";
import { foldLog } from "#lib/recorder/recording";
import type { ChangedFile, WorkerChanges } from "#lib/thread/changes";
import { NO_FACTS, type ThreadRow } from "#lib/thread/threads";
import { turnsOf } from "#lib/thread/turns";
import { at as readUnder } from "#test/ship-fixture";
import { THREADS, threadRecording } from "#test/threads-fixture";

const thread: ThreadRow = {
  id: "a",
  title: "Tides",
  titleFrom: "worker",
  kind: "agent",
  status: { kind: "idle", since: 0 },
  unheard: false,
  family: "idle",
  parent: null,
  children: [],
  repoRoot: "/r",
  worktreePath: "/r/w",
  inHome: false,
  branch: null,
  baseCommit: null,
  provider: null,
  model: null,
  tier: null,
  open: true,
  lastSeq: 0,
  lastAt: 0,
  facts: NO_FACTS,
};
const file = (path: string, over: Partial<ChangedFile> = {}): ChangedFile => ({
  path,
  previousPath: null,
  status: "modified",
  insertions: 15,
  deletions: 6,
  binary: false,
  untracked: false,
  withheld: null,
  ...over,
});
const FILES = [
  file("harmonics/fit.py"),
  file("harmonics/nodal.py", { status: "added", untracked: true, insertions: 5, deletions: 0 }),
  file("tests/test_fit.py", { insertions: 4, deletions: 2 }),
];
const listOf = (
  files: readonly ChangedFile[],
  over: Partial<WorkerChanges> = {},
): WorkerChanges => ({
  baseCommit: "0",
  headCommit: "1",
  files,
  notCompared: [],
  truncated: false,
  whyTruncated: null,
  ...over,
});
const PATCH = "@@ -2 +2 @@\n-x = 1\n+x = 2\n";
const AT = new Date(2026, 11, 24, 7, 41).getTime();
const write = (seq: number, path: string, at = AT, worker = "a"): FileWrite => ({
  seq,
  at,
  worker,
  path,
  file: `/r/w/${path}`,
  distinct: 1,
});
const recordingOf = (...files: readonly FileWrite[]): Recording => ({
  ...foldLog([], AT),
  to: AT,
  files,
});

const read = vi.fn(async () => {});
const QUIET = {
  stand: { kind: "none" },
  lack: null,
  onReadLog: () => {},
  busy: null,
  onDraft: () => {},
  toShip: false,
  onShip: () => {},
  toFile: null,
  onFile: () => {},
  turn: null,
  selected: null,
} as const;
const onStep = vi.fn();
const NOTHING: ThreadChanges = {
  list: null,
  seal: null,
  preflight: null,
  preflightError: null,
  isCurrent: true,
  isAfterShip: true,
  mode: "all",
  setMode: () => {},
  open: new Map(),
  toggle: () => {},
  reading: false,
  error: null,
  offered: true,
  read,
};
const draw = (
  over: Partial<ThreadChanges>,
  props: Partial<React.ComponentProps<typeof Changes>> = {},
) =>
  render(
    <Changes
      thread={thread}
      changes={{ ...NOTHING, ...over }}
      recording={recordingOf()}
      isPart={false}
      wide={false}
      onStep={onStep}
      {...QUIET}
      {...props}
    />,
  );
const opened = (path: string, over: Partial<Parameters<typeof Map.prototype.set>[1]> = {}) =>
  new Map([[path, { patch: { text: PATCH, truncated: false }, error: null, seal: "s1", ...over }]]);
const shown = () => document.body.textContent ?? "";

beforeEach(() => {
  read.mockClear();
  onStep.mockClear();
});

describe("what each state says", () => {
  it("reading for the first time", () => {
    draw({ reading: true });
    expect(shown()).toBe("Reading The Changes");
  });

  it("reading again", () => {
    draw({ list: listOf(FILES), reading: true });
    expect(screen.getByText(/Files/)).toHaveTextContent("3 Files +24 −8, Reading Again");
    expect(screen.getAllByRole("button")).toHaveLength(3);
  });

  it("three files, one open", () => {
    draw({ list: listOf(FILES), open: opened("harmonics/fit.py") });
    expect(screen.getByText(/Files/)).toHaveTextContent("3 Files +24 −8");
    expect(shown()).not.toContain("Reading");
    const [fit, nodal] = screen.getAllByRole("listitem");
    expect(fit).toHaveTextContent("harmonics/fit.py+15 −6");
    expect(within(fit as HTMLElement).getByRole("insertion")).toHaveTextContent("x = 2");
    expect(nodal?.querySelector(".file-diff")).toBeNull();
  });

  it("one file", () => {
    draw({ list: listOf([file("a.py")]) });
    expect(screen.getByText(/1 File/)).toHaveTextContent(/^1 File \+15 −6$/);
  });

  it("new, deleted and renamed", () => {
    draw({
      list: listOf([
        file("a.py", { status: "added", untracked: true }),
        file("b.py", { status: "deleted", insertions: 0 }),
        file("c.py", { status: "renamed", previousPath: "x.py", insertions: 0, deletions: 0 }),
      ]),
      open: opened("c.py", { patch: { text: "rename from x.py\n", truncated: false } }),
    });
    const [added, deleted, renamed] = screen.getAllByRole("listitem");
    expect(added).toHaveTextContent("a.pyNew+15 −6");
    expect(deleted).toHaveTextContent("b.pyDeleted−6");
    expect(renamed).toHaveTextContent("Renamed From x.py");
    expect(renamed).toHaveTextContent("Its Text Is The Same");
  });

  it("binary, whose lines nobody counted", () => {
    const binary = { binary: true, insertions: null, deletions: null };
    draw({
      list: listOf([file("a.png", binary), FILES[0] as ChangedFile]),
      open: opened("a.png", {
        patch: { text: "Binary files a/x and b/x differ\n", truncated: false },
      }),
    });
    expect(screen.getAllByRole("listitem")[0]).toHaveTextContent("a.pngNot Counted");
    expect(screen.getByText("Binary, Not Shown")).toBeInTheDocument();
    expect(screen.getByText(/2 Files/)).toHaveTextContent("2 Files, At Least +15 −6");
  });

  it("nothing counted at all", () => {
    draw({ list: listOf([file("a.png", { insertions: null, deletions: null })]) });
    expect(screen.getByText(/1 File/)).toHaveTextContent("1 File, Not Counted");
  });

  it("withheld, with its reason and no way to open it", () => {
    const withheld = "Looks Like A Credential";
    draw({ list: listOf([file(".env", { withheld, insertions: null, deletions: null })]) });
    expect(screen.getByText("Not Shown: Looks Like A Credential")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("refused after it was opened, or not read", () => {
    const refusal = "Not Shown: It Could Not Be Read.";
    const { unmount } = draw({
      list: listOf([file("a.py")]),
      open: opened("a.py", { patch: null, error: refusal }),
    });
    expect(screen.getByRole("alert")).toHaveTextContent(refusal);
    unmount();
    draw({ list: listOf([file("a.py")]), open: opened("a.py", { error: "Git Timed Out" }) });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "This File Could Not Be Read. Git Timed Out.",
    );
    expect(screen.getByRole("insertion")).toBeInTheDocument();
  });

  it("a file that is being read", () => {
    draw({ list: listOf([file("a.py")]), open: opened("a.py", { patch: null }) });
    expect(screen.getByText("Reading This File")).toBeInTheDocument();
  });

  it("not compared, and no promise beside it", () => {
    const notCompared = Array.from({ length: 32 }, (_, i) => ({
      path: `sub/${i}`,
      why: "A Submodule, With A History Of Its Own",
    }));
    draw({ list: listOf([], { notCompared }) });
    expect(screen.getByText("Not Compared:")).toBeInTheDocument();
    const rows = screen.getAllByRole("listitem");
    expect(rows).toHaveLength(20);
    expect(rows[0]).toHaveTextContent("sub/0A Submodule, With A History Of Its Own");
    expect(screen.getByText("12 More")).toBeInTheDocument();
    expect(screen.getByText("No Difference Was Found In What Was Compared")).toBeInTheDocument();
    expect(shown()).not.toContain("Nothing Differs");
  });

  it("a cut list, which says no number of its own", () => {
    const whyTruncated = "New Files Are Only Listed With Git 2.55 Or Newer";
    const { unmount } = draw({ list: listOf(FILES, { truncated: true, whyTruncated }) });
    expect(
      screen.getByText(`Not Every File Could Be Listed. ${whyTruncated}.`),
    ).toBeInTheDocument();
    expect(shown()).not.toMatch(/3 Files|\+24/);
    unmount();
    draw({ list: listOf([], { truncated: true }) });
    expect(screen.getByText("Not Every File Could Be Listed.")).toBeInTheDocument();
    expect(screen.getByText("No Difference Was Found In What Was Compared")).toBeInTheDocument();
    expect(shown()).not.toContain("Nothing Differs");
  });

  it("nothing", () => {
    draw({ list: listOf([]) });
    expect(screen.getByText("Nothing Differs From Where This Thread Began")).toBeInTheDocument();
    expect(shown()).not.toContain("0 Files");
  });

  it("no worktree, one that is gone, and no base", () => {
    const none = "This Thread Has No Worktree Of Its Own, So There Is Nothing To Compare.";
    const { unmount } = draw({ error: none }, { thread: { ...thread, worktreePath: null } });
    expect(shown()).toBe(`${none}Shipping Requires An Isolated Worktree`);
    unmount();
    const gone = "This Thread's Worktree Is Gone, So Its Files Cannot Be Compared.";
    draw({ error: gone });
    expect(shown()).toBe(gone);
  });

  it("not readable, with a way to read it again", async () => {
    draw({ error: "Git Timed Out" });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The Changes Could Not Be Read. Git Timed Out.",
    );
    await userEvent.setup().click(screen.getByRole("button", { name: "Read Again" }));
    expect(read).toHaveBeenCalledOnce();
  });

  it("not readable after it was read, beside what stands", () => {
    draw({ list: listOf(FILES), error: "Git Timed Out", reading: true });
    expect(screen.getByRole("alert")).toHaveTextContent(/^The Changes Could Not Be Read\./);
    expect(screen.getByRole("button", { name: "Read Again" })).toHaveAttribute("aria-busy", "true");
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
  });

  it("an old server", () => {
    draw({ offered: false });
    expect(shown()).toBe("This Server Does Not Show Changes Yet");
  });
});

describe("one turn", () => {
  const recording = threadRecording();
  const turn = turnsOf(recording, THREADS.harmonics.id, null).find(({ files }) => files.length > 0);
  if (turn === undefined) throw new Error("No turn wrote");
  const of = { recording, turn, onStep };

  it("one turn shows what its calls say, and says that git was not asked", async () => {
    const user = userEvent.setup();
    draw({ list: listOf([file("other.py")]) }, of);
    expect(screen.getByRole("button", { name: "Whole Thread", pressed: true })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "This Turn" }));
    expect(screen.getByText("3 Files", { exact: false })).toHaveTextContent("3 Files +24 \u22128");
    expect(
      screen.getByText("As The Calls Say It. Later Turns May Have Changed It Again."),
    ).toBeVisible();
    expect(shown()).not.toContain("other.py");
    await user.click(
      screen.getByRole("button", { name: "fit.py In harmonics, 15 Added, 6 Removed" }),
    );
    const edits = screen.getAllByRole("button", { name: /^Edited At/ });
    expect(edits).toHaveLength(2);
    expect(document.querySelectorAll(".diff-line").length).toBeGreaterThan(20);
    if (edits[0]) await user.click(edits[0]);
    expect(onStep).toHaveBeenCalledOnce();
    await user.click(screen.getByRole("button", { name: "Whole Thread" }));
    expect(shown()).toContain("other.py");
  });

  it("begins with the file of the selected step, needs no list, and keeps the ship under the thread", async () => {
    const user = userEvent.setup();
    const seq = turn.items.find((item) => item.kind === "step" && item.step === "edit")?.seq;
    const { unmount } = draw({ error: "Gone" }, of);
    await user.click(screen.getByRole("button", { name: "This Turn" }));
    expect(screen.getAllByRole("button", { expanded: false })).toHaveLength(3);
    unmount();
    draw(readUnder("s1", {}, listOf([file("fit.py")])), { ...of, selected: seq ?? null });
    const ship = screen.getByRole("region", { name: "Ship", hidden: true });
    expect(ship).toBeVisible();
    await user.click(screen.getByRole("button", { name: "This Turn" }));
    expect(screen.getAllByRole("button", { expanded: true })).toHaveLength(1);
    expect(ship).not.toBeVisible();
    await user.click(screen.getByRole("button", { name: "Whole Thread" }));
    expect(screen.getByRole("region", { name: "Ship" })).toBe(ship);
  });

  it("goes back to the whole thread for a file or a ship that is asked for, and for another thread", async () => {
    const user = userEvent.setup();
    const props = { ...QUIET, ...of, isPart: false, wide: false };
    const changes = { ...NOTHING, list: listOf([file("other.py")]) };
    const { rerender } = render(<Changes {...{ thread, changes }} {...props} />);
    await user.click(screen.getByRole("button", { name: "This Turn" }));
    const onFile = vi.fn();
    rerender(<Changes {...{ thread, changes }} {...props} toFile="other.py" onFile={onFile} />);
    expect(shown()).toContain("other.py");
    expect(onFile).toHaveBeenCalledOnce();
    await user.click(screen.getByRole("button", { name: "This Turn" }));
    rerender(<Changes thread={{ ...thread, id: "b" }} changes={changes} {...props} />);
    expect(screen.getByRole("button", { name: "Whole Thread", pressed: true })).toBeVisible();
  });

  it("says that nothing was recorded only of a turn that is all here", async () => {
    const user = userEvent.setup();
    const { rerender } = draw({}, { ...of, turn: { ...turn, items: [] } });
    await user.click(screen.getByRole("button", { name: "This Turn" }));
    expect(screen.getByText("No File Edits Were Recorded In This Turn")).toBeVisible();
    rerender(
      <Changes
        {...{ thread, ...QUIET, ...of, isPart: false, wide: false, recording: null }}
        changes={NOTHING}
        turn={{ ...turn, items: [] }}
      />,
    );
    expect(
      screen.getByText("No File Edit Of This Turn Is In What Is Loaded Of The Log"),
    ).toBeVisible();
  });
});

it("ties the edits of a thread on Windows to the paths of git", async () => {
  const root = "C:\\r\\w";
  const recording = recordingOf({ ...write(4, "harmonics\\fit.py"), worker: "a" });
  const lane = { ...[...threadRecording().lanes.values()][0], root };
  const lanes = new Map([["a", lane as never]]);
  draw(
    { list: listOf([file("harmonics/fit.py")]), open: opened("harmonics/fit.py") },
    { recording: { ...recording, lanes } },
  );
  expect(screen.getByRole("button", { name: /^Edited Once/ })).toBeVisible();
});

/** The list with files that open and close. */
function Live({ files }: { readonly files: readonly ChangedFile[] }) {
  const [open, setOpen] = useState<ThreadChanges["open"]>(new Map());
  const toggle = (path: string) =>
    setOpen((was) => {
      const next = new Map(was);
      if (!next.delete(path)) {
        next.set(path, { patch: { text: PATCH, truncated: false }, error: null, seal: null });
      }
      return next;
    });
  return (
    <Changes
      thread={thread}
      changes={{ ...NOTHING, list: listOf(files), open, toggle }}
      recording={recordingOf()}
      isPart={false}
      wide={false}
      onStep={onStep}
      {...QUIET}
    />
  );
}

describe("a file", () => {
  it("names its counts, opens and closes by its button, and keeps the focus there", async () => {
    const user = userEvent.setup();
    render(<Live files={FILES} />);
    const names = screen.getAllByRole("button").map((one) => one.getAttribute("aria-label"));
    expect(names).toEqual([
      "fit.py In harmonics, 15 Added, 6 Removed",
      "nodal.py In harmonics, New, 5 Added",
      "test_fit.py In tests, 4 Added, 2 Removed",
    ]);
    const button = screen.getByRole("button", { name: /^fit\.py/ });
    expect(button).toHaveAttribute("aria-expanded", "false");
    await user.click(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("region", { name: "Changes Of harmonics/fit.py" })).toBeVisible();
    await user.keyboard("{Enter}");
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(button).toHaveFocus();
  });

  it("is spelled where its name would turn the words round", () => {
    render(<Live files={[file("a\u202e/b\u202eyp.exe")]} />);
    const button = screen.getByRole("button");
    expect(button).toHaveAccessibleName("b\\u202Eyp.exe In a\\u202E, 15 Added, 6 Removed");
    expect(button).toHaveAttribute("title", "a\\u202E/b\\u202Eyp.exe");
    expect(button).toHaveTextContent("a\\u202E/b\\u202Eyp.exe");
    expect(document.body.innerHTML).not.toContain("\u202e");
  });

  it("is spelled with why it is withheld, and where it is not compared", () => {
    const files = [file("a.py", { withheld: "Looks Like \u202eA Key" })];
    const notCompared = [{ path: "sub/\u202eyp", why: "A Submodule" }];
    draw({ list: listOf(files, { notCompared }) });
    expect(shown()).toContain("Looks Like \\u202EA Key");
    expect(shown()).toContain("sub/\\u202Eyp");
    expect(document.body.innerHTML).not.toContain("\u202e");
  });

  it("is in sight when it closes, wherever its lines were read", async () => {
    render(<Live files={FILES} />);
    const button = screen.getByRole("button", { name: /^fit\.py/ });
    const sought = vi.spyOn(Element.prototype, "scrollIntoView");
    await userEvent.setup().click(button);
    expect(sought).not.toHaveBeenCalled();
    await userEvent.setup().click(button);
    expect(sought.mock.contexts).toEqual([button]);
    sought.mockRestore();
  });

  it("says how often it was edited, and leads to the last of those steps", async () => {
    const list = listOf([file("fit.py")]);
    const recording = recordingOf(
      write(3, "fit.py", AT - 120_000),
      write(5, "fit.py", AT - 60_000),
      write(9, "fit.py"),
      write(11, "fit.py", AT, "b"),
      write(12, "other.py"),
    );
    const { unmount } = draw({ list, open: opened("fit.py") }, { recording });
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Edited 3 Times, Last At 07:41" }));
    expect(onStep).toHaveBeenCalledExactlyOnceWith(9);
    unmount();
    draw(
      { list, open: opened("fit.py") },
      { recording: recordingOf(write(3, "fit.py", AT - 86_400_000)), isPart: true },
    );
    expect(
      screen.getByRole("button", { name: "Edited At Least Once, Last At Dec 23, 07:41" }),
    ).toBeInTheDocument();
  });

  it("counts the edits of a renamed file under its old name, too", () => {
    draw(
      {
        list: listOf([file("fit.py", { status: "renamed", previousPath: "old.py" })]),
        open: opened("fit.py"),
      },
      { recording: recordingOf(write(3, "old.py"), write(5, "fit.py")) },
    );
    expect(
      screen.getByRole("button", { name: "Edited 2 Times, Last At 07:41" }),
    ).toBeInTheDocument();
  });

  it("says that no edit is recorded only when all of the thread is here", () => {
    const state = { list: listOf([file("fit.py")]), open: opened("fit.py") };
    const { unmount } = draw(state);
    expect(
      screen.getByText("No Edit Of This File Is Recorded. A Command May Have Changed It."),
    ).toBeInTheDocument();
    unmount();
    const { unmount: away } = draw(state, { isPart: true });
    expect(
      screen.getByText("No Edit Of This File Is In What Is Loaded Of The Log."),
    ).toBeInTheDocument();
    away();
    draw(state, { recording: null });
    expect(shown()).not.toMatch(/No Edit|Edited/);
  });

  it("says once, under the list, what the record ties", () => {
    draw({ list: listOf(FILES), open: opened("harmonics/fit.py") });
    expect(screen.getAllByText("The Record Ties A File To Its Edits, Not A Line.")).toHaveLength(1);
  });
});

describe("the way out below it", () => {
  const ship = () => screen.getByRole("button", { name: /^Commit .* And Push$/ });
  /** Two files of a commit, of which one is staged, all of it read under `s1`. */
  const staged = (mode: ThreadChanges["mode"]) => ({
    ...readUnder(
      "s1",
      { staged: ["fit.py"], unstaged: ["new.py"], skipped: [] },
      listOf([file("fit.py"), file("new.py", { previousPath: "old.py" }), file("c.py")]),
    ),
    mode,
  });
  const rows = () =>
    within(screen.getAllByRole("list")[0] ?? document.body)
      .getAllByRole("button")
      .map((one) => one.getAttribute("aria-label"));

  it("says of each listed file whether it is in the commit, where only what is staged goes", () => {
    draw(staged("staged"));
    expect(rows()).toEqual([
      "fit.py, 15 Added, 6 Removed",
      "new.py, Not In This Commit, 15 Added, 6 Removed",
      "c.py, Not In This Commit, 15 Added, 6 Removed",
    ]);
    expect(screen.getAllByText("Not In This Commit")).toHaveLength(2);
    expect(ship()).toHaveTextContent("Commit 1 File And Push");
  });

  it("speaks of no commit once what was staged went out", () => {
    const changes = staged("staged");
    draw({ ...changes, preflight: changes.preflight && { ...changes.preflight, staged: [] } });
    expect(screen.queryByText("Not In This Commit")).toBeNull();
  });

  it("says nothing of it where everything goes, and names a file once with why it stays", () => {
    const changes = staged("all");
    const reason = "Skipped \u2014 Looks Like A Credential";
    const preflight = changes.preflight && {
      ...changes.preflight,
      skipped: [{ path: "c.py", reason }],
    };
    draw({ ...changes, preflight });
    expect(screen.queryByText("Not In This Commit")).toBeNull();
    expect(screen.getAllByText(reason)).toHaveLength(1);
    expect(ship()).toHaveTextContent("Commit 2 Files And Push");
  });

  it("holds while the list, or one open file, is older than the seal", () => {
    const now = readUnder("s1", {}, listOf([file("fit.py")]));
    const { unmount } = draw({ ...now, open: opened("fit.py") });
    expect(ship()).toBeEnabled();
    unmount();
    const older = draw({ ...now, seal: "s0" });
    expect(ship()).toBeDisabled();
    older.unmount();
    draw({ ...now, open: opened("fit.py", { seal: "s0" }), reading: true });
    expect(ship()).toBeDisabled();
    expect(ship()).toHaveAccessibleDescription("Reading The Changes Again");
  });

  it("is of its thread: another one begins with its own", async () => {
    const props = { isPart: false, wide: false, onStep, recording: recordingOf(), ...QUIET };
    const changes = readUnder("s1", {}, listOf([file("fit.py")]));
    const { rerender } = render(<Changes {...{ thread, changes }} {...props} />);
    const field = () => screen.getByLabelText<HTMLTextAreaElement>("Commit Message");
    await userEvent.setup().type(field(), "Typed ");
    expect(field().value).toMatch(/Typed/);
    rerender(<Changes thread={{ ...thread, id: "b" }} changes={changes} {...props} />);
    expect(field().value).not.toMatch(/Typed/);
  });

  it("is not there for a thread without a worktree, nor before anything was read", () => {
    draw({ ...readUnder("s1"), list: null });
    expect(shown()).toBe("Reading The Changes");
    draw(readUnder("s1"), { thread: { ...thread, worktreePath: null } });
    expect(screen.queryByRole("region", { name: "Ship" })).toBeNull();
  });

  it("has no scroller of its own", () => {
    draw(readUnder("s1"));
    const inside = [...screen.getByRole("region", { name: "Ship" }).querySelectorAll("*")];
    expect(inside.filter(({ className }) => /overflow|scroll/.test(String(className)))).toEqual([]);
  });
});
