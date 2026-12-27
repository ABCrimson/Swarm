// The approval prompt shows a worker's oldest waiting AI tool call, counts
// the others, and answers it: Allow Once, Allow For Session, Deny. Every
// shown call is unarmed for 500 ms from the frame after its first paint:
// two animation frames, then a `setTimeout`, all of which these tests fake
// (`arm()` moves past them). Allow is also held until the argument
// scroller's end has been on screen, which jsdom cannot lay out:
// `#test/intersection-observer` says what the observer on that end reports
// (`intersecting: true` is a call whose arguments fit).

import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { getDefaultStore } from "jotai";
import { Activity } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToolApprovalPrompt } from "#components/ai/ToolApprovalPrompt";
import { commandPaletteOpenAtom } from "#store/ui";
import {
  installIntersectionObserver,
  observations,
  setIntersecting,
} from "#test/intersection-observer";

vi.mock(import("#lib/tauri"), async (importOriginal) => ({
  ...(await importOriginal()),
  invoke: vi.fn().mockResolvedValue("file text"),
}));

vi.mock(import("#lib/tool-approvals"), async (io) => {
  const a = await io();
  return { ...a, getPendingToolApprovals: vi.fn(a.getPendingToolApprovals) };
});

import { getPendingToolApprovals } from "#lib/tool-approvals";
import { executeTool, resetToolApprovals } from "#lib/tools";

const W = "11111111-2222-4333-8444-555555555555";
const OTHER = "66666666-7777-4888-8999-aaaaaaaaaaaa";

const SCROLL_REASON = "Allow Is Off Until You Have Scrolled To The End Of The Arguments.";

/** How many sentinels the scroll hold watches: the two ends of the arguments' last pixel row. */
const CORNERS = 2;

/** The prompt's arming delay: a shown call answers nothing before it. */
const ARMING_DELAY_MS = 500;

/** What the prompt's arming runs on: two frames, then a timeout. */
const TIMERS = [
  "setTimeout",
  "clearTimeout",
  "requestAnimationFrame",
  "cancelAnimationFrame",
] as const;

/** Runs the two frames after which the arming delay starts. */
function paint(): void {
  act(() => {
    vi.advanceTimersToNextFrame();
    vi.advanceTimersToNextFrame();
  });
}

beforeEach(() => {
  // Arguments that fit their scroller, unless a test says otherwise.
  installIntersectionObserver({ intersecting: true });
  // Only the timers and frames: the observer's first entry is a microtask.
  // The clock also follows real time, so a test that never calls `arm()`
  // still arms.
  vi.useFakeTimers({ toFake: [...TIMERS], shouldAdvanceTime: true });
});

afterEach(() => {
  resetToolApprovals();
  vi.useRealTimers();
});

/** Moves the clock past the shown call's two frames and its arming delay. */
function arm(): void {
  paint();
  act(() => vi.advanceTimersByTime(ARMING_DELAY_MS));
}

/** The named answer button, once its call is armed and the observer on the argument scroller's end has let it act. */
async function released(name: "Allow Once" | "Allow For Session"): Promise<HTMLElement> {
  const button = await screen.findByRole("button", { name });
  arm();
  await vi.waitFor(() => expect(button).toBeEnabled());
  return button;
}

/** Reports the argument scroller's end on screen (or off it), inside act so React applies the answer. */
function scrollEnd(onScreen: boolean): void {
  act(() => setIntersecting(onScreen));
}

describe("ToolApprovalPrompt", () => {
  it("renders nothing while no call waits", () => {
    render(<ToolApprovalPrompt workerId={W} />);

    expect(screen.queryByRole("group", { name: "Tool Approval" })).toBeNull();
  });

  it("shows a waiting call and runs it on Allow Once", async () => {
    const user = userEvent.setup();
    render(<ToolApprovalPrompt workerId={W} />);

    const result = executeTool(
      "read_file",
      { path: "/home/u/a.txt" },
      { originWorker: W, causeSeq: 1 },
    );

    const prompt = await screen.findByRole("group", { name: "Tool Approval" });
    expect(prompt).toHaveTextContent("read_file");
    expect(prompt).toHaveTextContent("/home/u/a.txt");
    await user.click(await released("Allow Once"));

    expect((await result).success).toBe(true);
    expect(screen.queryByRole("group", { name: "Tool Approval" })).toBeNull();
  });

  it("moves focus from a focused answer to the next call's arguments, and calls onResolved only when none remains", async () => {
    const user = userEvent.setup();
    const onResolved = vi.fn();
    render(<ToolApprovalPrompt workerId={W} onResolved={onResolved} />);
    const prov = { originWorker: W, causeSeq: 1 };

    const first = executeTool("read_file", { path: "/home/u/a.txt" }, prov);
    const second = executeTool("read_file", { path: "/home/u/b.txt" }, prov);
    const deny = await screen.findByRole("button", { name: "Deny" });
    arm();
    deny.focus();
    await user.keyboard("{Enter}");
    expect((await first).success).toBe(false);
    expect(onResolved).not.toHaveBeenCalled();
    // The next call's arguments, never one of its (still unarmed) buttons.
    expect(screen.getByRole("group", { name: "read_file Arguments" })).toHaveFocus();
    expect(screen.getByRole("group", { name: "Tool Approval" })).toHaveTextContent("/home/u/b.txt");

    arm();
    screen.getByRole("button", { name: "Deny" }).focus();
    await user.keyboard("{Enter}");
    expect((await second).success).toBe(false);
    expect(onResolved).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("group", { name: "Tool Approval" })).toBeNull();
  });

  it.each(["Enter", " "])("lets no repeat of a held key press a button: %j", async (key) => {
    render(<ToolApprovalPrompt workerId={W} />);
    void executeTool("read_file", { path: "/home/u/a.txt" }, { originWorker: W, causeSeq: 1 });
    const deny = await screen.findByRole("button", { name: "Deny" });
    arm();
    // The browser presses on one that is not prevented, and fireEvent returns false for one that is.
    expect(fireEvent.keyDown(deny, { key, repeat: true })).toBe(false);
    expect(fireEvent.keyDown(deny, { key })).toBe(true);
  });

  it("moves focus to the next call's heading when that call has no arguments", async () => {
    const user = userEvent.setup();
    const onResolved = vi.fn();
    const call = (id: string) => ({
      id,
      tool: "future_tool",
      input: undefined,
      sessionAllowed: true,
      workerId: W,
    });
    let list = [call("r6"), call("r7")];
    vi.mocked(getPendingToolApprovals).mockImplementation(() => list);
    try {
      render(<ToolApprovalPrompt workerId={W} onResolved={onResolved} />);
      arm();
      screen.getByRole("button", { name: "Deny" }).focus();
      await user.keyboard("{Enter}");
      // The mocked list does not drop the answered call; take it out and tell the subscribers.
      list = [call("r7")];
      act(() => {
        void executeTool(
          "read_file",
          { path: "/home/u/a.txt" },
          { originWorker: OTHER, causeSeq: 1 },
        );
      });

      expect(
        screen.getByRole("group", { name: "Approve future_tool" }).firstElementChild,
      ).toHaveFocus();
      expect(onResolved).not.toHaveBeenCalled();
    } finally {
      vi.mocked(getPendingToolApprovals).mockReset();
    }
  });

  it("leaves focus where it is when an answer comes while focus is outside the row", async () => {
    const onResolved = vi.fn();
    render(
      <>
        <input aria-label="Elsewhere" />
        <ToolApprovalPrompt workerId={W} onResolved={onResolved} />
      </>,
    );

    void executeTool("read_file", { path: "/home/u/a.txt" }, { originWorker: W, causeSeq: 1 });
    void executeTool("read_file", { path: "/home/u/b.txt" }, { originWorker: W, causeSeq: 1 });
    const deny = await screen.findByRole("button", { name: "Deny" });
    arm();
    const elsewhere = screen.getByRole("textbox", { name: "Elsewhere" });
    elsewhere.focus();
    fireEvent.click(deny);
    expect(screen.getByRole("group", { name: "Tool Approval" })).toHaveTextContent("/home/u/b.txt");
    expect(elsewhere).toHaveFocus();

    arm();
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(getPendingToolApprovals()).toHaveLength(0);
    expect(onResolved).not.toHaveBeenCalled();
    expect(elsewhere).toHaveFocus();
  });

  it("hands focus on after a click that left focus on the page itself, as WebKit's does", async () => {
    const onResolved = vi.fn();
    render(<ToolApprovalPrompt workerId={W} onResolved={onResolved} />);

    void executeTool("read_file", { path: "/home/u/a.txt" }, { originWorker: W, causeSeq: 1 });
    void executeTool("read_file", { path: "/home/u/b.txt" }, { originWorker: W, causeSeq: 1 });
    const deny = await screen.findByRole("button", { name: "Deny" });
    arm();
    // A mouse click in WebKit does not focus the button it lands on.
    expect(document.activeElement).toBe(document.body);
    fireEvent.click(deny);
    expect(screen.getByRole("group", { name: "read_file Arguments" })).toHaveFocus();

    arm();
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(getPendingToolApprovals()).toHaveLength(0);
    expect(onResolved).toHaveBeenCalledTimes(1);
  });

  it("announces each request once, as its own alert, and keeps the list itself silent", async () => {
    const user = userEvent.setup();
    render(<ToolApprovalPrompt workerId={W} />);
    const prov = { originWorker: W, causeSeq: 1 };

    void executeTool("read_file", { path: "/home/u/a.txt" }, prov);
    const first = await screen.findByRole("alert");
    expect(first).toHaveTextContent("Approval Needed: read_file");
    expect(screen.getByRole("group", { name: "Tool Approval" })).not.toHaveAttribute(
      "role",
      "alert",
    );

    void executeTool("spawn_worker", { name: "builder" }, prov);
    await vi.waitFor(() => expect(screen.getAllByRole("alert")).toHaveLength(2));
    // The first request's announcement is the same node, so it is not announced again.
    expect(screen.getAllByRole("alert")[0]).toBe(first);
    expect(screen.getAllByRole("alert")[1]).toHaveTextContent("Approval Needed: spawn_worker");

    arm();
    await user.click(screen.getByRole("button", { name: "Deny" }));
    // The waiting call's alert is the node that announced it on arrival, so taking the row does not announce it again.
    const second = screen.getByRole("alert");
    expect(second).toHaveTextContent("Approval Needed: spawn_worker");
    expect(screen.getByRole("group", { name: "Approve spawn_worker" })).toBeInTheDocument();
    arm();
    await user.click(screen.getByRole("button", { name: "Deny" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("group", { name: "Tool Approval" })).toBeNull();
  });

  it("shows only the oldest waiting call and counts the others", async () => {
    const user = userEvent.setup();
    render(<ToolApprovalPrompt workerId={W} />);
    const prov = { originWorker: W, causeSeq: 1 };

    void executeTool("read_file", { path: "/home/u/a.txt" }, prov);
    const prompt = await screen.findByRole("group", { name: "Tool Approval" });
    expect(prompt).not.toHaveTextContent(/More Calls? Waiting/);

    void executeTool("read_file", { path: "/home/u/b.txt" }, prov);
    await vi.waitFor(() => expect(screen.getAllByRole("alert")).toHaveLength(2));
    expect(screen.getAllByRole("group", { name: /^Approve / })).toHaveLength(1);
    expect(within(prompt).getByText("1 More Call Waiting")).toBeInTheDocument();
    expect(prompt).toHaveTextContent("/home/u/a.txt");
    expect(prompt).not.toHaveTextContent("/home/u/b.txt");

    void executeTool("read_file", { path: "/home/u/c.txt" }, prov);
    expect(await within(prompt).findByText("2 More Calls Waiting")).toBeInTheDocument();
    expect(screen.getAllByRole("alert")).toHaveLength(3);
    expect(screen.getAllByRole("group", { name: /^Approve / })).toHaveLength(1);

    arm();
    await user.click(screen.getByRole("button", { name: "Deny" }));
    expect(prompt).toHaveTextContent("/home/u/b.txt");
    expect(within(prompt).getByText("1 More Call Waiting")).toBeInTheDocument();
  });

  it("shows the next call with its Show All state reset once the first is answered", async () => {
    const user = userEvent.setup();
    render(<ToolApprovalPrompt workerId={W} />);
    const prov = { originWorker: W, causeSeq: 1 };

    void executeTool("spawn_worker", { name: "a".repeat(2000) }, prov);
    void executeTool("spawn_worker", { name: "b".repeat(2000) }, prov);
    await user.click(await screen.findByRole("button", { name: "Show All" }));
    expect(screen.getByRole("button", { name: "Show Less" })).toBeInTheDocument();

    arm();
    await user.click(screen.getByRole("button", { name: "Deny" }));

    const prompt = screen.getByRole("group", { name: "Tool Approval" });
    expect(prompt).toHaveTextContent(`${"b".repeat(500)}…`);
    expect(screen.getByRole("button", { name: "Show All" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show Less" })).toBeNull();
    expect(screen.getByRole("button", { name: "Allow For Session" })).toBeDisabled();
    expect(prompt).not.toHaveTextContent(/More Calls? Waiting/);
  });

  it("holds both Allow buttons while the arguments' end has not been on screen, and Deny is live once armed", async () => {
    installIntersectionObserver({ intersecting: false });
    render(<ToolApprovalPrompt workerId={W} />);

    const result = executeTool(
      "read_file",
      { path: "/home/u/a.txt" },
      { originWorker: W, causeSeq: 1 },
    );
    const group = await screen.findByRole("group", { name: "read_file Arguments" });
    await vi.waitFor(() => expect(observations()).toHaveLength(CORNERS));
    for (const name of ["Allow Once", "Allow For Session"]) {
      const button = screen.getByRole("button", { name });
      expect(button).toBeDisabled();
      expect(button).toHaveAccessibleDescription(SCROLL_REASON);
    }
    expect(screen.getByText(SCROLL_REASON)).toBeInTheDocument();
    expect(group).not.toContainElement(screen.getByText(SCROLL_REASON));
    // Armed, Deny is live and the hold still keeps Allow off.
    arm();
    expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Allow Once" })).toBeDisabled();

    scrollEnd(true);

    for (const name of ["Allow Once", "Allow For Session"]) {
      const button = screen.getByRole("button", { name });
      expect(button).toBeEnabled();
      expect(button).not.toHaveAttribute("aria-describedby");
    }
    // The sentence goes, its box stays (invisible, unnamed), so nothing below the arguments moves.
    const box = screen.getByText(SCROLL_REASON);
    expect(box).toHaveClass("invisible");
    expect(box).toHaveAttribute("aria-hidden", "true");
    expect(box).not.toHaveAttribute("id");
    // Scrolling back up does not take the release back.
    scrollEnd(false);
    expect(screen.getByRole("button", { name: "Allow Once" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Allow Once" }));
    expect((await result).success).toBe(true);
  });

  it("watches two empty corner sentinels in the scroller's last child, against the viewport", async () => {
    installIntersectionObserver({ intersecting: false });
    render(<ToolApprovalPrompt workerId={W} />);

    void executeTool("read_file", { path: "/home/u/a.txt" }, { originWorker: W, causeSeq: 1 });
    const group = await screen.findByRole("group", { name: "read_file Arguments" });
    await vi.waitFor(() => expect(observations()).toHaveLength(CORNERS));
    const edge = group.lastElementChild;
    expect(observations().map((watch) => watch.target)).toEqual([...(edge?.children ?? [])]);
    for (const watch of observations()) {
      // No root: the scroller, the band, the pane and the window all clip what counts as seen.
      expect(watch.root).toBeNull();
      expect(watch.target.childNodes).toHaveLength(0);
    }
    arm();
    // One corner on screen is not the row: the other may be cut sideways.
    const [start, endCorner] = observations().map((watch) => watch.target);
    act(() => setIntersecting(true, start));
    expect(screen.getByRole("button", { name: "Allow Once" })).toBeDisabled();
    act(() => setIntersecting(false, start));
    act(() => setIntersecting(true, endCorner));
    expect(screen.getByRole("button", { name: "Allow Once" })).toBeDisabled();
    // Both at once is. Reached, the observer is done.
    act(() => setIntersecting(true, start));
    expect(screen.getByRole("button", { name: "Allow Once" })).toBeEnabled();
    expect(observations()).toHaveLength(0);
  });

  it("keeps Allow off without a reason until the call's first observation arrives", async () => {
    const p = vi.mocked(getPendingToolApprovals);
    p.mockReturnValue([
      {
        id: "r4",
        tool: "read_file",
        input: { path: "/home/u/a.txt" },
        sessionAllowed: true,
        workerId: W,
      },
    ]);
    try {
      render(<ToolApprovalPrompt workerId={W} />);
      // The first commit, before the observer has said anything: off, but not explained.
      const allow = screen.getByRole("button", { name: "Allow Once" });
      expect(allow).toBeDisabled();
      expect(allow).not.toHaveAttribute("aria-describedby");
      expect(screen.queryByText(SCROLL_REASON)).toBeNull();

      arm();
      await vi.waitFor(() => expect(allow).toBeEnabled());
      expect(screen.queryByText(SCROLL_REASON)).toBeNull();
    } finally {
      p.mockReset();
    }
  });

  it("shows the scroll sentence once the first observation says the end is off screen", async () => {
    installIntersectionObserver({ intersecting: false });
    const p = vi.mocked(getPendingToolApprovals);
    p.mockReturnValue([
      {
        id: "r5",
        tool: "read_file",
        input: { path: "/home/u/a.txt" },
        sessionAllowed: true,
        workerId: W,
      },
    ]);
    try {
      render(<ToolApprovalPrompt workerId={W} />);
      expect(screen.queryByText(SCROLL_REASON)).toBeNull();

      expect(await screen.findByText(SCROLL_REASON)).toBeInTheDocument();
      const allow = screen.getByRole("button", { name: "Allow Once" });
      expect(allow).toBeDisabled();
      expect(allow).toHaveAccessibleDescription(SCROLL_REASON);
    } finally {
      p.mockReset();
    }
  });

  it("after Show All, keeps the scroll sentence back until the grown arguments' first observation arrives", async () => {
    installIntersectionObserver({ intersecting: false });
    render(<ToolApprovalPrompt workerId={W} />);

    void executeTool("spawn_worker", { name: "n".repeat(2000) }, { originWorker: W, causeSeq: 1 });
    const session = await screen.findByRole("button", { name: "Allow For Session" });
    expect(session).toHaveAccessibleDescription(/Show All/);

    // Synchronous: the new observer exists, its first entry is still on its way.
    fireEvent.click(screen.getByRole("button", { name: "Show All" }));
    expect(observations()).toHaveLength(CORNERS);
    expect(session).toBeDisabled();
    expect(session).not.toHaveAttribute("aria-describedby");
    expect(screen.queryByText(SCROLL_REASON)).toHaveAttribute("aria-hidden", "true");

    // The first entry says the grown end is off screen: now the sentence shows.
    expect(await screen.findByText(SCROLL_REASON, { ignore: "[aria-hidden]" })).toBeInTheDocument();
    expect(session).toHaveAccessibleDescription(SCROLL_REASON);
  });

  it("after Show All, the end observed, Show Less and Show All again, keeps the scroll sentence back until the new content's first observation", async () => {
    installIntersectionObserver({ intersecting: false });
    render(<ToolApprovalPrompt workerId={W} />);

    void executeTool("spawn_worker", { name: "n".repeat(2000) }, { originWorker: W, causeSeq: 1 });
    const session = await screen.findByRole("button", { name: "Allow For Session" });
    fireEvent.click(screen.getByRole("button", { name: "Show All" }));
    expect(await screen.findByText(SCROLL_REASON, { ignore: "[aria-hidden]" })).toBeInTheDocument();

    // Cut again: the Show All sentence names it at once.
    fireEvent.click(screen.getByRole("button", { name: "Show Less" }));
    expect(session).toHaveAccessibleDescription(/Show All .*\(Name\)/);

    // Synchronous: the second growth's first entry is still on its way, and the first growth's does not count.
    fireEvent.click(screen.getByRole("button", { name: "Show All" }));
    expect(observations()).toHaveLength(CORNERS);
    expect(session).toBeDisabled();
    expect(session).not.toHaveAttribute("aria-describedby");
    expect(screen.queryByText(SCROLL_REASON)).toHaveAttribute("aria-hidden", "true");

    expect(await screen.findByText(SCROLL_REASON, { ignore: "[aria-hidden]" })).toBeInTheDocument();
    expect(session).toHaveAccessibleDescription(SCROLL_REASON);
  });

  it("stops watching when a held call is answered", async () => {
    installIntersectionObserver({ intersecting: false });
    const user = userEvent.setup();
    render(<ToolApprovalPrompt workerId={W} />);

    void executeTool("read_file", { path: "/home/u/a.txt" }, { originWorker: W, causeSeq: 1 });
    await vi.waitFor(() => expect(observations()).toHaveLength(CORNERS));
    arm();
    await user.click(screen.getByRole("button", { name: "Deny" }));

    expect(screen.queryByRole("group", { name: "Tool Approval" })).toBeNull();
    expect(observations()).toHaveLength(0);
  });

  it("releases a call whose arguments fit without any scrolling", async () => {
    render(<ToolApprovalPrompt workerId={W} />);

    void executeTool("read_file", { path: "/home/u/a.txt" }, { originWorker: W, causeSeq: 1 });

    expect(await released("Allow Once")).not.toHaveAttribute("aria-describedby");
    expect(await released("Allow For Session")).toBeEnabled();
    expect(screen.queryByText(SCROLL_REASON)).toBeNull();
  });

  it("holds the next call again once the first is answered", async () => {
    installIntersectionObserver({ intersecting: false });
    const user = userEvent.setup();
    render(<ToolApprovalPrompt workerId={W} />);
    const prov = { originWorker: W, causeSeq: 1 };

    const first = executeTool("read_file", { path: "/home/u/a.txt" }, prov);
    const second = executeTool("read_file", { path: "/home/u/b.txt" }, prov);
    await vi.waitFor(() => expect(observations()).toHaveLength(CORNERS));
    arm();
    scrollEnd(true);
    await user.click(screen.getByRole("button", { name: "Allow Once" }));
    expect((await first).success).toBe(true);

    const prompt = screen.getByRole("group", { name: "Tool Approval" });
    expect(prompt).toHaveTextContent("/home/u/b.txt");
    expect(screen.getByRole("button", { name: "Allow Once" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Allow Once" })).toHaveAccessibleDescription(
      SCROLL_REASON,
    );
    await vi.waitFor(() => expect(observations()).toHaveLength(CORNERS));
    arm();
    scrollEnd(true);
    await user.click(screen.getByRole("button", { name: "Allow Once" }));
    expect((await second).success).toBe(true);
  });

  it("keeps the hold when a second call arrives behind a held one", async () => {
    installIntersectionObserver({ intersecting: false });
    render(<ToolApprovalPrompt workerId={W} />);
    const prov = { originWorker: W, causeSeq: 1 };

    void executeTool("read_file", { path: "/home/u/a.txt" }, prov);
    await vi.waitFor(() => expect(observations()).toHaveLength(CORNERS));
    void executeTool("read_file", { path: "/home/u/b.txt" }, prov);

    expect(await screen.findByText("1 More Call Waiting")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Allow Once" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Allow For Session" })).toBeDisabled();
    expect(screen.getByText(SCROLL_REASON)).toBeInTheDocument();
  });

  it("turns the hold back on when Show All grows the arguments, until the new end is reached", async () => {
    installIntersectionObserver({ intersecting: false });
    const user = userEvent.setup();
    render(<ToolApprovalPrompt workerId={W} />);

    void executeTool("spawn_worker", { name: "n".repeat(2000) }, { originWorker: W, causeSeq: 1 });
    const session = await screen.findByRole("button", { name: "Allow For Session" });
    // No observer runs while the value is cut; the Show All sentence is the one shown.
    expect(observations()).toHaveLength(0);
    expect(session).toHaveAccessibleDescription(/Show All/);
    scrollEnd(true);
    expect(session).toBeDisabled();
    expect(session).toHaveAccessibleDescription(/Show All/);

    await user.click(screen.getByRole("button", { name: "Show All" }));

    expect(session).toBeDisabled();
    expect(session).toHaveAccessibleDescription(SCROLL_REASON);
    await vi.waitFor(() => expect(observations()).toHaveLength(CORNERS));
    const group = screen.getByRole("group", { name: "spawn_worker Arguments" });
    expect(observations().map((watch) => watch.target)).toEqual([
      ...(group.lastElementChild?.children ?? []),
    ]);
    arm();
    scrollEnd(true);
    expect(session).toBeEnabled();

    // Show Less shrinks what was already seen: no new hold.
    await user.click(screen.getByRole("button", { name: "Show Less" }));
    expect(session).toBeEnabled();

    // Growing it again does.
    await user.click(screen.getByRole("button", { name: "Show All" }));
    expect(session).toBeDisabled();
    expect(session).toHaveAccessibleDescription(SCROLL_REASON);
  });

  it("keeps the hold when Show Less collapses a value whose expanded end was never on screen", async () => {
    installIntersectionObserver({ intersecting: false });
    const user = userEvent.setup();
    render(<ToolApprovalPrompt workerId={W} />);
    const showAllReason =
      "Allow Is Off Until You Have Used Show All On Every Shortened Value (Name).";

    void executeTool("spawn_worker", { name: "n".repeat(2000) }, { originWorker: W, causeSeq: 1 });
    await user.click(await screen.findByRole("button", { name: "Show All" }));
    await vi.waitFor(() => expect(observations()).toHaveLength(CORNERS));
    await user.click(screen.getByRole("button", { name: "Show Less" }));
    // Cutting the value again stops the expanded value's observer.
    expect(observations()).toHaveLength(0);

    for (const name of ["Allow Once", "Allow For Session"]) {
      const button = screen.getByRole("button", { name });
      expect(button).toBeDisabled();
      expect(button).toHaveAccessibleDescription(showAllReason);
    }
    // The cut list's end on screen says nothing about the expanded value.
    scrollEnd(true);
    for (const name of ["Allow Once", "Allow For Session"]) {
      const button = screen.getByRole("button", { name });
      expect(button).toBeDisabled();
      expect(button).toHaveAccessibleDescription(showAllReason);
    }

    await user.click(screen.getByRole("button", { name: "Show All" }));
    await vi.waitFor(() => expect(observations()).toHaveLength(CORNERS));
    arm();
    scrollEnd(true);
    expect(screen.getByRole("button", { name: "Allow Once" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Allow For Session" })).toBeEnabled();

    // Collapsing a value whose end was seen takes nothing back.
    await user.click(screen.getByRole("button", { name: "Show Less" }));
    expect(screen.getByRole("button", { name: "Allow Once" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Allow For Session" })).toBeEnabled();
  });

  it("fails closed when no observer ever reports: Allow stays off, its reason shows, Deny still answers", async () => {
    vi.stubGlobal("IntersectionObserver", undefined);
    const user = userEvent.setup();
    render(<ToolApprovalPrompt workerId={W} />);

    const result = executeTool(
      "read_file",
      { path: "/home/u/a.txt" },
      { originWorker: W, causeSeq: 1 },
    );
    const allow = await screen.findByRole("button", { name: "Allow Once" });
    expect(allow).toBeDisabled();
    expect(allow).toHaveAccessibleDescription(SCROLL_REASON);

    allow.focus();
    await user.keyboard("{Enter}");
    fireEvent.click(allow);
    fireEvent.click(screen.getByRole("button", { name: "Allow For Session" }));
    expect(getPendingToolApprovals()).toHaveLength(1);

    arm();
    await user.click(screen.getByRole("button", { name: "Deny" }));
    expect((await result).success).toBe(false);
  });

  it("holds a call with no arguments only until it is armed", () => {
    vi.stubGlobal("IntersectionObserver", undefined);
    const p = vi.mocked(getPendingToolApprovals);
    p.mockReturnValue([
      { id: "r3", tool: "future_tool", input: undefined, sessionAllowed: true, workerId: W },
    ]);
    try {
      render(<ToolApprovalPrompt workerId={W} />);
      expect(screen.queryByRole("group", { name: "future_tool Arguments" })).toBeNull();
      for (const name of ["Allow Once", "Allow For Session", "Deny"]) {
        expect(screen.getByRole("button", { name })).toBeDisabled();
      }
      expect(screen.queryByText(SCROLL_REASON)).toBeNull();

      arm();
      for (const name of ["Allow Once", "Allow For Session", "Deny"]) {
        expect(screen.getByRole("button", { name })).toBeEnabled();
      }
      expect(screen.queryByText(SCROLL_REASON)).toBeNull();
    } finally {
      p.mockReset();
    }
  });

  it("denies the call on Deny", async () => {
    const user = userEvent.setup();
    render(<ToolApprovalPrompt workerId={W} />);

    const result = executeTool(
      "run_command",
      { workerId: W, command: "ls" },
      { originWorker: W, causeSeq: 1 },
    );

    const deny = await screen.findByRole("button", { name: "Deny" });
    arm();
    await user.click(deny);

    expect((await result).success).toBe(false);
    expect(getPendingToolApprovals()).toHaveLength(0);
  });

  it("runs the call on Allow For Session and stops asking for that exact call only", async () => {
    const user = userEvent.setup();
    render(<ToolApprovalPrompt workerId={W} />);
    const prov = { originWorker: W, causeSeq: 1 };

    const first = executeTool("read_file", { path: "/home/u/a.txt" }, prov);
    await user.click(await released("Allow For Session"));
    expect((await first).success).toBe(true);

    expect((await executeTool("read_file", { path: "/home/u/a.txt" }, prov)).success).toBe(true);
    expect(screen.queryByRole("group", { name: "Tool Approval" })).toBeNull();

    void executeTool("read_file", { path: "/home/u/b.txt" }, prov);
    expect(await screen.findByRole("group", { name: "Tool Approval" })).toHaveTextContent(
      "/home/u/b.txt",
    );
  });

  it("hides Allow For Session for write_file and shows its size", async () => {
    render(<ToolApprovalPrompt workerId={W} />);

    void executeTool(
      "write_file",
      { path: "/home/u/.swarm/x.txt", content: "h\u00e9llo" },
      { originWorker: W, causeSeq: 1 },
    );

    const prompt = await screen.findByRole("group", { name: "Tool Approval" });
    expect(prompt).toHaveTextContent("6 Bytes");
    expect(screen.queryByRole("button", { name: "Allow For Session" })).toBeNull();
    expect(screen.getByRole("button", { name: "Allow Once" })).toBeDefined();
  });

  it("renders a command with quotes, a newline and a bidi override literally escaped", async () => {
    render(<ToolApprovalPrompt workerId={W} />);
    const command = 'echo "a"\nrm -rf ~\u202E';

    void executeTool("run_command", { workerId: W, command }, { originWorker: W, causeSeq: 1 });

    const prompt = await screen.findByRole("group", { name: "Tool Approval" });
    expect(prompt).toHaveTextContent('echo "a"\\nrm -rf ~\\u202E');
    expect(prompt.textContent).not.toContain("\u202E");
    expect(prompt.textContent).not.toContain("\n");
  });

  it("renders an input key with a bidi override as escaped data", () => {
    // A provider-reported request keeps keys the tool schemas would strip.
    const p = vi.mocked(getPendingToolApprovals);
    p.mockReturnValue([
      {
        id: "r2",
        tool: "future_tool",
        input: { "a\u202Eb": "v" },
        sessionAllowed: true,
        workerId: W,
      },
    ]);
    try {
      render(<ToolApprovalPrompt workerId={W} />);
      const prompt = screen.getByRole("group", { name: "Tool Approval" });
      expect(prompt).toHaveTextContent("A\\u202Eb");
      expect(prompt.textContent).not.toContain("\u202E");
    } finally {
      p.mockReset();
    }
  });

  it("renders tag characters, variation selectors and other default-ignorables visibly", async () => {
    render(<ToolApprovalPrompt workerId={W} />);
    const command = `a${String.fromCodePoint(0xe0041, 0xfe0f, 0x2028, 0xad)}b`;

    void executeTool("run_command", { workerId: W, command }, { originWorker: W, causeSeq: 1 });

    const prompt = await screen.findByRole("group", { name: "Tool Approval" });
    expect(prompt).toHaveTextContent("a\\u{E0041}\\uFE0F\\u2028\\u00ADb");
    for (const cp of [0xe0041, 0xfe0f, 0x2028, 0xad]) {
      expect(prompt.textContent).not.toContain(String.fromCodePoint(cp));
    }
  });

  it("renders a literal backslash-n differently from a real newline", async () => {
    const user = userEvent.setup();
    render(<ToolApprovalPrompt workerId={W} />);
    const prov = { originWorker: W, causeSeq: 1 };

    void executeTool("run_command", { workerId: W, command: "echo done\nrm -rf ~" }, prov);
    void executeTool("run_command", { workerId: W, command: "echo done\\nrm -rf ~" }, prov);

    const real = (await screen.findByRole("group", { name: "run_command Arguments" })).textContent;
    arm();
    await user.click(screen.getByRole("button", { name: "Deny" }));
    const literal = screen.getByRole("group", { name: "run_command Arguments" }).textContent;
    expect(real).toContain("echo done\\nrm -rf ~");
    expect(literal).toContain("echo done\\\\nrm -rf ~");
    expect(real).not.toEqual(literal);
  });

  it("shows every field of the parsed input, humanizing the key", async () => {
    render(<ToolApprovalPrompt workerId={W} />);

    void executeTool(
      "read_file",
      { path: "/home/u/a.txt", maxLines: 7 },
      { originWorker: W, causeSeq: 1 },
    );
    const prompt = await screen.findByRole("group", { name: "Tool Approval" });
    expect(prompt).toHaveTextContent("Path/home/u/a.txt");
    expect(prompt).toHaveTextContent("Max Lines7");
  });

  it("shows a spawn_worker name", async () => {
    render(<ToolApprovalPrompt workerId={W} />);

    void executeTool("spawn_worker", { name: "builder" }, { originWorker: W, causeSeq: 1 });

    expect(await screen.findByRole("group", { name: "Tool Approval" })).toHaveTextContent(
      "Namebuilder",
    );
  });

  it("cuts a long value, counts what is hidden, and keeps Allow off until Show All", async () => {
    const user = userEvent.setup();
    render(<ToolApprovalPrompt workerId={W} />);
    const content = `${"x".repeat(1997)}END`;

    void executeTool(
      "write_file",
      { path: "/home/u/.swarm/x.txt", content },
      { originWorker: W, causeSeq: 1 },
    );

    const prompt = await screen.findByRole("group", { name: "Tool Approval" });
    expect(prompt.textContent).not.toContain("END");
    // The value ends in an ellipsis; the button and the count sit below it.
    const value = screen.getAllByRole("definition").at(-1);
    expect(prompt).toHaveTextContent(`${"x".repeat(500)}…Show All1500 More Characters`);
    expect(within(prompt).getByText("1500 More Characters")).toBeInTheDocument();
    expect(value).toContainElement(screen.getByRole("button", { name: "Show All" }));
    const allow = screen.getByRole("button", { name: "Allow Once" });
    expect(allow).toBeDisabled();
    expect(allow).toHaveAccessibleDescription(
      "Allow Is Off Until You Have Used Show All On Every Shortened Value (Content).",
    );
    arm();
    expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled();

    await user.click(screen.getByRole("button", { name: "Show All" }));

    expect(prompt.textContent).toContain(content);
    expect(within(prompt).queryByText(/More Characters$/)).toBeNull();
    expect(screen.getByRole("button", { name: "Show Less" })).toHaveFocus();
    expect(await released("Allow Once")).toBeEnabled();

    await user.click(screen.getByRole("button", { name: "Show Less" }));

    expect(within(prompt).getByText("1500 More Characters")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Allow Once" })).toBeEnabled();
  });

  it("cuts the raw value before escaping, never inside an escape or a surrogate pair", async () => {
    render(<ToolApprovalPrompt workerId={W} />);
    const content = `${"x".repeat(498)}${String.fromCodePoint(0x202e)}${"y".repeat(1500)}`;

    void executeTool(
      "write_file",
      { path: "/home/u/.swarm/x.txt", content },
      { originWorker: W, causeSeq: 1 },
    );

    const prompt = await screen.findByRole("group", { name: "Tool Approval" });
    expect(prompt).toHaveTextContent("x\\u202Ey");
    expect(prompt).toHaveTextContent("…Show All1499 More Characters");
  });

  it("never cuts between the halves of a surrogate pair", async () => {
    render(<ToolApprovalPrompt workerId={W} />);
    const content = `${"x".repeat(499)}\u{1F600}${"z".repeat(600)}`;

    void executeTool(
      "write_file",
      { path: "/home/u/.swarm/x.txt", content },
      { originWorker: W, causeSeq: 1 },
    );

    const prompt = await screen.findByRole("group", { name: "Tool Approval" });
    expect(prompt.textContent).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(prompt).toHaveTextContent("…Show All601 More Characters");
  });

  it("never truncates a run_command command", async () => {
    render(<ToolApprovalPrompt workerId={W} />);
    const command = `${"a".repeat(1999)}END`;

    void executeTool("run_command", { workerId: W, command }, { originWorker: W, causeSeq: 1 });

    const prompt = await screen.findByRole("group", { name: "Tool Approval" });
    expect(prompt.textContent).toContain(command);
    expect(screen.queryByRole("button", { name: "Show All" })).toBeNull();
    expect(await released("Allow Once")).toBeEnabled();
  });

  it("renders a nested object as canonical JSON", () => {
    const p = vi.mocked(getPendingToolApprovals);
    p.mockReturnValue([
      {
        id: "r1",
        tool: "future_tool",
        input: { zeta: "z", options: { b: 2, a: { d: 4, c: 3 } }, list: [3, 1] },
        sessionAllowed: true,
        workerId: W,
      },
    ]);
    try {
      render(<ToolApprovalPrompt workerId={W} />);
      const el = screen.getByRole("group", { name: "Tool Approval" });
      expect(el).toHaveTextContent('Options{"a":{"c":3,"d":4},"b":2}');
      expect(el).toHaveTextContent("Zetaz");
      expect(el).toHaveTextContent("List[3,1]");
    } finally {
      p.mockReset();
    }
  });

  it("keeps Allow For Session off until Show All on a long spawn_worker name", async () => {
    const user = userEvent.setup();
    render(<ToolApprovalPrompt workerId={W} />);

    void executeTool("spawn_worker", { name: "n".repeat(2000) }, { originWorker: W, causeSeq: 1 });

    await screen.findByRole("group", { name: "Tool Approval" });
    const session = screen.getByRole("button", { name: "Allow For Session" });
    expect(session).toBeDisabled();
    expect(session).toHaveAccessibleDescription(/Show All/);

    await user.click(screen.getByRole("button", { name: "Show All" }));

    expect(await released("Allow For Session")).toBeEnabled();
  });

  it("never truncates a file path", async () => {
    render(<ToolApprovalPrompt workerId={W} />);
    const path = `/home/u/${"d".repeat(600)}/x.txt`;

    void executeTool("write_file", { path, content: "hi" }, { originWorker: W, causeSeq: 1 });

    const prompt = await screen.findByRole("group", { name: "Tool Approval" });
    expect(prompt.textContent).toContain(path);
    expect(screen.queryByRole("button", { name: "Show All" })).toBeNull();
    expect(await released("Allow Once")).toBeEnabled();
  });

  it("does not show another worker's calls", async () => {
    render(<ToolApprovalPrompt workerId={W} />);

    void executeTool("read_file", { path: "/home/u/a.txt" }, { originWorker: OTHER, causeSeq: 1 });
    await vi.waitFor(() => expect(getPendingToolApprovals()).toHaveLength(1));

    expect(screen.queryByRole("group", { name: "Tool Approval" })).toBeNull();
  });
});

describe("ToolApprovalPrompt arming", () => {
  const BUTTONS = ["Allow Once", "Allow For Session", "Deny"] as const;

  beforeEach(() => {
    // A clock that moves only when a test moves it.
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: [...TIMERS] });
  });

  /** Shows the calls and lets React render the first one; the clock stays where it is. */
  async function show(...paths: ReadonlyArray<string>) {
    const results = paths.map((path) =>
      executeTool("read_file", { path }, { originWorker: W, causeSeq: 1 }),
    );
    await act(async () => {});
    return results;
  }

  /**
   * Clicks each button, and presses Enter where focus lands after trying to
   * focus it; none of it may answer. user-event cannot run on this frozen
   * clock (Testing Library's async wrapper waits on a `setTimeout(0)`), so
   * the key events are dispatched directly: a disabled button refuses focus,
   * so no Enter can reach it.
   */
  function tryEveryButton(): void {
    for (const name of BUTTONS) {
      const button = screen.getByRole("button", { name });
      expect(button).toBeDisabled();
      fireEvent.click(button);
      button.focus();
      expect(button).not.toHaveFocus();
      const target = document.activeElement ?? document.body;
      fireEvent.keyDown(target, { key: "Enter" });
      fireEvent.keyUp(target, { key: "Enter" });
    }
    expect(getPendingToolApprovals()).toHaveLength(1);
  }

  it("answers nothing from a click or an Enter on any button before its frames, or 0 and 499 ms after them, and Deny acts at 500 ms", async () => {
    render(<ToolApprovalPrompt workerId={W} />);
    const [result] = await show("/home/u/a.txt");

    tryEveryButton();
    paint();
    tryEveryButton();
    act(() => vi.advanceTimersByTime(ARMING_DELAY_MS - 1));
    tryEveryButton();

    act(() => vi.advanceTimersByTime(1));
    for (const name of BUTTONS) expect(screen.getByRole("button", { name })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(await result).toMatchObject({ success: false });
  });

  it("lets Allow Once act at 500 ms when no other hold applies", async () => {
    render(<ToolApprovalPrompt workerId={W} />);
    const [result] = await show("/home/u/a.txt");

    paint();
    act(() => vi.advanceTimersByTime(ARMING_DELAY_MS));
    fireEvent.click(screen.getByRole("button", { name: "Allow Once" }));

    expect(await result).toMatchObject({ success: true });
  });

  for (const [name, success] of [
    ["Allow Once", true],
    ["Deny", false],
  ] as const) {
    it(`leaves the next call unanswered when a second click on ${name} lands at once (a double click)`, async () => {
      render(<ToolApprovalPrompt workerId={W} />);
      const [first] = await show("/home/u/a.txt", "/home/u/secret-b.txt");
      paint();
      act(() => vi.advanceTimersByTime(ARMING_DELAY_MS));

      fireEvent.click(screen.getByRole("button", { name }));
      fireEvent.click(screen.getByRole("button", { name }));

      expect(await first).toMatchObject({ success });
      expect(screen.getByRole("group", { name: "Tool Approval" })).toHaveTextContent(
        "/home/u/secret-b.txt",
      );
      expect(getPendingToolApprovals()).toHaveLength(1);
      expect(screen.getByRole("button", { name })).toBeDisabled();
    });
  }

  it("disarms a call while its page is hidden and arms it again 500 ms after it is shown", async () => {
    const { rerender } = render(
      <Activity mode="visible">
        <ToolApprovalPrompt workerId={W} />
      </Activity>,
    );
    const [result] = await show("/home/u/a.txt");
    paint();
    act(() => vi.advanceTimersByTime(ARMING_DELAY_MS));
    expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled();

    rerender(
      <Activity mode="hidden">
        <ToolApprovalPrompt workerId={W} />
      </Activity>,
    );
    await act(async () => {});
    rerender(
      <Activity mode="visible">
        <ToolApprovalPrompt workerId={W} />
      </Activity>,
    );

    tryEveryButton();
    paint();
    tryEveryButton();
    act(() => vi.advanceTimersByTime(ARMING_DELAY_MS - 1));
    tryEveryButton();
    act(() => vi.advanceTimersByTime(1));
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(await result).toMatchObject({ success: false });
  });

  /** Sets what `document.visibilityState` reads and tells the page, as the engine does. */
  function setVisibility(state: DocumentVisibilityState): void {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
  }

  for (const [label, comeBack] of [
    [
      "the window regains focus",
      () => {
        window.dispatchEvent(new FocusEvent("blur"));
        window.dispatchEvent(new FocusEvent("focus"));
      },
    ],
    [
      "the document becomes visible",
      () => {
        setVisibility("hidden");
        setVisibility("visible");
      },
    ],
  ] as const) {
    it(`disarms an armed call when ${label}, and arms it again two frames and 500 ms later`, async () => {
      render(<ToolApprovalPrompt workerId={W} />);
      const [result] = await show("/home/u/a.txt");
      paint();
      act(() => vi.advanceTimersByTime(ARMING_DELAY_MS));
      for (const name of BUTTONS) expect(screen.getByRole("button", { name })).toBeEnabled();
      // Focus moving inside the page is not the window coming back.
      act(() => screen.getByRole("group", { name: "read_file Arguments" }).focus());
      for (const name of BUTTONS) expect(screen.getByRole("button", { name })).toBeEnabled();

      act(comeBack);

      tryEveryButton();
      paint();
      tryEveryButton();
      act(() => vi.advanceTimersByTime(ARMING_DELAY_MS - 1));
      tryEveryButton();
      act(() => vi.advanceTimersByTime(1));
      for (const name of BUTTONS) expect(screen.getByRole("button", { name })).toBeEnabled();
      fireEvent.click(screen.getByRole("button", { name: "Deny" }));
      expect(await result).toMatchObject({ success: false });
    });
  }

  it("cancels the first arming when the window comes back during it, so the call arms 500 ms after the restart, not with the first timer", async () => {
    render(<ToolApprovalPrompt workerId={W} />);
    const [result] = await show("/home/u/a.txt");
    paint();
    act(() => vi.advanceTimersByTime(300));

    act(() => window.dispatchEvent(new FocusEvent("focus")));

    tryEveryButton();
    paint();
    act(() => vi.advanceTimersByTime(ARMING_DELAY_MS - 1));
    tryEveryButton();
    act(() => vi.advanceTimersByTime(1));
    for (const name of BUTTONS) expect(screen.getByRole("button", { name })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(await result).toMatchObject({ success: false });
  });

  for (const type of ["cancel", "close"] as const) {
    it(`disarms an armed call when a dialog fires ${type}, which does not bubble, and arms it again two frames and 500 ms later`, async () => {
      render(<ToolApprovalPrompt workerId={W} />);
      const [result] = await show("/home/u/a.txt");
      paint();
      act(() => vi.advanceTimersByTime(ARMING_DELAY_MS));
      for (const name of BUTTONS) expect(screen.getByRole("button", { name })).toBeEnabled();
      const dialog = document.createElement("dialog");
      document.body.append(dialog);

      act(() => dialog.dispatchEvent(new Event(type)));

      tryEveryButton();
      paint();
      tryEveryButton();
      act(() => vi.advanceTimersByTime(ARMING_DELAY_MS - 1));
      tryEveryButton();
      act(() => vi.advanceTimersByTime(1));
      for (const name of BUTTONS) expect(screen.getByRole("button", { name })).toBeEnabled();
      fireEvent.click(screen.getByRole("button", { name: "Deny" }));
      expect(await result).toMatchObject({ success: false });
      dialog.remove();
    });
  }

  it("disarms a call that armed under the command palette when the palette closes, and arms it again two frames and 500 ms later", async () => {
    // The palette is a Radix dialog, not a <dialog>: closing it fires neither cancel nor close.
    const store = getDefaultStore();
    store.set(commandPaletteOpenAtom, true);
    render(<ToolApprovalPrompt workerId={W} />);
    const [result] = await show("/home/u/a.txt");
    paint();
    act(() => vi.advanceTimersByTime(ARMING_DELAY_MS));
    for (const name of BUTTONS) expect(screen.getByRole("button", { name })).toBeEnabled();

    act(() => store.set(commandPaletteOpenAtom, false));

    tryEveryButton();
    paint();
    tryEveryButton();
    act(() => vi.advanceTimersByTime(ARMING_DELAY_MS - 1));
    tryEveryButton();
    act(() => vi.advanceTimersByTime(1));
    for (const name of BUTTONS) expect(screen.getByRole("button", { name })).toBeEnabled();
    // Opening the palette leaves an armed call as it is; the press that closes it is the one guarded.
    act(() => store.set(commandPaletteOpenAtom, true));
    for (const name of BUTTONS) expect(screen.getByRole("button", { name })).toBeEnabled();
    act(() => store.set(commandPaletteOpenAtom, false));
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(getPendingToolApprovals()).toHaveLength(1);
    paint();
    act(() => vi.advanceTimersByTime(ARMING_DELAY_MS));
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(await result).toMatchObject({ success: false });
  });

  it("answers nothing from a key press or a pointer press in the tasks after the palette closes, before React draws the buttons disabled", async () => {
    const store = getDefaultStore();
    render(<ToolApprovalPrompt workerId={W} />);
    const [result] = await show("/home/u/a.txt");
    paint();
    act(() => vi.advanceTimersByTime(ARMING_DELAY_MS));
    const allow = screen.getByRole("button", { name: "Allow Once" });
    const deny = screen.getByRole("button", { name: "Deny" });

    // Outside act and outside any input event, as modern-cmdk closes the
    // palette from its own animation frame: React draws the restart later.
    const actEnvironment: unknown = Reflect.get(globalThis, "IS_REACT_ACT_ENVIRONMENT");
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", false);
    try {
      store.set(commandPaletteOpenAtom, true);
      store.set(commandPaletteOpenAtom, false);
      expect(deny).toBeEnabled();
      // A key press (detail 0) on the still-enabled Deny, and a pointer press on Allow Once.
      fireEvent.click(deny);
      fireEvent.pointerDown(allow);
      expect(getPendingToolApprovals()).toHaveLength(1);
    } finally {
      Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", actEnvironment);
    }
    await act(async () => {});
    expect(deny).toBeDisabled();
    paint();
    act(() => vi.advanceTimersByTime(ARMING_DELAY_MS));
    // The press that began in that gap answers nothing when it is released after the arming.
    fireEvent.click(allow, { detail: 1 });
    expect(getPendingToolApprovals()).toHaveLength(1);
    fireEvent.click(deny);
    expect(await result).toMatchObject({ success: false });
  });

  it("keeps an armed call armed while the document is hidden", async () => {
    render(<ToolApprovalPrompt workerId={W} />);
    const [result] = await show("/home/u/a.txt");
    paint();
    act(() => vi.advanceTimersByTime(ARMING_DELAY_MS));

    act(() => setVisibility("hidden"));

    for (const name of BUTTONS) expect(screen.getByRole("button", { name })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(await result).toMatchObject({ success: false });
  });

  it("stops listening for the window's return, a dialog's and the command palette's when the prompt unmounts", async () => {
    const { unmount } = render(<ToolApprovalPrompt workerId={W} />);
    const [result] = await show("/home/u/a.txt");
    paint();
    act(() => vi.advanceTimersByTime(ARMING_DELAY_MS));
    unmount();

    getDefaultStore().set(commandPaletteOpenAtom, true);
    getDefaultStore().set(commandPaletteOpenAtom, false);
    window.dispatchEvent(new FocusEvent("focus"));
    setVisibility("visible");
    const dialog = document.createElement("dialog");
    document.body.append(dialog);
    dialog.dispatchEvent(new Event("cancel"));
    dialog.dispatchEvent(new Event("close"));
    dialog.remove();

    expect(vi.getTimerCount()).toBe(0);
    resetToolApprovals();
    expect(await result).toMatchObject({ success: false });
  });

  it("drops a pointer click whose press began before the call was armed, and takes the next press or a key", async () => {
    render(<ToolApprovalPrompt workerId={W} />);
    const [first, second] = await show("/home/u/a.txt", "/home/u/b.txt");

    fireEvent.pointerDown(screen.getByRole("button", { name: "Allow Once" }));
    paint();
    act(() => vi.advanceTimersByTime(ARMING_DELAY_MS));
    const allow = screen.getByRole("button", { name: "Allow Once" });
    expect(allow).toBeEnabled();
    fireEvent.click(allow, { detail: 1 });
    expect(getPendingToolApprovals()).toHaveLength(2);

    // A key press (detail 0) is not that press.
    fireEvent.click(allow, { detail: 0 });
    expect(await first).toMatchObject({ success: true });

    paint();
    act(() => vi.advanceTimersByTime(ARMING_DELAY_MS));
    const deny = screen.getByRole("button", { name: "Deny" });
    fireEvent.pointerDown(deny);
    fireEvent.click(deny, { detail: 1 });
    expect(await second).toMatchObject({ success: false });
  });

  it("drops the click of a pointer that it never saw go down, and takes one that no pointer made", async () => {
    render(<ToolApprovalPrompt workerId={W} />);
    const [result] = await show("/home/u/a.txt");
    arm();
    for (const name of BUTTONS)
      fireEvent.click(screen.getByRole("button", { name }), { detail: 1 });
    expect(getPendingToolApprovals()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Allow Once" }), { detail: 0 });
    expect(await result).toMatchObject({ success: true });
  });

  it.each(["Deny", "Allow Once", "Allow For Session"])(
    "drops a press of %s held over a restart of the arming, by pointer and by key",
    async (name) => {
      render(<ToolApprovalPrompt workerId={W} />);
      const [result] = await show("/home/u/a.txt");
      arm();
      const button = screen.getByRole("button", { name });
      const restart = () => act(() => window.dispatchEvent(new Event("focus")));

      fireEvent.pointerDown(button);
      restart();
      arm();
      expect(button).toBeEnabled();
      fireEvent.click(button, { detail: 1 });

      // Space answers when it comes up.
      fireEvent.keyDown(button, { key: " " });
      restart();
      arm();
      fireEvent.keyDown(button, { key: " ", repeat: true });
      fireEvent.click(button, { detail: 0 });

      // And one that went down before the call was live.
      restart();
      fireEvent.keyDown(button, { key: " " });
      arm();
      fireEvent.click(button, { detail: 0 });
      expect(getPendingToolApprovals()).toHaveLength(1);

      fireEvent.keyDown(button, { key: " " });
      fireEvent.click(button, { detail: 0 });
      expect(await result).toMatchObject({ success: name !== "Deny" });
    },
  );

  it("takes a held Enter for one press", async () => {
    render(<ToolApprovalPrompt workerId={W} />);
    const [result] = await show("/home/u/a.txt");
    arm();
    const button = screen.getByRole("button", { name: "Allow Once" });
    // A browser clicks on every Enter that is not prevented, the repeated ones too.
    expect(fireEvent.keyDown(button, { key: "Enter", repeat: true })).toBe(false);
    expect(fireEvent.keyDown(button, { key: "Enter" })).toBe(true);
    fireEvent.click(button, { detail: 0 });
    expect(await result).toMatchObject({ success: true });
  });

  it("counts the delay from the frames, so a call whose frames never come never arms", async () => {
    // Frames by hand, a clock of its own: time passes with no frame, as in a hidden document.
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      frames.push(callback),
    );
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const frame = (): void => act(() => frames.shift()?.(performance.now()));
    render(<ToolApprovalPrompt workerId={W} />);
    const [result] = await show("/home/u/a.txt");

    act(() => vi.advanceTimersByTime(10 * ARMING_DELAY_MS));
    tryEveryButton();
    frame();
    act(() => vi.advanceTimersByTime(10 * ARMING_DELAY_MS));
    tryEveryButton();
    frame();
    act(() => vi.advanceTimersByTime(ARMING_DELAY_MS - 1));
    tryEveryButton();
    act(() => vi.advanceTimersByTime(1));
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(await result).toMatchObject({ success: false });
  });

  for (const painted of [false, true]) {
    it(`leaves no ${painted ? "timer" : "frame"} behind when the prompt unmounts before the call is armed`, async () => {
      const { unmount } = render(<ToolApprovalPrompt workerId={W} />);
      const [result] = await show("/home/u/a.txt");
      if (painted) paint();
      // The first frame, or once both frames have run the arming timeout.
      expect(vi.getTimerCount()).toBe(1);

      unmount();

      expect(vi.getTimerCount()).toBe(0);
      // Unanswered, until the store itself denies it.
      expect(getPendingToolApprovals()).toHaveLength(1);
      resetToolApprovals();
      expect(await result).toMatchObject({ success: false });
    });
  }
});
