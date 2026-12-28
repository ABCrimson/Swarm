import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ThreadComposer } from "#components/thread/ThreadComposer";
import { agentCancel, agentSendTurn } from "#lib/tauri";
import { NO_FACTS, type ThreadRow } from "#lib/thread/threads";
import { RpcTimeoutError } from "#lib/transport";
import { useAgentSessionStore } from "#store/agent-sessions";
import { runQueues, useCompose } from "#store/compose";
import { undoLast, useNotices } from "#store/notices";
import { useWorkerStore } from "#store/workers";
import { installPageLocks } from "#test/page-locks";
import { loseServer, serverIsBack } from "#test/server-link";
import { threadRecording } from "#test/threads-fixture";

vi.mock("#lib/tauri", async (original) => ({
  ...(await original<typeof import("#lib/tauri")>()),
  agentSendTurn: vi.fn(),
  agentCancel: vi.fn(),
}));

const ID = "11111111-2222-4333-8444-555555555555";
const thread: ThreadRow = {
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
  open: true,
  lastSeq: 0,
  lastAt: 0,
  facts: NO_FACTS,
};
const box = () => screen.getByRole("textbox", { name: "Message" });
const queue = () => screen.getByRole("region", { name: "Queued Messages" });
const waiting = () =>
  useCompose
    .getState()
    .queues.get(ID)
    ?.messages.map(({ text }) => text) ?? [];
const sent = () => vi.mocked(agentSendTurn).mock.calls.map(([, text]) => text);
const { applyEvent, setSession } = useAgentSessionStore.getState();
let seq = 0;
const begin = (turnId: string) =>
  act(() =>
    applyEvent({
      type: "agent_block",
      seq: ++seq,
      payload: {
        workerId: ID,
        turnId,
        blockIndex: 0,
        kind: "text",
        content: { type: "text", text: "Hello" },
      },
    }),
  );
const settle = (turnId: string, status: "ok" | "error" = "ok") =>
  act(() =>
    applyEvent({
      type: "agent_turn_settled",
      seq: ++seq,
      payload: { workerId: ID, turnId, status, durationMs: 1 },
    }),
  );

const onGoOn = vi.fn();
let stop = (): void => {};
beforeEach(() => {
  onGoOn.mockReset();
  stop();
  localStorage.clear();
  useCompose.setState({ drafts: new Map(), refusals: new Map(), queues: new Map() });
  useAgentSessionStore.setState({ transcripts: new Map(), sessions: new Map() });
  useNotices.getState().dismiss();
  vi.mocked(agentSendTurn).mockReset().mockResolvedValue(null);
  vi.mocked(agentCancel).mockReset().mockResolvedValue(undefined);
  const capabilities = {
    partialDeltas: true,
    resume: true,
    nativeCost: true,
    permissionModes: [],
    cancelGranularity: "graceful" as const,
    interruptMidturn: true,
    worktreeAware: true,
    interactivePermissions: true,
  };
  setSession(ID, {
    workerId: ID,
    provider: "claude_code",
    sessionKey: "s",
    cwd: "/",
    model: "",
    capabilities,
  });
  stop = runQueues();
});

const view = (row = thread, standing: ReadonlySet<string> = new Set()) => (
  <main data-tile={ID}>
    <div role="log" tabIndex={-1} />
    <ThreadComposer thread={row} cost="" standing={standing} onGoOn={onGoOn} />
  </main>
);

describe("ThreadComposer over a turn that runs", () => {
  it("queues with Enter, and sends one message when the turn ends", async () => {
    const user = userEvent.setup();
    render(view());
    begin("t1");
    await user.type(box(), "First{Enter}Second{Enter}");
    expect(sent()).toEqual([]);
    expect(
      within(queue())
        .getAllByRole("listitem")
        .map((row) => row.textContent),
    ).toEqual(["NextFirstEditSend NowRemove", "ThenSecondEditSend NowRemove"]);
    expect(queue()).toHaveTextContent("Sent From This Window When The Turn Ends");
    loseServer(0);
    expect(queue()).not.toHaveTextContent("Sent From This Window");
    expect(queue()).toHaveTextContent("Waits. The Server Is Away");
    serverIsBack();
    expect(queue()).toHaveTextContent("Sent From This Window When The Turn Ends");
    expect(box()).toHaveValue("");
    settle("t1");
    await waitFor(() => expect(sent()).toEqual(["First"]));
    expect(waiting()).toEqual(["Second"]);
  });

  it("stops the turn and sends with Ctrl+Enter, before what waits", async () => {
    const user = userEvent.setup();
    render(view());
    begin("t1");
    await user.type(box(), "Later{Enter}Now{Control>}{Enter}{/Control}");
    expect(vi.mocked(agentCancel).mock.calls).toEqual([[ID, "t1"]]);
    expect(waiting()).toEqual(["Now", "Later"]);
    settle("t1", "error");
    await waitFor(() => expect(sent()).toEqual(["Now"]));
  });

  it("does not say that the turn was not stopped when Send Now got no reply to its stop", async () => {
    vi.mocked(agentCancel).mockRejectedValueOnce(new RpcTimeoutError("agent_cancel", 9000));
    const user = userEvent.setup();
    render(view());
    begin("t1");
    await user.type(box(), "First{Enter}");
    await user.click(screen.getByRole("button", { name: "Send Now" }));
    await waitFor(() =>
      expect(useNotices.getState().notice?.text).toBe(
        "No Answer Came. The Stop May Have Gone Out Already",
      ),
    );
    expect(waiting()).toEqual(["First"]);
  });

  it("changes the last message with Up from an empty box, and not from one with words in it", async () => {
    const user = userEvent.setup();
    render(view());
    begin("t1");
    await user.type(box(), "First{Enter}Draft{ArrowUp}");
    expect(screen.queryByRole("textbox", { name: "Change The Message" })).toBeNull();
    await user.clear(box());
    await user.keyboard("{ArrowUp}");
    const field = screen.getByRole("textbox", { name: "Change The Message" });
    expect(field).toHaveFocus();
    await user.type(field, " Again");
    fireEvent.keyDown(field, { key: "Enter", isComposing: true });
    expect(waiting()).toEqual(["First"]);
    await user.keyboard("{Enter}");
    expect(waiting()).toEqual(["First Again"]);
    expect(box()).toHaveFocus();
  });

  it("gives its room to a question, says how many wait, and stays for whoever changes one", async () => {
    const user = userEvent.setup();
    const { rerender } = render(view());
    begin("t1");
    await user.type(box(), "First{Enter}Second{Enter}");
    const [request] = threadRecording().requests.values();
    if (request === undefined) throw new Error("The fixture asks nothing");
    const status = { kind: "needs_you", since: 0, request, deadline: null } as const;
    const asking = { ...thread, status, family: "needs_you" } as const;
    rerender(view(asking));
    expect(screen.queryByRole("region", { name: "Queued Messages" })).toBeNull();
    expect(box()).toHaveAttribute("placeholder", "Queue The Next Message, 2 Wait");
    rerender(view());
    expect(queue()).toHaveTextContent("Second");
    await user.type(box(), "{ArrowUp}");
    rerender(view(asking));
    expect(screen.getByRole("textbox", { name: "Change The Message" })).toHaveFocus();
    // It goes from under its field: the question has all the room again.
    const last = useCompose.getState().queues.get(ID)?.messages.at(-1)?.id ?? "";
    act(() => void useCompose.getState().remove(ID, last));
    expect(screen.queryByRole("region", { name: "Queued Messages" })).toBeNull();
    expect(box()).toHaveAttribute("placeholder", "Queue The Next Message, 1 Waits");
  });

  it("does not send a message while it is being changed", async () => {
    const user = userEvent.setup();
    render(view());
    begin("t1");
    await user.type(box(), "First{Enter}{ArrowUp}");
    settle("t1");
    await user.type(screen.getByRole("textbox", { name: "Change The Message" }), " Again");
    expect(sent()).toEqual([]);
    await user.keyboard("{Enter}");
    await waitFor(() => expect(sent()).toEqual(["First Again"]));
  });

  it("keeps the words of a change that came too late", async () => {
    const user = userEvent.setup();
    render(view());
    begin("t1");
    await user.type(box(), "First{Enter}{ArrowUp}");
    await user.type(screen.getByRole("textbox", { name: "Change The Message" }), " Again");
    act(() => {
      useCompose.getState().remove(ID, useCompose.getState().queues.get(ID)?.messages[0]?.id ?? "");
    });
    // The queue is empty and its list is gone, with the field in it.
    expect(box()).toHaveValue("First Again");
    // The rest of the sentence is no message: its Enter would send what stands in the box.
    expect(screen.getByRole("log")).toHaveFocus();
  });

  it("gives the words of a change back when another window sends the message meanwhile", async () => {
    const user = userEvent.setup();
    render(view());
    begin("t1");
    await user.type(box(), "First{Enter}{ArrowUp}");
    await user.type(screen.getByRole("textbox", { name: "Change The Message" }), " Again");
    const key = `swarm.queue.${ID}`;
    const here = JSON.parse(localStorage.getItem(key) ?? "");
    const messages = [{ ...here.messages[0], sending: true }];
    localStorage.setItem(key, JSON.stringify({ ...here, owner: "other", messages }));
    act(() => void window.dispatchEvent(new StorageEvent("storage", { key })));
    expect(screen.queryByRole("textbox", { name: "Change The Message" })).toBeNull();
    expect(queue()).toHaveTextContent("First");
    expect(box()).toHaveValue("First Again");
    expect(screen.getByRole("log")).toHaveFocus();
  });

  it("takes a message away, and gives it back", async () => {
    const user = userEvent.setup();
    render(view());
    begin("t1");
    await user.type(box(), "First{Enter}Second{Enter}");
    await user.click(screen.getAllByRole("button", { name: "Remove" })[0] ?? box());
    expect(waiting()).toEqual(["Second"]);
    expect(box()).toHaveFocus();
    act(() => void undoLast());
    expect(waiting()).toEqual(["First", "Second"]);
  });

  it("takes one message away for a double click, though the next one comes up under it", async () => {
    const user = userEvent.setup();
    render(view());
    begin("t1");
    await user.type(box(), "First{Enter}Second{Enter}");
    const remove = () => screen.getAllByRole("button", { name: "Remove" })[0] ?? box();
    fireEvent.click(remove(), { detail: 1 });
    fireEvent.click(remove(), { detail: 2 });
    expect(waiting()).toEqual(["Second"]);
    act(() => void undoLast());
    expect(waiting()).toEqual(["First", "Second"]);
  });

  it("shows a message that may have gone out in the queue, and not in the box", async () => {
    const user = userEvent.setup();
    vi.mocked(agentSendTurn).mockRejectedValue(new RpcTimeoutError("agent_send_turn", 1));
    render(view());
    await user.type(box(), "First{Enter}");
    await waitFor(() => expect(queue()).toHaveTextContent(/^Sent\?First/));
    expect(queue()).toHaveTextContent("Held. No Answer Came. It May Have Gone Out Already");
    expect(screen.queryByRole("button", { name: "Send Them When It Is Idle" })).toBeNull();
    expect(box()).toHaveValue("");
  });

  it("lists nothing a second time that the transcript shows", async () => {
    const user = userEvent.setup();
    let taken = (_: null): void => {};
    vi.mocked(agentSendTurn).mockReturnValue(
      new Promise((resolve) => {
        taken = resolve;
      }),
    );
    const { rerender } = render(view());
    begin("t1");
    await user.type(box(), "First{Enter}Second{Enter}");
    settle("t1");
    await waitFor(() => expect(queue()).toHaveTextContent(/^GoingFirstNextSecond/));
    const [first] = useCompose.getState().queues.get(ID)?.messages ?? [];
    rerender(view(thread, new Set([first?.id ?? ""])));
    expect(queue()).toHaveTextContent(/^NextSecond/);
    await act(async () => taken(null));
    expect(waiting()).toEqual(["Second"]);
  });

  it("says that another window sends", async () => {
    installPageLocks();
    const locks = await navigator.locks.query();
    vi.spyOn(navigator.locks, "query").mockResolvedValue({
      ...locks,
      held: [{ name: "swarm-page-other" }],
    });
    const messages = [{ id: "1", text: "Theirs", at: 0, sending: true, now: false }];
    localStorage.setItem(
      `swarm.queue.${ID}`,
      JSON.stringify({ owner: "other", why: null, messages }),
    );
    stop();
    stop = runQueues();
    render(view());
    await waitFor(() =>
      expect(queue()).toHaveTextContent("Sent From Another Window When The Turn Ends"),
    );
    expect(queue()).toHaveTextContent(/^GoingTheirs/);
    expect(within(queue()).queryAllByRole("button")).toEqual([]);
  });

  it("lets a person decide on one whose window went while it sent it out of a held queue", async () => {
    const user = userEvent.setup();
    const messages = [{ id: "1", text: "Old", at: 0, sending: true, now: true }];
    const why = "The Turn Before It Did Not Finish";
    localStorage.setItem(`swarm.queue.${ID}`, JSON.stringify({ owner: "gone", why, messages }));
    stop();
    stop = runQueues();
    render(view());
    expect(queue()).toHaveTextContent(/^Sent\?Old/);
    await user.click(screen.getByRole("button", { name: "Send Again" }));
    await waitFor(() => expect(sent()).toEqual(["Old"]));
  });

  it.each([
    [true, "Held. The Window That Would Send It Is Gone"],
    // Over plain http from another machine: that window may live, and its queue is its own.
    [false, "Held Here. Another Window May Still Send It"],
  ])(
    "holds what another window wrote, and claims no more than it knows: Web Locks %s",
    (locks, line) => {
      if (locks) installPageLocks();
      const old = [{ id: "1", text: "Old", at: 0, sending: false, now: false }];
      const queued = { owner: "gone", why: null, messages: old };
      localStorage.setItem(`swarm.queue.${ID}`, JSON.stringify(queued));
      stop();
      stop = runQueues();
      render(view());
      expect(queue()).toHaveTextContent(line);
      expect(screen.getByRole("button", { name: "Send Them When It Is Idle" })).toBeVisible();
      expect(sent()).toEqual([]);
    },
  );

  it("says that the worker is paused where nothing goes out for that", async () => {
    const user = userEvent.setup();
    render(view());
    begin("t1");
    await user.type(box(), "First{Enter}");
    const paused = new Map([[ID, { id: ID, state: "paused", startedAt: "" }]] as const);
    act(() => useWorkerStore.setState({ workers: paused }));
    settle("t1");
    expect(queue()).toHaveTextContent("Waits. The Worker Is Paused");
    expect(sent()).toEqual([]);
    act(() => useWorkerStore.setState({ workers: new Map() }));
    await waitFor(() => expect(sent()).toEqual(["First"]));
  });

  it("shows a message of several lines without spelling its breaks, and spells what hides", async () => {
    const user = userEvent.setup();
    render(view());
    begin("t1");
    await user.type(box(), "One{Shift>}{Enter}{Enter}{/Shift}two\u202E{Enter}");
    expect(queue()).toHaveTextContent("One two\\u202E");
  });

  it("keeps both ways to decide on a message in doubt when the next one is refused, and says both", async () => {
    installPageLocks();
    const user = userEvent.setup();
    vi.mocked(agentSendTurn).mockRejectedValueOnce(new RpcTimeoutError("agent_send_turn", 1));
    render(view());
    await user.type(box(), "First{Enter}");
    await waitFor(() => expect(queue()).toHaveTextContent(/^Sent\?First/));
    begin("t1");
    await user.type(box(), "Second{Enter}");
    settle("t1");
    vi.mocked(agentSendTurn).mockRejectedValueOnce(new Error("The Queue Is Full"));
    await user.click(screen.getByRole("button", { name: "Send Now" }));
    await waitFor(() =>
      expect(queue()).toHaveTextContent(
        "Held. No Answer Came. It May Have Gone Out Already. The Queue Is Full",
      ),
    );
    expect(screen.getByRole("button", { name: "Send Again" })).toBeVisible();
    expect(queue()).not.toHaveTextContent("Going");
  });

  it("holds the queue after a turn that did not finish, until it is told to go on", async () => {
    const user = userEvent.setup();
    render(view());
    begin("t1");
    await user.type(box(), "First{Enter}");
    settle("t1", "error");
    await waitFor(() =>
      expect(queue()).toHaveTextContent("Held. The Turn Before It Did Not Finish"),
    );
    expect(sent()).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Send Them When It Is Idle" }));
    await waitFor(() => expect(sent()).toEqual(["First"]));
  });

  it("says that what is typed will not last where the browser refuses to keep it", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Full", "QuotaExceededError");
    });
    const user = userEvent.setup();
    render(view());
    begin("t1");
    await user.type(box(), "First{Enter}Draft");
    expect(waiting()).toEqual(["First"]);
    expect(screen.getByText(/^This Browser Keeps Nothing/)).toBeVisible();
    expect(queue()).toHaveTextContent("It Lasts As Long As This Window");
    settle("t1");
    await waitFor(() => expect(sent()).toEqual(["First"]));
  });

  it("shows what was never sent once the thread has ended, and offers nothing that would send it", async () => {
    const user = userEvent.setup();
    const { rerender } = render(view());
    begin("t1");
    await user.type(box(), "First{Enter}");
    rerender(view({ ...thread, open: false }));
    expect(queue()).toHaveTextContent(/^UnsentFirst.*Never Sent. The Thread Has Ended$/);
    expect(
      within(queue())
        .getAllByRole("button")
        .map((one) => one.textContent),
    ).toEqual(["Remove"]);
    await user.click(screen.getByRole("button", { name: "New Thread With This Context" }));
    expect(onGoOn.mock.calls).toEqual([[["First", ""]]]);
  });

  it("does not write out for another thread what may have gone out to this one", async () => {
    const user = userEvent.setup();
    vi.mocked(agentSendTurn).mockRejectedValue(new RpcTimeoutError("agent_send_turn", 1));
    const { rerender } = render(view());
    await user.type(box(), "First{Enter}");
    await waitFor(() => expect(queue()).toHaveTextContent(/^Sent\?First/));
    await user.type(box(), "Draft");
    rerender(view({ ...thread, open: false }));
    expect(queue()).toHaveTextContent(
      "Swarm Does Not Know Whether The Agent Received What Was Sent",
    );
    await user.click(screen.getByRole("button", { name: "New Thread With This Context" }));
    expect(onGoOn.mock.calls).toEqual([[["Draft"]]]);
  });
});
