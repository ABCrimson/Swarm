import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore, Provider } from "jotai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ThreadComposer } from "#components/thread/ThreadComposer";
import { agentCancel, agentSendTurn } from "#lib/tauri";
import { NO_FACTS, type ThreadRow } from "#lib/thread/threads";
import { useAgentSessionStore } from "#store/agent-sessions";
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
  baseCommit: null,
  provider: "claude_code",
  model: null,
  tier: null,
  open: null,
  lastSeq: 0,
  lastAt: 0,
  facts: NO_FACTS,
};

let store: ReturnType<typeof createStore>;
const view = (thread = idle, cost = "$0.20 So Far") => (
  <Provider store={store}>
    <main data-tile={thread.id}>
      <ThreadComposer thread={thread} cost={cost} />
    </main>
  </Provider>
);
const box = () => screen.getByRole("textbox", { name: "Message" });
const bubbles = () =>
  useAgentSessionStore
    .getState()
    .transcripts.get(ID)
    ?.items.flatMap((item) => (item.kind === "user" ? [[item.text, item.failure]] : []));

describe("ThreadComposer", () => {
  beforeEach(() => {
    store = createStore();
    useAgentSessionStore.setState({ transcripts: new Map() });
    vi.mocked(agentSendTurn).mockReset().mockResolvedValue(undefined);
    vi.mocked(agentCancel).mockReset().mockResolvedValue(undefined);
  });

  it("sends with Enter, starts a line with Shift+Enter, and empties the box", async () => {
    const user = userEvent.setup();
    render(view());
    await user.type(box(), "First{Shift>}{Enter}{/Shift}Second{Enter}");
    expect(vi.mocked(agentSendTurn).mock.calls).toEqual([[ID, "First\nSecond"]]);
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

  it("keeps one draft for each thread, for as long as the window lives", async () => {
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

  it("offers Cancel Turn while a turn runs, for that turn only", async () => {
    const user = userEvent.setup();
    const { rerender } = render(view());
    expect(screen.queryByRole("button", { name: "Cancel Turn" })).toBeNull();
    const payload = {
      workerId: ID,
      turnId: "turn-7",
      blockIndex: 0,
      kind: "text",
      content: { type: "text", text: "Hello" },
    };
    useAgentSessionStore.getState().applyEvent({ type: "agent_block", seq: 9, payload });
    rerender(view());
    await user.click(await screen.findByRole("button", { name: "Cancel Turn" }));
    expect(vi.mocked(agentCancel).mock.calls).toEqual([[ID, "turn-7"]]);
    expect(screen.getByRole("button", { name: "Queue This Message" })).toBeVisible();
  });

  it("says when a turn was not cancelled, and hands the focus on when it ends", async () => {
    vi.mocked(agentCancel).mockRejectedValueOnce(new Error("gone"));
    const user = userEvent.setup();
    render(view());
    const turn = { workerId: ID, turnId: "turn-7" };
    const block = { blockIndex: 0, kind: "text", content: { type: "text", text: "Hello" } };
    const { applyEvent } = useAgentSessionStore.getState();
    applyEvent({ type: "agent_block", seq: 9, payload: { ...turn, ...block } });
    const cancel = await screen.findByRole("button", { name: "Cancel Turn" });
    await user.click(cancel);
    expect(await screen.findByText("The Turn Was Not Cancelled. gone")).toBeVisible();
    expect(box()).not.toHaveAccessibleDescription(/gone/);
    await user.click(cancel);
    expect(vi.mocked(agentCancel).mock.calls).toEqual([
      [ID, "turn-7"],
      [ID, "turn-7"],
    ]);
    expect(screen.queryByText(/^The Turn Was Not Cancelled/)).toBeNull();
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

  it("keeps the cancel of a turn that has no id yet", async () => {
    const user = userEvent.setup();
    render(view());
    await user.type(box(), "Go{Enter}");
    await user.click(await screen.findByRole("button", { name: "Cancel Turn" }));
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
      [ID, "First"],
      [ID, "First"],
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

  it("cancels the turn that the log holds open, until its end is heard", async () => {
    const turn = threadRecording().lanes.get(THREADS.tides.id)?.turns.at(-1);
    if (turn?.outcome !== "open") throw new Error("The fixture has no open turn");
    const status = { kind: "working", since: 0, sinceKnown: true, turn, call: null } as const;
    const user = userEvent.setup();
    render(view({ ...idle, status }));
    expect(box()).toHaveAttribute("placeholder", "Queue The Next Message");
    await user.click(screen.getByRole("button", { name: "Cancel Turn" }));
    expect(vi.mocked(agentCancel).mock.calls).toEqual([[ID, turn.id]]);
    expect(screen.getByRole("button", { name: "Cancel Turn" })).toHaveAttribute(
      "aria-busy",
      "true",
    );
    const payload = { workerId: ID, turnId: turn.id, status: "ok", durationMs: 1 } as const;
    act(() =>
      useAgentSessionStore.getState().applyEvent({ type: "agent_turn_settled", seq: 9, payload }),
    );
    expect(screen.queryByRole("button", { name: "Cancel Turn" })).toBeNull();
    expect(screen.getByRole("button", { name: "Send" })).toBeVisible();
  });
});
