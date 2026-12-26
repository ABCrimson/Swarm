// What the thread's tile says while things happen: the turn that runs and the
// message behind it, a question and its answer, a turn that broke off, a log
// that cannot be read. Over the real stores; only the feed is a stand-in.

import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ThreadTile } from "#components/thread/ThreadTile";
import { useThreads } from "#hooks/useThreads";
import type { AgentSessionSnapshot } from "#lib/agent-events";
import type { DomainEvent } from "#lib/event-bus";
import type { FeedState } from "#lib/recorder/feed";
import { foldLog } from "#lib/recorder/recording";
import { agentPermissionRespond, agentSendTurn } from "#lib/tauri";
import { type AgentTranscriptEvent, useAgentSessionStore } from "#store/agent-sessions";
import { useAnswers } from "#store/answers";
import { useWorkerStore } from "#store/workers";
import { installIntersectionObserver } from "#test/intersection-observer";

const feed = vi.hoisted(() => ({ state: null as FeedState | null, retry: vi.fn() }));
vi.mock("#hooks/useRecorderFeed", () => ({ useRecorderFeed: () => feed }));
vi.mock("#lib/tauri", async (original) => ({
  ...(await original<typeof import("#lib/tauri")>()),
  agentPermissionRespond: vi.fn(),
  agentSendTurn: vi.fn(),
}));

const W = "00000000-0000-4000-8000-00000000000a";
const NOW = 1_798_117_260_000;
const MIN = 60_000;

const session: AgentSessionSnapshot = {
  workerId: W,
  provider: "claude_code",
  sessionKey: "own",
  model: "",
  cwd: "/w",
  capabilities: {
    partialDeltas: true,
    resume: true,
    nativeCost: true,
    permissionModes: [],
    cancelGranularity: "graceful",
    interruptMidturn: false,
    worktreeAware: true,
    interactivePermissions: true,
  },
  trustTier: "standard",
  startedAtMs: NOW - MIN,
  turn: null,
  openPermissions: [],
};
const chat = useAgentSessionStore.getState;

const event = (seq: number, type: string, payload: object = {}): DomainEvent => ({
  seq,
  ts: NOW - MIN + seq * 1000,
  type,
  payload: { workerId: W, ...payload },
});
const spawned = event(1, "worker_spawned", { name: "Tides" });
const says = (seq: number, turnId: string, text: string): DomainEvent =>
  event(seq, "agent_block", {
    turnId,
    blockIndex: 0,
    kind: "text",
    content: { type: "text", text },
  });
const calls = (seq: number, turnId: string, name: string, input: object): DomainEvent =>
  event(seq, "agent_tool_call", { turnId, toolUseId: `c${seq}`, name, input });
const settles = (seq: number, turnId: string, more: object = {}): DomainEvent =>
  event(seq, "agent_turn_settled", { turnId, status: "ok", durationMs: 1000, ...more });
const COMMAND = { command: "rm -r build" };
const asks = (seq: number, turnId: string): DomainEvent =>
  event(seq, "agent_permission_request", {
    turnId,
    requestId: `q${seq}`,
    tool: "Bash",
    input: COMMAND,
  });

let log: DomainEvent[];
/** The chat hears `events`, and the log holds them unless `recorded` says that it is not there yet. */
function hear(events: readonly DomainEvent[], recorded = true): void {
  act(() => {
    for (const one of events) {
      if (one.type.startsWith("agent_")) chat().applyEvent(one as unknown as AgentTranscriptEvent);
    }
  });
  if (!recorded) return;
  log.push(...events);
  feed.state = {
    status: "ready",
    error: null,
    recording: foldLog(log, NOW),
    earlier: null,
    loadingEarlier: false,
    earlierError: null,
  };
}
const type = (id: string, text: string): void => act(() => chat().addUserTurn(W, id, text));

function Thread(): React.ReactNode {
  const row = useThreads().rows.get(W);
  return row === undefined ? null : (
    <>
      <output aria-label="State">{row.status.kind}</output>
      <ThreadTile thread={row} onBack={() => {}} onWorkers={() => {}} />
    </>
  );
}
const state = () => screen.getByRole("status", { name: "State" }).textContent;
/** The tile's own spoken line. */
const spoken = () =>
  screen.getAllByRole("status").find((one) => one.parentElement?.hasAttribute("data-tile") === true)
    ?.textContent;
const card = () => screen.queryByRole("region", { name: "Waiting For Your Answer" });
/** Each turn: its heading, the line that says what it does now, and the verbs of its steps. */
const turns = () =>
  screen.queryAllByRole("article").map((turn) => ({
    asked: turn.querySelector("h2")?.textContent,
    now: turn.querySelector(".now")?.textContent ?? null,
    steps: [...turn.querySelectorAll(".step-line")].map((line) =>
      [...line.querySelectorAll(".verb, .target, .lost")].map((part) => part.textContent).join(" "),
    ),
  }));
const NONE = "The Message For This Turn Was Not Saved";

describe("the tile while its thread lives", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    installIntersectionObserver({ intersecting: true });
    log = [];
    useAnswers.setState({ answers: new Map() });
    useAgentSessionStore.setState(useAgentSessionStore.getInitialState(), true);
    useWorkerStore.setState({
      listed: true,
      workers: new Map([[W, { id: W, state: "running", startedAt: "2026-12-24T12:00:00Z" }]]),
    });
    chat().setSession(W, session, 0);
    vi.mocked(agentPermissionRespond).mockReset().mockResolvedValue({ applied: true });
    vi.mocked(agentSendTurn).mockReset().mockResolvedValue({ requestId: "r", seq: 1 });
  });

  it("keeps the running turn's line on it, and calls the message behind it queued", () => {
    hear([spawned, calls(2, "A", "Bash", { command: "pnpm build" })]);
    render(<Thread />);
    expect(turns()).toMatchObject([{ asked: NONE, now: "Working 58 s" }]);
    type("mine", "Then Do This");
    expect(turns()).toMatchObject([
      { asked: NONE, now: "Working 58 s" },
      { asked: "Then Do This", now: "Queued" },
    ]);
    expect(screen.getAllByRole("img", { name: "Queued" })).toHaveLength(1);
  });

  const requested = (seq: number, requestId: string, more: object = {}) =>
    event(seq, "agent_turn_requested", { requestId, clientRequestId: `own-${requestId}`, ...more });
  const starts = (seq: number, turnId: string, requestId: string) =>
    event(seq, "agent_turn_dispatched", { turnId, requestId });

  it("shows after a reload, and in a second window, what was typed", () => {
    hear([
      spawned,
      requested(2, "a", { prompt: "Fix The Tides", promptBytes: 13 }),
      starts(3, "A", "a"),
      requested(4, "b", { prompt: "And The Moon", promptBytes: 12 }),
    ]);
    const { rerender } = render(<Thread />);
    expect(turns()).toMatchObject([
      { asked: "Fix The Tides", now: "Working 57 s" },
      { asked: "And The Moon", now: "Queued" },
    ]);
    expect(state()).toBe("working");
    // The other window takes it back.
    const error = "The Session Was Stopped Before This Message Was Sent";
    const taken = { requestId: "b", status: "error", durationMs: 0, error, cancelled: true };
    hear([event(5, "agent_turn_settled", { turnId: "x", ...taken })]);
    rerender(<Thread />);
    expect(turns()).toMatchObject([
      { asked: "Fix The Tides", now: "Working 57 s" },
      { asked: "And The Moon", now: null },
    ]);
    expect(document.querySelector(".ending")).toHaveTextContent(`${error}.`);
  });

  it("shows a message once, from the send to the end of its turn", () => {
    hear([spawned]);
    const { rerender } = render(<Thread />);
    type("own-a", "Fix It");
    const asked = () => {
      rerender(<Thread />);
      return turns().map(({ asked: words, now }) => [words, now]);
    };
    expect(asked()).toEqual([["Fix It", "Queued"]]);
    hear([requested(2, "a")]);
    expect(asked()).toEqual([["Fix It", "Queued"]]);
    // The chat hears of the start before the recording is made anew.
    hear([starts(3, "A", "a")], false);
    expect(asked()).toEqual([["Fix It", "Working 57 s"]]);
    log.push(starts(3, "A", "a"));
    hear([settles(4, "A", { requestId: "a" })]);
    expect(asked()).toEqual([["Fix It", null]]);
    expect(state()).toBe("finished");
  });

  it("says that nobody knows of a message whether it was sent", () => {
    hear([spawned]);
    render(<Thread />);
    type("own-a", "Deploy It");
    act(() => chat().failUserTurn(W, "own-a", "unknown"));
    expect(turns()).toMatchObject([{ asked: "Deploy It", now: null }]);
    expect(document.querySelector(".ending")).toHaveTextContent(
      "Outcome Unknown. Whether This Message Was Sent Was Not Recorded.",
    );
  });

  it("asks a question once, in the dock, while a message is queued", () => {
    hear([spawned, calls(2, "A", "Bash", COMMAND), asks(3, "A")]);
    render(<Thread />);
    type("mine", "Then Do This");
    expect(card()).not.toBeNull();
    expect(turns()).toMatchObject([
      { now: expect.stringMatching(/^Waiting For Your Answer/), steps: [] },
      { asked: "Then Do This", now: "Queued", steps: [] },
    ]);
  });

  it("shows no question that waits behind the one that is asked", () => {
    const both = [calls(2, "A", "Bash", COMMAND), asks(3, "A"), calls(4, "A", "Bash", COMMAND)];
    hear([spawned, ...both, asks(5, "A")]);
    render(<Thread />);
    expect(screen.getAllByRole("region", { name: "Waiting For Your Answer" })).toHaveLength(1);
    expect(turns()[0]?.steps).toEqual([]);
  });

  it.each([
    ["Allow Once", "Allowed", ["Running rm -r build", "Allowed rm -r build"]],
    ["Deny", "Denied", ["Denied rm -r build"]],
  ] as const)("says after %s what was answered, before the log does", async (name, said, steps) => {
    hear([spawned, calls(2, "A", "Bash", COMMAND), asks(3, "A")]);
    render(<Thread />);
    await act(() => vi.advanceTimersByTimeAsync(1100));
    fireEvent.click(screen.getByRole("button", { name }));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(card()).toBeNull();
    expect(turns()).toMatchObject([{ now: expect.stringMatching(/^Working/), steps }]);
    expect(spoken()).toBe(said);
  });

  it("says what the classic chat answered", () => {
    hear([spawned, calls(2, "A", "Bash", COMMAND), asks(3, "A")]);
    render(<Thread />);
    act(() => void chat().setPermissionState(W, "q3", "deny"));
    expect(turns()[0]?.steps).toEqual(["Denied rm -r build"]);
  });

  it("works from the first streamed word, which no log holds, and is queued until then", () => {
    hear([spawned, says(2, "A", "Done."), settles(3, "A")]);
    render(<Thread />);
    expect(state()).toBe("finished");
    type("mine", "And The Moon?");
    expect(state()).toBe("queued");
    vi.setSystemTime(NOW + 3000);
    hear(
      [event(63, "agent_turn_delta", { turnId: "B", blockIndex: 0, kind: "text", text: "It " })],
      false,
    );
    expect(state()).toBe("working");
    expect(turns().at(-1)).toMatchObject({ asked: "And The Moon?", now: "Working 0 s" });
    type("next", "And Mars?");
    expect(turns().slice(1)).toMatchObject([
      { asked: "And The Moon?", now: "Working 0 s" },
      { asked: "And Mars?", now: "Queued" },
    ]);
  });

  it("works for a new thread too, whose log holds only its beginning", () => {
    hear([spawned]);
    render(<Thread />);
    expect(state()).toBe("new");
    type("mine", "Begin");
    expect(state()).toBe("queued");
    hear(
      [event(4, "agent_turn_delta", { turnId: "B", blockIndex: 0, kind: "text", text: "It " })],
      false,
    );
    expect(state()).toBe("working");
  });

  it.each([
    ["cut", { status: "error", error: "Process Exited Without A Receipt" }],
    ["interrupted", { status: "error", error: "Cancelled" }],
  ])("does not call a step done that has no result in a turn that was %s", (_, more) => {
    hear([
      spawned,
      calls(2, "A", "Edit", { file_path: "/w/a.ts", old_string: "a", new_string: "b" }),
      settles(3, "A", more),
    ]);
    render(<Thread />);
    fireEvent.click(screen.getByRole("button", { name: /Step|Edited/, expanded: false }));
    expect(turns()[0]?.steps).toEqual(["Began /w/a.ts No Result Recorded"]);
    fireEvent.click(screen.getByRole("button", { name: /Began/ }));
    expect(screen.getAllByText("No Result Recorded")).toHaveLength(1);
    expect(screen.queryByText(/Yet$/)).toBeNull();
  });

  const CUT = { status: "error", error: "Process Exited Without A Receipt" };
  const NOT_WRITTEN = "No File Edits Were Recorded.";
  it.each([
    ["Allow Once", "cut", CUT, NOT_WRITTEN],
    ["Allow Once", "interrupted", { status: "error", error: "Turn Cancelled" }, NOT_WRITTEN],
    ["Allow Once", "finished", {}, null],
    ["Deny", "cut", CUT, "Nothing Was Changed."],
  ] as const)(
    "keeps the word of %s when the turn is %s without a result",
    async (name, _, more, end) => {
      hear([spawned, calls(2, "A", "Bash", COMMAND), asks(3, "A")]);
      const { rerender } = render(<Thread />);
      await act(() => vi.advanceTimersByTimeAsync(1100));
      fireEvent.click(screen.getByRole("button", { name }));
      await act(() => vi.advanceTimersByTimeAsync(0));
      hear([settles(4, "A", more)]);
      rerender(<Thread />);
      const allowed = name === "Allow Once";
      fireEvent.click(
        screen.getByRole("button", {
          name: allowed ? /^Ran 1 Command/ : /^1 Step/,
          expanded: false,
        }),
      );
      expect(turns()[0]?.steps).toEqual(
        allowed
          ? ["Began rm -r build No Result Recorded", "Allowed rm -r build"]
          : ["Not Run rm -r build", "Denied rm -r build"],
      );
      const ending = document.querySelector(".ending p");
      if (end === null) expect(ending).toBeNull();
      else expect(ending).toHaveTextContent(end);
    },
  );

  it.each([
    ["cut", CUT],
    ["interrupted", { status: "error", error: "Turn Cancelled" }],
  ] as const)(
    "claims nothing of a question whose answer it does not know, in a turn that was %s",
    (_, more) => {
      hear([spawned, calls(2, "A", "Bash", COMMAND), asks(3, "A"), settles(4, "A", more)]);
      render(<Thread />);
      fireEvent.click(screen.getByRole("button", { name: /^1 Step/, expanded: false }));
      expect(turns()[0]?.steps).toEqual(["No Answer Recorded rm -r build"]);
      expect(document.querySelector(".ending p")).toHaveTextContent(NOT_WRITTEN);
    },
  );

  it("does not say that a call ran whose question was open when the turn was stopped", () => {
    const content =
      "The user doesn't want to proceed with this tool use. The tool use was rejected.";
    const back = { turnId: "A", toolUseId: "c2", isError: true, content };
    hear([spawned, calls(2, "A", "Bash", COMMAND), asks(3, "A")]);
    const { rerender } = render(<Thread />);
    hear([event(4, "agent_tool_result", back)], false);
    expect(turns()[0]?.steps).toEqual([]);
    log.push(event(4, "agent_tool_result", back));
    hear([settles(5, "A", { status: "error", error: "Turn Cancelled" })]);
    rerender(<Thread />);
    fireEvent.click(screen.getByRole("button", { name: /^1 Step/, expanded: false }));
    expect(turns()[0]?.steps).toEqual(["Not Run rm -r build", "Not Answered rm -r build"]);
    expect(screen.queryByText("Failed")).toBeNull();
    expect(document.querySelector(".ending p")).toHaveTextContent("Nothing Was Changed.");
  });

  it("does not say that a call runs, or ran, that waits behind the question of another", () => {
    const content =
      "The user doesn't want to proceed with this tool use. The tool use was rejected.";
    const back = (seq: number, toolUseId: string) =>
      event(seq, "agent_tool_result", { turnId: "A", toolUseId, isError: true, content });
    hear([
      spawned,
      calls(2, "A", "Bash", COMMAND),
      asks(3, "A"),
      calls(4, "A", "Bash", { command: "git push origin main" }),
    ]);
    const { rerender } = render(<Thread />);
    expect(turns()[0]?.steps).toEqual([]);
    hear([
      back(5, "c2"),
      back(6, "c4"),
      settles(7, "A", { status: "error", error: "Turn Cancelled" }),
    ]);
    rerender(<Thread />);
    fireEvent.click(screen.getByRole("button", { name: /^2 Steps/, expanded: false }));
    expect(turns()[0]?.steps).toEqual([
      "Not Run rm -r build",
      "Not Answered rm -r build",
      "Not Run git push origin main",
    ]);
    expect(screen.queryByText("Failed")).toBeNull();
    expect(document.querySelector(".ending p")).toHaveTextContent("Nothing Was Changed.");
  });

  const STOPPED_RUNNING =
    "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.\n\nCorrection to the text above: this call was stopped while running, not refused before it ran. It may have run in part or in full, and its changes may have been written.";

  it("says that a command ran which was allowed and then stopped, and not that nothing was changed", () => {
    const back = { turnId: "A", toolUseId: "c2", isError: true, content: STOPPED_RUNNING };
    hear([spawned, calls(2, "A", "Bash", COMMAND), asks(3, "A")]);
    act(() => void chat().setPermissionState(W, "q3", "allow"));
    hear([event(4, "agent_tool_result", back)]);
    hear([settles(5, "A", { status: "error", error: "Turn Cancelled" })]);
    render(<Thread />);
    fireEvent.click(screen.getByRole("button", { name: /^Ran 1 Command/, expanded: false }));
    expect(turns()[0]?.steps).toEqual(["Ran rm -r build", "Allowed rm -r build"]);
    expect(document.querySelector(".ending p")).toHaveTextContent(NOT_WRITTEN);
  });

  it("does not know what an edit wrote that was stopped while it ran", () => {
    const back = { turnId: "A", toolUseId: "c2", isError: true, content: STOPPED_RUNNING };
    const change = { file_path: "/w/a.ts", old_string: "a", new_string: "b" };
    hear([
      spawned,
      calls(2, "A", "Edit", change),
      event(3, "agent_tool_result", back),
      settles(4, "A", { status: "error", error: "Turn Cancelled" }),
    ]);
    render(<Thread />);
    expect(document.querySelector(".ending p")).toHaveTextContent(
      "What It Changed Is Not Wholly Known.",
    );
  });

  it("does not say that a message was not sent which Codex had and never acknowledged", () => {
    hear([spawned]);
    const { rerender } = render(<Thread />);
    type("one", "Deploy It");
    const error =
      "Turn Rejected: AI Error: codex did not acknowledge turn/start within 30s; the session was shut down";
    hear([settles(3, "A", { status: "error", durationMs: 0, error })]);
    rerender(<Thread />);
    expect(turns()).toMatchObject([{ asked: "Deploy It" }]);
    expect(document.querySelector(".ending p")).toHaveTextContent(
      "It Is Not Known Whether This Message Was Taken. What It Changed Is Not Wholly Known.",
    );
    expect(screen.getByText(error)).toBeInTheDocument();
  });

  it("says that a message was not sent whose server died and came back without its worker", () => {
    const list = (asOfSeq: number, sessions: AgentSessionSnapshot[]) =>
      act(() => chat().hydrate({ asOfSeq, turns: { limit: 3, running: 0, queued: 0 }, sessions }));
    list(1, [session]);
    hear([spawned, says(2, "A", "Done."), settles(3, "A")]);
    const { rerender } = render(<Thread />);
    type("two", "And Then This");
    expect(turns()).toMatchObject([{}, { asked: "And Then This", now: "Queued" }]);
    list(50, []);
    act(() => useWorkerStore.setState({ workers: new Map() }));
    rerender(<Thread />);
    expect(turns()).toMatchObject([{ now: null }]);
    expect(state()).not.toBe("queued");
    expect(screen.getByRole("textbox", { name: "Not Sent" })).toHaveValue("And Then This");
  });

  it("does not turn its clock back when the first block is recorded", () => {
    hear([spawned]);
    const { rerender } = render(<Thread />);
    const streams = { turnId: "A", blockIndex: 0, kind: "text", text: "It " };
    hear([event(5, "agent_turn_delta", streams)], false);
    expect(turns()[0]?.now).toBe("Working 55 s");
    hear([says(9, "A", "It Is.")]);
    rerender(<Thread />);
    expect(turns()[0]?.now).toBe("Working 55 s");
  });

  it("claims no time for a turn whose beginning it does not know", () => {
    hear([spawned]);
    log.push(says(9, "A", "It Is."));
    hear([]);
    render(<Thread />);
    expect(turns()[0]?.now).toBe("Working");
  });

  it("keeps what the classic chat allowed when the worker is killed, and its chat goes with it", () => {
    hear([spawned, calls(2, "A", "Bash", COMMAND), asks(3, "A")]);
    const { rerender } = render(<Thread />);
    act(() => void chat().setPermissionState(W, "q3", "allow"));
    hear([event(4, "worker_killed")]);
    act(() => {
      chat().removeSession(W, 4);
      useWorkerStore.setState({ workers: new Map() });
    });
    rerender(<Thread />);
    fireEvent.click(screen.getByRole("button", { name: /^Ran 1 Command/, expanded: false }));
    expect(turns()[0]?.steps).toEqual([
      "Began rm -r build No Result Recorded",
      "Allowed rm -r build",
    ]);
    expect(document.querySelector(".ending p")).toHaveTextContent(NOT_WRITTEN);
  });

  describe("a worker that was killed", () => {
    const kill = (at: number) => event(at, "worker_killed");
    const ending = (events: readonly DomainEvent[]) => {
      hear([spawned, says(2, "A", "Now."), ...events]);
      useWorkerStore.setState({ workers: new Map() });
      render(<Thread />);
      const box = document.querySelector(".ending");
      return {
        words: box?.querySelector("strong")?.textContent,
        tone: box?.getAttribute("data-tone"),
      };
    };
    const STOPPED = { words: expect.stringMatching(/^Stopped At \d\d:\d\d\.$/), tone: null };
    const CRASHED = {
      words: "The Agent's Process Ended In The Middle Of This Turn.",
      tone: "fail",
    };

    it("was stopped, where the kill ended the turn", () => {
      expect(ending([settles(3, "A", CUT), kill(4)])).toEqual(STOPPED);
      expect(state()).toBe("stopped");
      // What the process reported is no less true.
      expect(screen.getByText("What It Reported")).toBeVisible();
    });

    it("was stopped too, where only a receipt for a message that never ran came between", () => {
      const error = "No Live Session For This Worker: gone";
      const receipt = settles(4, "B", { status: "error", durationMs: 0, error });
      expect(ending([settles(3, "A", CUT), receipt, kill(5)])).toEqual(STOPPED);
      const [, unsent] = screen.getAllByRole("article");
      const box = unsent?.querySelector(".ending");
      expect(box?.querySelector("p")?.textContent?.trim()).toBe("This Message Was Not Sent.");
      expect(box).not.toHaveAttribute("data-tone");
      expect(unsent?.querySelector(".fold")).toBeNull();
      expect(screen.getAllByText(/^Stopped At/)).toHaveLength(1);
    });

    it("shows once, as not sent, what waited when it was killed", () => {
      hear([spawned, says(2, "A", "Now.")]);
      const { rerender } = render(<Thread />);
      type("one", "Then This");
      type("two", "Then That");
      act(() => {
        chat().removeSession(W, 5);
        useWorkerStore.setState({ workers: new Map() });
      });
      log.push(settles(3, "A", CUT));
      hear([kill(5)]);
      rerender(<Thread />);
      const kept = () => screen.queryByRole("textbox", { name: "Not Sent" });
      expect(kept()).toHaveValue("Then This\n\nThen That");
      expect(turns()).toMatchObject([{ asked: NONE }]);
      const error = "No Live Session For This Worker: gone";
      hear([settles(6, "B", { status: "error", durationMs: 0, error })]);
      rerender(<Thread />);
      expect(kept()).toHaveValue("Then That");
      expect(turns()).toMatchObject([{ asked: NONE }, { asked: "Then This" }]);
      hear([settles(7, "C", { status: "error", durationMs: 0, error })]);
      rerender(<Thread />);
      expect(kept()).toBeNull();
      expect(turns().map(({ asked }) => asked)).toEqual([NONE, "Then This", "Then That"]);
      expect(state()).toBe("stopped");
    });

    it("was stopped too when the turn settled nothing", () => {
      expect(ending([kill(3)])).toEqual(STOPPED);
    });

    it("had lost its process, where the kill came long after", () => {
      expect(ending([settles(3, "A", CUT), kill(14)])).toEqual(CRASHED);
    });

    it("had lost its process, where nobody killed it", () => {
      expect(ending([settles(3, "A", CUT)])).toEqual(CRASHED);
    });
  });

  it("shows what this window hears while the log cannot be read, and that this is not all", async () => {
    hear([spawned]);
    const { rerender } = render(<Thread />);
    feed.state = { ...(feed.state as FeedState), status: "failed", error: "disk", recording: null };
    rerender(<Thread />);
    const box = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(box, { target: { value: "Hello There" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(agentSendTurn).toHaveBeenCalledWith(W, "Hello There", expect.any(String));
    vi.setSystemTime(NOW + 5000);
    hear([says(65, "A", "The Answer.")], false);
    expect(turns()).toMatchObject([{ asked: "Hello There" }]);
    expect(screen.getByText("The Answer.")).toBeVisible();
    expect(screen.getByRole("article").querySelector("time")).toHaveAttribute(
      "datetime",
      new Date(NOW + 5000).toISOString(),
    );
    expect(screen.getByRole("alert")).toHaveTextContent("The Log Could Not Be Read. disk");
    // An end that says what was changed would speak for a turn nobody read whole.
    hear([settles(66, "A", { status: "error", error: "x" })], false);
    expect(screen.queryByText(/Nothing Was Changed/)).toBeNull();
    feed.state = { ...(feed.state as FeedState), status: "loading", error: null };
    rerender(<Thread />);
    expect(screen.getByText("Reading The Log")).toBeVisible();
    expect(screen.getByText("The Answer.")).toBeVisible();
  });

  it("does not say that a command runs which waits for an answer, while the log cannot be read", () => {
    hear([spawned]);
    feed.state = { ...(feed.state as FeedState), status: "failed", error: "disk", recording: null };
    render(<Thread />);
    hear([says(8, "A", "Now."), calls(9, "A", "Bash", COMMAND), asks(10, "A")], false);
    expect(turns()[0]?.steps).toEqual([]);
    act(() => void chat().setPermissionState(W, "q10", "allow"));
    expect(turns()[0]?.steps).toEqual(["Running rm -r build"]);
  });
});
