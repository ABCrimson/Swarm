import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ThreadComposer } from "#components/thread/ThreadComposer";
import type { AgentSessionList } from "#lib/agent-events";
import { agentCancel, agentSendTurn } from "#lib/tauri";
import { NO_FACTS, type ThreadRow } from "#lib/thread/threads";
import { RpcConnectionLostError } from "#lib/transport";
import { useAgentSessionStore } from "#store/agent-sessions";
import { useCompose } from "#store/compose";
import { THREADS, threadRecording } from "#test/threads-fixture";

vi.mock("#lib/tauri", async (original) => ({
  ...(await original<typeof import("#lib/tauri")>()),
  agentSendTurn: vi.fn(),
  agentCancel: vi.fn(),
}));

const ID = "11111111-2222-4333-8444-555555555555";
const idle: ThreadRow = {
  id: ID,
  title: "Tides",
  titleFrom: "worker",
  kind: "agent",
  status: { kind: "idle", since: 0 },
  unheard: false,
  family: "idle",
  parent: null,
  children: [],
  repoRoot: null,
  worktreePath: null,
  branch: null,
  inHome: false,
  baseCommit: null,
  provider: "claude_code",
  model: null,
  tier: null,
  open: null,
  lastSeq: 0,
  lastAt: 0,
  facts: NO_FACTS,
};

const view = (thread = idle, cost = "$0.20 So Far") => (
  <main data-tile={thread.id}>
    <ThreadComposer thread={thread} cost={cost} onGoOn={vi.fn()} />
  </main>
);
const box = () => screen.getByRole("textbox", { name: "Message" });
const bubbles = () =>
  useAgentSessionStore
    .getState()
    .transcripts.get(ID)
    ?.items.flatMap((item) => (item.kind === "user" ? [[item.text, item.failure]] : []));

describe("ThreadComposer", () => {
  beforeEach(() => {
    localStorage.clear();
    useCompose.setState({ drafts: new Map(), refusals: new Map(), queues: new Map() });
    useAgentSessionStore.setState(useAgentSessionStore.getInitialState(), true);
    vi.mocked(agentSendTurn).mockReset().mockResolvedValue({ requestId: "r", seq: 1 });
    vi.mocked(agentCancel).mockReset().mockResolvedValue(undefined);
  });

  it("sends with Enter, starts a line with Shift+Enter, and empties the box", async () => {
    const user = userEvent.setup();
    render(view());
    await user.type(box(), "First{Shift>}{Enter}{/Shift}Second{Enter}");
    expect(vi.mocked(agentSendTurn).mock.calls).toEqual([
      [ID, "First\nSecond", expect.any(String)],
    ]);
    // The log names this window's own copy by the id that went with it.
    const [row] = useAgentSessionStore.getState().transcripts.get(ID)?.items ?? [];
    expect(vi.mocked(agentSendTurn).mock.lastCall?.[2]).toBe(row?.id);
    // The reply names the message, whose own row of the log may never come here.
    const items = () => useAgentSessionStore.getState().transcripts.get(ID)?.items;
    await waitFor(() => expect(items()?.[0]).toMatchObject({ id: row?.id, requestId: "r" }));
    expect(box()).toHaveValue("");
    expect(bubbles()).toEqual([["First\nSecond", null]]);
  });

  it("sends nothing for an empty box, a composed character or an Enter that is held down", async () => {
    const user = userEvent.setup();
    render(view());
    await user.type(box(), "  {Enter}");
    await user.type(box(), "Text");
    // The Enter that answered a question a moment ago is still down when the box takes the focus.
    fireEvent.keyDown(box(), { key: "Enter", repeat: true });
    fireEvent.keyDown(box(), { key: "Enter", isComposing: true });
    fireEvent.keyDown(box(), { key: "Enter", keyCode: 229 });
    expect(agentSendTurn).not.toHaveBeenCalled();
    expect(box()).toHaveValue("  Text");
  });

  it("gives a refused message back and says why, above what was typed since", async () => {
    let refuse = (_: Error): void => {};
    vi.mocked(agentSendTurn).mockReturnValue(new Promise((_, reject) => (refuse = reject)));
    const user = userEvent.setup();
    render(view());
    await user.type(box(), "First{Enter}Second");
    refuse(new Error("No Such Session"));
    expect(await screen.findByText("Not Sent. No Such Session")).toBeVisible();
    expect(box()).toHaveValue("First\n\nSecond");
    expect(box()).toHaveAccessibleDescription("Not Sent. No Such Session");
    expect(bubbles()).toEqual([["First", "unsent"]]);
  });

  it("does not say that a message was not sent whose reply was lost, nor give it back", async () => {
    vi.mocked(agentSendTurn).mockRejectedValueOnce(new RpcConnectionLostError("agent_send_turn"));
    const user = userEvent.setup();
    render(view());
    await user.type(box(), "First{Enter}");
    expect(bubbles()).toEqual([["First", "unknown"]]);
    expect(box()).toHaveValue("");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps one draft for each thread", async () => {
    const user = userEvent.setup();
    const other = { ...idle, id: "22222222-2222-4333-8444-555555555555" };
    const { rerender, unmount } = render(view());
    await user.type(box(), "Mine");
    rerender(view(other));
    expect(box()).toHaveValue("");
    await user.type(box(), "Other");
    rerender(view());
    expect(box()).toHaveValue("Mine");
    unmount();
    render(view(other));
    expect(box()).toHaveValue("Other");
  });

  it("offers Stop while a turn runs, for that turn only", async () => {
    const user = userEvent.setup();
    const { rerender } = render(view());
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    const payload = {
      workerId: ID,
      turnId: "turn-7",
      blockIndex: 0,
      kind: "text",
      content: { type: "text", text: "Hello" },
    };
    useAgentSessionStore.getState().applyEvent({ type: "agent_block", seq: 9, payload });
    rerender(view());
    await user.click(await screen.findByRole("button", { name: "Stop" }));
    expect(vi.mocked(agentCancel).mock.calls).toEqual([[ID, "turn-7"]]);
    expect(screen.getByRole("button", { name: "Queue This Message" })).toBeVisible();
  });

  it("does not say that a turn was not stopped whose Stop got no reply, and follows the server's list", async () => {
    vi.mocked(agentCancel).mockRejectedValueOnce(new RpcConnectionLostError("agent_cancel"));
    const user = userEvent.setup();
    const session: Omit<AgentSessionList["sessions"][number], "turn"> = {
      workerId: ID,
      provider: "claude_code",
      sessionKey: "key",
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
      startedAtMs: 0,
      openPermissions: [],
    };
    const listed = (cancelling: boolean) =>
      act(() =>
        useAgentSessionStore.getState().hydrate({
          asOfSeq: 9,
          turns: { limit: 4, running: 1, queued: 0 },
          sessions: [{ ...session, turn: { turnId: "turn-7", startedAtMs: 0, cancelling } }],
        }),
      );
    listed(false);
    render(view());
    await user.click(await screen.findByRole("button", { name: "Stop" }));
    expect(
      await screen.findByText("No Answer Came. The Stop May Have Gone Out Already"),
    ).toBeVisible();
    expect(screen.queryByText(/Was Not Stopped/)).toBeNull();
    expect(screen.getByRole("button", { name: "Stop Again" })).toBeVisible();
    listed(false);
    expect(screen.getByText("The Turn Was Not Stopped. The Stop Did Not Arrive")).toBeVisible();
    expect(screen.getByRole("button", { name: "Stop" })).toBeVisible();
    listed(true);
    expect(screen.queryByText(/The Stop/)).toBeNull();
    expect(screen.getByRole("button", { name: "Stopping" })).toBeVisible();
  });

  it("says when a turn was not stopped, and hands the focus on when it ends", async () => {
    vi.mocked(agentCancel).mockRejectedValueOnce(new Error("gone"));
    const user = userEvent.setup();
    render(view());
    const turn = { workerId: ID, turnId: "turn-7" };
    const block = { blockIndex: 0, kind: "text", content: { type: "text", text: "Hello" } };
    const { applyEvent } = useAgentSessionStore.getState();
    applyEvent({ type: "agent_block", seq: 9, payload: { ...turn, ...block } });
    const cancel = await screen.findByRole("button", { name: "Stop" });
    await user.click(cancel);
    expect(await screen.findByText("The Turn Was Not Stopped. gone")).toBeVisible();
    expect(box()).not.toHaveAccessibleDescription(/gone/);
    await user.click(cancel);
    expect(vi.mocked(agentCancel).mock.calls).toEqual([
      [ID, "turn-7"],
      [ID, "turn-7"],
    ]);
    expect(screen.queryByText(/^The Turn Was Not Stopped/)).toBeNull();
    expect(cancel).toHaveFocus();
    act(() =>
      applyEvent({
        type: "agent_turn_settled",
        seq: 10,
        payload: { ...turn, status: "ok", durationMs: 1 },
      }),
    );
    expect(box()).toHaveFocus();
  });

  it("sends one cancel, however often it is pressed, and none for a turn that is being cancelled", async () => {
    const user = userEvent.setup();
    render(view());
    const block = { blockIndex: 0, kind: "text", content: { type: "text", text: "Hello" } };
    const payload = { workerId: ID, turnId: "turn-7", ...block };
    act(() => useAgentSessionStore.getState().applyEvent({ type: "agent_block", seq: 9, payload }));
    const cancel = screen.getByRole("button", { name: "Stop" });
    await user.tripleClick(cancel);
    await user.keyboard("{Enter}");
    expect(agentCancel).toHaveBeenCalledOnce();
    expect(cancel).toHaveAttribute("aria-busy", "true");
    expect(cancel).toHaveAccessibleName("Stopping");
  });

  it("is busy while the server says that the turn is being cancelled", async () => {
    const user = userEvent.setup();
    render(view());
    const turn = { turnId: "turn-7", startedAtMs: 0, cancelling: true };
    act(() =>
      useAgentSessionStore.getState().hydrate({
        asOfSeq: 9,
        turns: { limit: 3, running: 1, queued: 0 },
        sessions: [
          {
            workerId: ID,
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
            startedAtMs: 0,
            turn,
            openPermissions: [],
          },
        ],
      }),
    );
    const cancel = screen.getByRole("button", { name: "Stopping" });
    expect(cancel).toHaveAttribute("aria-busy", "true");
    await user.click(cancel);
    expect(agentCancel).not.toHaveBeenCalled();
  });

  it("keeps the cancel of a turn that has no id yet", async () => {
    const user = userEvent.setup();
    render(view());
    await user.type(box(), "Go{Enter}");
    await user.click(await screen.findByRole("button", { name: "Stop" }));
    expect(agentCancel).not.toHaveBeenCalled();
    expect(useAgentSessionStore.getState().transcripts.get(ID)?.cancelRequestedFor).not.toBeNull();
  });

  // Defect A1 of the design study: the price made room for a hint.
  it("says what the thread cost while something is typed", async () => {
    render(view());
    await userEvent.setup().type(box(), "Draft");
    expect(screen.getByText("$0.20 So Far")).toBeVisible();
  });

  it("gives a message that is refused behind another thread's box back to its own", async () => {
    let refuse = (_: Error): void => {};
    vi.mocked(agentSendTurn).mockReturnValue(new Promise((_, reject) => (refuse = reject)));
    const user = userEvent.setup();
    const other = { ...idle, id: "22222222-2222-4333-8444-555555555555" };
    const { rerender } = render(view());
    await user.type(box(), "Mine{Enter}");
    rerender(view(other));
    await user.type(box(), "Other");
    await act(async () => refuse(new Error("Full")));
    expect(box()).toHaveValue("Other");
    expect(screen.queryByRole("alert")).toBeNull();
    rerender(view());
    expect(box()).toHaveValue("Mine");
    expect(screen.getByRole("alert")).toHaveTextContent("Not Sent. Full");
  });

  it("keeps the caret in the words that are typed while a refused message comes back", async () => {
    let refuse = (_: Error): void => {};
    vi.mocked(agentSendTurn).mockReturnValue(new Promise((_, reject) => (refuse = reject)));
    const user = userEvent.setup();
    render(view());
    await user.type(box(), "First{Enter}Secnd{ArrowLeft}{ArrowLeft}");
    await act(async () => refuse(new Error("Full")));
    await user.keyboard("o");
    expect(box()).toHaveValue("First\n\nSecond");
  });

  it("clears the reason with the next message that is sent", async () => {
    vi.mocked(agentSendTurn).mockRejectedValueOnce(new Error("Full"));
    const user = userEvent.setup();
    render(view());
    await user.type(box(), "First{Enter}");
    await screen.findByText("Not Sent. Full");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(vi.mocked(agentSendTurn).mock.calls).toEqual([
      [ID, "First", expect.any(String)],
      [ID, "First", expect.any(String)],
    ]);
    // A press on the button leaves the hands on the box.
    expect(box()).toHaveFocus();
  });

  it("shows what was typed and never ran once the thread has ended, and no box to write in", async () => {
    vi.mocked(agentSendTurn).mockRejectedValueOnce(new Error("Full"));
    const user = userEvent.setup();
    const { rerender } = render(view());
    await user.type(box(), "Refused{Enter}");
    await screen.findByText("Not Sent. Full");
    await user.clear(box());
    await user.type(box(), "Waits{Enter}Draft");
    act(() => useAgentSessionStore.getState().endSession(ID, 12));
    rerender(view({ ...idle, open: false }));
    expect(screen.getByText("This Thread Has Ended")).toBeVisible();
    expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
    const kept = screen.getByRole("textbox", { name: "Not Sent" });
    expect(kept).toHaveValue("Waits\n\nDraft");
    expect(kept).toHaveAttribute("readonly");
    // The box that ended had the focus.
    expect(kept).toHaveFocus();
    expect(screen.getByText("$0.20 So Far")).toBeVisible();
  });

  it("asks for nothing in particular until the log says where the thread stands", () => {
    const { rerender } = render(view({ ...idle, lastSeq: 9 }));
    expect(box()).toHaveAttribute("placeholder", "Ask For The Next Step");
    rerender(view({ ...idle, lastSeq: 0 }));
    expect(box()).toHaveAttribute("placeholder", "Message");
    rerender(view({ ...idle, lastSeq: 9, unheard: true }));
    expect(box()).toHaveAttribute("placeholder", "Message");
  });

  it("cancels the turn that the log holds open, until its end is heard", async () => {
    const turn = threadRecording().lanes.get(THREADS.tides.id)?.turns.at(-1);
    if (turn?.outcome !== "open") throw new Error("The fixture has no open turn");
    const status = { kind: "working", since: 0, sinceKnown: true, turn, call: null } as const;
    const user = userEvent.setup();
    render(view({ ...idle, status }));
    expect(box()).toHaveAttribute("placeholder", "Queue The Next Message");
    await user.click(screen.getByRole("button", { name: "Stop" }));
    expect(vi.mocked(agentCancel).mock.calls).toEqual([[ID, turn.id]]);
    expect(screen.getByRole("button", { name: "Stopping" })).toHaveAttribute("aria-busy", "true");
    const payload = { workerId: ID, turnId: turn.id, status: "ok", durationMs: 1 } as const;
    act(() =>
      useAgentSessionStore.getState().applyEvent({ type: "agent_turn_settled", seq: 9, payload }),
    );
    expect(screen.queryByRole("button", { name: /^Stop/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Send" })).toBeVisible();
  });
});
