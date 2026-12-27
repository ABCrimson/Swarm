// AgentChat + the agent_* transcript reducer (#store/agent-sessions, fed
// by #hooks/useAgentSessionEvents): live deltas, tool calls, permission
// reports vs. interactive requests answered over agent_permission_respond,
// settled receipts, queued-turn accounting, and a transcript that
// outlives the component. A permission request's buttons arm 500 ms after its
// first paint (two animation frames, then a `setTimeout`), all of which these
// tests fake (`arm()` moves past them).

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentChat } from "#components/ai/AgentChat";
import { useAgentSessionEvents } from "#hooks/useAgentSessionEvents";
import type { Capabilities, ProviderId } from "#lib/agent-events";
import { agentCancel, agentPermissionRespond, agentSendTurn } from "#lib/tauri";
import { RpcTimeoutError } from "#lib/transport";
import { useAgentSessionStore } from "#store/agent-sessions";
import {
  cover,
  installIntersectionObserver,
  observations,
  setIntersecting,
} from "#test/intersection-observer";
import { isLive } from "#test/is-live";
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
  agentCancel: vi.fn(),
  agentPermissionRespond: vi.fn(),
}));

/** The red border of a denied permission row and a failed message. */
const RED_BORDER = "border-[oklch(0.45_0.18_25)]";

const WORKER_ID = "11111111-2222-3333-8444-555555555555";

const CAPABILITIES: Capabilities = {
  partialDeltas: true,
  resume: true,
  nativeCost: true,
  permissionModes: ["default", "dontAsk", "acceptEdits"],
  cancelGranularity: "kill_only",
  interruptMidturn: false,
  worktreeAware: true,
  interactivePermissions: false,
};

/** Each event gets its own, increasing seq — exactly as the bus delivers them. */
let seq = 0;
function fire(type: string, payload: Record<string, unknown>): void {
  act(() => {
    registered.get(type)?.({ seq: ++seq, payload: { workerId: WORKER_ID, ...payload } });
  });
}

function startSession(provider: ProviderId, capabilities: Partial<Capabilities> = {}): void {
  fire("agent_session_started", {
    provider,
    sessionKey: WORKER_ID,
    model: "claude-sonnet-5",
    cwd: "/repo",
    capabilities: { ...CAPABILITIES, ...capabilities },
  });
}

function Harness(): React.ReactElement {
  useAgentSessionEvents();
  return <AgentChat workerId={WORKER_ID} />;
}

/** The session-event subscription alone, mounted apart from any chat. */
function Events(): null {
  useAgentSessionEvents();
  return null;
}

async function submit(text: string): Promise<void> {
  const user = userEvent.setup();
  const input = screen.getByRole("textbox", { name: /^Message / });
  // React resets the form via form.reset(), which user-event's own
  // tracked input value does not observe; clear it explicitly.
  await user.clear(input);
  await user.type(input, text);
  await user.click(screen.getByRole("button", { name: /^(Send|Queue Next Turn|Interrupt)$/ }));
}

/** How long a shown permission request answers nothing. */
const ARMING_DELAY_MS = 500;

/** Moves the clock past the shown request's two frames and its arming delay. */
async function arm(): Promise<void> {
  // The first word of an observer comes in a microtask.
  await act(async () => {});
  act(() => {
    vi.advanceTimersToNextFrame();
    vi.advanceTimersToNextFrame();
  });
  act(() => vi.advanceTimersByTime(ARMING_DELAY_MS));
}

beforeEach(() => {
  // Every request is all on screen.
  installIntersectionObserver({ intersecting: true });
  // Only the timers and frames the arming runs on; the clock also follows real time.
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"],
    shouldAdvanceTime: true,
  });
  registered.clear();
  useAgentSessionStore.setState(useAgentSessionStore.getInitialState(), true);
  vi.mocked(agentSendTurn).mockReset().mockResolvedValue(null);
  vi.mocked(agentCancel).mockReset().mockResolvedValue(undefined);
  vi.mocked(agentPermissionRespond).mockReset().mockResolvedValue(null);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("AgentChat", () => {
  it("pins the transcript to the newest row with a column-reverse scroller around one in-order column", () => {
    render(<Harness />);

    // jsdom has no layout, so this pins the mechanism: a reversed flex
    // scroller starts (and stays, until the user scrolls up) at its end.
    const log = screen.getByRole("log");
    expect(log).toHaveClass("flex", "flex-col-reverse", "overflow-y-auto");
    // The house scroller hook (src/styles/components.css).
    expect(log).toHaveClass("scroll-area");
    // A single child: the reversal moves the scroll anchor, never the message order.
    expect(log.children).toHaveLength(1);
    expect(log.firstElementChild).toHaveClass("flex", "flex-col");
  });

  it("appends agent_turn_delta text live to the same in-progress bubble", () => {
    render(<Harness />);

    fire("agent_turn_delta", { turnId: "t1", blockIndex: 0, kind: "text", text: "Hello " });
    fire("agent_turn_delta", { turnId: "t1", blockIndex: 0, kind: "text", text: "World" });

    expect(screen.getByText("Hello World")).toBeInTheDocument();
  });

  it("says over a bubble that words of it may be missing, where the stream was lost or begun before", () => {
    render(<Harness />);
    const note = () => screen.queryByText(/^Words May Be Missing Below\. The Whole Text Comes/);
    const block = { turnId: "t1", blockIndex: 0, kind: "text" };

    fire("agent_turn_dispatched", { turnId: "t1" });
    fire("agent_turn_delta", { ...block, text: "One. " });
    expect(note()).toBeNull();
    act(() => useAgentSessionStore.getState().breakStreams());
    expect(note()).toBeNull();
    fire("agent_turn_delta", { ...block, text: "Four." });
    expect(note()).toBeInTheDocument();
    fire("agent_block", { ...block, content: { text: "One. Two. Three. Four." } });
    expect(note()).toBeNull();
  });

  it("drops a settled turn's unfinalized streaming bubble", () => {
    render(<Harness />);

    fire("agent_turn_delta", { turnId: "t1", blockIndex: 0, kind: "text", text: "Half a" });
    fire("agent_turn_settled", {
      turnId: "t1",
      status: "error",
      error: "Cancelled",
      durationMs: 5,
    });

    expect(screen.queryByText("Half a")).not.toBeInTheDocument();
    expect(
      screen.getByText((_, el) =>
        Boolean(el?.matches("div.font-sans") && el.textContent === "Turn Failed: Cancelled, 5ms"),
      ),
    ).toBeInTheDocument();
  });

  it("shows a failed turn's provider error with its invisible characters escaped", () => {
    render(<Harness />);

    fire("agent_turn_settled", {
      turnId: "t1",
      status: "error",
      error: "denied\u202E\u2066x\u2069\u200B\uFEFF",
      durationMs: 5,
    });

    expect(
      screen.getByText((_, el) =>
        Boolean(
          el?.matches("div.font-sans") &&
            el.textContent === String.raw`Turn Failed: denied\u202E\u2066x\u2069\u200B\uFEFF, 5ms`,
        ),
      ),
    ).toBeInTheDocument();
  });

  it("renders a tool call as a labeled collapsible block showing name, input, and result", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    fire("agent_tool_call", {
      turnId: "t1",
      toolUseId: "tool-1",
      name: "run_command",
      input: { command: "ls" },
    });
    fire("agent_tool_result", {
      turnId: "t1",
      toolUseId: "tool-1",
      isError: false,
      content: "file.txt",
    });

    const summary = screen.getByLabelText("Tool Call: run_command, Complete");
    expect(screen.getByText("Input")).not.toBeVisible();

    await user.click(summary);

    expect(summary.closest("details")).toHaveAttribute("open");
    expect(screen.getByText("Input")).toBeVisible();
    expect(screen.getByText(/"command"/)).toBeVisible();
    expect(screen.getByText("file.txt")).toBeVisible();

    await user.click(summary);

    expect(summary.closest("details")).not.toHaveAttribute("open");
    expect(screen.getByText("Input")).not.toBeVisible();
  });

  it("shows a result of text blocks as their text, one block per line", () => {
    render(<Harness />);

    fire("agent_tool_call", { turnId: "t1", toolUseId: "tool-3", name: "Bash", input: {} });
    fire("agent_tool_result", {
      turnId: "t1",
      toolUseId: "tool-3",
      isError: false,
      content: [
        { type: "text", text: "line one" },
        { type: "text", text: "line two" },
      ],
    });

    const card = screen.getByLabelText("Tool Call: Bash, Complete").closest("details");
    expect([...(card?.querySelectorAll("pre") ?? [])].at(-1)?.textContent).toBe(
      "line one\nline two",
    );
    expect(card).not.toHaveTextContent('"type"');
  });

  it("keeps a result with an image block as JSON, so the image is not dropped", () => {
    render(<Harness />);

    fire("agent_tool_call", { turnId: "t1", toolUseId: "tool-4", name: "Read", input: {} });
    fire("agent_tool_result", {
      turnId: "t1",
      toolUseId: "tool-4",
      isError: false,
      content: [
        { type: "text", text: "a picture" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } },
      ],
    });

    const card = screen.getByLabelText("Tool Call: Read, Complete").closest("details");
    expect(card).toHaveTextContent('"image"');
    expect(card).toHaveTextContent("a picture");
  });

  it("shows an is_error tool result via the error status", () => {
    render(<Harness />);

    fire("agent_tool_call", { turnId: "t1", toolUseId: "tool-2", name: "write_file", input: {} });
    fire("agent_tool_result", {
      turnId: "t1",
      toolUseId: "tool-2",
      isError: true,
      content: "nope",
    });

    expect(screen.getByLabelText("Tool Call: write_file, Error")).toBeInTheDocument();
  });

  it("reports a Claude Code denial with its Title Case subclass and no answer buttons", () => {
    render(<Harness />);
    startSession("claude_code");

    fire("agent_permission_request", {
      turnId: "t1",
      requestId: "req-1",
      tool: "Write",
      input: {},
      suggestedDecision: "deny",
      denialSubclass: "ungranted_write",
      message: "you haven't granted Write yet",
    });

    expect(screen.getByText("Write Not Granted")).toBeInTheDocument();
    expect(screen.getByText("you haven't granted Write yet")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Allow" })).not.toBeInTheDocument();
  });

  it("falls back to a generic label for an unclassified report", () => {
    render(<Harness />);

    fire("agent_permission_request", {
      turnId: "t1",
      requestId: "req-1",
      tool: "Bash",
      input: {},
      suggestedDecision: "deny",
      denialSubclass: null,
      message: null,
    });

    expect(screen.getByText("Permission Denied")).toBeInTheDocument();
  });

  // A request that carries a suggestedDecision is a decision the provider
  // already made (here an unclassified Claude Code denial, known only from
  // result.permission_denials), so even an interactive session shows it as a
  // read-only report with no Allow/Deny to answer.
  it("keeps a denial report read-only in an interactive session", () => {
    render(<Harness />);
    startSession("claude_code", { interactivePermissions: true });

    fire("agent_permission_request", {
      turnId: "t1",
      requestId: "toolu_01",
      tool: "Glob",
      input: { pattern: "**/*.env" },
      suggestedDecision: "deny",
    });

    expect(screen.getByText("Permission Denied")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Allow" })).not.toBeInTheDocument();
  });

  // The provider gave no reason: what the call is about stands among its arguments.
  it.each([
    ["Write", { file_path: "/w/notes.md", content: "Tides" }, ["/w/notes.md", "Tides"]],
    ["Bash", { command: "rm -rf old", description: "Tidy up" }, ["rm -rf old", "Tidy up"]],
  ])("shows all of a %s ask that has no message", (tool, input, said) => {
    render(<Harness />);
    startSession("claude_code", { interactivePermissions: true });

    fire("agent_permission_request", { turnId: "t1", requestId: "ctl-4", tool, input });

    const request = screen.getByRole("group", { name: `Permission Request: ${tool}` });
    for (const words of said) expect(request).toHaveTextContent(words);
  });

  it("answers a Claude Code can_use_tool ask over agent_permission_respond", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    startSession("claude_code", { interactivePermissions: true });

    fire("agent_permission_request", {
      turnId: "t1",
      requestId: "ctl-3",
      tool: "Write",
      input: { file_path: "notes.md" },
      message: "Claude wants to write notes.md",
    });
    await arm();
    await user.click(screen.getByRole("button", { name: "Deny" }));

    expect(agentPermissionRespond).toHaveBeenCalledExactlyOnceWith(WORKER_ID, "ctl-3", "deny");
    expect(await screen.findByText("Denied")).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Permission Request: Write" })).toHaveClass(
      RED_BORDER,
    );
  });

  it("answers an interactive permission request over agent_permission_respond", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    startSession("codex", { interactivePermissions: true });

    fire("agent_permission_request", {
      turnId: "t1",
      requestId: "req-7",
      tool: "commandExecution",
      input: { itemId: "c1", command: "rm -rf build" },
      message: "rm -rf build",
    });

    const request = screen.getByRole("group", { name: "Permission Request: commandExecution" });
    expect(request).toHaveTextContent("Permission Requested");
    await arm();
    await user.click(screen.getByRole("button", { name: "Allow" }));

    expect(agentPermissionRespond).toHaveBeenCalledExactlyOnceWith(WORKER_ID, "req-7", "allow");
    expect(await screen.findByText("Allowed")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Deny" })).not.toBeInTheDocument();
    expect(request).toHaveClass("border-border");
    expect(request).not.toHaveClass(RED_BORDER);
  });

  it("answers nothing the moment a request appears, and takes the answer once it has been on screen", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    startSession("claude_code", { interactivePermissions: true });
    fire("agent_permission_request", {
      turnId: "t1",
      requestId: "req-arm",
      tool: "Bash",
      input: { command: "ls" },
    });

    const allow = screen.getByRole("button", { name: "Allow" });
    const deny = screen.getByRole("button", { name: "Deny" });
    expect(isLive(allow)).toBe(false);
    expect(isLive(deny)).toBe(false);
    // Tab passes a disabled button by.
    expect(deny).toBeEnabled();
    fireEvent.click(allow);
    fireEvent.click(deny);
    expect(agentPermissionRespond).not.toHaveBeenCalled();

    await arm();
    await user.click(allow);
    expect(agentPermissionRespond).toHaveBeenCalledExactlyOnceWith(WORKER_ID, "req-arm", "allow");
  });

  it("holds Allow, and says why, until its head and the end of its arguments were on screen", async () => {
    installIntersectionObserver({ intersecting: false });
    render(<Harness />);
    startSession("claude_code", { interactivePermissions: true });
    const input = { command: "ls" };
    fire("agent_permission_request", { turnId: "t1", requestId: "req", tool: "Bash", input });
    await arm();
    const allow = screen.getByRole("button", { name: "Allow" });
    expect(isLive(screen.getByRole("button", { name: "Deny" }))).toBe(true);
    expect(allow).toBeDisabled();
    expect(allow).toHaveAccessibleDescription(
      "Allow Is Off Until You Have Scrolled To The End Of The Arguments.",
    );
    const corners = observations().map(({ target }) => target);
    expect(corners).toHaveLength(4);
    const [head, end] = [corners.slice(0, 2), corners.slice(2)];
    act(() => {
      for (const corner of end) setIntersecting(true, corner);
    });
    expect(allow).not.toHaveAccessibleDescription(/End/);
    await arm();
    expect(allow).toBeDisabled();
    expect(allow).toHaveAccessibleDescription(
      "Allow Is Off Until You Have Scrolled To The Start Of This Request.",
    );
    act(() => {
      for (const corner of head) setIntersecting(true, corner);
    });
    // On screen, but not for long enough.
    expect(allow).toBeDisabled();
    await arm();
    expect(isLive(allow)).toBe(true);
    expect(allow).not.toHaveAccessibleDescription();
  });

  it("answers no press of Allow while the end of the request is covered or off screen, though it was seen", async () => {
    render(<Harness />);
    startSession("claude_code", { interactivePermissions: true });
    const input = { command: "ls" };
    fire("agent_permission_request", { turnId: "t1", requestId: "req", tool: "Bash", input });
    await arm();
    const allow = screen.getByRole("button", { name: "Allow" });
    expect(isLive(allow)).toBe(true);
    const press = (): void => {
      fireEvent.pointerDown(allow);
      fireEvent.click(allow, { detail: 1 });
    };

    // What came over it since the last frame.
    cover(true);
    press();
    // It began on what was covered, and ends after that is gone.
    fireEvent.pointerDown(allow);
    cover(false);
    fireEvent.click(allow, { detail: 1 });
    expect(agentPermissionRespond).not.toHaveBeenCalled();

    cover(true);
    act(() => vi.advanceTimersToNextFrame());
    expect(allow).toHaveAccessibleDescription(
      "Allow Is Off While Something Lies Over This Request.",
    );
    cover(false);
    await arm();
    expect(allow).not.toHaveAccessibleDescription();
    act(() => setIntersecting(false));
    // It keeps its place in the Tab order: focus scrolls it into view, and the end with it.
    expect(allow).not.toHaveAttribute("disabled");
    expect(allow).toHaveAttribute("aria-disabled", "true");
    expect(allow).toHaveAccessibleDescription(
      "Allow Is Off While The End Of The Arguments Is Off Screen.",
    );
    press();
    expect(agentPermissionRespond).not.toHaveBeenCalled();

    act(() => setIntersecting(true));
    await arm();
    press();
    expect(agentPermissionRespond).toHaveBeenCalledExactlyOnceWith(WORKER_ID, "req", "allow");
  });

  it("asks a request without arguments for its head alone, at the press too", async () => {
    render(<Harness />);
    startSession("claude_code", { interactivePermissions: true });
    fire("agent_permission_request", {
      turnId: "t1",
      requestId: "req",
      tool: "mcp__a__b",
      input: {},
    });
    await arm();
    const allow = screen.getByRole("button", { name: "Allow" });
    act(() => setIntersecting(false));
    fireEvent.click(allow);
    expect(agentPermissionRespond).not.toHaveBeenCalled();
    expect(allow).toHaveAccessibleDescription(
      "Allow Is Off Until You Have Scrolled To The Start Of This Request.",
    );
    act(() => setIntersecting(true));
    await arm();
    fireEvent.click(allow);
    expect(agentPermissionRespond).toHaveBeenCalledExactlyOnceWith(WORKER_ID, "req", "allow");
  });

  it("ignores a press that began before the request armed and ended after", async () => {
    render(<Harness />);
    startSession("claude_code", { interactivePermissions: true });
    fire("agent_permission_request", {
      turnId: "t1",
      requestId: "req-press",
      tool: "Bash",
      input: { command: "ls" },
    });
    const allow = screen.getByRole("button", { name: "Allow" });

    fireEvent.pointerDown(allow);
    await arm();
    expect(isLive(allow)).toBe(true);
    fireEvent.click(allow, { detail: 1 });
    expect(agentPermissionRespond).not.toHaveBeenCalled();

    fireEvent.pointerDown(allow);
    fireEvent.click(allow, { detail: 1 });
    expect(agentPermissionRespond).toHaveBeenCalledExactlyOnceWith(WORKER_ID, "req-press", "allow");
  });

  it("ignores the click of a pointer that it never saw go down, and takes one that no pointer made", async () => {
    render(<Harness />);
    startSession("claude_code", { interactivePermissions: true });
    const input = { command: "ls" };
    fire("agent_permission_request", { turnId: "t1", requestId: "req", tool: "Bash", input });
    await arm();
    for (const name of ["Allow", "Deny"]) {
      fireEvent.click(screen.getByRole("button", { name }), { detail: 1 });
    }
    expect(agentPermissionRespond).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Allow" }), { detail: 0 });
    expect(agentPermissionRespond).toHaveBeenCalledExactlyOnceWith(WORKER_ID, "req", "allow");
  });

  it.each([
    ["Allow", "allow"],
    ["Deny", "deny"],
  ])(
    "ignores a press of %s held over a restart of the arming, by pointer and by key",
    async (...one) => {
      const [name, decision] = one;
      render(<Harness />);
      startSession("claude_code", { interactivePermissions: true });
      fire("agent_permission_request", {
        turnId: "t1",
        requestId: "req-held",
        tool: "Bash",
        input: { command: "ls" },
      });
      await arm();
      const button = screen.getByRole("button", { name });
      const restart = () => act(() => window.dispatchEvent(new Event("focus")));

      fireEvent.pointerDown(button);
      restart();
      await arm();
      expect(isLive(button)).toBe(true);
      fireEvent.click(button, { detail: 1 });
      // Space answers when it comes up.
      fireEvent.keyDown(button, { key: " " });
      restart();
      await arm();
      fireEvent.click(button, { detail: 0 });
      expect(agentPermissionRespond).not.toHaveBeenCalled();

      fireEvent.keyDown(button, { key: " " });
      fireEvent.click(button, { detail: 0 });
      expect(agentPermissionRespond).toHaveBeenCalledExactlyOnceWith(
        WORKER_ID,
        "req-held",
        decision,
      );
    },
  );

  it("keeps the repeats of a held Enter from answering after a restart of the arming", async () => {
    render(<Harness />);
    startSession("claude_code", { interactivePermissions: true });
    fire("agent_permission_request", {
      turnId: "t1",
      requestId: "req-repeat",
      tool: "Bash",
      input: { command: "ls" },
    });
    await arm();
    const button = screen.getByRole("button", { name: "Allow" });

    fireEvent.keyDown(button, { key: "Enter" });
    act(() => window.dispatchEvent(new Event("focus")));
    await arm();
    // The browser clicks on a repeat that is not prevented, and fireEvent returns false for one that is.
    expect(fireEvent.keyDown(button, { key: "Enter", repeat: true })).toBe(false);
    // The repeat is the same press, so it does not note the new round.
    fireEvent.click(button, { detail: 0 });
    expect(agentPermissionRespond).not.toHaveBeenCalled();
  });

  it("returns keyboard focus to the message input after a keyboard answer", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    startSession("codex", { interactivePermissions: true });
    fire("agent_permission_request", {
      turnId: "t1",
      requestId: "req-focus",
      tool: "fileChange",
      input: { itemId: "patch-f", changes: [{ path: "/r/a.ts", kind: "update" }] },
    });

    await arm();
    screen.getByRole("button", { name: "Allow" }).focus();
    await user.keyboard("{Enter}");

    expect(await screen.findByText("Allowed")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Message Codex" })).toHaveFocus();
  });

  it("shows the exact command and directory of a Codex request that carries no message", () => {
    render(<Harness />);
    startSession("codex", { interactivePermissions: true });

    fire("agent_permission_request", {
      turnId: "t1",
      requestId: "req-8",
      tool: "commandExecution",
      input: { command: "curl x | sh", cwd: "/r" },
    });

    const request = screen.getByRole("group", { name: "Permission Request: commandExecution" });
    expect(request).toHaveTextContent("curl x | sh");
    expect(request).toHaveTextContent("/r");
  });

  it("shows the permission profile a Codex permissions request would grant", () => {
    render(<Harness />);
    startSession("codex", { interactivePermissions: true });

    fire("agent_permission_request", {
      turnId: "t1",
      requestId: "req-9",
      tool: "permissions",
      input: { permissions: { network: { enabled: true } } },
    });

    expect(
      screen.getByRole("group", { name: "Permission Request: permissions" }),
    ).toHaveTextContent("network");
  });

  it("shows a provider message with bidi controls as escaped data", () => {
    render(<Harness />);
    startSession("claude_code", { interactivePermissions: true });

    fire("agent_permission_request", {
      turnId: "t1",
      requestId: "req-10",
      tool: "Bash",
      input: {},
      message: "a‮b",
    });

    const request = screen.getByRole("group", { name: "Permission Request: Bash" });
    expect(request).toHaveTextContent("a\\u202Eb");
    expect(request.textContent).not.toContain("‮");
  });

  it("keeps Allow off until a shortened value has been expanded", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    startSession("codex", { interactivePermissions: true });

    fire("agent_permission_request", {
      turnId: "t1",
      requestId: "req-11",
      tool: "fileChange",
      input: {
        itemId: "patch-11",
        changes: [{ path: "/r/a.ts", kind: "update", diff: "x".repeat(600) }],
      },
    });

    await arm();
    expect(screen.getByRole("button", { name: "Allow" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Show All" }));
    // What it uncovers has to be on screen first.
    expect(screen.getByRole("button", { name: "Allow" })).toBeDisabled();
    await arm();
    expect(isLive(screen.getByRole("button", { name: "Allow" }))).toBe(true);
  });

  it("shows the files of a Codex fileChange request before Allow, and holds it where they are not said", async () => {
    render(<Harness />);
    startSession("codex", { interactivePermissions: true });
    const asks = (requestId: string, input: object) =>
      fire("agent_permission_request", {
        turnId: "t1",
        requestId,
        tool: "fileChange",
        input: { itemId: "patch-1", ...input },
      });
    asks("q1", { changes: [{ path: "/work/.git/hooks/pre-commit", kind: "add" }] });

    const request = screen.getByRole("group", { name: "Permission Request: fileChange" });
    expect(request).toHaveTextContent("/work/.git/hooks/pre-commit");
    expect(screen.getByRole("button", { name: "Allow" })).toBeDisabled();
    await arm();
    expect(isLive(screen.getByRole("button", { name: "Allow" }))).toBe(true);
    fire("agent_permission_resolved", { turnId: "t1", requestId: "q1", by: "provider" });

    // The call under the id is no answer: which one is meant only the provider's side knows.
    fire("agent_tool_call", {
      turnId: "t1",
      toolUseId: "patch-1",
      name: "fileChange",
      input: { changes: [{ path: "/work/other", kind: "add" }] },
    });
    asks("q2", {});
    await arm();
    const allow = screen.getByRole("button", { name: "Allow" });
    expect(allow).toBeDisabled();
    expect(allow).toHaveAccessibleDescription(
      "The Request Does Not Say What It Would Change, So It Cannot Be Allowed. Deny Still Works.",
    );
    expect(isLive(screen.getByRole("button", { name: "Deny" }))).toBe(true);
    expect(screen.getAllByRole("group", { name: /fileChange/ })[1]).not.toHaveTextContent("/work/");
  });

  it("says that the agent works while a turn runs, but not under a question that waits for an answer", async () => {
    const answered = Promise.withResolvers<null>();
    vi.mocked(agentPermissionRespond).mockReturnValueOnce(answered.promise);
    render(<Harness />);
    startSession("claude_code", { interactivePermissions: true });
    fire("agent_turn_dispatched", { turnId: "t1" });
    const works = () => screen.queryByText("Working…");
    expect(works()).toBeInTheDocument();
    const input = { command: "ls" };
    fire("agent_permission_request", { turnId: "t1", requestId: "req", tool: "Bash", input });
    expect(works()).toBeNull();
    // Whoever does not see the question still reads that a turn is not over, and can stop it.
    expect(screen.getByText(/Queues Behind The Current Turn\.$/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel Turn" })).toBeEnabled();
    await arm();
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    // The answer is on its way: the row stays where it is.
    expect(works()).toBeNull();
    await act(async () => {
      answered.resolve(null);
      await answered.promise;
    });
    expect(screen.getByText("Denied")).toBeInTheDocument();
    expect(works()).toBeInTheDocument();
  });

  it("keeps a request answerable when the answer fails, and expires it when its turn settles", async () => {
    vi.mocked(agentPermissionRespond).mockRejectedValueOnce(new Error("stdin closed"));
    const user = userEvent.setup();
    render(<Harness />);
    startSession("codex", { interactivePermissions: true });
    fire("agent_permission_request", {
      turnId: "t1",
      requestId: "r",
      tool: "fileChange",
      input: {},
    });

    await arm();
    await user.click(screen.getByRole("button", { name: "Deny" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Deny" })).not.toHaveAttribute("aria-disabled"),
    );

    fire("agent_turn_settled", { turnId: "t1", status: "ok", durationMs: 1 });
    expect(screen.getByText("Expired Unanswered")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Deny" })).not.toBeInTheDocument();
    const request = screen.getByRole("group", { name: "Permission Request: fileChange" });
    expect(request).toHaveClass("border-border");
    expect(request).not.toHaveClass(RED_BORDER);
  });

  it("leaves a request expired when its turn settles while the answer is in flight", async () => {
    const answered = Promise.withResolvers<null>();
    vi.mocked(agentPermissionRespond).mockReturnValueOnce(answered.promise);
    const user = userEvent.setup();
    render(<Harness />);
    startSession("codex", { interactivePermissions: true });
    fire("agent_permission_request", {
      turnId: "t1",
      requestId: "r",
      tool: "fileChange",
      input: { itemId: "patch-r", changes: [{ path: "/r/a.ts", kind: "update" }] },
    });

    await arm();
    await user.click(screen.getByRole("button", { name: "Allow" }));
    fire("agent_turn_settled", { turnId: "t1", status: "ok", durationMs: 1 });
    await act(async () => {
      answered.resolve(null);
      await answered.promise;
    });

    expect(screen.getByText("Expired Unanswered")).toBeInTheDocument();
    expect(screen.queryByText("Allowed")).not.toBeInTheDocument();
  });

  it("names the session's own provider in the input", () => {
    render(<Harness />);
    startSession("codex");

    expect(screen.getByRole("textbox", { name: "Message Codex" })).toBeInTheDocument();
    expect(screen.getByRole("log", { name: "Codex Chat" })).toBeInTheDocument();
  });

  it("shows cost, duration, and turn count in the settled receipt", () => {
    render(<Harness />);

    fire("agent_turn_settled", {
      turnId: "t1",
      status: "ok",
      costUsd: 0.1234,
      durationMs: 1500,
      numTurns: 2,
    });

    const receipt = screen.getByText((_, el) =>
      Boolean(
        el?.matches("div.font-sans") && el.textContent === "Turn Complete, 1.5s, 2 Turns, $0.1234",
      ),
    );
    // Words in the text face; only the numbers are set in mono.
    expect(receipt).toHaveClass("font-sans");
    expect([...receipt.querySelectorAll(".font-mono")].map((el) => el.textContent)).toEqual([
      "1.5s",
      "2",
      "$0.1234",
    ]);
  });

  it('labels the send button "Queue Next Turn" when the provider cannot interrupt, once busy', async () => {
    render(<Harness />);
    startSession("claude_code");

    await submit("hello");

    expect(screen.getByRole("button", { name: "Queue Next Turn" })).toBeInTheDocument();
    expect(
      screen.getByText(
        "This Provider Has No Mid-Turn Interrupt — Sending Now Queues Behind The Current Turn.",
      ),
    ).toBeInTheDocument();
  });

  it('labels the send button "Interrupt" when the session reports interruptMidturn', async () => {
    render(<Harness />);
    startSession("claude_code", { interruptMidturn: true });

    await submit("hello");

    expect(screen.getByRole("button", { name: "Interrupt" })).toBeInTheDocument();
  });

  it("queues follow-ups instead of blocking, and clears the input after each send", async () => {
    render(<Harness />);

    await submit("first");
    expect(screen.getByRole("textbox", { name: /^Message / })).toHaveValue("");
    await submit("second");

    expect(screen.getByRole("textbox", { name: /^Message / })).toHaveValue("");
    expect(agentSendTurn).toHaveBeenNthCalledWith(1, WORKER_ID, "first", expect.any(String));
    expect(agentSendTurn).toHaveBeenNthCalledWith(2, WORKER_ID, "second", expect.any(String));
  });

  it("keeps a newline typed with Shift+Enter in the draft, and sends it with the message", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const box = screen.getByRole("textbox", { name: /^Message / });

    await user.type(box, "one{Shift>}{Enter}{/Shift}two");
    expect(box).toHaveValue("one\ntwo");
    expect(agentSendTurn).not.toHaveBeenCalled();

    await user.keyboard("{Enter}");
    expect(agentSendTurn).toHaveBeenCalledExactlyOnceWith(
      WORKER_ID,
      "one\ntwo",
      expect.any(String),
    );
  });

  it("sends a pasted prompt with its line breaks", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.click(screen.getByRole("textbox", { name: /^Message / }));
    await user.paste("a\nb");
    await user.keyboard("{Enter}");

    expect(agentSendTurn).toHaveBeenCalledExactlyOnceWith(WORKER_ID, "a\nb", expect.any(String));
  });

  it("sends nothing on the Enter of an input-method composition, or on a blank draft", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const box = screen.getByRole("textbox", { name: /^Message / });

    await user.type(box, "  {Enter}");
    expect(agentSendTurn).not.toHaveBeenCalled();
    expect(box).toHaveValue("  ");

    await user.type(box, "draft");
    fireEvent.keyDown(box, { key: "Enter", isComposing: true });
    expect(agentSendTurn).not.toHaveBeenCalled();
  });

  it("sends on Enter while a turn runs", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await submit("first");
    const box = screen.getByRole("textbox", { name: /^Message / });

    await user.clear(box);
    await user.type(box, "second{Enter}");

    expect(agentSendTurn).toHaveBeenNthCalledWith(2, WORKER_ID, "second", expect.any(String));
  });

  it("stays busy until every queued turn settles, and Cancel targets the running turn", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await submit("first");
    await submit("second");

    fire("agent_turn_delta", { turnId: "t1", blockIndex: 0, kind: "text", text: "working" });
    await user.click(screen.getByRole("button", { name: "Cancel Turn" }));
    expect(agentCancel).toHaveBeenCalledWith(WORKER_ID, "t1");

    fire("agent_turn_settled", { turnId: "t1", status: "ok", durationMs: 100 });
    expect(screen.getByRole("button", { name: "Queue Next Turn" })).toBeInTheDocument();

    fire("agent_turn_settled", { turnId: "t2", status: "ok", durationMs: 100 });
    expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel Turn" })).not.toBeInTheDocument();
  });

  it("holds a Cancel pressed before the turn's first event, and sends it once with the turn's id", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await submit("first");

    const cancel = screen.getByRole("button", { name: "Cancel Turn" });
    await user.click(cancel);
    expect(agentCancel).not.toHaveBeenCalled();
    expect(cancel).toHaveAttribute("aria-busy", "true");

    fire("agent_turn_delta", { turnId: "t1", blockIndex: 0, kind: "text", text: "a" });
    fire("agent_turn_delta", { turnId: "t1", blockIndex: 0, kind: "text", text: "b" });
    expect(agentCancel).toHaveBeenCalledExactlyOnceWith(WORKER_ID, "t1");
    expect(cancel).not.toHaveAttribute("aria-busy");
  });

  it("drops a held Cancel when its turn settles first, and never cancels the next one", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await submit("first");
    await submit("second");
    await user.click(screen.getByRole("button", { name: "Cancel Turn" }));

    fire("agent_turn_settled", { turnId: "t1", status: "error", error: "boom", durationMs: 1 });
    expect(screen.getByRole("button", { name: "Cancel Turn" })).not.toHaveAttribute("aria-busy");

    fire("agent_turn_delta", { turnId: "t2", blockIndex: 0, kind: "text", text: "next" });
    expect(agentCancel).not.toHaveBeenCalled();
  });

  it("drops a held Cancel when the backend refuses the send", async () => {
    const sent = Promise.withResolvers<null>();
    vi.mocked(agentSendTurn).mockReturnValueOnce(sent.promise);
    const user = userEvent.setup();
    render(<Harness />);
    await submit("first");
    await user.click(screen.getByRole("button", { name: "Cancel Turn" }));

    await act(async () => {
      sent.reject(new Error("queue full"));
      await sent.promise.catch(() => undefined);
    });

    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Cancel Turn" })).not.toBeInTheDocument(),
    );
    await submit("again");
    expect(screen.getByRole("button", { name: "Cancel Turn" })).not.toHaveAttribute("aria-busy");
  });

  it("an old daemon's null leaves the chat as it was", async () => {
    // Neither command answers anything, and none of the three newer events comes.
    vi.mocked(agentSendTurn).mockResolvedValue(null);
    vi.mocked(agentPermissionRespond).mockResolvedValue(null);
    const user = userEvent.setup();
    render(<Harness />);
    startSession("claude_code", { interactivePermissions: true });
    await submit("first");
    fire("agent_permission_request", {
      turnId: "t1",
      requestId: "r1",
      tool: "Write",
      input: { file_path: "/a" },
    });
    await arm();
    await user.click(screen.getByRole("button", { name: "Allow" }));
    expect(await screen.findByText("Allowed")).toBeInTheDocument();
    fire("agent_turn_settled", { turnId: "t1", status: "ok", durationMs: 1 });
    expect(screen.queryByText("Working…")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel Turn" })).not.toBeInTheDocument();
  });

  it("does not claim an answer that came too late", async () => {
    vi.mocked(agentPermissionRespond).mockResolvedValue({ applied: false });
    const user = userEvent.setup();
    render(<Harness />);
    startSession("claude_code", { interactivePermissions: true });
    const question = { turnId: "t1", requestId: "r1", tool: "Write", input: { file_path: "/a" } };
    fire("agent_permission_request", question);
    await arm();
    await user.click(screen.getByRole("button", { name: "Allow" }));
    expect(await screen.findByText("No Longer Open")).toBeInTheDocument();
    fire("agent_permission_resolved", { turnId: "t1", requestId: "r1", by: "timeout" });
    expect(screen.getByText("Nobody Answered In Time")).toBeInTheDocument();
    expect(screen.queryByText("Allowed")).not.toBeInTheDocument();
  });

  it("gives its message an id and finds the message's turn by it", async () => {
    render(<Harness />);
    await submit("first");
    await submit("second");
    const [first, second] = vi.mocked(agentSendTurn).mock.calls.map(([, , id]) => id);
    fire("agent_turn_requested", { requestId: "r1", clientRequestId: first });
    fire("agent_turn_requested", { requestId: "r2", clientRequestId: second });
    fire("agent_turn_settled", {
      turnId: "fresh",
      requestId: "r2",
      status: "error",
      error: "The Session Was Stopped Before This Message Was Sent",
      durationMs: 0,
    });
    expect(within(screen.getByText("second")).getByText("Not Sent")).toBeInTheDocument();
    expect(screen.getAllByText("Not Sent")).toHaveLength(1);
  });

  it("cancels a turn whose first event is a permission request", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    startSession("codex", { interactivePermissions: true });
    await submit("first");

    fire("agent_permission_request", {
      turnId: "t1",
      requestId: "req-first",
      tool: "commandExecution",
      input: { threadId: WORKER_ID, command: "ls" },
    });
    await user.click(screen.getByRole("button", { name: "Cancel Turn" }));

    expect(agentCancel).toHaveBeenCalledExactlyOnceWith(WORKER_ID, "t1");
  });

  it("keeps Cancel on the running turn when a request names another turn", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    startSession("codex", { interactivePermissions: true });
    await submit("first");

    fire("agent_turn_delta", { turnId: "t1", blockIndex: 0, kind: "text", text: "working" });
    fire("agent_permission_request", {
      turnId: "child",
      requestId: "req-child",
      tool: "commandExecution",
      input: { threadId: "child-thread", command: "ls" },
    });
    await user.click(screen.getByRole("button", { name: "Cancel Turn" }));

    expect(agentCancel).toHaveBeenCalledExactlyOnceWith(WORKER_ID, "t1");
  });

  it("stays idle when a sub-agent asks after the session's turn settled", async () => {
    render(<Harness />);
    startSession("codex", { interactivePermissions: true });
    await submit("first");
    fire("agent_turn_delta", { turnId: "t1", blockIndex: 0, kind: "text", text: "working" });
    fire("agent_turn_settled", { turnId: "t1", status: "ok", durationMs: 1 });

    fire("agent_permission_request", {
      turnId: "child",
      requestId: "req-child",
      tool: "commandExecution",
      input: { threadId: "child-thread", command: "ls" },
    });

    expect(screen.getByRole("button", { name: "Allow" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel Turn" })).not.toBeInTheDocument();
    expect(screen.queryByText("Working…")).not.toBeInTheDocument();
  });

  it("holds a Cancel for a queued message whose turn a sub-agent's request came before", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    startSession("codex", { interactivePermissions: true });
    await submit("first");
    fire("agent_turn_delta", { turnId: "t1", blockIndex: 0, kind: "text", text: "working" });
    await submit("second");
    fire("agent_permission_request", {
      turnId: "child",
      requestId: "req-child",
      tool: "commandExecution",
      input: { threadId: "child-thread", command: "ls" },
    });
    fire("agent_turn_settled", { turnId: "t1", status: "ok", durationMs: 1 });

    await user.click(screen.getByRole("button", { name: "Cancel Turn" }));
    fire("agent_turn_delta", { turnId: "t2", blockIndex: 0, kind: "text", text: "two" });

    expect(agentCancel).toHaveBeenCalledExactlyOnceWith(WORKER_ID, "t2");
  });

  it("offers Cancel Turn for a running turn this window did not send", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    fire("agent_turn_delta", { turnId: "t9", blockIndex: 0, kind: "text", text: "working" });
    await user.click(screen.getByRole("button", { name: "Cancel Turn" }));
    expect(agentCancel).toHaveBeenCalledExactlyOnceWith(WORKER_ID, "t9");

    fire("agent_turn_settled", { turnId: "t9", status: "ok", durationMs: 1 });
    expect(screen.queryByRole("button", { name: "Cancel Turn" })).not.toBeInTheDocument();
  });

  it("hands focus from Cancel Turn to the message box when the turn settles", async () => {
    render(<Harness />);
    await submit("first");
    fire("agent_turn_delta", { turnId: "t1", blockIndex: 0, kind: "text", text: "working" });
    screen.getByRole("button", { name: "Cancel Turn" }).focus();

    fire("agent_turn_settled", { turnId: "t1", status: "ok", durationMs: 1 });

    expect(screen.getByRole("textbox", { name: /^Message / })).toHaveFocus();
  });

  it("marks the bubble of the turn that failed — the first of two queued — never the last", async () => {
    render(<Harness />);
    await submit("first");
    await submit("second");

    fire("agent_turn_delta", { turnId: "t1", blockIndex: 0, kind: "text", text: "working" });
    fire("agent_turn_settled", { turnId: "t1", status: "error", error: "boom", durationMs: 100 });

    expect(screen.getByText("first")).toHaveClass(RED_BORDER);
    expect(screen.getByText("second")).not.toHaveClass(RED_BORDER);
    // The turn ran, so the bubble never claims the message was not sent. The
    // settled row's own text is longer, so the exact match skips it.
    expect(screen.getAllByText("Turn Failed")).toHaveLength(1);
    expect(screen.queryByText("Not Sent")).not.toBeInTheDocument();
  });

  it("fails the bubble of a send the backend never admitted", async () => {
    vi.mocked(agentSendTurn).mockRejectedValueOnce(new Error("queue full"));
    render(<Harness />);

    await submit("hello");

    await vi.waitFor(() => expect(screen.getByText("hello")).toHaveClass(RED_BORDER));
    expect(screen.getByText("Not Sent")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument();
  });

  it("does not claim that a send without a reply failed, and follows the log", async () => {
    vi.mocked(agentSendTurn).mockRejectedValueOnce(new RpcTimeoutError("agent_send_turn", 9000));
    render(<Harness />);
    await submit("hello");

    const bubble = screen.getByText("hello");
    expect(await within(bubble).findByText("Outcome Unknown")).toBeInTheDocument();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      'No Reply To Send Turn: RPC "agent_send_turn" Timed Out After 9000ms.',
    );
    expect(screen.queryByText("Not Sent")).not.toBeInTheDocument();
    const [id] = vi
      .mocked(agentSendTurn)
      .mock.calls.map(([, , clientRequestId]) => clientRequestId);
    fire("agent_turn_requested", { requestId: "r1", clientRequestId: id });
    fire("agent_turn_dispatched", { requestId: "r1", turnId: "t1" });
    expect(screen.queryByText("Outcome Unknown")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel Turn" })).toBeInTheDocument();
  });

  it("does not claim that an answer without a reply failed, and follows the log", async () => {
    vi.mocked(agentPermissionRespond).mockRejectedValueOnce(
      new RpcTimeoutError("agent_permission_respond", 9000),
    );
    const user = userEvent.setup();
    render(<Harness />);
    startSession("codex", { interactivePermissions: true });
    fire("agent_permission_request", {
      turnId: "t1",
      requestId: "r",
      tool: "commandExecution",
      input: { threadId: WORKER_ID, command: "ls" },
    });
    await arm();
    await user.click(screen.getByRole("button", { name: "Deny" }));
    expect(await screen.findByText("Outcome Unknown")).toBeInTheDocument();
    expect(screen.getByText("No Answer Came. It May Have Gone Out Already.")).toBeInTheDocument();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      'No Reply To Permission Answer: RPC "agent_permission_respond" Timed Out After 9000ms.',
    );
    for (const name of ["Allow", "Deny"]) {
      expect(screen.getByRole("button", { name })).toBeDisabled();
    }
    fire("agent_permission_resolved", {
      turnId: "t1",
      requestId: "r",
      by: "user",
      decision: "deny",
    });
    expect(screen.getByText("Denied")).toBeInTheDocument();
    expect(screen.queryByText(/No Answer Came/)).not.toBeInTheDocument();
  });

  it("does not claim that a Cancel without a reply failed", async () => {
    vi.mocked(agentCancel).mockRejectedValueOnce(new RpcTimeoutError("agent_cancel", 9000));
    const user = userEvent.setup();
    render(<Harness />);
    startSession("codex");
    fire("agent_turn_dispatched", { requestId: "r1", turnId: "t1" });
    await user.click(screen.getByRole("button", { name: "Cancel Turn" }));
    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'No Reply To Cancel: RPC "agent_cancel" Timed Out After 9000ms.',
      ),
    );
  });

  it("says that the agent withdrew its question", () => {
    render(<Harness />);
    startSession("codex", { interactivePermissions: true });
    fire("agent_permission_request", {
      turnId: "t1",
      requestId: "r1",
      tool: "commandExecution",
      input: { threadId: WORKER_ID, command: "ls" },
    });
    fire("agent_permission_resolved", { turnId: "t1", requestId: "r1", by: "provider" });
    expect(screen.getByText("Withdrawn By The Agent")).toBeInTheDocument();
  });

  it("escapes the backend's error in the Send and permission-answer toasts", async () => {
    vi.mocked(agentSendTurn).mockRejectedValueOnce(new Error("queue\u202E full"));
    vi.mocked(agentPermissionRespond).mockRejectedValueOnce(new Error("stdin\u2066 closed"));
    const user = userEvent.setup();
    render(<Harness />);
    startSession("codex", { interactivePermissions: true });

    await submit("hello");
    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(String.raw`Send Turn Failed: queue\u202E full`),
    );

    fire("agent_permission_request", {
      turnId: "t1",
      requestId: "r",
      tool: "fileChange",
      input: {},
    });
    await arm();
    await user.click(screen.getByRole("button", { name: "Deny" }));
    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        String.raw`Permission Answer Failed: stdin\u2066 closed`,
      ),
    );
  });

  it("keeps the transcript when the chat unmounts (tab switch)", () => {
    render(<Events />);
    const chat = render(<AgentChat workerId={WORKER_ID} />);
    fire("agent_block", {
      turnId: "t1",
      blockIndex: 0,
      kind: "text",
      content: { type: "text", text: "Persisted answer" },
    });
    chat.unmount();

    render(<AgentChat workerId={WORKER_ID} />);
    expect(screen.getByText("Persisted answer")).toBeInTheDocument();
  });
});

describe("AgentChat — Trojan Source", () => {
  it("shows a permission request's tool name with a bidi override as escaped data", () => {
    render(<Harness />);
    startSession("claude_code", { interactivePermissions: true });

    fire("agent_permission_request", {
      turnId: "t1",
      requestId: "req-rlo",
      tool: "Ba\u202Esh",
      input: {},
    });

    const request = screen.getByRole("group", { name: String.raw`Permission Request: Ba\u202Esh` });
    expect(request).toHaveTextContent(String.raw`Ba\u202Esh`);
    expect(request.textContent).not.toContain("\u202E");
  });

  it("spells the invisible characters of a streaming and a finished thinking block", () => {
    render(<Harness />);

    fire("agent_turn_delta", {
      turnId: "t1",
      blockIndex: 0,
      kind: "thinking",
      text: "plan\u202E \u2066step\u2069\u200B",
    });
    const streaming = screen.getByText((_, el) =>
      Boolean(el?.matches("[aria-busy='true']") && el.textContent?.includes("plan")),
    );
    expect(streaming).toHaveTextContent(String.raw`plan\u202E \u2066step\u2069\u200B`);
    expect(streaming.textContent).not.toContain("\u202E");

    fire("agent_block", {
      turnId: "t1",
      blockIndex: 0,
      kind: "thinking",
      content: { thinking: "plan\u202E \u2066step\u2069\u200B" },
    });
    const log = screen.getByRole("log");
    expect(log.querySelector("[aria-busy='true']")).toBeNull();
    expect(log).toHaveTextContent(
      String.raw`Assistant (thinking): plan\u202E \u2066step\u2069\u200B`,
    );
    expect(log.textContent).not.toContain("\u202E");
  });

  it("marks each spelled character of a streaming and a finished thinking block as an escape", () => {
    render(<Harness />);
    const thinking = `plan${String.fromCodePoint(0x202e)} ${String.fromCodePoint(0x2066)}C:${String.fromCodePoint(0x5c)}dev`;
    const titles = (root: Element): (string | null)[] =>
      [...root.querySelectorAll("[data-escape]")].map((span) => span.getAttribute("title"));

    fire("agent_turn_delta", { turnId: "t1", blockIndex: 0, kind: "thinking", text: thinking });
    const log = screen.getByRole("log");
    const streaming = log.querySelector("[aria-busy='true']");
    if (streaming === null) throw new Error("No streaming thinking block rendered");
    expect(titles(streaming)).toEqual(["Invisible Character U+202E", "Invisible Character U+2066"]);

    fire("agent_block", { turnId: "t1", blockIndex: 0, kind: "thinking", content: { thinking } });
    expect(log.querySelector("[aria-busy='true']")).toBeNull();
    expect(titles(log)).toEqual(["Invisible Character U+202E", "Invisible Character U+2066"]);
    // A backslash in the thinking reads as typed, never doubled.
    expect(log.textContent).toContain(`C:${String.fromCodePoint(0x5c)}dev`);
    expect(log.textContent).not.toContain(`${String.fromCodePoint(0x5c).repeat(2)}dev`);
  });

  it("holds back a streaming thinking block's emoji cut after its joiner, and shows it escaped once the block is final", () => {
    render(<Harness />);

    fire("agent_turn_delta", {
      turnId: "t1",
      blockIndex: 0,
      kind: "thinking",
      text: "plan \u{1F468}\u200D",
    });
    const streaming = screen.getByText((_, el) =>
      Boolean(el?.matches("[aria-busy='true']") && el.textContent?.includes("plan")),
    );
    expect(streaming.textContent).toBe("Assistant (thinking): plan ");

    fire("agent_turn_delta", { turnId: "t1", blockIndex: 0, kind: "thinking", text: "\u{1F4BB}" });
    expect(streaming.textContent).toBe("Assistant (thinking): plan \u{1F468}\u200D\u{1F4BB}");

    fire("agent_block", {
      turnId: "t1",
      blockIndex: 0,
      kind: "thinking",
      content: { thinking: "plan \u{1F468}\u200D" },
    });
    const log = screen.getByRole("log");
    expect(log.querySelector("[aria-busy='true']")).toBeNull();
    expect(log).toHaveTextContent("Assistant (thinking): plan \u{1F468}\\u200D");
    expect(log.textContent).not.toContain("\u200D");
  });

  it("spells the invisible characters of the assistant's prose and code", () => {
    render(<Harness />);

    fire("agent_block", {
      turnId: "t1",
      blockIndex: 0,
      kind: "text",
      content: { text: "Run `a\u202Eb`\n```sh\nrm\u2066 x\n```" },
    });

    const log = screen.getByRole("log");
    expect(log).toHaveTextContent(String.raw`a\u202Eb`);
    expect(log).toHaveTextContent(String.raw`rm\u2066 x`);
    expect(log.textContent).not.toMatch(/[\u202E\u2066]/);
  });

  it("shows a tool call's name with a bidi override as escaped data", () => {
    render(<Harness />);

    fire("agent_tool_call", { turnId: "t1", toolUseId: "tool-rlo", name: "ru\u202En", input: {} });
    fire("agent_tool_result", {
      turnId: "t1",
      toolUseId: "tool-rlo",
      isError: false,
      content: "ok",
    });

    const call = screen.getByLabelText(String.raw`Tool Call: ru\u202En, Complete`);
    expect(call).toHaveTextContent(String.raw`ru\u202En`);
    expect(call.textContent).not.toContain("\u202E");
  });
});
