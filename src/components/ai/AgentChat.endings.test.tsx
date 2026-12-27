// How the chat tells an ending, from what the log says of it: what a person
// stopped is calm and quotes no error, a failure is red and keeps its text, and
// an outcome that nobody knows is said to be unknown.

import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AgentChat } from "#components/ai/AgentChat";
import { useAgentSessionEvents } from "#hooks/useAgentSessionEvents";
import { agentCancel, agentSendTurn } from "#lib/tauri";
import { RpcTimeoutError } from "#lib/transport";
import { useAgentSessionStore } from "#store/agent-sessions";
import { DECLINED, PATCH, retryOf } from "#test/codex-retry";
import type { LooseHandler } from "#test/mock-types";

type Handler = LooseHandler<{ seq: number; payload: unknown }>;

const registered = new Map<string, Handler>();

vi.mock(import("#lib/event-bus"), async (importOriginal) => ({
  ...(await importOriginal()),
  onAttached: vi.fn(() => () => {}),
  onEvent: vi.fn((type: string, handler: Handler) => {
    registered.set(type, handler);
    return () => registered.delete(type);
  }),
}));

vi.mock(import("#lib/tauri"), async (importOriginal) => ({
  ...(await importOriginal()),
  agentSendTurn: vi.fn(),
  agentCancel: vi.fn(async () => {}),
}));

const W = "11111111-2222-4333-8444-555555555555";
const RED = /oklch\(0\.(?:45_0\.18|72_0\.20)_25\)/;
const REJECTED =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file).";
const STDERR = "Process Exited Without A Receipt (Stderr: close time.busy=5.50µs)";

let seq = 0;
function fire(type: string, payload: Record<string, unknown>): void {
  act(() => registered.get(type)?.({ seq: ++seq, payload: { workerId: W, ...payload } }));
}

const start = (provider: "claude_code" | "codex" = "claude_code") =>
  fire("agent_session_started", {
    provider,
    sessionKey: W,
    model: "m",
    cwd: "/repo",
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
  });
const call = (toolUseId: string, turnId = "t1", input: object = { command: "ls" }) =>
  fire("agent_tool_call", { turnId, toolUseId, name: "Bash", input });
const result = (toolUseId: string, content: unknown, turnId = "t1") =>
  fire("agent_tool_result", { turnId, toolUseId, isError: true, content });
const ask = (requestId: string, turnId = "t1", input: object = { command: "ls" }) =>
  fire("agent_permission_request", { turnId, requestId, tool: "Bash", input });
const resolved = (requestId: string, by: string, more: object = {}) =>
  fire("agent_permission_resolved", { turnId: "t1", requestId, by, ...more });
const settled = (more: object = {}) =>
  fire("agent_turn_settled", {
    turnId: "t1",
    status: "error",
    error: "Turn Cancelled",
    cancelled: true,
    durationMs: 788,
    ...more,
  });

function Harness(): React.ReactElement {
  useAgentSessionEvents();
  return <AgentChat workerId={W} />;
}

/** The line a settle leaves, found by its words. */
const line = (words: string) =>
  screen.getByText((_, el) => el?.parentElement !== null && el?.textContent === words, {
    selector: "div.self-center",
  });
const row = (status: string) => screen.getByLabelText(`Tool Call: Bash, ${status}`);

/** Sends `text`, which the log records under the `requestId` that the send's reply gave: "r1", "r2", … */
async function say(text: string): Promise<HTMLElement> {
  const user = userEvent.setup();
  const box = screen.getByRole("textbox", { name: /^Message / });
  // React resets the form, which user-event's own idea of the box does not see.
  await user.clear(box);
  await user.type(box, text);
  await user.click(screen.getByRole("button", { name: /^(Send|Queue Next Turn)$/ }));
  const [, , clientRequestId] = vi.mocked(agentSendTurn).mock.lastCall ?? [];
  if (sent > 0) fire("agent_turn_requested", { requestId: `r${sent}`, clientRequestId });
  return screen.getByText(text);
}

/** Whether anything in the chat is drawn in red. */
const red = () =>
  [...screen.getByRole("log").querySelectorAll("[class]")].some((el) =>
    RED.test(el.getAttribute("class") ?? ""),
  );

let sent = 0;
beforeEach(() => {
  registered.clear();
  useAgentSessionStore.setState(useAgentSessionStore.getInitialState(), true);
  sent = 0;
  vi.mocked(agentSendTurn)
    .mockReset()
    .mockImplementation(async () => {
      sent += 1;
      return { requestId: `r${sent}`, seq: sent };
    });
});

describe("a turn", () => {
  it("that a person stopped is told calmly, without its error", () => {
    render(<Harness />);
    settled({ costUsd: 0.0002, numTurns: 3 });
    expect(line("Turn Stopped, 788ms, 3 Turns, $0.0002")).toBeInTheDocument();
    expect(red()).toBe(false);
  });

  it("that a person stopped keeps what it had said, once, live and from the log", () => {
    const { unmount } = render(<Harness />);
    const partial = true;
    const cut = () => {
      fire("agent_block", {
        turnId: "t1",
        blockIndex: 0,
        kind: "thinking",
        content: { thinking: "Words first" },
        partial,
      });
      fire("agent_block", {
        turnId: "t1",
        blockIndex: 1,
        kind: "text",
        content: { text: "There are forty-tw" },
        partial,
      });
      settled();
    };
    const told = () => {
      const log = screen.getByRole("log");
      expect(log.querySelector("[aria-busy='true']")).toBeNull();
      expect(log.textContent.match(/Words first/g)).toHaveLength(1);
      expect(log.textContent.match(/There are forty-tw/g)).toHaveLength(1);
      expect(line("Turn Stopped, 788ms")).toBeInTheDocument();
    };
    fire("agent_turn_delta", {
      turnId: "t1",
      blockIndex: 0,
      kind: "thinking",
      text: "Words first",
    });
    fire("agent_turn_delta", { turnId: "t1", blockIndex: 1, kind: "text", text: "There are " });
    fire("agent_turn_delta", { turnId: "t1", blockIndex: 1, kind: "text", text: "forty-tw" });
    cut();
    told();

    // A window that opens later has the saved rows and never saw a delta.
    unmount();
    useAgentSessionStore.setState(useAgentSessionStore.getInitialState(), true);
    render(<Harness />);
    cut();
    told();
  });

  it("that is over does not run again when a line about it comes late", () => {
    render(<Harness />);
    start("codex");
    fire("agent_turn_dispatched", { turnId: "t1" });
    expect(screen.getByText("Working…")).toBeInTheDocument();
    settled();
    expect(screen.queryByText("Working…")).toBeNull();
    fire("agent_block", {
      turnId: "t1",
      blockIndex: 0,
      kind: "text",
      content: { text: "Late words." },
    });
    call("c");
    fire("agent_turn_delta", { turnId: "t1", blockIndex: 1, kind: "text", text: "Later" });
    expect(screen.queryByText("Working…")).toBeNull();
    expect(screen.getByText("Late words.")).toBeInTheDocument();
    expect(screen.queryByText("Later")).toBeNull();
  });

  it("whose request is made again drops the words of the first try", () => {
    render(<Harness />);
    start();
    fire("agent_turn_dispatched", { turnId: "t1" });
    const stream = (blockIndex: number, text: string, more: object = {}) =>
      fire("agent_turn_delta", { turnId: "t1", blockIndex, kind: "text", text, ...more });
    stream(1, "Hello wor");
    stream(0, "", { restart: true });
    const log = screen.getByRole("log");
    expect(log.textContent).not.toContain("Hello");
    stream(0, "Hello world");
    expect(log.textContent.match(/Hello/g)).toHaveLength(1);
  });

  it("that ended with a stopped session quotes no stderr and claims no length", () => {
    render(<Harness />);
    settled({ error: STDERR, durationMs: 0 });
    expect(line("Turn Stopped")).toBeInTheDocument();
    expect(screen.queryByText(/Receipt|Stderr/)).toBeNull();
    expect(red()).toBe(false);
  });

  it.each([
    ["Boom", 5, "Turn Failed: Boom, 5ms"],
    // A crash, and a stop as an older build records it.
    [STDERR, 0, `Turn Failed: ${STDERR}, 0ms`],
    ["Turn Cancelled", 5, "Turn Failed: Turn Cancelled, 5ms"],
  ])(
    "that the log does not call stopped keeps its text, in red: %s",
    (error, durationMs, words) => {
      render(<Harness />);
      settled({ error, durationMs, cancelled: undefined });
      expect(line(words).className).toMatch(RED);
    },
  );

  it("marks the message it answers as stopped, and only that one", async () => {
    render(<Harness />);
    const first = await say("first");
    const second = await say("second");
    for (const n of [1, 2]) {
      fire("agent_turn_dispatched", { turnId: `t${n}`, requestId: `r${n}` });
      if (n === 1) settled({ requestId: "r1" });
      else settled({ turnId: "t2", requestId: "r2", error: "Boom", cancelled: undefined });
    }
    expect(within(first).getByText("Turn Stopped")).toBeInTheDocument();
    expect(first.className).not.toMatch(RED);
    expect(within(second).getByText("Turn Failed")).toBeInTheDocument();
    expect(second.className).toMatch(RED);
  });

  it("marks its message as stopped also when the reply to the send was lost", async () => {
    vi.mocked(agentSendTurn).mockRejectedValueOnce(new RpcTimeoutError("agent_send_turn", 9000));
    render(<Harness />);
    const bubble = await say("first");
    await within(bubble).findByText("Outcome Unknown");
    const clientRequestId = vi.mocked(agentSendTurn).mock.calls[0]?.[2];
    fire("agent_turn_requested", { requestId: "r9", clientRequestId });
    fire("agent_turn_dispatched", { turnId: "t1", requestId: "r9" });
    settled({ requestId: "r9" });
    expect(within(bubble).getByText("Turn Stopped")).toBeInTheDocument();
  });
});

describe("a message", () => {
  it.each([
    "The Session Was Stopped Before This Message Was Sent",
    "Turn Rejected: The Session Is Closing",
  ])("that a person stopped before it was sent is no failure: %s", async (error) => {
    render(<Harness />);
    const bubble = await say("first");
    settled({ turnId: "fresh", requestId: "r1", error, durationMs: 0 });
    expect(within(bubble).getByText("Not Sent")).toBeInTheDocument();
    expect(line("Message Stopped Before It Was Sent")).toBeInTheDocument();
    expect(red()).toBe(false);
  });

  it.each([undefined, true])(
    "that Codex had and never acknowledged is not said to be unsent, stopped or not: %s",
    async (cancelled) => {
      render(<Harness />);
      start("codex");
      const bubble = await say("Deploy It");
      const error =
        "Turn Rejected: AI Error: codex acknowledged turn/start with a turn that had ended (x); the session was shut down";
      settled({ turnId: "fresh", requestId: "r1", error, durationMs: 0, cancelled });
      expect(within(bubble).getByText("Outcome Unknown")).toBeInTheDocument();
      expect(line(`What Became Of The Message Is Not Known: ${error}`)).toBeInTheDocument();
      expect(screen.queryByText(/Not Sent|Before It Was Sent/)).toBeNull();
      expect(red()).toBe(false);
    },
  );

  it("that the log could not take is one, with its reason", async () => {
    render(<Harness />);
    const bubble = await say("first");
    const error = "The Log Took Too Long, So The Message Was Not Sent";
    settled({ turnId: "fresh", requestId: "r1", error, durationMs: 0, cancelled: undefined });
    expect(within(bubble).getByText("Not Sent")).toBeInTheDocument();
    expect(bubble.className).toMatch(RED);
    expect(line(`Message Not Sent: ${error}`).className).toMatch(RED);
  });

  it.each([
    ["Turn Rejected: Session Closed", true, "Message Stopped Before It Was Sent"],
    ["Channel Closed", undefined, "Message Not Sent: Channel Closed"],
  ])("of another window that was never sent was no turn: %s", (error, cancelled, words) => {
    render(<Harness />);
    start();
    fire("agent_turn_requested", { requestId: "rX", clientRequestId: "elsewhere" });
    settled({ turnId: "fresh", requestId: "rX", error, cancelled, durationMs: 0 });
    expect(line(words)).toBeInTheDocument();
    expect(red()).toBe(cancelled !== true);
  });

  it("whose ending the log lost is over once the next one runs, and Cancel stops the one after", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    start();
    const first = await say("first");
    await say("second");
    fire("agent_turn_dispatched", { turnId: "t2", requestId: "r2" });
    expect(within(first).getByText("Outcome Unknown")).toBeInTheDocument();
    settled({ turnId: "t2", requestId: "r2", status: "ok", error: null, cancelled: undefined });
    expect(screen.queryByText("Working…")).toBeNull();
    await say("third");
    fire("agent_turn_dispatched", { turnId: "t3", requestId: "r3" });
    await user.click(screen.getByRole("button", { name: "Cancel Turn" }));
    expect(agentCancel).toHaveBeenCalledWith(W, "t3");
  });

  it.each([
    ["crashed", { error: STDERR, cancelled: undefined }, `Turn Failed: ${STDERR}, 0ms`],
    ["was stopped", { error: STDERR }, "Turn Stopped"],
  ])("whose session %s was sent, though a page opened meanwhile lists none", (_, more, words) => {
    render(<Harness />);
    const turns = { limit: 3, running: 1, queued: 0 };
    act(() => useAgentSessionStore.getState().hydrate({ asOfSeq: seq, turns, sessions: [] }));
    settled({ requestId: "rX", durationMs: 0, ...more });
    expect(line(words)).toBeInTheDocument();
  });

  it("whose row never came is ended by its turn's settle, because the send's reply named it", async () => {
    render(<Harness />);
    start();
    const requestId = "r-lost";
    vi.mocked(agentSendTurn).mockResolvedValueOnce({ requestId, seq: ++seq });
    const bubble = await say("first");
    fire("agent_turn_dispatched", { turnId: "t1", requestId });
    settled({ requestId, status: "ok", error: null, cancelled: undefined });
    expect(screen.queryByText("Working…")).toBeNull();
    fire("agent_session_exited", { exitCode: 0, signal: null });
    expect(within(bubble).queryByText(/Not Sent|Unknown/)).toBeNull();
  });

  it("whose session exited while it ran has an outcome that nobody knows", async () => {
    render(<Harness />);
    start();
    const first = await say("first");
    fire("agent_turn_dispatched", { turnId: "t1", requestId: "r1" });
    fire("agent_session_exited", { exitCode: 1, signal: null });
    expect(within(first).getByText("Outcome Unknown")).toBeInTheDocument();
  });

  it("whose outcome nobody knows says so, and is not drawn as a failure", async () => {
    vi.mocked(agentSendTurn).mockRejectedValueOnce(new RpcTimeoutError("agent_send_turn", 9000));
    render(<Harness />);
    const bubble = await say("first");
    expect(await within(bubble).findByText("Outcome Unknown")).toBeInTheDocument();
    expect(red()).toBe(false);
  });
});

describe("a message that the backend refused", () => {
  // Another window's message, and a turn that Codex began by itself.
  it.each([["rX"], [undefined]])(
    "keeps its failure when a turn that is not its own is stopped: %s",
    async (requestId) => {
      vi.mocked(agentSendTurn).mockRejectedValueOnce(new Error("The Agent Turn Queue Is Full"));
      render(<Harness />);
      start("codex");
      fire("agent_turn_dispatched", { turnId: "t1", requestId });
      call("c");
      fire("agent_tool_result", { turnId: "t1", toolUseId: "c", isError: false, content: "done" });
      const bubble = await say("mine");
      expect(await within(bubble).findByText("Not Sent")).toBeInTheDocument();
      settled({ requestId });
      expect(bubble.className).toMatch(RED);
      expect(line("Turn Stopped, 788ms")).toBeInTheDocument();
      expect(screen.queryByText("Message Stopped Before It Was Sent")).toBeNull();
    },
  );
});

describe("a question", () => {
  it.each([
    ["turn_cancelled", "Stopped With Its Turn"],
    ["session_closed", "Ended With Its Session"],
    ["turn_ended", "Ended With Its Turn"],
    ["provider", "Withdrawn By The Agent"],
    ["timeout", "Nobody Answered In Time"],
  ])("says what ended it: %s", (by, words) => {
    render(<Harness />);
    start();
    ask("q");
    resolved("q", by);
    settled();
    const question = screen.getByRole("group", { name: "Permission Request: Bash" });
    expect(within(question).getByText(words)).toBeInTheDocument();
    expect(screen.queryByText("Expired Unanswered")).toBeNull();
    expect(red()).toBe(false);
  });
});

it("a question that Swarm declined by itself says so, and why", () => {
  const why = "Two Calls Share One Id, So An Answer Could Reach The Wrong One";
  render(<Harness />);
  start("codex");
  ask("q");
  resolved("q", "provider", { note: why });
  const question = screen.getByRole("group", { name: "Permission Request: Bash" });
  expect(within(question).getByText("Declined By Swarm")).toBeInTheDocument();
  expect(within(question).getByText(why)).toBeInTheDocument();
  expect(within(question).queryByText("Withdrawn By The Agent")).toBeNull();
});

describe("a tool call", () => {
  it("runs while its turn does, and is stopped with it", () => {
    render(<Harness />);
    start();
    call("c");
    expect(row("Executing")).toBeInTheDocument();
    settled();
    expect(row("Stopped")).toHaveTextContent("Stopped");
    expect(screen.queryByLabelText(/Executing/)).toBeNull();
  });

  it("without a result has an outcome nobody knows once its turn failed or its session is gone", () => {
    render(<Harness />);
    start();
    call("c");
    settled({ error: "Boom", cancelled: undefined });
    expect(row("Outcome Unknown")).toHaveTextContent("Outcome Unknown");
    call("d", "t2");
    expect(row("Executing")).toBeInTheDocument();
    fire("agent_session_exited", { exitCode: 1 });
    expect(screen.getAllByLabelText("Tool Call: Bash, Outcome Unknown")).toHaveLength(2);
  });

  it("without a result does not run on when the worker went on to another turn", () => {
    render(<Harness />);
    start();
    call("c");
    fire("agent_turn_dispatched", { turnId: "t2" });
    expect(row("Outcome Unknown")).toBeInTheDocument();
  });

  it.each([
    ["turn_cancelled", {}],
    ["session_closed", {}],
    ["timeout", {}],
    ["user", { decision: "deny" }],
  ])("that was never allowed did not run, and that is no error: %s", (by, more) => {
    render(<Harness />);
    start();
    call("c");
    ask("q");
    resolved("q", by, more);
    if (by !== "session_closed")
      result("c", "The user doesn't want to proceed with this tool use.");
    settled();
    expect(row("Not Run")).toHaveTextContent("Not Run");
  });

  it("is known by the id that a Codex question names", () => {
    render(<Harness />);
    start("codex");
    const input = { command: "ls", cwd: "/repo" };
    fire("agent_tool_call", { turnId: "t1", toolUseId: "a", name: "commandExecution", input });
    fire("agent_tool_call", { turnId: "t1", toolUseId: "b", name: "commandExecution", input });
    fire("agent_permission_request", {
      turnId: "t1",
      requestId: "0",
      tool: "commandExecution",
      input: { itemId: "b", command: "ls", threadId: W },
    });
    // Codex reports the item as declined before the question's own ending.
    result("b", { status: "declined", exitCode: null });
    resolved("0", "turn_cancelled");
    result("a", { status: "failed", exitCode: 2 });
    settled({ error: "Turn Interrupted" });
    const names = screen.getAllByLabelText(/^Tool Call/).map((el) => el.getAttribute("aria-label"));
    expect(names).toEqual([
      "Tool Call: commandExecution, Error",
      "Tool Call: commandExecution, Not Run",
    ]);
  });

  describe("that changes files and that Codex asks to try again outside its sandbox", () => {
    const of = { turnId: "t1", toolUseId: "call_0" };
    const asked = (reason: string | null) => {
      render(<Harness />);
      start("codex");
      fire("agent_tool_call", { ...of, name: "fileChange", input: PATCH });
      const input = { ...retryOf(W, "t1"), reason };
      fire("agent_permission_request", { ...of, requestId: "0", tool: "fileChange", input });
    };
    const { reason } = retryOf(W, "t1");
    const card = () => screen.getByLabelText(/^Tool Call/).getAttribute("aria-label");

    it.each([
      ["user", { decision: "deny" }],
      ["user", { decision: "allow" }],
      ["timeout", {}],
      ["provider", {}],
    ])("ran and failed, though it comes back as declined: %s %j", (by, more) => {
      asked(reason);
      resolved("0", by, more);
      result("call_0", DECLINED);
      expect(card()).toBe("Tool Call: fileChange, Error");
    });

    it("ran and failed also before the word that its question is over", () => {
      asked(reason);
      expect(card()).toBe("Tool Call: fileChange, Waiting For Your Answer");
      result("call_0", DECLINED);
      expect(card()).toBe("Tool Call: fileChange, Error");
    });

    it.each([
      ["turn_cancelled", {}, "Stopped"],
      ["session_closed", { cancelled: undefined, error: STDERR }, "Outcome Unknown"],
    ])("had begun where its turn ended at the question: %s", (by, end, words) => {
      asked(reason);
      resolved("0", by);
      settled(end);
      expect(card()).toBe(`Tool Call: fileChange, ${words}`);
    });

    it("may have run where another patch under its id was asked about, and Swarm declined that", () => {
      render(<Harness />);
      start("codex");
      const other = { changes: [{ path: "/w/b.txt", kind: { type: "add" }, diff: "B\n" }] };
      for (const input of [PATCH, other]) {
        fire("agent_tool_call", { ...of, name: "fileChange", input });
      }
      const { changes: _, ...input } = { ...retryOf(W, "t1"), reason: null };
      fire("agent_permission_request", { ...of, requestId: "0", tool: "fileChange", input });
      resolved("0", "provider", { note: "Two Patches Differ" });
      result("call_0", DECLINED);
      settled({});
      const cards = screen.getAllByLabelText(/^Tool Call/);
      expect(cards.map((one) => one.getAttribute("aria-label"))).toEqual([
        "Tool Call: fileChange, Not Run",
        "Tool Call: fileChange, Requested",
      ]);
    });

    it("did not run where the question gives no reason, as the first one does", () => {
      asked(null);
      resolved("0", "user", { decision: "deny" });
      result("call_0", DECLINED);
      expect(card()).toBe("Tool Call: fileChange, Not Run");
    });
  });

  it("is known by the id that a Claude Code question names, also where two are alike", () => {
    render(<Harness />);
    start();
    call("c1");
    call("c2");
    fire("agent_permission_request", {
      turnId: "t1",
      requestId: "q1",
      toolUseId: "c2",
      tool: "Bash",
      input: { command: "ls" },
    });
    resolved("q1", "user", { decision: "deny" });
    result("c2", "Denied By The User");
    const names = screen.getAllByLabelText(/^Tool Call/).map((el) => el.getAttribute("aria-label"));
    expect(names).toEqual([expect.not.stringContaining("Not Run"), "Tool Call: Bash, Not Run"]);
  });

  it("was not run where only its question and its result are here, and the question was denied", () => {
    render(<Harness />);
    start("codex");
    const input = { itemId: "c", command: "ls", threadId: W };
    fire("agent_permission_request", {
      turnId: "t1",
      requestId: "0",
      tool: "commandExecution",
      input,
    });
    resolved("0", "user", { decision: "deny" });
    result("c", { command: "ls", status: "declined", exitCode: null });
    expect(screen.getByLabelText(/^Tool Call/)).toHaveAccessibleName(
      "Tool Call: Unknown Tool, Not Run",
    );
  });

  it("that began after a denied question with its id is not told as Not Run", () => {
    render(<Harness />);
    start("codex");
    const tool = "commandExecution";
    fire("agent_permission_request", {
      turnId: "t1",
      requestId: "0",
      tool,
      input: { itemId: "c", command: "ls", threadId: W },
    });
    resolved("0", "user", { decision: "deny" });
    fire("agent_tool_call", { turnId: "t1", toolUseId: "c", name: tool, input: { command: "id" } });
    result("c", { command: "id", status: "failed", exitCode: 1 });
    expect(screen.getByLabelText(/^Tool Call/)).toHaveAccessibleName(
      "Tool Call: commandExecution, Error",
    );
  });

  it.each([
    ["in one turn", "t1"],
    ["in a later turn", "t2"],
  ])(
    "that gets the id of an earlier one %s has its own result and its own question",
    (_, turnId) => {
      render(<Harness />);
      start("codex");
      const run = (command: string, turn: string, more: object) => {
        const of = { turnId: turn, toolUseId: "c" };
        fire("agent_tool_call", { ...of, name: "commandExecution", input: { command } });
        const input = { itemId: "c", command, threadId: W };
        const question = { turnId: turn, requestId: command, tool: "commandExecution" };
        fire("agent_permission_request", { ...question, input });
        return (decision: string) => {
          fire("agent_permission_resolved", { ...question, by: "user", decision });
          fire("agent_tool_result", { ...of, content: `${command} came to this`, ...more });
        };
      };
      run("first", "t1", { isError: true })("allow");
      if (turnId !== "t1") settled({ status: "ok", error: undefined, cancelled: undefined });
      run("second", turnId, { isError: true })("deny");
      run("third", turnId, { isError: false })("allow");
      settled({ turnId, status: "ok", error: undefined, cancelled: undefined });
      const rows = screen.getAllByLabelText(/^Tool Call/);
      expect(rows.map((el) => el.getAttribute("aria-label")?.split(", ")[1])).toEqual([
        "Error",
        "Not Run",
        "Complete",
      ]);
      for (const [i, command] of ["first", "second", "third"].entries()) {
        expect(rows[i]?.closest("details")).toHaveTextContent(`${command} came to this`);
      }
    },
  );

  it("that was allowed and failed is an error, also in a turn that was stopped later", () => {
    render(<Harness />);
    start();
    for (const id of ["a", "b"]) call(id);
    for (const id of ["qa", "qb"]) ask(id);
    resolved("qa", "user", { decision: "allow" });
    resolved("qb", "user", { decision: "deny" });
    result("a", "Exit code 1");
    result("b", "Denied By The User");
    settled();
    const names = screen.getAllByLabelText(/^Tool Call/).map((el) => el.getAttribute("aria-label"));
    expect(names).toEqual(["Tool Call: Bash, Error", "Tool Call: Bash, Not Run"]);
  });

  const cards = () =>
    screen
      .getAllByLabelText(/^Tool Call/)
      .map((card) => card.getAttribute("aria-label")?.replace("Tool Call: Bash, ", ""));

  it("behind another is not said to execute, nor to have failed when its turn is stopped", () => {
    render(<Harness />);
    start();
    call("a", "t1", { command: "sleep 8" });
    call("b", "t1", { command: "rm -rf old" });
    expect(cards()).toEqual(["Executing", "Requested"]);
    settled();
    expect(cards()).toEqual(["Stopped", "Requested"]);
    result("b", REJECTED);
    expect(cards()).toEqual(["Stopped", "Not Run"]);
    expect(red()).toBe(false);
  });

  it("waits for an answer while its question is open", () => {
    render(<Harness />);
    start();
    call("c");
    ask("q");
    expect(cards()).toEqual(["Waiting For Your Answer"]);
    expect(row("Waiting For Your Answer").querySelector(".animate-\\[tool-pulse\\]")).toBeNull();
    resolved("q", "user", { decision: "allow" });
    expect(cards()).toEqual(["Executing"]);
    // Whether it had begun when its turn was stopped, these words do not say.
    result("c", REJECTED);
    settled();
    expect(cards()).toEqual(["Requested"]);
  });

  it("that was stopped while it ran was stopped, and is no error", () => {
    render(<Harness />);
    start();
    call("c");
    result("c", `${REJECTED}\n\nCorrection: this call was stopped while running.`);
    settled();
    expect(cards()).toEqual(["Stopped"]);
    expect(red()).toBe(false);
  });

  it("asked about again after the agent withdrew its question goes by the later one", () => {
    render(<Harness />);
    start();
    call("c");
    ask("q1");
    resolved("q1", "provider");
    ask("q2");
    resolved("q2", "user", { decision: "deny" });
    result("c", "Denied By The User");
    expect(row("Not Run")).toBeInTheDocument();
  });
});

describe("a session", () => {
  it("that a person stopped leaves nothing red and nothing running", async () => {
    render(<Harness />);
    start("codex");
    const bubble = await say("first");
    fire("agent_turn_dispatched", { turnId: "t1", requestId: "r1" });
    call("c");
    ask("q");
    resolved("q", "session_closed");
    settled({ requestId: "r1", error: STDERR, durationMs: 0 });
    fire("agent_session_exited", { exitCode: 0 });
    await waitFor(() => expect(within(bubble).getByText("Turn Stopped")).toBeInTheDocument());
    expect(screen.getByText("Ended With Its Session")).toBeInTheDocument();
    expect(row("Not Run")).toBeInTheDocument();
    expect(red()).toBe(false);
    expect(screen.getByText(/^This Agent Session Has Ended\./)).toBeInTheDocument();
  });
});
