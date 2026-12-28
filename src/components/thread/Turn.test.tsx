import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { Turn, type TurnProps } from "#components/thread/Turn";
import type { ThreadStatus } from "#lib/thread/status";
import { receiptOf, type StepKind, type ThreadTurn, turnsOf } from "#lib/thread/turns";
import { loseServer, serverIsBack } from "#test/server-link";
import { NOW, THREADS, threadRecording } from "#test/threads-fixture";

const recording = threadRecording();
const turnsFor = (name: keyof typeof THREADS) => turnsOf(recording, THREADS[name].id, null);
function pick(name: keyof typeof THREADS, holds: (turn: ThreadTurn) => boolean): ThreadTurn {
  const turn = turnsFor(name).findLast(holds);
  if (turn === undefined) throw new Error(`The fixture has no such turn in ${name}`);
  return turn;
}

const working = (turn: ThreadTurn): ThreadStatus => ({
  kind: "working",
  since: turn.turn.start,
  sinceKnown: true,
  turn: turn.turn,
  call: null,
});
const plain = {
  status: null,
  root: null,
  day: null,
  beside: false,
  partial: false,
  seen: null,
  picked: null,
  way: false,
  since: null,
  upTo: null,
};
const show = (turn: ThreadTurn, props: Partial<TurnProps> = {}) =>
  render(<Turn {...plain} turn={turn} {...props} />);
const steps = (page: HTMLElement) => page.querySelectorAll(".step, .says");

describe("Turn", () => {
  const done = pick(
    "harmonics",
    ({ turn, items }) => turn.outcome === "finished" && items.length > 1,
  );

  it("is a heading, a folded receipt and an answer; the steps are not in the document", async () => {
    const { container } = show(done);
    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent(
      done.prompt?.text.slice(0, 20) ?? "The Message For This Turn Was Not Saved",
    );
    const fold = screen.getByRole("button", { expanded: false });
    expect(steps(container)).toHaveLength(0);
    await userEvent.setup().click(fold);
    expect(fold).toHaveAttribute("aria-expanded", "true");
    expect(steps(container).length).toBeGreaterThan(0);
  });

  it("shows what was said in the shape it was given", () => {
    const [first] = done.items;
    if (first === undefined) throw new Error("No item");
    const { container } = show({
      ...done,
      items: [{ kind: "say", seq: first.seq, at: first.at, text: "- One\n- `two`" }],
    });
    expect(container.querySelectorAll(".answer li")).toHaveLength(2);
    expect(container.querySelector(".answer li code")).toHaveTextContent("two");
  });

  it("opens one step to the whole of what ran and what came back", async () => {
    const user = userEvent.setup();
    const { container } = show(done);
    await user.click(screen.getByRole("button", { expanded: false }));
    const row = container.querySelector<HTMLElement>('[data-kind="step"]');
    if (row === null) throw new Error("No step");
    expect(row.querySelector("pre")).toBeNull();
    await user.click(within(row).getByRole("button"));
    expect(row.querySelectorAll("pre")).toHaveLength(2);
  });

  it("keeps the last four steps of a running turn open and folds the ones before", () => {
    const [first] = done.items;
    if (first === undefined) throw new Error("No item");
    const items = Array.from({ length: 18 }, (_, i) => ({
      kind: "think" as const,
      seq: 1000 + i,
      at: done.turn.start + i,
      text: `Thought ${i}`,
    }));
    const turn = { ...done, items, turn: { ...done.turn, outcome: "open" as const, end: null } };
    const { container } = show(turn, { status: working(turn) });
    expect(screen.getByRole("button", { expanded: false, name: /14 Earlier Steps/ })).toBeVisible();
    expect(steps(container)).toHaveLength(4);
    expect(screen.getByText(/^Working /)).toBeVisible();
  });

  it("claims nothing of a turn that runs while the server is away", () => {
    const turn = { ...done, turn: { ...done.turn, outcome: "open" as const, end: null } };
    const request = recording.requests.get(494_568);
    if (request === undefined) throw new Error("No request");
    const { rerender } = show(turn, { status: working(turn) });
    loseServer(NOW);
    expect(screen.getByText(/^Last Heard \d\d:\d\d, In The Middle Of This Turn\.$/)).toBeVisible();
    expect(screen.queryByText(/^Working/)).toBeNull();
    const asks = { kind: "needs_you", since: request.at, request, deadline: null } as const;
    rerender(<Turn {...plain} turn={turn} status={asks} />);
    expect(screen.getByText(/^Last Heard \d\d:\d\d, Waiting For Your Answer\.$/)).toBeVisible();
    serverIsBack();
    expect(screen.getByText(/^Waiting For Your Answer \d/)).toBeVisible();
  });

  it("says how long nothing was recorded, past five minutes only", () => {
    const at = done.turn.start;
    const items = [0, 5, 13].map((minutes, i) => ({
      kind: "think" as const,
      seq: 1000 + i,
      at: at + minutes * 60_000,
      text: `Thought ${i}`,
    }));
    const turn = { ...done, items, turn: { ...done.turn, outcome: "open" as const, end: null } };
    show(turn, { status: working(turn) });
    expect(screen.getAllByText(/Of Quiet$/).map((line) => line.textContent)).toEqual([
      "8 min Of Quiet",
    ]);
  });

  it.each([
    ["interrupted", /^Stopped At \d\d:\d\d\./],
    ["cut", /^The Agent's Process Ended In The Middle Of This Turn\./],
    ["failed", /^The Turn Ended With An Error\./],
    ["lost", /^No End Was Recorded\./],
  ] as const)("says how a turn ended: %s", (outcome, words) => {
    const { container } = show({ ...done, files: [], turn: { ...done.turn, outcome, end: NOW } });
    const ending = container.querySelector(".ending");
    expect(ending?.textContent).toMatch(words);
    // It ran commands, and the log does not say what a command changed.
    expect(ending).toHaveTextContent("No File Edits Were Recorded.");
  });

  it.each([
    [{ outcome: "interrupted", cancelled: true }, {}, /^Stopped By You At \d\d:\d\d\. No /],
    [{ outcome: "interrupted", cancelled: false }, {}, /^Stopped At \d\d:\d\d\./],
    [
      { outcome: "cut", cancelled: true },
      {},
      /^Stopped By You At \d\d:\d\d\. The Agent's Process Was Ended\./,
    ],
    [
      { outcome: "cut", cancelled: true },
      { killed: true, foreign: true },
      /^Stopped At \d\d:\d\d\. The Agent's Process Was Ended\./,
    ],
    [
      { outcome: "cut", cancelled: false },
      {},
      /^The Agent's Process Ended In The Middle Of This Turn\./,
    ],
  ] as const)("says who ended it: %j %j", (more, props, words) => {
    const turn = { ...done.turn, ...more, end: NOW };
    const { container } = show({ ...done, files: [], turn }, props);
    const ending = container.querySelector(".ending");
    expect(ending?.textContent).toMatch(words);
    expect(ending?.hasAttribute("data-tone")).toBe(words.source.includes("In The Middle"));
  });

  it.each([
    ["finished", null],
    ["failed", /^The Turn Ended With An Error\./],
    ["cut", /^Stopped At /],
  ] as const)(
    "leaves a turn that was %s before its worker was killed its own end",
    (outcome, words) => {
      const { container } = show(
        { ...done, turn: { ...done.turn, outcome, end: NOW } },
        { killed: true },
      );
      const ending = container.querySelector(".ending");
      if (words === null) expect(ending).toBeNull();
      else expect(ending?.textContent).toMatch(words);
    },
  );

  const KILLED = "The Worker Was Killed Before This Message Was Sent";
  const LOST = "Swarm Does Not Know Whether The Agent Received This Message.";
  const REJECTED = "Turn Rejected: Boom\u202E";
  const HAD_IT =
    "Turn Rejected: AI Error: codex did not acknowledge turn/start within 30s; the session was shut down";
  it.each([
    ["waiting", true, null, LOST],
    ["lost", false, null, LOST],
    ["unsent", true, KILLED, `${KILLED}.`],
    ["unsent", false, REJECTED, "This Message Was Not Sent. What It Reported"],
    [
      "unsent",
      false,
      HAD_IT,
      "Swarm Does Not Know Whether The Agent Received This Message. Look For Its Work Before You Send It Again. What It Reported",
    ],
  ] as const)("says what became of a message with no turn: %s, %s, %s", (...one) => {
    const [unstarted, ended, error, words] = one;
    const turn = { ...done.turn, outcome: "open" as const, end: null, error };
    const row = {
      ...done,
      unstarted,
      items: [],
      files: [],
      turn,
      receipt: receiptOf(turn, [], null),
    };
    const { container } = show(row, { ended });
    expect(container.querySelector(".ending")).toHaveTextContent(words);
    expect(container).not.toHaveTextContent("Nothing Was Changed.");
    expect(container.querySelector(".fold")).toBeNull();
    expect(screen.queryByText(/^Working|^Queued/)).toBeNull();
  });

  it("says that a process which died left no message, and has no report to open then", () => {
    const report = (error: string) => {
      const turn = { ...done.turn, outcome: "cut" as const, error };
      const { container, unmount } = show({ ...done, turn, items: [] });
      const said = container.querySelector(".ending")?.textContent ?? "";
      unmount();
      return said;
    };
    const quiet = report("Process Exited Without A Receipt (No Stderr Output)");
    expect(quiet).toMatch(/ The Agent Left No Message\.$/);
    expect(quiet).not.toContain("What It Reported");
    const told = report("Process Exited Without A Receipt (Stderr: out of memory)");
    expect(told).toContain("What It Reported");
    expect(told).not.toContain("Left No Message");
  });

  it.each([
    ["finished", false, null, "Answered"],
    ["failed", false, null, "Turn Failed"],
    ["failed", false, "You've hit your session limit · resets 3pm", "Limit Reached"],
    ["cut", false, null, "Cut Off"],
    ["cut", true, null, "Stopped"],
    ["interrupted", true, null, "Stopped"],
    ["interrupted", false, null, "Interrupted"],
    ["lost", false, null, null],
  ] as const)(
    "heads words of a turn that is %s, cancelled: %s, with the error %j, with %s",
    (outcome, cancelled, error, head) => {
      const items = [{ kind: "say", seq: 1, at: NOW, text: "One" }] as const;
      const turn = { ...done.turn, outcome, cancelled, error, dollars: null };
      const { container } = show({
        ...done,
        items,
        turn,
        receipt: { ...receiptOf(turn, items, null), durationMs: null, dollars: null, tokens: null },
      });
      if (head === null) expect(container.querySelector(".fold")).toBeNull();
      else expect(container.querySelector(".fold")).toHaveTextContent(new RegExp(`^${head}$`));
    },
  );

  it("says that the agent left no message only where it left none", () => {
    const error = "Process Exited Without A Receipt (No Stderr Output)";
    const turn = { ...done.turn, outcome: "cut" as const, error };
    const { container } = show({
      ...done,
      items: [{ kind: "say", seq: 1, at: NOW, text: "Half Of It" }],
      turn,
    });
    expect(container.querySelector(".ending")).toHaveTextContent(/In The Middle Of This Turn\./);
    expect(container).not.toHaveTextContent("Left No Message");
  });

  it("calls a message queued that waits", () => {
    const turn = { ...done.turn, outcome: "open" as const, end: null };
    const { container } = show({ ...done, unstarted: "waiting", items: [], files: [], turn });
    expect(screen.getByText("Queued")).toBeVisible();
    expect(container.querySelector(".ending")).toBeNull();
  });

  it("says when only the start of a message was kept", () => {
    const text = "a".repeat(256 * 1024);
    show({ ...done, prompt: { text, seq: 1, at: null, cutFrom: 300_000, own: null } });
    expect(screen.getByText("The First 256 KiB Of 293 KiB")).toBeVisible();
    expect(screen.getByRole("button", { name: "Show All That Was Saved" })).toBeVisible();
  });

  it("says where streamed words may be missing, and what becomes of them", () => {
    const say = { kind: "say", seq: 1, at: NOW, text: "One. Four. Six." } as const;
    const open = { ...done.turn, outcome: "open", end: null } as const;
    const words = (breaks: readonly number[], props: Partial<TurnProps> = {}) => {
      const { container, unmount } = show(
        { ...done, turn: open, items: [{ ...say, breaks }] },
        { status: working(done), ...props },
      );
      const found = [...container.querySelectorAll(".answer p")].map((p) => p.textContent.trim());
      unmount();
      return found;
    };
    const comes = "Words May Be Missing Here. The Whole Text Comes When This Part Is Done.";
    expect(words([])).toEqual(["One. Four. Six."]);
    expect(words([0])).toEqual([comes, "One. Four. Six."]);
    // On a line that comes and goes the last place alone says what becomes of them.
    const short = "… Words May Be Missing Here.";
    expect(words([5, 11])).toEqual(["One.", short, "Four.", comes, "Six."]);
    // Nothing completes them once the server that had them is gone.
    expect(words([5], { ended: true })).toEqual([
      "One.",
      "Words May Be Missing Here.",
      "Four. Six.",
    ]);
  });

  it("says of a turn whose server died that what it was writing was not saved", () => {
    const turn = { ...done.turn, outcome: "open", end: null } as const;
    const status = { kind: "silent", since: NOW, turn } as const;
    const said = "In The Middle Of This Turn.";
    const lost = `${said} What It Was Writing Then, If Anything, Was Not Saved.`;
    const { container, unmount } = show({ ...done, turn }, { status });
    expect(container.querySelector(".now")).toHaveTextContent(new RegExp(`${said}$`));
    unmount();
    show({ ...done, turn }, { status, ended: true });
    expect(screen.getByText(new RegExp(`${lost}$`))).toBeVisible();
  });

  it("says where words were cut off by a stop", () => {
    const [first] = done.items;
    if (first === undefined) throw new Error("No item");
    const { seq, at } = first;
    show({ ...done, items: [{ kind: "say", seq, at, text: "The Tab", cut: true }] });
    expect(screen.getByText("The Tab")).toBeVisible();
    expect(screen.getByText("Cut Off Here")).toBeVisible();
  });

  it.each([
    ["unsaved", "The Message For This Turn Was Not Saved"],
    ["unloaded", "The Message For This Turn Is Not Loaded"],
    ["nobody", "No Message Began This Turn"],
  ] as const)("says why no message stands over it: %s", (wordless, words) => {
    show({ ...done, prompt: null, wordless });
    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent(words);
  });

  it("says that nothing was changed only when nothing that ran could have changed a file", () => {
    const as = (
      step: StepKind,
      end: number | null = NOW,
      ran: boolean | null = true,
      back = "<tool_use_error>String to replace not found in file.</tool_use_error>",
    ) => {
      const [first] = done.items.filter((item) => item.kind === "step");
      if (first === undefined) throw new Error("No step");
      const item = {
        ...first,
        step,
        ran,
        result: () => back,
        call: { ...first.call, end, failed: end !== null },
      };
      const turn = { ...done.turn, outcome: "failed" as const };
      const { container, unmount } = show({ ...done, files: [], items: [item], turn });
      const said = container.querySelector(".ending")?.textContent ?? "";
      unmount();
      return said;
    };
    for (const step of ["read", "search", "tasks", "edit"] as const) {
      expect(as(step)).toContain("Nothing Was Changed.");
    }
    for (const step of ["command", "test", "tool", "subagent", "thread"] as const) {
      expect(as(step)).toContain("No File Edits Were Recorded.");
    }
    expect(as("edit", null)).toContain("What It Changed Is Not Wholly Known.");
    // One that failed on the way may have written a part.
    expect(as("edit", NOW, true, "EIO: i/o error, write")).toContain(
      "What It Changed Is Not Wholly Known.",
    );
    // Of a call that was only requested nobody knows either; one that was not run changed nothing.
    expect(as("edit", null, null)).toContain("What It Changed Is Not Wholly Known.");
    expect(as("command", null, null)).toContain("No File Edits Were Recorded.");
    expect(as("read", null, null)).toContain("Nothing Was Changed.");
    expect(as("command", NOW, false)).toContain("Nothing Was Changed.");
  });

  it("does not say that nothing was changed when a part of the turn is not loaded", () => {
    const lost = { ...done, files: [], turn: { ...done.turn, outcome: "lost" as const } };
    const { container } = show(lost, { partial: true });
    expect(container).not.toHaveTextContent("Nothing Was Changed.");
    expect(container).toHaveTextContent("What It Changed Is Not Wholly Known.");
  });

  it("says nothing of the steps when a part of the turn is not loaded and none is here", () => {
    const bare = { ...done, items: [], receipt: receiptOf(done.turn, [], null) };
    const lineOf = (partial: boolean, turn: ThreadTurn = bare) => {
      const { container, unmount } = show(turn, { partial });
      const line = container.querySelector(".fold")?.textContent;
      const cost = container.querySelector(".cost")?.textContent;
      unmount();
      return [line, cost];
    };
    const [whole, cost] = lineOf(false);
    expect(whole).toBe(`No Step Recorded${cost}`);
    // How long it took and what it cost stand in the row that ended it.
    expect(cost).not.toBe("");
    expect(lineOf(true)).toEqual([cost, cost]);

    // A change of the model is no step, and the line that it stands behind says so little.
    const moved: ThreadTurn["items"][number] = {
      kind: "model",
      seq: 1,
      at: done.turn.start,
      from: "a",
      to: "b",
      reason: null,
      once: false,
    };
    expect(lineOf(true, { ...bare, items: [moved] })).toEqual([`What Is Loaded${cost}`, cost]);
  });

  it("gives the provider's words of a failure as text", () => {
    const error = "<b>API Error</b>\u202E";
    const { container } = show({ ...done, turn: { ...done.turn, outcome: "failed", error } });
    expect(container.querySelector("b")).toBeNull();
    expect(container).toHaveTextContent("<b>API Error</b>\\u202E");
  });

  it.each([
    ["You've hit your weekly limit", "wait", "A Provider's Limit Ended This Turn."],
    ["No", "fail", "The Turn Ended With An Error."],
  ] as const)(
    "says what ended a turn that failed with %j, also when the thread went on",
    (error, tone, words) => {
      const { container } = show({ ...done, turn: { ...done.turn, outcome: "failed", error } });
      expect(container.querySelector(".ending")).toHaveAttribute("data-tone", tone);
      expect(screen.getByText(words)).toBeVisible();
    },
  );

  it("says when it was last heard, and makes no claim that it still works", () => {
    const turn = { ...done, turn: { ...done.turn, outcome: "open" as const, end: null } };
    show(turn, { status: { kind: "silent", since: done.turn.last, turn: turn.turn } });
    expect(screen.getByText(/^Last Heard \d\d:\d\d, In The Middle Of This Turn\.$/)).toBeVisible();
    expect(screen.queryByText(/^Working/)).toBeNull();
  });

  it("does not invent a message that was not recorded", () => {
    show({ ...done, prompt: null });
    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent(
      "The Message For This Turn Was Not Saved",
    );
  });

  it.each([
    ["interrupted", /^Stopped At \d\d:\d\d\.$/],
    ["cut", "The Agent's Process Ended In The Middle Of This Turn."],
    ["lost", "No End Was Recorded."],
  ] as const)("says how a turn ended that was %s", (outcome, words) => {
    show({ ...done, turn: { ...done.turn, outcome }, files: ["a", "b"] });
    expect(screen.getByText(words)).toBeVisible();
    expect(screen.getByText(/2 Changed Files Kept In The Worktree\.$/)).toBeVisible();
  });

  it("says under a finished turn what is left of it, and leads there where there is a way", () => {
    const words = "2 Changed Files Kept In The Worktree.";
    const both = { ...done, files: ["a", "b"] };
    const { rerender } = render(<Turn {...plain} turn={both} hasWorktree />);
    const button = screen.getByRole("button", { name: words });
    expect(button.dataset).toMatchObject({ opens: "changes" });
    // Nothing was counted that would lead anywhere.
    rerender(<Turn {...plain} turn={{ ...done, files: [] }} hasWorktree />);
    expect(screen.queryByText(/Changed File|Kept/)).toBeNull();
    const lost = { ...done, files: [], turn: { ...done.turn, outcome: "lost" as const } };
    rerender(<Turn {...plain} turn={lost} partial hasWorktree />);
    expect(screen.getByText(/What It Changed Is Not Wholly Known\./).tagName).not.toBe("BUTTON");
  });

  it("nothing beside a turn that changed nothing, and nothing claimed about one whose record is cut", () => {
    const wrote = pick("harmonics", ({ files }) => files.length > 0);
    const { container, rerender } = render(<Turn {...plain} turn={wrote} beside />);
    expect(container.querySelectorAll(".turn-file")).toHaveLength(3);
    rerender(<Turn {...plain} turn={wrote} beside partial />);
    expect(container.querySelector(".turn-margin")).toBeNull();
    rerender(<Turn {...plain} turn={{ ...wrote, items: [], files: [] }} beside />);
    expect(container.querySelector(".turn-margin")).toBeNull();
  });

  it("calls the home folder no worktree", () => {
    const turn = { ...done.turn, outcome: "lost" as const };
    show({ ...done, turn, files: ["a"] }, { inHome: true });
    expect(screen.getByText(/1 Changed File Kept In The Home Folder\.$/)).toBeVisible();
  });

  it("cuts a long request until all of it is asked for", async () => {
    const text = "word ".repeat(200);
    show({ ...done, prompt: { text, seq: 1, at: null, cutFrom: null, own: null } });
    const heading = screen.getByRole("heading", { level: 2 });
    expect(heading).toHaveAttribute("data-cut");
    await userEvent.setup().click(screen.getByRole("button", { name: "Show All Of It" }));
    expect(heading).not.toHaveAttribute("data-cut");
    expect(screen.queryByRole("button", { name: "Show All Of It" })).toBeNull();
  });

  describe("while it runs", () => {
    /** The turn with `count` thoughts, still open or finished. */
    const thinking = (count: number, outcome: "open" | "finished" = "open"): ThreadTurn => ({
      ...done,
      turn: { ...done.turn, outcome, end: outcome === "open" ? null : done.turn.end },
      items: Array.from({ length: count }, (_, i) => ({
        kind: "think" as const,
        seq: 1000 + i,
        at: done.turn.start + i,
        text: `Thought ${i}`,
      })),
    });
    const view = (turn: ThreadTurn, status: ThreadStatus | null = null) => (
      <Turn
        turn={turn}
        status={status}
        root={null}
        day={null}
        beside={false}
        partial={false}
        seen={null}
        picked={null}
        way={false}
        since={null}
        upTo={null}
      />
    );
    const step = (seq: number) => document.querySelector<HTMLElement>(`[data-seq="${seq}"] button`);

    it("does not fold a step away that is being read, nor when the turn settles", async () => {
      const { rerender } = render(view(thinking(8)));
      const line = step(1006);
      if (line === null) throw new Error("No step");
      await userEvent.setup().click(line);
      rerender(view(thinking(20)));
      expect(step(1006)).toBe(line);
      expect(line).toHaveAttribute("aria-expanded", "true");
      expect(line).toHaveFocus();
      expect(screen.getByRole("button", { name: /6 Earlier Steps/ })).toBeVisible();
      rerender(view(thinking(20, "finished")));
      expect(step(1006)).toHaveAttribute("aria-expanded", "true");
      expect(step(1006)).toHaveFocus();
    });

    it("gives the focus of a closed step to the fold when the turn settles", () => {
      const { rerender } = render(view(thinking(8)));
      step(1006)?.focus();
      rerender(view(thinking(8, "finished")));
      expect(step(1006)).toBeNull();
      expect(screen.getByRole("button", { expanded: false })).toHaveFocus();
    });

    it("leaves a question to the dock while it waits there", () => {
      const turn = turnsFor("backfill").at(-1);
      const ask = turn?.items.findLast((item) => item.kind === "ask");
      if (turn === undefined || ask?.kind !== "ask") throw new Error("Nobody asks");
      const { rerender, container } = render(view(turn));
      const row = () => container.querySelector(`.step[data-seq="${ask.seq}"]`);
      expect(row()).toHaveTextContent("Asked");
      rerender(
        view(turn, {
          kind: "needs_you",
          since: ask.at,
          request: ask.request,
          deadline: null,
        }),
      );
      expect(row()).toBeNull();
      expect(screen.getByText(/^Waiting For Your Answer /)).toBeVisible();
    });
  });
});
