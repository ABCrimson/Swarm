// What the thread's tile says while things happen: the turn that runs and the
// message behind it, a question and its answer, a turn that broke off, a log
// that cannot be read. Over the real stores; only the feed is a stand-in.

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { getDefaultStore } from "jotai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ThreadTile } from "#components/thread/ThreadTile";
import { useThreads } from "#hooks/useThreads";
import type {
  AgentModelChangedPayload,
  AgentSessionSnapshot,
  AgentSessionStartedPayload,
} from "#lib/agent-events";
import type { DomainEvent } from "#lib/event-bus";
import type { FeedState } from "#lib/recorder/feed";
import { foldLog, LogFold } from "#lib/recorder/recording";
import { agentPermissionRespond, agentSendTurn } from "#lib/tauri";
import { RpcTimeoutError } from "#lib/transport";
import { type AgentTranscriptEvent, useAgentSessionStore } from "#store/agent-sessions";
import { useAnswers } from "#store/answers";
import { useCompose } from "#store/compose";
import { selectedEventAtom } from "#store/selection";
import { useWorkerStore } from "#store/workers";
import { DENIED_PATH, MOVED_AWAY, SHELL_LOST } from "#test/claude-refusals";
import { DECLINED, PATCH, retryOf } from "#test/codex-retry";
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
      if (one.type === "agent_model_changed") {
        chat().changeModel(one.payload as unknown as AgentModelChangedPayload, one.seq);
      } else if (one.type === "agent_session_started") {
        chat().setSession(W, one.payload as unknown as AgentSessionStartedPayload, one.seq);
      } else if (one.type.startsWith("agent_")) {
        chat().applyEvent(one as unknown as AgentTranscriptEvent);
      }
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
      <ThreadTile
        panel={{ open: false, tab: "why" }}
        onPanel={() => {}}
        onGo={() => {}}
        thread={row}
        rows={new Map()}
        onBack={() => {}}
        onAct={() => {}}
        onGoOn={() => {}}
        onWorkers={() => {}}
      />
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
    useAnswers.setState({ answers: new Map(), reasons: new Map() });
    localStorage.clear();
    // One for the window, and the turns of these cases share their ids.
    getDefaultStore().set(selectedEventAtom, null);
    useCompose.setState({ drafts: new Map(), refusals: new Map(), queues: new Map() });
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
      "Swarm Does Not Know Whether The Agent Received This Message.",
    );
  });

  it("shows a message of which nobody knows once: in the queue while that is drawn, else in the transcript", async () => {
    hear([spawned]);
    const { rerender } = render(<Thread />);
    vi.mocked(agentSendTurn).mockRejectedValue(new RpcTimeoutError("agent_send_turn", 1));
    const box = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(box, { target: { value: "Deploy It" } });
    fireEvent.keyDown(box, { key: "Enter" });
    // Its reply has not come.
    expect(screen.getAllByText("Deploy It")).toHaveLength(1);
    await act(async () => {});
    const queue = () => screen.queryByRole("region", { name: "Queued Messages" });
    expect(queue()).toHaveTextContent(/^Sent\?Deploy It/);
    expect(turns()).toEqual([]);
    hear([asks(2, "A")]);
    rerender(<Thread />);
    expect(queue()).toBeNull();
    expect(turns().map(({ asked }) => asked)).toContain("Deploy It");
    act(() => chat().removeSession(W, 50));
    hear([event(51, "worker_killed")]);
    rerender(<Thread />);
    expect(queue()).toBeNull();
    expect(screen.getAllByText("Deploy It")).toHaveLength(1);
    expect(document.body).toHaveTextContent(
      "Swarm Does Not Know Whether The Agent Received This Message.",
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

  it("asks one question at a time, and names each other one in its turn", async () => {
    const second = { command: "cat b" };
    const other = event(5, "agent_permission_request", {
      turnId: "A",
      requestId: "q5",
      tool: "Bash",
      input: second,
    });
    hear([spawned, calls(2, "A", "Bash", COMMAND), asks(3, "A"), calls(4, "A", "Bash", second)]);
    hear([other, ...[6, 7, 8, 9, 10, 11].map((seq) => says(seq, "A", `Then ${seq}.`))]);
    render(<Thread />);
    expect(screen.getAllByRole("region", { name: "Waiting For Your Answer" })).toHaveLength(1);
    expect(card()).toHaveTextContent("rm -r build");
    // It is not folded away either.
    expect(turns()[0]?.steps).toEqual(["Asks cat b"]);
    expect(screen.getByText("Answer The Question Below First")).toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(1100));
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(card()).toHaveTextContent("cat b");
    expect(screen.queryByText("Asks")).toBeNull();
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

  const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  const why = () => screen.queryByRole<HTMLTextAreaElement>("textbox", { name: "Why Not" });
  const message = () => screen.getByRole("textbox", { name: "Message" });
  /** Opens the box of the reason, and types `text` there. */
  const say = (text: string): void => {
    press("Say Why");
    const box = why();
    if (box === null) throw new Error("No box");
    fireEvent.change(box, { target: { value: text } });
  };
  /** Denies, and hears that it did not go out once `meanwhile` is done. */
  const failToDeny = async (meanwhile = () => {}): Promise<void> => {
    const { promise, reject } = Promise.withResolvers<never>();
    vi.mocked(agentPermissionRespond).mockReturnValueOnce(promise);
    await act(() => vi.advanceTimersByTimeAsync(1100));
    screen.getByRole("button", { name: "Deny" }).focus();
    press("Deny");
    expect(card()).toBeNull();
    expect(message()).toHaveFocus();
    meanwhile();
    reject(new Error("Gone"));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(card()).toHaveTextContent("Your Answer Was Not Sent. Gone");
  };

  it("has the reason of a denial that was not sent again, and the focus in it", async () => {
    hear([spawned, calls(2, "A", "Bash", COMMAND), asks(3, "A")]);
    render(<Thread />);
    say("Not Today");
    await failToDeny();
    expect(why()).toHaveValue("Not Today");
    // The next letters are meant for it, and Enter in the message box would send them.
    expect(why()).toHaveFocus();
  });

  it("raises no keyboard over a denial that was not sent, where a finger presses", async () => {
    hear([spawned, calls(2, "A", "Bash", COMMAND), asks(3, "A")]);
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(pointer: coarse)" }));
    render(<Thread />);
    say("Not Today");
    const { promise, reject } = Promise.withResolvers<never>();
    vi.mocked(agentPermissionRespond).mockReturnValueOnce(promise);
    await act(() => vi.advanceTimersByTimeAsync(1100));
    press("Deny");
    expect(card()).toBeNull();
    reject(new Error("Gone"));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(card()).toHaveTextContent("Your Answer Was Not Sent. Gone");
    expect(why()).toHaveValue("Not Today");
    expect(document.activeElement).not.toBeInstanceOf(HTMLTextAreaElement);
  });

  it.each([
    ["wrote no reason", "", () => {}],
    [
      "types a message by then",
      "Not Today",
      () => fireEvent.change(message(), { target: { value: "Then" } }),
    ],
  ])("leaves the focus in the message box to whoever %s", async (_, reason, meanwhile) => {
    hear([spawned, calls(2, "A", "Bash", COMMAND), asks(3, "A")]);
    render(<Thread />);
    if (reason !== "") say(reason);
    await failToDeny(meanwhile);
    expect(message()).toHaveFocus();
  });

  it("keeps a typed reason as it keeps a typed message, to another thread and back", () => {
    hear([spawned, calls(2, "A", "Bash", COMMAND), asks(3, "A")]);
    const view = render(<Thread />);
    fireEvent.change(message(), { target: { value: "Later" } });
    say("Not Today");
    view.unmount();
    render(<Thread />);
    expect(message()).toHaveValue("Later");
    expect(why()).toHaveValue("Not Today");
    // As with any question: what is asked has it first.
    expect(screen.getByRole("region", { name: /^The Exact Command/ })).toHaveFocus();
  });

  it("goes on with a reason in the middle of its sentence when the log takes the question over", () => {
    hear([spawned, calls(2, "A", "Bash", COMMAND)]);
    const turn = { turnId: "A", startedAtMs: NOW - MIN, cancelling: false };
    const asked = { requestId: "q3", turnId: "A", tool: "Bash", input: COMMAND };
    const open = { ...asked, inputTruncated: false, askedAtMs: NOW - 1000, seq: null };
    act(() =>
      chat().hydrate({
        asOfSeq: 2,
        turns: { limit: 3, running: 1, queued: 0 },
        sessions: [
          { ...session, trustTier: "standard", startedAtMs: 0, turn, openPermissions: [open] },
        ],
      }),
    );
    const { rerender } = render(<Thread />);
    say("Not Today");
    why()?.setSelectionRange(3, 3);
    hear([asks(3, "A")]);
    rerender(<Thread />);
    expect(why()).toHaveValue("Not Today");
    expect(why()).toHaveFocus();
    expect(why()?.selectionStart).toBe(3);
  });

  it("does not bring back or send a reason that was thrown away after it failed", async () => {
    hear([spawned, calls(2, "A", "Bash", COMMAND), asks(3, "A")]);
    const view = render(<Thread />);
    say("Use The Production Table");
    await failToDeny();
    press("Say Why");
    expect(why()).toBeNull();
    view.unmount();
    render(<Thread />);
    expect(why()).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(1100));
    press("Deny");
    expect(vi.mocked(agentPermissionRespond).mock.lastCall).toEqual([W, "q3", "deny"]);
  });

  it("does not make a message of a reason that is typed when its question ends", () => {
    hear([spawned, calls(2, "A", "Bash", COMMAND), asks(3, "A")]);
    render(<Thread />);
    fireEvent.click(screen.getByRole("button", { name: "Say Why" }));
    expect(screen.getByRole("textbox", { name: "Why Not" })).toHaveFocus();
    hear([settles(4, "A", { status: "error", error: "Cancelled" })]);
    expect(card()).toBeNull();
    expect(screen.getByRole("log")).toHaveFocus();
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
          name: allowed ? /^Began 1 Command/ : /^1 Step/,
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
    expect(turns()[0]?.steps).toEqual(["Requested git push origin main"]);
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
      "Swarm Does Not Know Whether The Agent Received This Message. What It Changed Is Not Wholly Known.",
    );
    expect(screen.getByText(error)).toBeInTheDocument();
  });

  it("says that a message was not sent whose server died and came back without its worker", () => {
    const list = (asOfSeq: number, sessions: AgentSessionSnapshot[]) =>
      act(() => chat().hydrate({ asOfSeq, turns: { limit: 3, running: 0, queued: 0 }, sessions }));
    list(1, [session]);
    // It waited behind a turn that ran, so nobody was given it.
    hear([spawned, says(2, "A", "Now.")]);
    const { rerender } = render(<Thread />);
    type("two", "And Then This");
    expect(turns()).toMatchObject([{}, { asked: "And Then This", now: "Queued" }]);
    list(50, []);
    act(() => useWorkerStore.setState({ workers: new Map() }));
    rerender(<Thread />);
    expect(turns()).toHaveLength(1);
    expect(state()).not.toBe("queued");
    expect(screen.getByRole("textbox", { name: "Not Sent" })).toHaveValue("And Then This");
  });

  it.each(["dies", "loses its worker"])(
    "does not know what became of a message to a thread at rest whose server %s",
    (how) => {
      const list = (asOfSeq: number, sessions: AgentSessionSnapshot[]) =>
        act(() =>
          chat().hydrate({ asOfSeq, turns: { limit: 3, running: 0, queued: 0 }, sessions }),
        );
      list(1, [session]);
      hear([spawned, says(2, "A", "Done."), settles(3, "A")]);
      const { rerender } = render(<Thread />);
      type("two", "Delete The Old Branch");
      if (how === "dies") list(50, []);
      else {
        act(() => chat().removeSession(W, 50));
        hear([event(50, "worker_killed")]);
      }
      act(() => useWorkerStore.setState({ workers: new Map() }));
      rerender(<Thread />);
      expect(turns()).toMatchObject([{}, { asked: "Delete The Old Branch", now: null }]);
      expect(document.querySelector(".ending")).toHaveTextContent(
        "Swarm Does Not Know Whether The Agent Received This Message.",
      );
      expect(screen.queryByText(/Not Sent/)).toBeNull();
      expect(screen.queryByRole("textbox", { name: "Not Sent" })).toBeNull();
    },
  );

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
    fireEvent.click(screen.getByRole("button", { name: /^Began 1 Command/, expanded: false }));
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

  it("keeps what was read when the log is lost, and claims nothing of what it only heard since", () => {
    const answered = event(3, "agent_turn_settled", {
      turnId: "A",
      status: "ok",
      durationMs: 1000,
      costUsd: 0.1,
    });
    hear([spawned, says(2, "A", "One."), answered]);
    const { rerender } = render(<Thread />);
    expect(screen.getByText("$0.10 So Far")).toBeVisible();
    feed.state = { ...(feed.state as FeedState), status: "failed", error: "disk", recording: null };
    rerender(<Thread />);
    expect(screen.getByText("One.")).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent("The Log Could Not Be Read. disk");
    hear([says(65, "B", "Two."), settles(66, "B", { status: "error", error: "x" })], false);
    expect(turns()).toHaveLength(2);
    expect(screen.getByText("What It Changed Is Not Wholly Known.")).toBeVisible();
    expect(screen.queryByText(/So Far|No Price Reported|In What Is Loaded/)).toBeNull();
    // The record says it too, though nobody knows when it was.
    const ending = document.querySelector(".ending");
    expect(ending).toHaveAttribute("data-mark", "failure");
    expect(screen.getByRole("slider").getAttribute("aria-valuetext")).toMatch(
      /The Turn Ended With An Error$/,
    );
  });

  it.each([
    [{ status: "error", error: "Turn Cancelled", cancelled: true }, "Stopped By You."],
    [{ status: "error", error: "Boom" }, "The Turn Ended With An Error."],
    [{ status: "ok" }, null],
  ])("says how a turn ended that it heard end, while the log cannot be read: %j", (end, words) => {
    hear([spawned]);
    feed.state = { ...(feed.state as FeedState), status: "failed", error: "disk", recording: null };
    render(<Thread />);
    const write = { file_path: "/w/b.txt", content: "x" };
    hear([says(8, "A", "Now."), calls(9, "A", "Write", write)], false);
    expect(turns()[0]).toMatchObject({ steps: ["Writing /w/b.txt"] });
    hear([settles(10, "A", end)], false);
    expect(turns()[0]).toMatchObject({ now: null, steps: [] });
    fireEvent.click(screen.getByRole("button", { name: /^1 Step/ }));
    expect(turns()[0]?.steps).toEqual(["Began /w/b.txt No Result Recorded"]);
    const ending = document.querySelector(".ending");
    if (words === null) expect(ending).toBeNull();
    else {
      expect(ending?.querySelector("strong")).toHaveTextContent(words);
      expect(ending).toHaveTextContent("What It Changed Is Not Wholly Known.");
    }
  });

  it("says how a turn ended whose beginning alone was read before the log failed", () => {
    hear([spawned, calls(2, "A", "Bash", COMMAND)]);
    const { rerender } = render(<Thread />);
    hear([settles(3, "A", { status: "error", error: "Turn Cancelled", cancelled: true })], false);
    // While the log is read, it says when a turn is over.
    expect(turns()[0]).toMatchObject({ now: "Working" });
    feed.state = { ...(feed.state as FeedState), status: "failed", error: "disk" };
    rerender(<Thread />);
    expect(turns()[0]).toMatchObject({ now: null });
    expect(document.querySelector(".ending strong")).toHaveTextContent("Stopped By You.");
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

  describe("a turn that was stopped", () => {
    const REJECTED =
      "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file).";
    const NOTE = { file_path: "/w/n.txt", content: "x" };
    const RM = { command: "rm -rf old" };
    const UNKNOWN = "What It Changed Is Not Wholly Known.";
    const NOTHING = "Nothing Was Changed.";
    const inA = (seq: number, type: string, more: object) =>
      event(seq, type, { turnId: "A", ...more });
    const codex = event(2, "agent_session_started", {
      provider: "codex",
      sessionKey: "own",
      cwd: "/w",
      capabilities: { nativeCost: false },
    });
    const block = (seq: number, kind: string, content: object) =>
      inA(seq, "agent_block", { blockIndex: seq, kind, content });
    const back = (seq: number, toolUseId: string, content: unknown) =>
      inA(seq, "agent_tool_result", { toolUseId, isError: true, content });
    const asksOf = (seq: number, tool: string, input: object, more: object = {}) =>
      inA(seq, "agent_permission_request", { requestId: "q", tool, input, ...more });
    const allowed = (seq: number, turnId = "A") =>
      inA(seq, "agent_permission_resolved", {
        turnId,
        requestId: "q",
        by: "user",
        decision: "allow",
      });
    /** The line over the steps, the steps, and what is said of the files. */
    const told = (...events: readonly DomainEvent[]) => {
      hear([spawned, ...events, settles(20, "A", { status: "error", error: "Turn Cancelled" })]);
      render(<Thread />);
      const line = document.querySelector(".fold .did")?.textContent;
      const fold = screen.queryAllByRole("button", { expanded: false });
      for (const one of fold) if (one.matches(".fold")) fireEvent.click(one);
      const rows = [...document.querySelectorAll(".step-line .what")].map((row) =>
        [...row.children].map((part) => part.textContent).join(" · "),
      );
      const files = document.querySelector(".ending p")?.textContent?.replace(/^.*?\d\. /, "");
      return { line, steps: turns()[0]?.steps, rows, files };
    };

    const COLLAB = {
      type: "collabAgentToolCall",
      id: "x1",
      tool: "spawnAgent",
      prompt: "Delete The Old Folder",
    };
    const PICTURE = { type: "imageGeneration", id: "g", savedPath: "/w/a.png" };
    const SEARCH = { type: "webSearch", id: "s", query: "tide tables" };
    it.each<[string, readonly DomainEvent[], string, string]>([
      [
        "a Codex sub-agent was allowed something",
        [
          inA(4, "agent_permission_request", {
            turnId: "SUB",
            requestId: "q",
            tool: "commandExecution",
            input: { threadId: "sub", turnId: "SUB", itemId: "i1", ...RM },
          }),
          allowed(5, "SUB"),
        ],
        "1 Step",
        "Allowed rm -rf old",
      ],
      [
        "it was allowed more than it had",
        [asksOf(4, "permissions", { itemId: "i9", permissions: { network: true } }), allowed(5)],
        "1 Step",
        "Allowed permissions",
      ],
      [
        "it gave a sub-agent work",
        [block(4, "collabAgentToolCall", COLLAB)],
        "1 Step",
        "Recorded Collab Agent Tool Call",
      ],
      [
        "it drew a picture",
        [block(4, "webSearch", SEARCH), block(5, "imageGeneration", PICTURE)],
        "2 Steps",
        "Recorded Image Generation",
      ],
    ])("does not say that nothing was changed where %s", (_, events, line, step) => {
      const seen = told(codex, inA(3, "agent_turn_dispatched", {}), ...events);
      expect(seen).toMatchObject({ line, files: "No File Edits Were Recorded." });
      expect(seen.steps?.at(-1)).toBe(step);
    });

    it("knows that nothing was changed where all that a sub-agent asked for was denied", () => {
      const input = { threadId: "sub", turnId: "SUB", itemId: "i1", ...RM };
      const asked = { turnId: "SUB", requestId: "q", tool: "commandExecution", input };
      const denied = { turnId: "SUB", requestId: "q", by: "user", decision: "deny" };
      expect(
        told(
          codex,
          inA(3, "agent_turn_dispatched", {}),
          inA(4, "agent_permission_request", asked),
          inA(5, "agent_permission_resolved", denied),
        ),
      ).toMatchObject({ steps: ["Denied rm -rf old"], files: NOTHING });
    });

    it("says what a provider did itself, and that a search changed nothing", () => {
      const tool = { type: "server_tool_use", name: "web_search", input: { query: "moon phases" } };
      expect(
        told(
          block(3, "webSearch", SEARCH),
          block(4, "server_tool_use", tool),
          block(5, "redacted_thinking", { type: "redacted_thinking", data: "x" }),
        ),
      ).toMatchObject({
        line: "3 Steps",
        rows: ["Web Search · tide tables", "Web Search · moon phases", "Redacted Thinking"],
        files: NOTHING,
      });
      fireEvent.click(screen.getByRole("button", { name: /tide tables/ }));
      expect(screen.getByRole("region", { name: "What Was Recorded" })).toHaveTextContent(
        '"id": "s"',
      );
    });

    it("says of what a provider did itself the same before the log has it", () => {
      hear([spawned, says(2, "A", "Now.")]);
      hear([block(3, "collabAgentToolCall", COLLAB)], false);
      render(<Thread />);
      expect(turns()[0]?.steps).toEqual(["Recorded Collab Agent Tool Call"]);
    });

    it.each([
      ["Write", NOTE, UNKNOWN],
      ["Bash", RM, "No File Edits Were Recorded."],
    ] as const)(
      "does not know of a call that was allowed and then rejected whether it ran: %s",
      (tool, input, files) => {
        const seen = told(
          calls(3, "A", tool, input),
          asksOf(4, tool, input, { toolUseId: "c3" }),
          allowed(5),
          back(6, "c3", REJECTED),
        );
        expect(seen).toMatchObject({ line: "1 Step", files });
        expect(seen.steps?.[0]).toMatch(/^Requested /);
        expect(screen.queryByText("Failed")).toBeNull();
      },
    );

    it.each([
      "<tool_use_error>InputValidationError: Bash failed due to the following issue:</tool_use_error>",
      "<tool_use_error>Error: No such tool available: Bash</tool_use_error>",
    ])("does not say that a call ran which was refused before it began: %s", (words) => {
      const seen = told(calls(3, "A", "Bash", RM), back(4, "c3", words));
      expect(seen).toMatchObject({ line: "1 Step", steps: ["Not Run rm -rf old"], files: NOTHING });
      fireEvent.click(screen.getByRole("button", { name: /Not Run/ }));
      expect(screen.getByRole("region", { name: "What Came Back" })).toHaveTextContent(words);
    });

    describe("where Claude Code refused a call by itself", () => {
      const ENV = { file_path: "/w/.env" };
      const reads = [calls(3, "A", "Read", ENV), back(4, "c3", DENIED_PATH)];
      const writes = [calls(5, "A", "Write", NOTE), back(6, "c5", DENIED_PATH)];
      const NOT_RUN = ["Not Run /w/.env", "Not Run /w/n.txt"];
      /** The same steps from the log with the chat, from the chat alone, and after a reload. */
      const everywhere = (events: readonly DomainEvent[]) => {
        hear([spawned, ...events]);
        const seen = () => {
          const { unmount } = render(<Thread />);
          const fold = screen.queryAllByRole("button", { expanded: false });
          for (const one of fold) if (one.matches(".fold")) fireEvent.click(one);
          const steps = turns().flatMap((turn) => turn.steps);
          expect(screen.queryByText("Failed")).toBeNull();
          unmount();
          return steps;
        };
        const logged = feed.state;
        const both = seen();
        feed.state = { ...(logged as FeedState), recording: foldLog([spawned], NOW) };
        const alone = seen();
        feed.state = logged;
        act(() => {
          useAgentSessionStore.setState(useAgentSessionStore.getInitialState(), true);
          chat().setSession(W, session, 99);
        });
        return { both, alone, reloaded: seen() };
      };

      it("does not say that it ran while the turn runs", () => {
        const { both, alone, reloaded } = everywhere([...reads, ...writes]);
        expect([both, alone, reloaded]).toEqual([NOT_RUN, NOT_RUN, NOT_RUN]);
      });

      it("does not say so after a kill, and nothing was changed", () => {
        hear([spawned, ...reads, ...writes, settles(7, "A", CUT), event(8, "worker_killed")]);
        render(<Thread />);
        const fold = screen.getByRole("button", { name: /^2 Steps/, expanded: false });
        fireEvent.click(fold);
        expect(turns()[0]?.steps).toEqual(NOT_RUN);
        expect(document.querySelector(".ending p")).toHaveTextContent(NOTHING);
      });

      it("says it once more where the end of the turn names the call", () => {
        const names = (seq: number, id: string, tool: string, input: object) =>
          asksOf(seq, tool, input, {
            requestId: id,
            suggestedDecision: "deny",
            message: "Denied By A Rule",
          });
        const rows = [names(7, "c3", "Read", ENV), names(8, "c5", "Write", NOTE)];
        const { both, reloaded } = everywhere([...reads, ...writes, ...rows]);
        const all = [...NOT_RUN, "Refused Read", "Refused Write"];
        expect([both, reloaded]).toEqual([all, all]);
      });

      it.each([
        ["allowed", MOVED_AWAY, [asksOf(4, "Bash", RM, { toolUseId: "c3" }), allowed(5)]],
        ["never asked about", MOVED_AWAY, []],
        ["allowed", SHELL_LOST, [asksOf(4, "Bash", RM, { toolUseId: "c3" }), allowed(5)]],
        ["never asked about", SHELL_LOST, []],
      ] as const)("does not count a command as run that was %s: %s", (_, words, question) => {
        const command = [calls(3, "A", "Bash", RM), ...question, back(6, "c3", words)];
        const asked = question.length > 0 ? ["Allowed rm -rf old"] : [];
        const { both, alone, reloaded } = everywhere(command);
        expect([both, reloaded]).toEqual(Array(2).fill(["Not Run rm -rf old", ...asked]));
        expect(alone).toEqual(["Not Run rm -rf old"]);
        hear([settles(20, "A")]);
        render(<Thread />);
        expect(document.querySelector(".fold .did")).toHaveTextContent(/^[12] Steps?$/);
      });
    });

    it.each([
      [
        "A safety monitor blocked this turn, so this tool call was cancelled. If it had already started, some of its effects may have happened.",
        UNKNOWN,
      ],
      ["ENOSPC: no space left on device, write", UNKNOWN],
      // It was begun, and called off.
      [
        "<tool_use_error>Error: Streaming fallback - tool execution discarded</tool_use_error>",
        UNKNOWN,
      ],
      ["<tool_use_error>Cancelled: parallel tool call Bash errored</tool_use_error>", UNKNOWN],
      ["<tool_use_error>File has not been read yet.</tool_use_error>", NOTHING],
    ])("says of an edit that failed only what is known: %s", (words, files) => {
      expect(told(calls(3, "A", "Write", NOTE), back(4, "c3", words)).files).toBe(files);
    });

    it.each([
      "A safety monitor blocked this turn, so this tool call was cancelled. If it had already started, some of its effects may have happened.",
      "[Tool call not completed: your task was stopped. The call may have run in part or in full. Run it again only if a later message tells you to continue.]",
    ])("does not know whether a call ran whose result leaves that open: %s", (words) => {
      const seen = told(calls(3, "A", "Bash", RM), back(4, "c3", words));
      expect(seen).toMatchObject({
        line: "1 Step",
        steps: ["Requested rm -rf old"],
        files: "No File Edits Were Recorded.",
      });
      expect(screen.queryByText(/^(?:Stopped|Failed)$/)).toBeNull();
    });

    it("does not count the changed files as all where another edit may have written", () => {
      const other = { file_path: "/w/b.txt", content: "x" };
      const wrote = [
        calls(3, "A", "Write", NOTE),
        inA(4, "agent_tool_result", { toolUseId: "c3", isError: false, content: "Written" }),
      ];
      const ONE = "1 Changed File Kept In The Worktree.";
      const seen = (...more: readonly DomainEvent[]) => {
        log = [];
        const { files } = told(...wrote, ...more);
        cleanup();
        return files;
      };
      expect(seen()).toBe(ONE);
      expect(seen(calls(5, "A", "Write", other))).toBe(`At Least ${ONE}`);
      expect(seen(calls(5, "A", "Write", other), back(6, "c5", STOPPED_RUNNING))).toBe(
        `At Least ${ONE}`,
      );
      // It looked at its input and wrote nothing.
      const looked = "<tool_use_error>File has not been read yet.</tool_use_error>";
      expect(seen(calls(5, "A", "Write", other), back(6, "c5", looked))).toBe(ONE);
      // A sub-agent of Codex was allowed one, and its call is not in the log.
      const theirs = {
        requestId: "q",
        tool: "fileChange",
        input: { threadId: "sub", itemId: "i" },
      };
      const asked = inA(5, "agent_permission_request", { ...theirs, turnId: "SUB" });
      expect(seen(asked, allowed(6, "SUB"))).toBe(`At Least ${ONE}`);
    });

    describe("a command that Codex asks about again, outside its sandbox", () => {
      const TOUCH = { command: "touch a", itemId: "c3", threadId: "own", turnId: "A" };
      const asksFor = (seq: number, requestId: string) =>
        inA(seq, "agent_permission_request", { requestId, tool: "commandExecution", input: TOUCH });
      const ends = (seq: number, requestId: string, how: object) =>
        inA(seq, "agent_permission_resolved", { requestId, ...how });
      const twice = [
        codex,
        calls(3, "A", "commandExecution", { command: "touch a" }),
        asksFor(4, "q"),
        ends(5, "q", { by: "user", decision: "allow" }),
        asksFor(6, "r"),
      ];
      const NO_EDITS = "No File Edits Were Recorded.";

      it("had run in it when that was denied, before its result as after", () => {
        const denied = ends(7, "r", { by: "user", decision: "deny" });
        hear([spawned, ...twice, denied]);
        const { rerender } = render(<Thread />);
        expect(turns()[0]?.steps).toEqual(["Running touch a", "Allowed touch a", "Denied touch a"]);
        // As Codex 0.181 sends it: the result is that of the run in the sandbox.
        const output = "Command denied by sandbox";
        const failed = { status: "failed", exitCode: 1, aggregatedOutput: output };
        hear([back(8, "c3", failed), settles(9, "A", { status: "error", error: "No" })]);
        rerender(<Thread />);
        fireEvent.click(screen.getByRole("button", { name: /^Ran 1 Command/ }));
        expect(turns()[0]?.steps?.[0]).toBe("Ran touch a");
        expect(document.querySelector(".ending p")).toHaveTextContent(NO_EDITS);
      });

      it("did not run where its result says that it was declined", () => {
        const denied = ends(7, "r", { by: "user", decision: "deny" });
        const declined = { status: "declined", exitCode: null, aggregatedOutput: null };
        hear([spawned, ...twice, denied, back(8, "c3", declined), settles(9, "A", {})]);
        render(<Thread />);
        fireEvent.click(screen.getByRole("button", { name: /^1 Step/ }));
        expect(turns()[0]?.steps?.[0]).toBe("Not Run touch a");
      });

      it("says that Swarm declined it by itself, and why", () => {
        const why = "Two Calls Share One Id, So An Answer Could Reach The Wrong One";
        const alone = twice.slice(0, 3);
        hear([spawned, ...alone, ends(5, "q", { by: "provider", note: why }), settles(6, "A", {})]);
        render(<Thread />);
        fireEvent.click(screen.getByRole("button", { name: /^1 Step/ }));
        expect(turns()[0]?.steps).toEqual(["Not Run touch a", "Declined touch a"]);
        expect(screen.getByText(why)).toBeVisible();
        const row = screen.getByText("Declined").closest("button");
        if (row === null) throw new Error("No row");
        fireEvent.click(row);
        expect(screen.getByText(new RegExp(`^Declined By Swarm At .*: ${why}$`))).toBeVisible();
      });

      it.each([
        ["was killed", { cancelled: true }, [event(9, "worker_killed")]],
        ["died", {}, []],
      ] as const)("had run in it when its process %s at the question", (_, more, after) => {
        const over = ends(7, "r", { by: "session_closed" });
        hear([spawned, ...twice, over, settles(8, "A", { ...CUT, ...more }), ...after]);
        render(<Thread />);
        fireEvent.click(screen.getByRole("button", { name: /^Began 1 Command/ }));
        expect(turns()[0]?.steps).toEqual([
          "Began touch a No Result Recorded",
          "Allowed touch a",
          "Not Answered touch a",
        ]);
        expect(document.querySelector(".ending p")).toHaveTextContent(NO_EDITS);
      });

      it("had run in it where nothing says how the question ended", () => {
        hear([spawned, ...twice, settles(7, "A", CUT)]);
        render(<Thread />);
        fireEvent.click(screen.getByRole("button", { name: /^Began 1 Command/ }));
        expect(turns()[0]?.steps).toEqual([
          "Began touch a No Result Recorded",
          "Allowed touch a",
          "No Answer Recorded touch a",
        ]);
      });

      it("waits for the answer, which stands for it", () => {
        hear([spawned, ...twice]);
        render(<Thread />);
        expect(turns()[0]?.steps).toEqual(["Allowed touch a"]);
        expect(card()).toBeVisible();
      });
    });

    describe("a patch that Codex asks to apply again, outside its sandbox", () => {
      const row = (seq: number, type: string, payload: object) =>
        inA(seq, type, { requestId: "0", toolUseId: "call_0", ...payload });
      const begun = [codex, inA(3, "agent_turn_dispatched", { requestId: "m" })];
      const called = row(4, "agent_tool_call", { name: "fileChange", input: PATCH });
      const asked = row(5, "agent_permission_request", {
        tool: "fileChange",
        input: retryOf("own", "A"),
      });
      const ends = (by: string, more: object = {}) =>
        row(6, "agent_permission_resolved", { by, ...more });
      const denied = ends("user", { decision: "deny" });
      const declined = row(7, "agent_tool_result", { isError: true, content: DECLINED });
      const FAILED = "Edited a.txt, d/old.txt";
      const BEGAN = "Began a.txt, d/old.txt No Result Recorded";
      type Way = "live" | "in a log that cannot be read on" | "after a reload";
      const WAYS: readonly Way[] = ["live", "in a log that cannot be read on", "after a reload"];
      const CANCELLED = { status: "error", error: "Turn Interrupted", cancelled: true };
      /** Of a turn that finished nothing is said of its files. */
      const BROKEN = { status: "error", error: "Boom" };

      /** What stands there of `events` and of the end of their turn: from both, from the chat alone, or from the log alone. */
      const seen = (way: Way, events: readonly DomainEvent[], end: object = BROKEN) => {
        hear([spawned, ...begun]);
        const alone = way === "in a log that cannot be read on";
        hear([...events, settles(10, "A", end)], !alone);
        if (alone) feed.state = { ...(feed.state as FeedState), status: "failed", error: "No" };
        if (way === "after a reload") {
          act(() => useAgentSessionStore.setState(useAgentSessionStore.getInitialState(), true));
        }
        render(<Thread />);
        for (const fold of screen.queryAllByRole("button", { expanded: false })) {
          if (fold.matches(".fold")) fireEvent.click(fold);
        }
        return {
          step: turns()[0]?.steps[0],
          failed: screen.queryAllByText("Failed").length,
          files: document
            .querySelector(".ending p")
            ?.textContent?.replace(
              /^(?:Stopped By You|The Turn Ended|The Agent)[^.]*\. (?:The Agent.s Process Was Ended\. )?/,
              "",
            ),
        };
      };

      it.each(
        WAYS.flatMap((way) => [
          ["denied", way, [called, asked, denied, declined], BROKEN, FAILED] as const,
          ["denied by the clock", way, [called, asked, ends("timeout"), declined], BROKEN, FAILED],
          ["given up", way, [called, asked, ends("provider"), declined], BROKEN, FAILED],
          // Codex can take the answer to one question for that to another one of its id.
          [
            "allowed, and Codex says that it was not",
            way,
            [called, asked, ends("user", { decision: "allow" }), declined],
            BROKEN,
            FAILED,
          ],
          ["stopped", way, [called, asked, ends("turn_cancelled")], CANCELLED, BEGAN],
          ["withdrawn", way, [called, asked, ends("provider")], CANCELLED, BEGAN],
          [
            "killed",
            way,
            [called, asked, ends("session_closed")],
            { ...CUT, cancelled: true },
            BEGAN,
          ],
        ]),
      )("had begun, whatever became of the question: %s, %s", (_, way, events, end, step) => {
        const failed = step === FAILED ? 1 : 0;
        expect(seen(way, events, end)).toEqual({ step, failed, files: UNKNOWN });
        expect(document.body).not.toHaveTextContent(NOTHING);
        expect(document.body).not.toHaveTextContent("Not Run");
      });

      it("has failed as soon as its result is here, though nothing says how the question ended", () => {
        hear([spawned, ...begun]);
        hear([called, asked], false);
        render(<Thread />);
        expect(turns()[0]?.steps).toEqual([]);
        hear([declined], false);
        expect(turns()[0]?.steps).toEqual([FAILED]);
        expect(screen.getByText("Failed")).toBeVisible();
        hear([ends("turn_cancelled")], false);
        expect(turns()[0]?.steps).toEqual([FAILED]);
        expect(screen.getByText("Failed")).toBeVisible();
      });

      it("never began where the question was the first one, which gives no reason", () => {
        const plain = { ...retryOf("own", "A"), reason: null };
        const first = row(5, "agent_permission_request", { tool: "fileChange", input: plain });
        expect(seen("after a reload", [called, first, denied, declined])).toEqual({
          step: "Not Run a.txt, d/old.txt",
          failed: 0,
          files: NOTHING,
        });
      });

      it.each([
        ["of a sub-agent", "SUB"],
        ["whose call is not loaded", "A"],
      ])("may have written a part where only its question is here: %s", (_, turnId) => {
        const input = retryOf(turnId === "A" ? "own" : "sub", turnId);
        const question = row(5, "agent_permission_request", { turnId, tool: "fileChange", input });
        const no = row(6, "agent_permission_resolved", { turnId, by: "user", decision: "deny" });
        expect(seen("after a reload", [question, no]).files).toBe(UNKNOWN);
      });

      it.each(WAYS)("is one of two under one id, and nobody knows which: %s", (way) => {
        const other = { changes: [{ path: "/w/b.txt", kind: { type: "add" }, diff: "B\n" }] };
        const { changes: _, ...bare } = retryOf("own", "A");
        const { files } = seen(way, [
          called,
          row(5, "agent_tool_call", { name: "fileChange", input: other }),
          // The patches differ, so Swarm declines at once.
          row(6, "agent_permission_request", { tool: "fileChange", input: bare }),
          row(7, "agent_permission_resolved", { by: "provider", note: "Two Patches Differ" }),
          row(8, "agent_tool_result", { isError: true, content: DECLINED }),
          row(9, "agent_tool_result", { isError: true, content: { ...DECLINED, ...other } }),
        ]);
        expect(turns()[0]?.steps.slice(0, 2)).toEqual([
          expect.stringMatching(/^Requested a\.txt, d\/old\.txt/),
          expect.stringMatching(/^Requested b\.txt/),
        ]);
        expect(files).toBe(UNKNOWN);
      });

      // As the real Codex did (0.181.0-alpha.18 on Linux, 2026-12-26): the second one was on the disk.
      it.each(
        WAYS.flatMap((way) => [
          ["stopped", way, CANCELLED] as const,
          ["killed", way, { ...CUT, cancelled: true }] as const,
          ["crashed", way, CUT] as const,
        ]),
      )(
        "was applied unasked while another one under its id was declined: %s, %s",
        (_, way, end) => {
          const other = { changes: [{ path: "/w/b.txt", kind: { type: "add" }, diff: "B\n" }] };
          const { changes: _changes, ...bare } = { ...retryOf("own", "A"), reason: null };
          const { files } = seen(
            way,
            [
              called,
              row(5, "agent_tool_call", { name: "fileChange", input: other }),
              row(6, "agent_permission_request", { tool: "fileChange", input: bare }),
              row(7, "agent_permission_resolved", { by: "provider", note: "Two Patches Differ" }),
              row(8, "agent_tool_result", { isError: true, content: DECLINED }),
            ],
            end,
          );
          expect(turns()[0]?.steps.slice(0, 2)).toEqual([
            "Not Run a.txt, d/old.txt",
            expect.stringMatching(/^Requested b\.txt/),
          ]);
          expect(files).toBe(UNKNOWN);
          expect(document.body).not.toHaveTextContent(NOTHING);
        },
      );
    });

    describe("two calls of a turn that a model service gave one id", () => {
      const RUN = "commandExecution";
      const called = (seq: number, command: string) =>
        inA(seq, "agent_tool_call", { toolUseId: "c", name: RUN, input: { command } });
      const asksFor = (seq: number, command: string) =>
        inA(seq, "agent_permission_request", {
          requestId: "q",
          tool: RUN,
          input: { command, itemId: "c", threadId: "own", turnId: "A" },
        });
      const answers = (seq: number, decision: string) =>
        inA(seq, "agent_permission_resolved", { requestId: "q", by: "user", decision });
      /** Codex names the command in its result. */
      const came = (seq: number, command: string, exitCode: number | null) =>
        inA(seq, "agent_tool_result", {
          toolUseId: "c",
          isError: exitCode !== 0,
          content: {
            command,
            exitCode,
            status: exitCode === null ? "declined" : "completed",
            aggregatedOutput: `Said By ${command}`,
          },
        });
      const begun = [codex, inA(3, "agent_turn_dispatched", {})];
      const orders = [
        ["first", "second"],
        ["second", "first"],
      ] as const;
      type Way = "live" | "after a reload" | "after a kill";
      const WAYS: readonly Way[] = ["live", "after a reload", "after a kill"];

      /** Shows `events` as this window has them on that way: its chat alone, the log alone, or what is left. */
      const showOn = (way: Way, events: readonly DomainEvent[]): void => {
        if (way === "live") {
          hear([spawned, ...begun]);
          hear(events, false);
        } else {
          hear([spawned, ...begun, ...events]);
          if (way === "after a reload") {
            act(() => useAgentSessionStore.setState(useAgentSessionStore.getInitialState(), true));
          } else {
            hear([settles(30, "A", CUT), event(31, "worker_killed")]);
            act(() => chat().removeSession(W));
          }
        }
        render(<Thread />);
        for (const fold of screen.queryAllByRole("button", { expanded: false })) {
          if (fold.matches(".fold")) fireEvent.click(fold);
        }
      };
      /** The rows of the calls, without those of their questions. */
      const steps = () =>
        turns()[0]?.steps.filter((step) => !/^(?:Allowed|Denied|Not Answered) /.test(step));

      it.each(
        WAYS.flatMap((way) =>
          orders.flatMap((order) =>
            (["touch first", "touch second"] as const).map((asked) => [way, order, asked] as const),
          ),
        ),
      )(
        "each keep their own question and result: %s, results of the %j, asked: %s",
        (way, order, asked) => {
          const other = asked === "touch first" ? "touch second" : "touch first";
          const codes = { [asked]: null, [other]: 0 };
          const results = order.map((which, i) =>
            came(8 + i, `touch ${which}`, codes[`touch ${which}`] ?? null),
          );
          const events = [
            called(4, "touch first"),
            called(5, "touch second"),
            asksFor(6, asked),
            answers(7, "deny"),
          ];
          showOn(way, [...events, ...results]);
          const words = ["touch first", "touch second"].map((command) =>
            command === asked ? `Not Run ${command}` : `Ran ${command}`,
          );
          expect(steps()).toEqual(words);
          for (const command of ["touch first", "touch second"]) {
            fireEvent.click(
              screen.getByRole("button", { name: new RegExp(`(?:Ran|Not Run) ?.*${command}`) }),
            );
            const region = screen.getAllByRole("region", { name: "What Came Back" }).at(-1);
            expect(region).toHaveTextContent(`Said By ${command}`);
            fireEvent.click(
              screen.getByRole("button", { name: new RegExp(`(?:Ran|Not Run) ?.*${command}`) }),
            );
          }
        },
      );

      it.each(WAYS)("are told apart while only one has its result: %s", (way) => {
        showOn(way, [
          called(4, "touch first"),
          called(5, "touch second"),
          came(6, "touch first", 0),
        ]);
        expect(steps()).toEqual([
          "Ran touch first",
          way === "after a kill" ? "Began touch second No Result Recorded" : "Running touch second",
        ]);
      });

      it.each([
        ["touch first", "Running touch second"],
        ["touch second", "Running touch first"],
      ])("wait each for their own answer: %s", (asked, runs) => {
        const events = [called(4, "touch first"), called(5, "touch second"), asksFor(6, asked)];
        for (const way of ["live", "after a reload"] as const) {
          log = [];
          act(() => useAgentSessionStore.setState(useAgentSessionStore.getInitialState(), true));
          chat().setSession(W, session, 0);
          showOn(way, events);
          expect(steps()).toEqual([runs]);
          if (way === "after a reload") expect(card()).toHaveTextContent(asked);
          cleanup();
        }
      });

      it("put no later call beside the answer to an earlier one", () => {
        const before = [called(4, "touch first"), asksFor(5, "touch first")];
        hear([spawned, ...begun, ...before]);
        const { rerender } = render(<Thread />);
        expect(card()).toHaveTextContent("touch first");
        hear([called(6, "touch second")], false);
        expect(card()).not.toHaveTextContent("touch second");
        expect(steps()).toEqual(["Running touch second"]);
        log.push(called(6, "touch second"));
        hear([]);
        rerender(<Thread />);
        expect(card()).not.toHaveTextContent("touch second");
        expect(steps()).toEqual(["Running touch second"]);
        // Nor is a denial of the first told of the second.
        hear([answers(7, "deny"), came(8, "touch first", null)]);
        rerender(<Thread />);
        expect(steps()).toEqual(["Not Run touch first", "Running touch second"]);
      });

      it("are two things in the line of a turn, where nobody knows of one and the other never ran", () => {
        hear([
          spawned,
          ...begun,
          called(4, "touch first"),
          called(5, "touch second"),
          asksFor(6, "touch first"),
          inA(7, "agent_permission_resolved", { requestId: "q", by: "provider" }),
          came(8, "touch second", null),
          settles(9, "A", { status: "error", error: "No" }),
        ]);
        render(<Thread />);
        const fold = screen.getByRole("button", { name: /^2 Steps/ });
        fireEvent.click(fold);
        expect(turns()[0]?.steps).toEqual([
          "Not Run touch second",
          expect.stringMatching(/touch first$/),
        ]);
      });

      it("are both there where the chat came between them", () => {
        hear([spawned, ...begun, called(4, "touch first")]);
        act(() => useAgentSessionStore.setState(useAgentSessionStore.getInitialState(), true));
        hear([called(5, "touch second")], false);
        render(<Thread />);
        expect(steps()).toEqual(["Running touch first", "Running touch second"]);
      });

      it("give a result that names neither to no one", () => {
        const events = [called(4, "touch first"), came(5, "touch third", 0)];
        for (const way of ["live", "after a reload"] as const) {
          log = [];
          act(() => useAgentSessionStore.setState(useAgentSessionStore.getInitialState(), true));
          showOn(way, events);
          expect(steps()).toEqual(["Running touch first"]);
          cleanup();
        }
      });

      describe("and that change files", () => {
        const files = (path: string, diff = "+x") => ({
          changes: [{ path, kind: { type: "add" }, diff }],
        });
        const patch = (seq: number, input: object) =>
          inA(seq, "agent_tool_call", { toolUseId: "c", name: "fileChange", input });
        const asksToWrite = (seq: number, requestId: string, input: object = {}) =>
          inA(seq, "agent_permission_request", {
            requestId,
            tool: "fileChange",
            input: { itemId: "c", threadId: "own", turnId: "A", ...input },
          });

        it("show the patch that the question holds, whatever has its id", () => {
          const first = [patch(4, files("/w/first")), patch(5, files("/w/else"))];
          hear([spawned, ...begun, ...first, asksToWrite(6, "0", files("/w/first"))]);
          const { unmount } = render(<Thread />);
          expect(card()).toHaveTextContent("/w/first");
          expect(card()).not.toHaveTextContent("/w/else");
          unmount();
          const ended = inA(7, "agent_permission_resolved", { requestId: "0", by: "provider" });
          hear([ended, asksToWrite(8, "1")]);
          render(<Thread />);
          expect(card()).not.toHaveTextContent("/w/");
          expect(card()).toHaveTextContent("It Does Not Say What It Would Change");
        });

        it.each(WAYS)("have each the result that names the same whole changes: %s", (way) => {
          const [one, two] = [files("/w/a", "+one"), files("/w/a", "+two")];
          const back = (seq: number, changes: object, status: string) =>
            inA(seq, "agent_tool_result", {
              toolUseId: "c",
              isError: status !== "completed",
              content: { type: "fileChange", id: "c", status, ...changes },
            });
          showOn(way, [
            patch(4, one),
            patch(5, two),
            back(6, one, "declined"),
            back(7, two, "completed"),
          ]);
          expect(steps()?.map((step) => step.split(" ")[0])).toEqual(["Not", "Edited"]);
        });
      });
    });

    it("names the model that answers from the middle of a turn on", () => {
      const change = { from: "claude-opus-5-6", to: "claude-sonnet-5-5", reason: "refusal" };
      const rows = [
        calls(3, "A", "Bash", { command: "ls" }),
        inA(4, "agent_model_changed", { ...change, scope: "session" }),
        says(5, "A", "Done."),
      ];
      hear([spawned, says(2, "A", "Now.")]);
      const { rerender } = render(<Thread />);
      const seen = () => [...document.querySelectorAll('[data-kind="model"] .step-line')];
      hear(rows, false);
      const live = seen().map((row) => row.querySelector(".what")?.textContent);
      expect(live).toEqual(["claude-sonnet-5-5From claude-opus-5-6, refusal"]);
      hear([...rows, settles(6, "A")]);
      rerender(<Thread />);
      const said = within(screen.getByRole("log"));
      fireEvent.click(said.getByRole("button", { expanded: false }));
      expect(seen().map((row) => row.querySelector(".what")?.textContent)).toEqual(live);
      expect(seen()[0]?.querySelector(".verb")).toHaveTextContent("Moved To");
      // It is no step, and changed nothing.
      expect(document.querySelector(".fold .did")).toHaveTextContent("Began 1 Command");
    });

    describe("a question of a sub-agent that comes when the turn is over", () => {
      const theirs = (seq: number, more: object = {}) =>
        event(seq, "agent_permission_request", {
          turnId: "SUB",
          requestId: "q",
          tool: "commandExecution",
          input: { threadId: "sub", turnId: "SUB", itemId: "i1", ...RM },
          ...more,
        });
      const over = [
        codex,
        inA(3, "agent_turn_dispatched", {}),
        says(4, "A", "It Works."),
        settles(5, "A"),
      ];
      const later = () =>
        screen
          .getAllByRole("article")
          .map((turn) => [...turn.querySelectorAll(".later .what")].map((row) => row.textContent));

      it("stands under that turn with its answer, while it lives, read again and with a turn after it", () => {
        hear([spawned, ...over, theirs(6)]);
        const { rerender, unmount } = render(<Thread />);
        expect(card()).toBeVisible();
        expect(later()).toEqual([[]]);
        hear([allowed(7, "SUB")]);
        rerender(<Thread />);
        expect(card()).toBeNull();
        expect(later()).toEqual([["rm -rf old"]]);
        expect(document.querySelector(".later .verb")).toHaveTextContent("Allowed");
        // Read from the log alone.
        unmount();
        act(() => useAgentSessionStore.setState(useAgentSessionStore.getInitialState(), true));
        const again = render(<Thread />);
        expect(later()).toEqual([["rm -rf old"]]);
        hear([inA(8, "agent_turn_dispatched", { turnId: "B" }), says(9, "B", "And Now.")]);
        again.rerender(<Thread />);
        expect(later()).toEqual([["rm -rf old"], []]);
      });

      it("is asked once, also when another turn has begun", () => {
        const next = [inA(7, "agent_turn_dispatched", { turnId: "B" }), says(8, "B", "And Now.")];
        hear([spawned, ...over, theirs(6), ...next]);
        render(<Thread />);
        expect(card()).toBeVisible();
        expect(later()).toEqual([[], []]);
      });

      it("is said to be allowed once it was, before the log says so", async () => {
        hear([spawned, ...over, theirs(6)]);
        const { rerender } = render(<Thread />);
        await act(() => vi.advanceTimersByTimeAsync(2000));
        fireEvent.click(screen.getByRole("button", { name: "Allow Once" }));
        await act(() => vi.advanceTimersByTimeAsync(0));
        rerender(<Thread />);
        expect(card()).toBeNull();
        expect(later()).toEqual([["rm -rf old"]]);
        expect(spoken()).toBe("Allowed");
      });

      it("is among what may have changed a file, once it was allowed", () => {
        const failed = [...over.slice(0, 3), settles(5, "A", { status: "error", error: "No" })];
        hear([spawned, ...failed, theirs(6)]);
        const { rerender } = render(<Thread />);
        hear([allowed(7, "SUB")]);
        rerender(<Thread />);
        expect(document.querySelector(".ending p")).toHaveTextContent(
          "No File Edits Were Recorded.",
        );
      });

      it("names each other one that is open", () => {
        hear([spawned, ...over, theirs(6), theirs(7, { requestId: "r" })]);
        render(<Thread />);
        expect(document.querySelectorAll(".later .step")).toHaveLength(1);
        expect(document.querySelector(".later .step")).toHaveTextContent(
          "Answer The Question Below First",
        );
      });
    });

    it("ties a question that names no call to the one that had no result, live and in the log", () => {
      const rows = [
        calls(3, "A", "Bash", RM),
        back(4, "c3", "Boom"),
        calls(5, "A", "Bash", RM),
        asksOf(6, "Bash", RM),
        inA(7, "agent_permission_resolved", { requestId: "q", by: "user", decision: "deny" }),
        back(8, "c5", "Denied By The User"),
      ];
      const steps = ["Ran rm -rf old", "Not Run rm -rf old", "Denied rm -rf old"];
      hear([spawned, says(2, "A", "Now.")]);
      const { unmount } = render(<Thread />);
      hear(rows, false);
      // The question is the log's to show.
      expect(turns()[0]?.steps).toEqual(steps.slice(0, 2));
      unmount();
      expect(told(says(2, "A", "Now."), ...rows).steps).toEqual(steps);
    });

    it("counts a command without a result as begun, and not as run", () => {
      expect(told(calls(3, "A", "Bash", RM))).toMatchObject({
        line: "Began 1 Command",
        steps: ["Began rm -rf old No Result Recorded"],
      });
    });
  });

  it("does not say that a call runs which may stand behind one that is not loaded", () => {
    const [first, ...more] = [
      calls(12, "A", "Bash", COMMAND),
      calls(13, "A", "Bash", { command: "ls" }),
    ];
    const fold = new LogFold();
    fold.append([first as DomainEvent]);
    const recording = fold.snapshot(NOW, { earlier: true });
    feed.state = { status: "ready", error: null, recording } as FeedState;
    hear([first as DomainEvent, ...more], false);
    render(<Thread />);
    expect(turns()[0]?.steps).toEqual(["Requested rm -r build", "Requested ls"]);
  });

  // What Claude Code 2.1.358 did with these pairs, with the disk watched. In the first four the second
  // call never began while the first was open; in the last it ran beside it, and nothing said so.
  describe("a call without a result behind another", () => {
    const REJECTED =
      "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.";
    const PAGE = { url: "https://example.com/a", prompt: "x" };
    const INI = "C:/Windows/win.ini";
    const RM = { command: "rm -rf old" };
    const SLEEP = { command: "sleep 8; ls" };
    const NOTE = { file_path: "/w/n.txt", content: "x" };
    type Pair = readonly [string, object, object | null, string, object, string];
    const READ: Pair = [
      "Read",
      { file_path: INI },
      { file_path: "C:\\Windows\\win.ini" },
      "Write",
      NOTE,
      "Requested /w/n.txt",
    ];
    const CAT: Pair = [
      "Bash",
      { command: `cat ${INI}` },
      { command: `cat ${INI}` },
      "Bash",
      SLEEP,
      "Requested sleep 8; ls",
    ];
    const PAIRS: readonly Pair[] = [
      ["WebFetch", PAGE, PAGE, "Bash", RM, "Requested rm -rf old"],
      READ,
      ["Glob", { pattern: "*.ini" }, { pattern: "*.ini" }, "Bash", RM, "Requested rm -rf old"],
      ["Bash", SLEEP, null, "Bash", RM, "Requested rm -rf old"],
      CAT,
    ];
    const asksFor = (seq: number, tool: string, input: object) =>
      event(seq, "agent_permission_request", { turnId: "A", requestId: "q", tool, input });
    const pair = ([tool, input, asked, next, then]: Pair) => [
      calls(2, "A", tool, input),
      ...(asked === null ? [] : [asksFor(3, tool, asked)]),
      calls(4, "A", next, then),
    ];
    const unreadable = (): void => {
      feed.state = { ...(feed.state as FeedState), status: "failed", error: "x", recording: null };
    };
    const open = (): void => {
      for (const fold of screen.queryAllByRole("button", { expanded: false })) {
        if (fold.matches(".fold")) fireEvent.click(fold);
      }
    };

    it.each(PAIRS)("is said to be requested: %s %j, then %s", (...one) => {
      const [, , asked, , , words] = one;
      const live = asked === null ? ["Running sleep 8; ls", words] : [words];
      hear([spawned, ...pair(one)]);
      const { rerender } = render(<Thread />);
      expect(turns()[0]?.steps).toEqual(live);
      // The same from the chat alone.
      unreadable();
      rerender(<Thread />);
      expect(turns()[0]?.steps).toEqual(live);
    });

    it.each(PAIRS)(
      "is not counted, and nobody knows of it, after a kill: %s %j, then %s",
      (...one) => {
        const [, , asked, next, , words] = one;
        hear([spawned, ...pair(one), settles(5, "A", CUT), event(6, "worker_killed")]);
        useWorkerStore.setState({ workers: new Map() });
        render(<Thread />);
        expect(document.querySelector(".fold")).toHaveTextContent(
          asked === null ? /^Began 1 Command\d/ : /^2 Steps\d/,
        );
        open();
        expect(turns()[0]?.steps).toEqual([
          asked === null
            ? "Began sleep 8; ls No Result Recorded"
            : expect.stringMatching(/^No Answer Recorded /),
          `${words} No Result Recorded`,
        ]);
        expect(document.querySelector(".ending p")).toHaveTextContent(
          next === "Write" ? "What It Changed Is Not Wholly Known." : NOT_WRITTEN,
        );
      },
    );

    it("ran, or never did, as its result says after a stop", () => {
      const back = (seq: number, id: string, content: string, isError = true) =>
        event(seq, "agent_tool_result", { turnId: "A", toolUseId: id, isError, content });
      hear([spawned, ...pair(CAT), calls(5, "A", "Bash", RM), back(6, "c4", "a.txt", false)]);
      const { rerender } = render(<Thread />);
      expect(turns()[0]?.steps).toEqual(["Ran sleep 8; ls", "Requested rm -rf old"]);
      const stop = settles(9, "A", { status: "error", error: "Turn Cancelled" });
      hear([back(7, "c2", REJECTED), back(8, "c5", REJECTED), stop]);
      rerender(<Thread />);
      open();
      expect(turns()[0]?.steps).toEqual([
        `Not Run cat ${INI}`,
        `Not Answered cat ${INI}`,
        "Ran sleep 8; ls",
        "Not Run rm -rf old",
      ]);
      expect(document.querySelector(".fold")).toHaveTextContent(/^Ran 1 Command\d/);
    });

    it("says what a neutral word leaves out: which tool was to touch the file", () => {
      hear([spawned, ...pair(READ)]);
      render(<Thread />);
      expect(document.querySelector(".step .note")).toHaveTextContent("Write");
      expect(document.querySelector(".step .lost")).toBeNull();
    });

    it("runs beside others that only read, as long as none of them waits for an answer", () => {
      const reads = [
        calls(2, "A", "Read", { file_path: "/w/a.ts" }),
        calls(3, "A", "Grep", { pattern: "tide" }),
      ];
      hear([
        spawned,
        ...reads,
        calls(4, "A", "Write", NOTE),
        calls(5, "A", "Glob", { pattern: "*" }),
      ]);
      const { rerender } = render(<Thread />);
      const steps = ["Reading /w/a.ts", "Searching tide", "Requested /w/n.txt", "Requested *"];
      expect(turns()[0]?.steps).toEqual(steps);
      unreadable();
      rerender(<Thread />);
      expect(turns()[0]?.steps).toEqual(steps);
    });

    it("is not said to run behind a reading that waits for an answer", () => {
      const ini = { file_path: INI };
      const glob = calls(4, "A", "Glob", { pattern: "*" });
      hear([spawned, calls(2, "A", "Read", ini), asksFor(3, "Read", ini), glob]);
      render(<Thread />);
      expect(turns()[0]?.steps).toEqual(["Requested *"]);
    });

    // relEdit and slashWrite: Claude Code asks with the full path where the call holds the typed one.
    describe.each(["n.txt", "C:/w/n.txt", "./sub/../n.txt"])(
      "whose path was typed as %s",
      (typed) => {
        const write = calls(3, "A", "Write", { file_path: typed, content: "x" });
        const question = asksFor(4, "Write", { file_path: "C:\\w\\n.txt", content: "x" });
        const place = event(2, "worktree_created", { worktreePath: "c:\\w" });
        const back = (content: string) =>
          event(5, "agent_tool_result", { turnId: "A", toolUseId: "c3", isError: true, content });
        const over = settles(6, "A", { status: "error", error: "Turn Cancelled" });
        const verbs = () => turns()[0]?.steps.map((step) => step.replace(/ [^ ]*n\.txt/, ""));

        it("is one thing with its question, while that is open and when it was denied", async () => {
          hear([spawned, place, write, question]);
          const { rerender } = render(<Thread />);
          expect(card()).not.toBeNull();
          expect(turns()[0]?.steps).toEqual([]);
          await act(() => vi.advanceTimersByTimeAsync(1100));
          fireEvent.click(screen.getByRole("button", { name: "Deny" }));
          await act(() => vi.advanceTimersByTimeAsync(0));
          expect(verbs()).toEqual(["Denied"]);
          hear([back("Denied By The User"), over]);
          rerender(<Thread />);
          open();
          expect(verbs()).toEqual(["Not Run", "Denied"]);
          expect(screen.queryByText("Failed")).toBeNull();
          expect(document.querySelector(".ending p")).toHaveTextContent("Nothing Was Changed.");
        });

        it.each([
          ["stopped", [back(REJECTED), over], ["Not Run", "Not Answered"], "Nothing Was Changed."],
          ["killed", [settles(6, "A", CUT)], ["No Answer Recorded"], NOT_WRITTEN],
        ] as const)(
          "is one thing with its question when its turn was %s",
          (_, more, words, end) => {
            hear([spawned, place, write, question, ...more]);
            render(<Thread />);
            open();
            expect(verbs()).toEqual(words);
            expect(document.querySelector(".ending p")).toHaveTextContent(end);
          },
        );

        it("is one thing with its question in the chat alone", () => {
          hear([spawned]);
          unreadable();
          render(<Thread />);
          hear([write, question], false);
          expect(document.querySelector(".step")).toBeNull();
          act(() => void chat().setPermissionState(W, "q", "deny"));
          hear([back("Denied By The User")], false);
          expect(verbs()).toEqual(["Not Run"]);
        });
      },
    );

    it.each([
      ["denied here", "Denied By The User", "deny"],
      ["denied elsewhere, with a word", "Denied By The User: Not Now", null],
      ["denied by the clock", "No Decision Arrived In Time; Denied Automatically", null],
    ] as const)(
      "did not run that was %s, by the chat alone and by the log",
      (_, content, answer) => {
        hear([spawned]);
        unreadable();
        const { rerender } = render(<Thread />);
        const heard = [calls(2, "A", "Bash", COMMAND), asks(3, "A")];
        hear(heard, false);
        if (answer !== null) act(() => void chat().setPermissionState(W, "q3", answer));
        const result = event(4, "agent_tool_result", {
          turnId: "A",
          toolUseId: "c2",
          isError: true,
          content,
        });
        hear([result, says(5, "A", "I Will Not.")], false);
        expect(turns()[0]?.steps).toEqual(["Not Run rm -r build"]);
        expect(screen.queryByText("Failed")).toBeNull();
        log.push(...heard, result, says(5, "A", "I Will Not."));
        hear([]);
        rerender(<Thread />);
        expect(turns()[0]?.steps[0]).toBe("Not Run rm -r build");
      },
    );
  });

  // The recording is up to 250 ms behind the chat, and longer while a read of the log hangs.
  describe("a call that the recording has, and whose question only the chat has heard", () => {
    const RM = { command: "rm -rf old" };
    const question = (seq: number, more: object = { toolUseId: "c2" }) =>
      event(seq, "agent_permission_request", {
        turnId: "A",
        requestId: "q",
        tool: "Bash",
        input: RM,
        ...more,
      });
    const ends = (seq: number, by: string, decision?: string) =>
      event(seq, "agent_permission_resolved", {
        turnId: "A",
        requestId: "q",
        by,
        ...(decision !== undefined && { decision }),
      });
    const steps = () => turns()[0]?.steps;

    it.each([
      ["names it", { toolUseId: "c2" }],
      ["names no call", {}],
    ])("does not run while that is open and %s", (_, more) => {
      hear([spawned, calls(2, "A", "Bash", RM)]);
      const { rerender } = render(<Thread />);
      expect(steps()).toEqual(["Running rm -rf old"]);
      hear([question(3, more)], false);
      expect(card()).not.toBeNull();
      expect(steps()).toEqual([]);
      // The recording that holds it as well says the same.
      log.push(question(3, more));
      hear([]);
      rerender(<Thread />);
      expect(steps()).toEqual([]);
      expect(card()).not.toBeNull();
    });

    it("goes by the answer that the chat has heard", () => {
      const [asked, allowed] = [question(3), ends(4, "user", "allow")];
      hear([spawned, calls(2, "A", "Bash", RM)]);
      const { rerender } = render(<Thread />);
      hear([asked], false);
      expect(steps()).toEqual([]);
      hear([allowed], false);
      expect(steps()).toEqual(["Running rm -rf old"]);
      log.push(asked, allowed);
      hear([]);
      rerender(<Thread />);
      expect(steps()).toEqual(["Running rm -rf old", "Allowed rm -rf old"]);
    });

    it.each([
      ["denied", ends(4, "user", "deny"), "Not Run rm -rf old"],
      ["withdrawn", ends(4, "provider"), "Requested rm -rf old"],
    ])("is not said to run once that was %s", (_, end, step) => {
      hear([spawned, calls(2, "A", "Bash", RM)]);
      render(<Thread />);
      hear([question(3), end], false);
      expect(steps()).toEqual([step]);
    });

    it("holds up those behind it", () => {
      const read = (seq: number) => calls(seq, "A", "Read", { file_path: `/w/${seq}` });
      hear([spawned, read(2), read(3)]);
      render(<Thread />);
      expect(steps()).toEqual(["Reading /w/2", "Reading /w/3"]);
      const about = { toolUseId: "c2", tool: "Read", input: { file_path: "/w/2" } };
      hear([question(4, about), read(5)], false);
      expect(steps()).toEqual(["Requested /w/3", "Requested /w/5"]);
    });

    it("does not run where the chat began after it, and a read of the log hangs", () => {
      const read = (seq: number) => calls(seq, "A", "Read", { file_path: `/w/${seq}` });
      hear([spawned, read(2)]);
      act(() => {
        useAgentSessionStore.setState(useAgentSessionStore.getInitialState(), true);
        chat().setSession(W, session, 2);
      });
      feed.state = { ...(feed.state as FeedState), status: "failed", error: "x" };
      render(<Thread />);
      const about = { toolUseId: "c2", tool: "Read", input: { file_path: "/w/2" } };
      hear([question(3, about)], false);
      expect(steps()).toEqual([]);
      expect(card()).not.toBeNull();
      hear([read(4)], false);
      expect(steps()).toEqual(["Requested /w/4"]);
    });

    it("is the one that the question names, and no other with its id", () => {
      const same = (seq: number, command: string) =>
        event(seq, "agent_tool_call", {
          turnId: "A",
          toolUseId: "c",
          name: "commandExecution",
          input: { command },
        });
      hear([spawned, same(2, "ls"), same(3, "rm -rf old")]);
      render(<Thread />);
      const input = { itemId: "c", command: "ls" };
      hear([question(4, { tool: "commandExecution", input })], false);
      expect(steps()).toEqual(["Running rm -rf old"]);
    });
  });

  it("does not call a command failed that was stopped while it ran", () => {
    const back = { turnId: "A", toolUseId: "c2", isError: true, content: STOPPED_RUNNING };
    hear([spawned, calls(2, "A", "Bash", COMMAND), event(3, "agent_tool_result", back)]);
    render(<Thread />);
    expect(document.querySelector(".step-line")).toHaveTextContent(/^Ranrm -r buildStopped/);
  });
});
