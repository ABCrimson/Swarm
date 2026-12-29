import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { Commands } from "#components/panel/Commands";
import { day } from "#lib/recorder/clock";
import type { PermissionRequest } from "#lib/recorder/recording";
import type { ThreadTurn, TurnItem } from "#lib/thread/turns";
import { useLink } from "#store/link";

const AT = new Date(2026, 11, 24, 7, 41).getTime();
const onStep = vi.fn();
let seq = 0;

/** A command that ran and came back. */
const ran = (
  command: string,
  {
    exit,
    result = exit === undefined ? "done" : { exitCode: exit },
    ...over
  }: {
    readonly exit?: number;
    readonly result?: unknown;
    readonly ran?: boolean | null;
    readonly failed?: boolean;
    readonly end?: number | null;
  } = {},
): TurnItem => {
  seq += 10;
  const { failed = exit !== undefined && exit !== 0, end = AT, ran: begun = true } = over;
  return {
    kind: "step",
    seq,
    at: AT,
    step: "command",
    ran: begun,
    result: () => result,
    cut: () => false,
    call: {
      id: `c${seq}`,
      seq,
      at: AT,
      end,
      endSeq: end,
      name: "Bash",
      input: { command },
      failed,
    },
  } as unknown as TurnItem;
};
const open = (command: string): TurnItem => ran(command, { end: null });
/** The question about a command that somebody refused. */
const refused = (command: string, over: Partial<PermissionRequest> = {}): TurnItem => {
  seq += 10;
  const request = {
    seq,
    tool: "Bash",
    input: { command },
    outcome: "denied",
    by: "user",
    note: null,
    callSeq: null,
    ...over,
  };
  return { kind: "ask", seq, at: AT, request, answer: null, untold: false } as unknown as TurnItem;
};
const commands = (
  items: readonly TurnItem[],
  props: Partial<React.ComponentProps<typeof Commands>> = {},
  outcome = "finished",
) => {
  const turn = { items, later: [], turn: { outcome } } as unknown as ThreadTurn;
  return render(
    <Commands
      turns={[turn]}
      {...{ provider: "claude_code", isEnded: false, isPart: false, today: day(AT), onStep }}
      {...props}
    />,
  );
};
const rows = () =>
  [...document.querySelectorAll(".ran")].map((row) => [
    row.querySelector(".ran-line")?.textContent,
    row.querySelector(".ran-end")?.textContent,
  ]);

beforeEach(() => {
  seq = 0;
  onStep.mockClear();
});

it("shows the exit code only of what ran", () => {
  commands([ran("pytest -q", { exit: 1 }), refused("git push"), open("sleep 600")]);
  expect(rows()).toEqual([
    ["sleep 600", "No Result Recorded"],
    ["git push", "Denied"],
    ["pytest -q", "Exit 1"],
  ]);
  expect(screen.getByText("Exit 1")).toHaveAttribute("data-tone", "fail");
});

it("a denied command is denied, with who denied it", () => {
  commands([
    refused("rm -r a"),
    refused("rm -r b", { outcome: "timedOut", by: "timeout" }),
    refused("rm -r c", { by: "provider", note: "Not here" }),
    // Nothing ran, and nobody said no.
    refused("rm -r d", { outcome: "abandoned", by: "turn_ended" }),
  ]);
  expect(rows()).toEqual([
    ["rm -r c", "Declined"],
    ["rm -r b", "Auto-Denied"],
    ["rm -r a", "Denied"],
  ]);
});

it("a command that never answered has no result recorded, and has not failed", () => {
  const { unmount } = commands([open("a")]);
  expect(rows()).toEqual([["a", "No Result Recorded"]]);
  expect(screen.getByText("No Result Recorded")).not.toHaveAttribute("data-tone");
  unmount();
  const { unmount: gone } = commands([open("a")], {}, "open");
  expect(rows()).toEqual([["a", "Running"]]);
  gone();
  const { unmount: over } = commands([open("a")], { isEnded: true }, "open");
  expect(rows()).toEqual([["a", "No Result Recorded"]]);
  over();
  // It may be over by now.
  useLink.setState({ link: { kind: "away", heardAt: AT, refused: false } });
  const earlier = { busy: false, onPress: () => {} };
  commands([open("a")], { isPart: true, earlier }, "open");
  expect(rows()).toEqual([["a", "No Result Recorded"]]);
  expect(screen.queryByRole("button", { name: "Load Earlier Turns" })).toBeNull();
  act(() => useLink.setState({ link: { kind: "here" } }));
  expect(rows()).toEqual([["a", "Running"]]);
  expect(screen.getByRole("button", { name: "Load Earlier Turns" })).toBeVisible();
});

it("a command without an exit code says Ended or Failed, and no number", () => {
  commands([
    ran("a"),
    ran("b", { failed: true }),
    ran("c", { failed: true, result: "[Tool call stopped while running: a new message came]" }),
    ran("d", { ran: false, end: null }),
    ran("e", { ran: null, end: null }),
    ran("f", { exit: 0 }),
  ]);
  expect(rows()).toEqual([
    ["f", "Exit 0"],
    ["e", "Requested"],
    ["d", "Not Run"],
    ["c", "Stopped"],
    ["b", "Failed"],
    ["a", "Ended"],
  ]);
});

it("a denied command and its question are one row", async () => {
  const user = userEvent.setup();
  const call = ran("git push", { ran: false, failed: true });
  commands([call, refused("git push", { callSeq: call.seq })]);
  expect(rows()).toEqual([["git push", "Denied"]]);
  await user.click(screen.getByRole("button", { name: /git push/ }));
  await user.click(screen.getByRole("button", { name: "Show Its Step" }));
  expect(onStep).toHaveBeenCalledExactlyOnceWith(call.seq);
});

it("a command with a line end or a direction mark in it is one row, spelled out", () => {
  commands([ran("echo \u202Eabc\ngit status\n")]);
  expect(rows()).toEqual([["echo \\u202Eabc", "Ended"]]);
  expect(document.querySelector(".ran")).toHaveTextContent("1 More Line");
});

it("keeps the end of a long command, and all of it for one who hears it", () => {
  const long = `python -m tides ${"--station x ".repeat(12)}--out build/table.json`;
  commands([ran(long)]);
  expect(rows()[0]?.[0]).toBe(long);
  expect(document.querySelector(".ran-line > :last-child")?.textContent).toMatch(/table\.json$/);
});

it.each([0, 1])("cuts a long command within no letter, %i before its end", (more) => {
  const long = `${"\u{1F30A}".repeat(60)}${"x".repeat(more)}`;
  commands([ran(long)]);
  const parts = [...document.querySelectorAll(".ran-line > *")].map(
    ({ textContent }) => textContent,
  );
  expect(parts).toHaveLength(2);
  for (const part of parts) expect(part.isWellFormed()).toBe(true);
  expect(parts.join("")).toBe(long);
});

it("opens what came back, and lists no reading that is no command", async () => {
  const user = userEvent.setup();
  const other = ran("x");
  if (other.kind !== "step") throw new Error("No step");
  const read = { ...other, call: { ...other.call, name: "Read", input: { file_path: "/w/a.py" } } };
  commands([read, ran("sed -n 1,5p a.py", { result: "import numpy" })]);
  expect(rows()).toEqual([["sed -n 1,5p a.py", "Ended"]]);
  await user.click(screen.getByRole("button", { name: /^sed/ }));
  expect(screen.getByRole("region", { name: "What Came Back" })).toHaveTextContent("import numpy");
});

it("says that there are none only of a whole log", () => {
  const { unmount } = commands([]);
  expect(screen.getByText("No Commands Were Run")).toBeVisible();
  unmount();
  commands([], { isPart: true });
  expect(screen.getByText("None In The Part Of The Log That Is Loaded")).toBeVisible();
});

it("200 rows, then 200 more", async () => {
  const user = userEvent.setup();
  commands(Array.from({ length: 250 }, (_, at) => ran(`echo ${at}`)));
  expect(rows()).toHaveLength(200);
  expect(rows()[0]?.[0]).toBe("echo 249");
  await user.click(screen.getByRole("button", { name: "50 More" }));
  expect(rows()).toHaveLength(250);
});
