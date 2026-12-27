import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { StepRow } from "#components/thread/StepRow";
import type { PermissionRequest, ToolCall } from "#lib/recorder/recording";
import { type StepKind, type TurnItem, turnsOf } from "#lib/thread/turns";
import { NOW, THREADS, threadRecording } from "#test/threads-fixture";

const recording = threadRecording();
const items = Object.values(THREADS).flatMap(({ id }) =>
  turnsOf(recording, id, null).flatMap((turn) => turn.items),
);
type Step = Extract<TurnItem, { kind: "step" }>;
type Ask = Extract<TurnItem, { kind: "ask" }>;
const someStep = items.find((item): item is Step => item.kind === "step");
const someAsk = items.find((item): item is Ask => item.kind === "ask");

function step(
  name: string,
  input: unknown,
  kind: StepKind,
  {
    ran = true,
    result = null as unknown,
    cut = false,
    ...more
  }: Partial<ToolCall> & { ran?: boolean | null; result?: unknown; cut?: boolean } = {},
): Step {
  if (someStep === undefined) throw new Error("No step");
  const call = { ...someStep.call, name, input, at: NOW, end: NOW + 4200, failed: false, ...more };
  const back = { result: () => result, cut: () => cut };
  return { ...someStep, seq: 7, at: NOW, step: kind, ran, call, ...back };
}
function ask(outcome: PermissionRequest["outcome"], answer: Ask["answer"] = null): Ask {
  if (someAsk === undefined) throw new Error("No request");
  const request = { ...someAsk.request, tool: "Bash", input: { command: "ls -la" }, outcome };
  return { ...someAsk, request, answer };
}
const row = (item: TurnItem, live = false) => {
  render(<StepRow item={item} root="/srv/app" live={live} />);
  return screen.getByRole("button");
};
const words = (item: TurnItem, live = false) => {
  const line = row(item, live);
  return [...line.querySelectorAll(".verb, .target, .note, .failed, .lost, .lasted")].map(
    (part) => part.textContent,
  );
};

describe("a command of several lines", () => {
  const command = "set -e\n\nls -la\nrm -rf old";
  const said = (item: TurnItem) => {
    const line = row(item);
    return [...line.querySelectorAll(".target, .note, .rest")].map((part) => part.textContent);
  };

  it("stands on its row with the first that runs something and the number of the others", async () => {
    expect(said(step("Bash", { command }, "command"))).toEqual(["ls -la", "3 More Lines"]);
    await userEvent.click(screen.getByRole("button"));
    expect(screen.getByRole("region", { name: "What Was Run" }).textContent).toBe(command);
  });

  it("is told the same of a question and of a tool that is named", () => {
    const { request, ...item } = ask("denied");
    const denied = {
      ...request,
      input: { command: "ls\nrm -rf old" },
      by: "user",
      note: "No",
    } as const;
    expect(said({ ...item, request: denied })).toEqual(["ls", "1 More Line", "No"]);
    document.body.replaceChildren();
    expect(said(step("mcp__ops__run", { command }, "tool"))).toEqual([
      "mcp__ops__run",
      "ls -la",
      "3 More Lines",
    ]);
  });
});

describe("a question that the log ends", () => {
  const end = new Date(2026, 11, 24, 7, 5).getTime();
  const ended = (by: PermissionRequest["by"], outcome: PermissionRequest["outcome"], note = "") => {
    const item = ask(outcome);
    const request = { ...item.request, by, end, note: note === "" ? null : note };
    return { ...item, request, untold: by === "provider" };
  };
  it.each([
    [ended("user", "allowed"), ["Allowed", "ls -la"], "Allowed By You At 07:05"],
    [
      ended("user", "denied", "Not\u202E Now"),
      ["Denied", "ls -la", "Not\\u202E Now"],
      "Denied By You At 07:05: Not\\u202E Now",
    ],
    // One line has no room for the second, and opened it has both.
    [
      ended("user", "denied", "Not Now.\n\nUse The Copy"),
      ["Denied", "ls -la", "Not Now. Use The Copy"],
      "Denied By You At 07:05: Not Now. Use The Copy",
    ],
    [
      ended("timeout", "timedOut"),
      ["Auto-Denied", "ls -la"],
      "Nobody Answered. Claude Code Denied It At 07:05",
    ],
    [ended("provider", "abandoned"), ["Withdrawn", "ls -la"], "Withdrawn By Claude Code At 07:05"],
    [
      ended("turn_cancelled", "abandoned"),
      ["Not Answered", "ls -la", "The Turn Was Stopped"],
      "The Turn Was Stopped Before An Answer",
    ],
  ] as const)("says who or what ended it, whatever this window sent", async (item, line, whole) => {
    // This window's answer came too late, or was the other one.
    render(<StepRow item={{ ...item, answer: "allow" }} root={null} provider="claude_code" />);
    const button = screen.getByRole("button");
    const parts = [...button.querySelectorAll(".verb, .target, .note")];
    expect(parts.map((part) => part.textContent)).toEqual(line);
    await userEvent.setup().click(button);
    expect(screen.getByText(whole)).toBeVisible();
  });
});

describe("StepRow", () => {
  it.for<readonly [item: TurnItem, line: readonly string[]]>([
    [step("Read", { file_path: "/srv/app/src/a.ts" }, "read"), ["Read", "src/a.ts", "4 s"]],
    [step("Write", { file_path: "/srv/app/b.ts" }, "edit"), ["Wrote", "b.ts", "4 s"]],
    [step("Bash", { command: "ls" }, "command", { failed: true }), ["Ran", "ls", "Failed", "4 s"]],
    [step("Bash", { command: "ls" }, "command", { ran: false }), ["Not Run", "ls"]],
    [
      step("Task", { description: "Find it" }, "subagent", { end: NOW + 900 }),
      ["Asked", "A Subagent", "Find it"],
    ],
    [step("spawn", { title: "Docs" }, "thread"), ["Started", "Docs", "4 s"]],
    [step("spawn", {}, "thread"), ["Started", "A Thread", "4 s"]],
    [
      step(
        "TodoWrite",
        {
          todos: [
            { content: "One", status: "completed" },
            { content: "Two", status: "in_progress" },
          ],
        },
        "tasks",
      ),
      ["Planned", "1 Of 2 Tasks Done", "Two", "4 s"],
    ],
    [step("TodoWrite", null, "tasks"), ["Planned", "0 Of 0 Tasks Done", "4 s"]],
    [
      step("WebFetch", { url: "https://example.com/a" }, "tool"),
      ["Fetched", "https://example.com/a", "4 s"],
    ],
    [
      step("Write", { file_path: "/srv/app/b.ts" }, "edit", { end: null }),
      ["Began", "b.ts", "No Result Recorded"],
    ],
    [
      step("Bash", { command: "rm -rf old" }, "command", { ran: null, end: null }),
      ["Requested", "rm -rf old", "No Result Recorded"],
    ],
    [
      step("Edit", { file_path: "/srv/app/b.ts" }, "edit", { ran: null, end: null }),
      ["Requested", "b.ts", "Edit", "No Result Recorded"],
    ],
    [ask("allowed"), ["Allowed", "ls -la"]],
    [ask("denied"), ["Denied", "ls -la"]],
    [ask("timedOut"), ["Auto-Denied", "ls -la"]],
    // The log does not say how these ended, and this window may know what it sent.
    [ask("waiting", "allow"), ["Allowed", "ls -la"]],
    [ask("unclear", "deny"), ["Denied", "ls -la"]],
    [ask("unclear"), ["Asked", "ls -la"]],
    [ask("abandoned", "allow"), ["Allowed", "ls -la"]],
    [ask("unanswered", "deny"), ["Denied", "ls -la"]],
    [ask("abandoned"), ["Not Answered", "ls -la"]],
    [{ ...ask("abandoned"), untold: true }, ["No Answer Recorded", "ls -la"]],
    // The log's own word stands above it.
    [ask("timedOut", "allow"), ["Auto-Denied", "ls -la"]],
    [
      { kind: "refused", seq: 7, at: NOW, tool: "Bash", reason: "Not here" },
      ["Refused", "Bash", "Not here"],
    ],
    [{ kind: "think", seq: 7, at: NOW, text: " One\n two " }, ["Thought", "One two"]],
    [
      { kind: "think", seq: 7, at: NOW, text: "One tw", cut: true },
      ["Thought", "One tw", "Cut Off"],
    ],
    [
      { kind: "think", seq: 7, at: NOW, text: "**Reading `fit.py`**\n\n2 ** 3 is 8" },
      ["Thought", "Reading fit.py 2 ** 3 is 8"],
    ],
  ])("names a step in one line: %$", ([item, line]) => {
    expect(words(item)).toEqual(line);
  });

  it("says what is being done only while its turn runs", () => {
    const item = step("Read", { file_path: "/srv/app/a.ts" }, "read", { end: null });
    expect(words(item, true)).toEqual(["Reading", "a.ts"]);
    document.body.replaceChildren();
    // Nobody knows whether this one has begun.
    const next = step("Bash", { command: "rm -rf old" }, "command", { ran: null, end: null });
    expect(words(next, true)).toEqual(["Requested", "rm -rf old"]);
  });

  it.each(["constructor", "toString", "__proto__"])("names a tool called %s", (name) => {
    expect(words(step(name, {}, "tool"))).toEqual(["Used", name, "4 s"]);
  });

  it("opens to where a command ran, what it was said to be for and why it was asked", async () => {
    const user = userEvent.setup();
    const input = { command: "rm -r x", cwd: "/etc", description: "Tidy", reason: "Needs It" };
    await user.click(row(step("commandExecution", input, "command")));
    const said = "rm -r x\ncwd: /etc\ndescription: Tidy\nreason: Needs It";
    expect(document.querySelector("pre")?.textContent).toBe(said);
  });

  it("spells what a provider hides in a name", () => {
    const [, target] = words(step("evil\u202Etool", {}, "tool"));
    expect(target).not.toContain("\u202E");
  });

  it.for<readonly [name: string, item: Step, back: string]>([
    ["text", step("Bash", { command: "ls" }, "command", { result: "a\nb\n" }), "a\nb"],
    [
      "parts",
      step("Bash", { command: "ls" }, "command", { result: [{ text: "a" }, { text: "b" }] }),
      "a\nb",
    ],
    [
      "a command with an exit code",
      step("commandExecution", { command: "ls" }, "command", {
        failed: true,
        result: { aggregatedOutput: "no such file", exitCode: 2 },
      }),
      "no such file",
    ],
    ["fields", step("x", {}, "tool", { result: { ok: true } }), '{\n  "ok": true\n}'],
  ])("opens to what came back as %s", async ([, item, back]) => {
    await userEvent.setup().click(row(item));
    // Its line says how long it took and whether it failed.
    expect(document.querySelector(".detail")).not.toHaveTextContent(/After|Failed|4 s/);
    const shown = [...document.querySelectorAll("pre")].map((pre) => pre.textContent);
    expect(shown).toHaveLength(2);
    expect(shown[1]).toBe(back);
    if (item.call.failed) {
      expect(screen.getByText("Exit Code 2")).toBeVisible();
    }
  });

  describe("a result of which only the beginning is here", () => {
    const SENTENCE = "Only The First 32 KB Are Here";
    const claude = { name: "Bash", result: "first\nlast\n" };
    const codex = {
      name: "commandExecution",
      result: { aggregatedOutput: "first\nlast\n", exitCode: 1 },
    };
    const open = async ({ name, result }: typeof claude | typeof codex, cut = true) => {
      const item = step(name, { command: "ls" }, "command", { result, cut });
      await userEvent.setup().click(row(item));
      const [run, back] = document.querySelectorAll("pre");
      if (run === undefined || back === undefined) throw new Error("No output");
      return { run, back };
    };
    /** What lands on the clipboard; null where the browser copies the selection as it is. */
    const copied = (from: Node, to: Node, end = to.childNodes.length): string | null => {
      getSelection()?.setBaseAndExtent(from, 0, to, end);
      const setData = vi.fn();
      const isLeft = fireEvent.copy(from, { clipboardData: { setData } });
      expect(isLeft).toBe(setData.mock.calls.length === 0);
      return setData.mock.calls[0]?.[1] ?? null;
    };

    it.each([
      ["Claude Code", claude],
      ["Codex", codex],
    ])("says so under it: %s", async (_, given) => {
      const { back } = await open(given);
      const said = screen.getByText(SENTENCE);
      expect(said).toBeVisible();
      expect(back.closest("section")?.nextElementSibling).toBe(said);
    });

    it("says nothing under a whole one", async () => {
      const { run, back } = await open(claude, false);
      expect(screen.queryByText(SENTENCE)).toBeNull();
      expect(copied(run, back)).toBeNull();
    });

    it("says so in a copy that ends where it does", async () => {
      const { run, back } = await open(codex);
      const said = screen.getByText(SENTENCE);
      expect(copied(back, back)).toBe(`first\nlast\n\n${SENTENCE}`);
      // From above it, and with the end where a third click puts it.
      expect(copied(run, back)).toMatch(new RegExp(`^ls\\s*first\nlast\n\n${SENTENCE}$`));
      expect(copied(back, said, 0)).toBe(`first\nlast\n\n${SENTENCE}`);
    });

    it("takes an end before blank lines for the end", async () => {
      const { back } = await open({ name: "Bash", result: "last\n\n\n" });
      const text = document.createTreeWalker(back, NodeFilter.SHOW_TEXT).nextNode();
      if (text === null) throw new Error("No text");
      expect(copied(text, text, "last".length)).toBe(`last\n\n${SENTENCE}`);
    });

    it("leaves any other copy as it is", async () => {
      const { run, back } = await open(claude);
      const said = screen.getByText(SENTENCE);
      const text = document.createTreeWalker(back, NodeFilter.SHOW_TEXT).nextNode();
      if (text === null) throw new Error("No text");
      expect(copied(text, text, 3)).toBeNull();
      expect(copied(run, run)).toBeNull();
      expect(copied(back, said)).toBeNull();
      // A field has a selection of its own.
      const field = document.body.appendChild(document.createElement("textarea"));
      getSelection()?.setBaseAndExtent(back, 0, back, back.childNodes.length);
      const setData = vi.fn();
      expect(fireEvent.copy(field, { clipboardData: { setData } })).toBe(true);
      field.remove();
    });
  });

  it("says that nothing came back, and that nothing came back yet", async () => {
    const user = userEvent.setup();
    await user.click(row(step("Bash", { command: "ls" }, "command", { result: "" })));
    expect(screen.getByText("No Output")).toBeVisible();
    document.body.replaceChildren();
    await user.click(row(step("Bash", { command: "ls" }, "command", { end: null }), true));
    expect(screen.getByText("No Output Recorded Yet")).toBeVisible();
  });

  it("opens a request, a refusal and a thought to the whole of it", async () => {
    const user = userEvent.setup();
    await user.click(row(ask("denied")));
    expect(document.querySelector("pre")).toHaveTextContent("ls -la");
    document.body.replaceChildren();
    await user.click(row({ kind: "refused", seq: 7, at: NOW, tool: "Bash", reason: null }));
    expect(screen.getByText("The Provider Gave No Reason")).toBeVisible();
    document.body.replaceChildren();
    const text = "**One.**\n\nTwo.";
    await user.click(row({ kind: "think", seq: 7, at: NOW, text }));
    expect(document.querySelectorAll(".detail p")).toHaveLength(2);
    expect(document.querySelector(".detail strong")).toHaveTextContent(/^One\.$/);
  });
});
