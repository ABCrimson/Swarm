// WorkerAIPanel: the Inject Instruction dialog (a native modal <dialog>:
// showModal, the backdrop handler's press-and-release rule, the instruction
// reaches the chat engine exactly once; Escape and real backdrop presses are
// proved in Chromium and WebKit by #components/ui/dialog.browser.test.tsx)
// and, on a transport without `localAiChat` (the build:web
// page), the desktop-only notice in place of the webview chat's model
// selector, Inject Instruction and Queue buttons and instruction input; with a
// provider session, the badge names the model that answers, and the chat stays
// when that session ends.

import "#test/top-layer-shim";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { WorkerAIPanel } from "#components/ai/WorkerAIPanel";
import { injectInstruction } from "#lib/ai-chat";
import { useAgentSessionStore } from "#store/agent-sessions";

vi.mock(import("#components/worker/WorkerTerminal"), () => ({ WorkerTerminal: () => <></> }));
vi.mock(import("#components/layout/SplitPane"), () => ({
  SplitPane: ({ primary, secondary }: { primary: React.ReactNode; secondary: React.ReactNode }) => (
    <>
      {primary}
      {secondary}
    </>
  ),
}));
/** `true` makes the active transport report no webview AI chat (the `build:web` page). */
const web = vi.hoisted(() => ({ on: false }));
vi.mock(import("#lib/tauri"), async (importOriginal) => ({
  ...(await importOriginal()),
  hasCapability: () => !web.on,
}));
vi.mock(import("#lib/ai-chat"), async (importOriginal) => ({
  ...(await importOriginal()),
  injectInstruction: vi.fn(() => "sent" as const),
}));

beforeEach(() => {
  web.on = false;
});

describe("WorkerAIPanel inject dialog", () => {
  it("opens as a modal dialog and injects the instruction once", async () => {
    const user = userEvent.setup();
    render(<WorkerAIPanel workerId="w1" />);

    await user.click(screen.getByRole("button", { name: "Inject Instruction" }));
    const dialog = screen.getByRole("dialog", { name: "Inject Mid-Conversation Instruction" });
    expect(dialog).toHaveAttribute("open");

    await user.type(screen.getByRole("textbox", { name: "Instruction" }), "Be brief");
    await user.click(screen.getByRole("button", { name: "Inject" }));

    expect(injectInstruction).toHaveBeenCalledExactlyOnceWith("w1", "Be brief");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("sizes the instruction box to its content between a minimum and a maximum", async () => {
    const user = userEvent.setup();
    render(<WorkerAIPanel workerId="w1" />);

    await user.click(screen.getByRole("button", { name: "Inject Instruction" }));
    const box = screen.getByRole("textbox", { name: "Instruction" });

    expect(box).toHaveClass("[field-sizing:content]", "min-h-20", "max-h-60", "h-auto");
    expect(box.style.minHeight).toBe("");
  });

  it("closes on a backdrop click, where `closedby` is missing", async () => {
    const user = userEvent.setup();
    render(<WorkerAIPanel workerId="w1" />);

    await user.click(screen.getByRole("button", { name: "Inject Instruction" }));
    const dialog = screen.getByRole("dialog", { name: "Inject Mid-Conversation Instruction" });
    // A backdrop click targets the dialog at a point outside its box.
    act(() => {
      dialog.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, clientX: -1, clientY: -1 }),
      );
      dialog.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: -1, clientY: -1 }));
    });

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(injectInstruction).not.toHaveBeenCalled();
  });

  it("stays open, keeping the draft, when a press inside the dialog is released on the backdrop", async () => {
    const user = userEvent.setup();
    render(<WorkerAIPanel workerId="w1" />);

    await user.click(screen.getByRole("button", { name: "Inject Instruction" }));
    const dialog = screen.getByRole("dialog", { name: "Inject Mid-Conversation Instruction" });
    const box = screen.getByRole("textbox", { name: "Instruction" });
    await user.type(box, "keep me");
    // A drag-select from the textarea that ends outside the dialog.
    act(() => {
      box.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, clientX: 10, clientY: 10 }),
      );
      dialog.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: -1, clientY: -1 }));
    });

    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Instruction" })).toHaveValue("keep me");
  });
});

describe("WorkerAIPanel with an agent session", () => {
  it("keeps the ended agent's chat, and offers no webview chat beside it", () => {
    const { setSession, applyEvent, endSession, removeSession } = useAgentSessionStore.getState();
    const workerId = "11111111-2222-4333-8444-555555555555";
    setSession(workerId, {
      workerId,
      provider: "codex",
      sessionKey: "thread",
      model: "model-a",
      cwd: "/repo",
      capabilities: {
        partialDeltas: true,
        resume: true,
        nativeCost: false,
        permissionModes: [],
        cancelGranularity: "graceful",
        interruptMidturn: false,
        worktreeAware: true,
        interactivePermissions: true,
      },
    });
    applyEvent({
      type: "agent_block",
      seq: 1,
      payload: {
        workerId,
        turnId: "t1",
        blockIndex: 0,
        kind: "text",
        content: { type: "text", text: "All green." },
      },
    });
    onTestFinished(() => act(() => removeSession(workerId)));
    render(<WorkerAIPanel workerId={workerId} />);

    act(() => endSession(workerId, 2));

    expect(screen.getByRole("log", { name: "Codex Chat" })).toHaveTextContent("All green.");
    expect(screen.queryByRole("button", { name: "Inject Instruction" })).not.toBeInTheDocument();
  });

  it("names the model that answers on the badge", () => {
    const { setSession, changeModel, removeSession } = useAgentSessionStore.getState();
    setSession("w1", {
      workerId: "w1",
      provider: "codex",
      sessionKey: "thread",
      model: "model-a",
      cwd: "/repo",
      capabilities: {
        partialDeltas: true,
        resume: true,
        nativeCost: false,
        permissionModes: [],
        cancelGranularity: "graceful",
        interruptMidturn: false,
        worktreeAware: true,
        interactivePermissions: true,
      },
    });
    onTestFinished(() => act(() => removeSession("w1")));
    render(<WorkerAIPanel workerId="w1" />);
    expect(screen.getByTitle("Codex, model-a")).toBeInTheDocument();

    act(() =>
      changeModel({
        workerId: "w1",
        turnId: "t1",
        from: "model-a",
        to: "model-b",
        scope: "turn",
        reason: "highRiskCyberActivity",
      }),
    );
    expect(screen.getByTitle("Codex, model-b")).toBeInTheDocument();
  });
});

describe("WorkerAIPanel without the webview AI chat (the browser build)", () => {
  it("replaces the webview chat controls with the desktop-only notice", () => {
    web.on = true;
    render(<WorkerAIPanel workerId="w1" />);

    expect(screen.getByText("Available In The Desktop App Only")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Inject Instruction" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Queue" })).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^AI Model:/ })).not.toBeInTheDocument();
  });
});
