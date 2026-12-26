import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { Turn, type TurnProps } from "#components/thread/Turn";
import type { ThreadStatus } from "#lib/thread/status";
import { type StepKind, type ThreadTurn, turnsOf } from "#lib/thread/turns";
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
const show = (turn: ThreadTurn, props: Partial<TurnProps> = {}) =>
  render(
    <Turn
      turn={turn}
      status={null}
      root={null}
      day={null}
      beside={false}
      partial={false}
      {...props}
    />,
  );
const steps = (page: HTMLElement) => page.querySelectorAll("[data-seq]");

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

  it("says that nothing was changed only when nothing that ran could have changed a file", () => {
    const as = (step: StepKind, end: number | null = NOW) => {
      const [first] = done.items.filter((item) => item.kind === "step");
      if (first === undefined) throw new Error("No step");
      const item = {
        ...first,
        step,
        ran: true,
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
  });

  it("does not say that nothing was changed when a part of the turn is not loaded", () => {
    const lost = { ...done, files: [], turn: { ...done.turn, outcome: "lost" as const } };
    const { container } = show(lost, { partial: true });
    expect(container).not.toHaveTextContent("Nothing Was Changed.");
    expect(container).toHaveTextContent("What It Changed Is Not Wholly Known.");
  });

  it("gives the provider's words of a failure as text", () => {
    const error = "<b>API Error</b>\u202E";
    const { container } = show({ ...done, turn: { ...done.turn, outcome: "failed", error } });
    expect(container.querySelector("b")).toBeNull();
    expect(container).toHaveTextContent("<b>API Error</b>\\u202E");
  });

  it.each([
    ["limited", "wait"],
    ["failed", "fail"],
  ] as const)("marks a failure of a thread that is %s", (kind, tone) => {
    const turn = { ...done, turn: { ...done.turn, outcome: "failed" as const, error: "No" } };
    const since = done.turn.last;
    const status: ThreadStatus =
      kind === "limited"
        ? { kind, since, turn: turn.turn, resetsAt: null }
        : { kind, since, turn: turn.turn };
    const { container } = show(turn, { status });
    expect(container.querySelector(".ending")).toHaveAttribute("data-tone", tone);
  });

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

  it("cuts a long request until all of it is asked for", async () => {
    const text = "word ".repeat(200);
    show({ ...done, prompt: { text, seq: 1 } });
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
      <Turn turn={turn} status={status} root={null} day={null} beside={false} partial={false} />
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
      const row = () => container.querySelector(`[data-seq="${ask.seq}"]`);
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
