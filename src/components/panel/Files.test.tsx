import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { Files } from "#components/panel/Files";
import { type FileWrite, foldLog, type Recording, type ToolCall } from "#lib/recorder/recording";
import type { ThreadTurn, TurnItem } from "#lib/thread/turns";
import { file, listOf } from "#test/ship-fixture";
import { THREADS, threadRecording } from "#test/threads-fixture";

const AT = new Date(2026, 11, 24, 7, 41).getTime();
const ROOT = "/r/w";
const onStep = vi.fn();
const onFile = vi.fn();
const lane = threadRecording().lanes.get(THREADS.harmonics.id);
if (lane === undefined) throw new Error("No lane");

const wrote = (seq: number, path: string, worker = "a"): FileWrite => ({
  seq,
  at: AT + seq * 60_000,
  worker,
  path,
  file: `${ROOT}/${path}`,
  distinct: 1,
});
const read = (seq: number, path: string, over: Partial<ToolCall> = {}): TurnItem => ({
  kind: "step",
  seq,
  at: AT + seq * 60_000,
  step: "read",
  ran: true,
  result: () => "",
  cut: () => false,
  call: {
    id: `c${seq}`,
    seq,
    at: AT,
    end: AT,
    endSeq: seq + 1,
    name: "Read",
    input: { file_path: path },
    failed: false,
    ...over,
  } as ToolCall,
});
const turnOf = (...items: readonly TurnItem[]) => ({ items, later: [] }) as unknown as ThreadTurn;
const draw = (
  writes: readonly FileWrite[],
  turns: readonly ThreadTurn[] = [],
  props: Partial<React.ComponentProps<typeof Files>> = {},
  root = ROOT,
) => {
  const recording: Recording = {
    ...foldLog([], AT),
    to: AT,
    files: writes,
    lanes: new Map([["a", { ...lane, root }]]),
  };
  return render(
    <Files
      thread="a"
      list={null}
      isPart={false}
      {...{ recording, turns, onStep, onFile }}
      {...props}
    />,
  );
};
const rows = () => [...document.querySelectorAll(".touched")].map(({ textContent }) => textContent);

beforeEach(() => {
  onStep.mockClear();
  onFile.mockClear();
});

it("counts edits and reads apart, the newest file first", () => {
  draw(
    [wrote(2, "a.py"), wrote(4, "b.py"), wrote(6, "a.py"), wrote(7, "z.py", "other")],
    [turnOf(read(1, "/r/w/a.py"), read(3, "/r/w/a.py"), read(9, "/r/w/c/d.py"))],
  );
  expect(rows()).toEqual(["c/d.pyRead Once", "a.pyEdited 2 Times, Read 2", "b.pyEdited Once"]);
  expect(screen.getByRole("button", { name: "d.py In c, Read Once" })).toBeVisible();
  expect(screen.getByRole("heading", { name: "Files Touched In This Thread" })).toBeVisible();
});

it("a file read by two calls of one turn is one row", () => {
  draw([], [turnOf(read(1, "/r/w/a.py"), read(3, "a.py"))]);
  expect(rows()).toEqual(["a.pyRead 2 Times"]);
});

it("counts no reading that failed, never came back or did not run", () => {
  draw(
    [],
    [
      turnOf(read(1, "/r/w/a.py", { failed: true }), read(3, "/r/w/b.py", { end: null }), {
        ...read(5, "/r/w/c.py"),
        ran: false,
      } as TurnItem),
    ],
  );
  expect(rows()).toEqual([]);
});

it("leads to the step of each touch", async () => {
  const user = userEvent.setup();
  draw([wrote(4, "a.py")], [turnOf(read(1, "/r/w/a.py"))]);
  await user.click(screen.getByRole("button", { name: /^a\.py/ }));
  const touches = within(screen.getByRole("group", { name: "Touches Of a.py" })).getAllByRole(
    "button",
  );
  expect(touches.map(({ textContent }) => textContent)).toEqual(["Edited 07:45", "Read 07:42"]);
  if (touches[1]) await user.click(touches[1]);
  expect(onStep).toHaveBeenCalledExactlyOnceWith(1);
});

it("tells touches of one minute apart by their seconds", async () => {
  const early = { ...wrote(1, "a.py"), at: AT + 5000 };
  draw([early, { ...early, seq: 2, at: AT + 41_000 }, wrote(3, "a.py")]);
  await userEvent.setup().click(screen.getByRole("button", { name: /^a\.py/ }));
  const group = within(screen.getByRole("group", { name: "Touches Of a.py" }));
  expect(group.getAllByRole("button").map(({ textContent }) => textContent)).toEqual([
    "Edited 07:44",
    "Edited 07:41:41",
    "Edited 07:41:05",
  ]);
});

it("a path is shown relative to the worktree, and one outside of it whole", () => {
  draw(
    [wrote(4, "src\\a.py")],
    [turnOf(read(1, "C:\\w\\src\\a.py"), read(2, "D:\\else\\b.py"))],
    {},
    "C:\\w",
  );
  expect(rows()).toEqual(["src/a.pyEdited Once, Read Once", "D:\\else\\b.pyRead Once"]);
});

it("spells a name that would turn the words round, and one of Windows by its last part", () => {
  draw([wrote(4, "a/\u202eyp.exe"), { ...wrote(2, "b.py"), path: "D:\\else\\b.py" }]);
  expect(rows()).toEqual(["a/\\u202Eyp.exeEdited Once", "D:\\else\\b.pyEdited Once"]);
  expect(screen.getByRole("button", { name: "b.py In D:\\else, Edited Once" })).toBeVisible();
  expect(document.body.innerHTML).not.toContain("\u202e");
});

it("a path called constructor is a file", () => {
  draw([wrote(1, "constructor"), wrote(2, "__proto__")]);
  expect(rows()).toEqual(["__proto__Edited Once", "constructorEdited Once"]);
});

it("a touched file that differs leads to its lines, one that does not has no button", async () => {
  const user = userEvent.setup();
  const files = [file("a.py"), file("new.py", { previousPath: "old.py", status: "renamed" })];
  const list = { ...listOf(), files };
  draw([wrote(1, "a.py"), wrote(2, "b.py"), wrote(3, "old.py")], [], { list });
  const buttons = screen.getAllByRole("button", { name: /^Changes Of/ });
  expect(buttons.map((one) => one.getAttribute("aria-label"))).toEqual([
    "Changes Of old.py",
    "Changes Of a.py",
  ]);
  if (buttons[0]) await user.click(buttons[0]);
  expect(onFile).toHaveBeenCalledExactlyOnceWith("new.py");
});

it("says what it cannot know", () => {
  const { unmount } = draw([wrote(1, "a.py")]);
  expect(screen.getByText("Files That Only A Command Touched Are Not Here.")).toBeVisible();
  unmount();
  const whole = draw([]);
  expect(screen.getByText("No Files Were Touched")).toBeVisible();
  whole.unmount();
  const part = draw([], [], { isPart: true });
  expect(screen.getByText("None In The Part Of The Log That Is Loaded")).toBeVisible();
  part.unmount();
  draw([wrote(1, "a.py")], [], { isPart: true });
  expect(screen.getByText("Counted In The Part Of The Log That Is Loaded.")).toBeVisible();
});

it("draws 200 rows, then 200 more", async () => {
  const user = userEvent.setup();
  draw(Array.from({ length: 450 }, (_, at) => wrote(at + 1, `${at}.py`)));
  expect(rows()).toHaveLength(200);
  await user.click(screen.getByRole("button", { name: "200 More" }));
  expect(rows()).toHaveLength(400);
  await user.click(screen.getByRole("button", { name: "50 More" }));
  expect(rows()).toHaveLength(450);
  expect(screen.queryByRole("button", { name: /More$/ })).toBeNull();
});
