// AIChat renders a worker's thread from #store/message-history while the
// turn runs in #lib/ai-chat — so the conversation, and a turn still in
// flight, survive the component unmounting (a tab switch).

import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { getDefaultStore } from "jotai";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AIChat } from "#components/ai/AIChat";
import { cancelChatTurn, isChatTurnRunning } from "#lib/ai-chat";
import { type ChatResponse, streamMessage } from "#lib/anthropic";
import { agentTurnStarted } from "#lib/tauri";
import { executeTool, resetToolApprovals } from "#lib/tools";
import { useAiStore } from "#store/ai";
import { type ChatMessage, EMPTY_THREAD, useMessageHistoryStore } from "#store/message-history";
import { selectedModelAtom } from "#store/ui";

vi.mock(import("#lib/anthropic"), async (importOriginal) => ({
  ...(await importOriginal()),
  streamMessage: vi.fn(),
}));
/** `true` makes the active transport report no webview AI chat (the `build:web` page). */
const web = vi.hoisted(() => ({ on: false }));
vi.mock(import("#lib/tauri"), async (importOriginal) => ({
  ...(await importOriginal()),
  agentTurnStarted: vi.fn(),
  hasCapability: () => !web.on,
}));

const W = "worker-1";

function reply(text: string): ChatResponse {
  return {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-opus-5-6",
    content: [{ type: "text", text, citations: null }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  } as ChatResponse;
}

/** Streams `text`, then waits for `release` before finishing. */
function scriptReply(text: string) {
  const { promise, resolve } = Promise.withResolvers<void>();
  vi.mocked(streamMessage).mockImplementationOnce(async function* (_params, signal) {
    yield { type: "text", content: text };
    await new Promise<void>((res, rej) => {
      signal?.addEventListener("abort", () => rej(signal.reason));
      void promise.then(res);
    });
    return reply(text);
  });
  return resolve;
}

async function send(text: string): Promise<void> {
  const user = userEvent.setup();
  await user.type(screen.getByRole("textbox", { name: /^Message Claude/ }), text);
  await user.keyboard("{Enter}");
}

beforeEach(() => {
  web.on = false;
  cancelChatTurn(W);
  useMessageHistoryStore.setState(useMessageHistoryStore.getInitialState(), true);
  useAiStore.setState(useAiStore.getInitialState(), true);
  getDefaultStore().set(selectedModelAtom, "opus");
  vi.mocked(agentTurnStarted).mockResolvedValue(1);
  vi.mocked(streamMessage).mockReset();
});

afterEach(() => {
  resetToolApprovals();
});

describe("AIChat", () => {
  it("names the model that answered a refusal fallback", () => {
    useMessageHistoryStore.setState({
      threads: new Map([
        [
          W,
          {
            ...EMPTY_THREAD,
            messages: [
              {
                id: "77777777-8888-4999-8aaa-bbbbbbbbbbbb",
                role: "assistant",
                content: "Answer",
                timestamp: "2026-11-04T09:30:00.000Z",
                servedBy: "claude-haiku",
              },
            ],
          },
        ],
      ]),
    });
    render(<AIChat workerId={W} />);

    expect(
      screen.getByText(/, Answered By claude-haiku \(Refusal Fallback\)$/),
    ).toBeInTheDocument();
  });

  it("shows a call that a stopped turn left without a result as not run, not as running", () => {
    const call = { id: "toolu_1", name: "run_command", input: {} };
    const message: ChatMessage = {
      id: "77777777-8888-4999-8aaa-bbbbbbbbbbbb",
      role: "assistant",
      content: "",
      timestamp: "2026-11-04T09:30:00.000Z",
      toolCalls: [call],
      notice: { tone: "info", text: "Cancelled" },
    };
    useMessageHistoryStore.setState({
      threads: new Map([[W, { ...EMPTY_THREAD, messages: [message] }]]),
    });
    render(<AIChat workerId={W} />);
    expect(screen.getByLabelText("Tool Call: run_command, Not Run")).toBeInTheDocument();
    expect(screen.queryByLabelText(/Executing/)).toBeNull();
  });

  it("spells the invisible characters of thinking, a notice and the thread's error", () => {
    useMessageHistoryStore.setState({
      threads: new Map([
        [
          W,
          {
            ...EMPTY_THREAD,
            messages: [
              {
                id: "77777777-8888-4999-8aaa-bbbbbbbbbbbc",
                role: "assistant",
                content: "",
                thinking: "plan\u202E \u2066x\u2069",
                notice: { tone: "error", text: "refusal: line\u202E\nnext" },
                timestamp: "2026-11-04T09:30:00.000Z",
              },
            ],
            error: "Failed\u202E\r\nagain",
          },
        ],
      ]),
    });
    const { container } = render(<AIChat workerId={W} />);

    expect(container).toHaveTextContent(String.raw`plan\u202E \u2066x\u2069`);
    expect(container).toHaveTextContent(String.raw`refusal: line\u202E\nnext`);
    expect(screen.getByRole("alert").textContent).toBe(String.raw`Failed\u202E\r\nagain`);
    expect(container.textContent).not.toMatch(/[\u202E\u2066\u2069]/);
  });

  it("marks each spelled character of thinking as an escape, and nothing else", () => {
    useMessageHistoryStore.setState({
      threads: new Map([
        [
          W,
          {
            ...EMPTY_THREAD,
            messages: [
              {
                id: "77777777-8888-4999-8aaa-bbbbbbbbbbbd",
                role: "assistant",
                content: "",
                thinking: "plan\u202E \u2066x\u2069 C:\\Users\\dev",
                timestamp: "2026-11-04T09:30:00.000Z",
              },
            ],
          },
        ],
      ]),
    });
    const { container } = render(<AIChat workerId={W} />);

    const marked = [...container.querySelectorAll("[data-escape]")];
    expect(marked.map((span) => span.textContent)).toEqual([
      String.raw`\u202E`,
      String.raw`\u2066`,
      String.raw`\u2069`,
    ]);
    expect(marked.map((span) => span.getAttribute("title"))).toEqual([
      "Invisible Character U+202E",
      "Invisible Character U+2066",
      "Invisible Character U+2069",
    ]);
    // A backslash in the thinking reads as typed, never doubled.
    expect(container).toHaveTextContent(String.raw`x\u2069 C:\Users\dev`);
  });

  it("offers no message box when the transport has no webview AI chat", () => {
    web.on = true;
    render(<AIChat workerId={W} />);

    expect(screen.getByText("Available In The Desktop App Only")).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Send" })).not.toBeInTheDocument();
  });

  it("keeps the transcript and the running turn across an unmount (tab switch)", async () => {
    const release = scriptReply("Hello there");
    const { unmount } = render(<AIChat workerId={W} />);

    await send("hi");
    const log = screen.getByRole("log", { name: /^AI Chat With Claude/ });
    await within(log).findByText("Hello there");

    unmount();
    expect(isChatTurnRunning(W)).toBe(true);
    await act(async () => release());
    await vi.waitFor(() => expect(isChatTurnRunning(W)).toBe(false));

    render(<AIChat workerId={W} />);
    const remounted = screen.getByRole("log");
    expect(within(remounted).getByText("hi")).toBeInTheDocument();
    expect(within(remounted).getByText("Hello there")).toBeInTheDocument();
  });

  it("renders exactly one assistant bubble per reply under StrictMode", async () => {
    const release = scriptReply("Only once");
    render(
      <StrictMode>
        <AIChat workerId={W} />
      </StrictMode>,
    );

    await send("hi");
    await act(async () => release());
    await vi.waitFor(() => expect(isChatTurnRunning(W)).toBe(false));

    expect(screen.getAllByText("Only once")).toHaveLength(1);
    expect(useMessageHistoryStore.getState().getMessages(W)).toHaveLength(2);
  });

  it("keeps keyboard focus on the button when Send becomes Stop", async () => {
    scriptReply("Streaming…");
    const user = userEvent.setup();
    render(<AIChat workerId={W} />);

    await user.type(screen.getByRole("textbox", { name: /Message/ }), "hi");
    screen.getByRole("button", { name: "Send" }).focus();
    await user.keyboard("{Enter}");

    const stop = await screen.findByRole("button", { name: "Stop" });
    expect(stop).toHaveFocus();
    await user.click(stop);
    await vi.waitFor(() => expect(isChatTurnRunning(W)).toBe(false));
  });

  it("Stop cancels the running turn and clears the input on send", async () => {
    scriptReply("Streaming…");
    render(<AIChat workerId={W} />);

    await send("hi");
    expect(screen.getByRole("textbox", { name: /Message/ })).toHaveValue("");
    await userEvent.setup().click(await screen.findByRole("button", { name: "Stop" }));
    await vi.waitFor(() => expect(isChatTurnRunning(W)).toBe(false));

    expect(await screen.findByText("Cancelled")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
  });

  it("holds back a streamed emoji cut after its joiner, and shows it escaped once Stop ends the turn", async () => {
    vi.mocked(streamMessage).mockImplementationOnce(async function* (_params, signal) {
      yield { type: "thinking", content: "", thinking: "plan \u{1F468}\u200D" };
      yield { type: "text", content: "Hi \u{1F468}\u200D" };
      await new Promise<void>((_, rej) => {
        signal?.addEventListener("abort", () => rej(signal.reason));
      });
      return reply("unreachable");
    });
    const { container } = render(<AIChat workerId={W} />);

    await send("hi");
    const live = await screen.findByText((_, el) =>
      Boolean(el?.matches("[aria-busy='true']") && el.textContent?.includes("plan")),
    );
    expect(live.textContent).toBe("Assistant: Thinkingplan Hi ");
    expect(live.textContent).not.toMatch(/\u{1F468}|\\u200D/u);

    await userEvent.setup().click(screen.getByRole("button", { name: "Stop" }));
    await vi.waitFor(() => expect(isChatTurnRunning(W)).toBe(false));

    expect(await screen.findByText("Cancelled")).toBeInTheDocument();
    expect(container).toHaveTextContent("plan \u{1F468}\\u200D");
    expect(container).toHaveTextContent("Hi \u{1F468}\\u200D");
    expect(container.textContent).not.toContain("\u200D");
  });

  it("announces a failed request as an alert", async () => {
    vi.mocked(streamMessage).mockImplementationOnce(async function* () {
      yield* [];
      throw new Error("boom");
    });
    render(<AIChat workerId={W} />);

    await send("hi");

    expect(await screen.findByRole("alert")).toHaveTextContent("boom");
  });

  it("keeps the draft on the Enter an input method handled, even once the composition has ended", async () => {
    const user = userEvent.setup();
    vi.mocked(streamMessage).mockImplementationOnce(async function* () {
      yield { type: "text", content: "ok" };
      return reply("ok");
    });
    render(<AIChat workerId={W} />);
    const box = screen.getByRole("textbox", { name: /^Message Claude/ });
    await user.type(box, "draft");

    fireEvent.keyDown(box, { key: "Enter", keyCode: 229, isComposing: false });
    expect(useMessageHistoryStore.getState().getMessages(W)).toHaveLength(0);
    expect(box).toHaveValue("draft");

    await user.keyboard("{Enter}");
    expect(await screen.findByText("draft")).toBeInTheDocument();
  });

  it("New Chat forgets the conversation and leaves keyboard focus on the message box", async () => {
    const release = scriptReply("Answer");
    render(<AIChat workerId={W} />);
    await send("hi");
    await act(async () => release());
    await vi.waitFor(() => expect(isChatTurnRunning(W)).toBe(false));

    screen.getByRole("button", { name: "New Chat" }).focus();
    await userEvent.setup().keyboard("{Enter}");

    expect(screen.queryByText("Answer")).not.toBeInTheDocument();
    expect(screen.getByText("Send A Message To Start Chatting")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: /^Message Claude/ })).toHaveFocus();
  });

  it("returns focus to the message box after the last tool approval is answered from the keyboard", async () => {
    const user = userEvent.setup();
    render(<AIChat workerId={W} />);
    const call = executeTool(
      "read_file",
      { path: "/home/u/a.txt" },
      { originWorker: W, causeSeq: 1 },
    );

    // A shown call is armed after 500 ms.
    const deny = await screen.findByRole("button", { name: "Deny" });
    await vi.waitFor(() => expect(deny).toBeEnabled(), { timeout: 2000 });
    deny.focus();
    await user.keyboard("{Enter}");

    expect((await call).success).toBe(false);
    expect(screen.getByRole("textbox", { name: /^Message Claude/ })).toHaveFocus();
  });

  it("moves focus to the next waiting call's arguments, not the message box, while one remains", async () => {
    const user = userEvent.setup();
    render(<AIChat workerId={W} />);
    const prov = { originWorker: W, causeSeq: 1 };
    const first = executeTool("read_file", { path: "/home/u/a.txt" }, prov);
    void executeTool("read_file", { path: "/home/u/b.txt" }, prov);

    const deny = await screen.findByRole("button", { name: "Deny" });
    await vi.waitFor(() => expect(deny).toBeEnabled(), { timeout: 2000 });
    deny.focus();
    await user.keyboard("{Enter}");

    expect((await first).success).toBe(false);
    expect(screen.getByRole("group", { name: "read_file Arguments" })).toHaveFocus();
    expect(screen.getByRole("group", { name: "Tool Approval" })).toHaveTextContent("/home/u/b.txt");
  });
});
