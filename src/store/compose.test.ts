import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as z from "zod";
import { foldLog } from "#lib/recorder/recording";
import { agentCancel, agentSendTurn } from "#lib/tauri";
import * as transport from "#lib/transport";
import { useAgentSessionStore } from "#store/agent-sessions";
import { useWorkerStore } from "#store/workers";
import { installPageLocks } from "#test/page-locks";

vi.mock("#lib/tauri", async (original) => ({
  ...(await original<typeof import("#lib/tauri")>()),
  agentSendTurn: vi.fn(),
  agentCancel: vi.fn(),
}));

const A = "aaaaaaaa-0000-4000-8000-000000000001";
const B = "bbbbbbbb-0000-4000-8000-000000000002";
const KEY = `swarm.queue.${A}`;
const send = vi.mocked(agentSendTurn);
const sent = () => send.mock.calls.map(([thread, text]) => [thread, text]);
const { applyEvent, setSession, removeSession } = useAgentSessionStore.getState();
let seq = 1;

/** A turn of `thread` that runs from the next event on. */
function begin(thread = A, turnId = `turn-${seq}`): string {
  const block = { blockIndex: 0, kind: "text", content: { type: "text", text: "Hi" } };
  applyEvent({ type: "agent_block", seq: seq++, payload: { workerId: thread, turnId, ...block } });
  return turnId;
}
function end(turnId: string, status: "ok" | "error" = "ok", thread = A): void {
  const payload = { workerId: thread, turnId, status, durationMs: 1 };
  applyEvent({ type: "agent_turn_settled", seq: seq++, payload });
}
/** The log's row of the message that went out as `clientRequestId`. */
const named = (clientRequestId: string, thread = A) => ({
  type: "agent_turn_requested" as const,
  seq: seq++,
  payload: { workerId: thread, requestId: `request-${clientRequestId}`, clientRequestId },
});
/** The turn of the message that the log names begins, and ends well. */
function runNamed(clientRequestId: string): void {
  const answer = {
    workerId: A,
    turnId: `of-${clientRequestId}`,
    requestId: `request-${clientRequestId}`,
  };
  applyEvent({ type: "agent_turn_dispatched", seq: seq++, payload: answer });
  const payload = { ...answer, status: "ok" as const, durationMs: 1 };
  applyEvent({ type: "agent_turn_settled", seq: seq++, payload });
}
/** What was sent begins, and ends well. */
const runSent = (): void => end(begin());

/** The store as a window that opens now has it. */
async function openWindow() {
  vi.resetModules();
  // One server, and one class for each of its errors, however many windows there are.
  vi.doMock("#store/agent-sessions", () => ({ useAgentSessionStore }));
  vi.doMock("#store/workers", () => ({ useWorkerStore }));
  vi.doMock("#lib/transport", () => transport);
  const compose = await import("#store/compose");
  const { useLink } = await import("#store/link");
  const { announcePage, PAGE_ID } = await import("#lib/page-lock");
  announcePage();
  const stop = compose.runQueues();
  onTestFinished(stop);
  const queue = () => compose.useCompose.getState().queues.get(A);
  const texts = () => queue()?.messages.map(({ text }) => text) ?? [];
  return { ...compose, ...compose.useCompose.getState(), useLink, id: PAGE_ID, stop, queue, texts };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
/** The window goes, and with it the lock that says it lives; another one opens. */
async function reload({ stop }: Pick<Awaited<ReturnType<typeof openWindow>>, "stop">) {
  stop();
  installPageLocks();
  const after = await openWindow();
  await settle();
  return after;
}
/** Another window has written to the queue of `thread`. */
const tell = (thread = A) =>
  window.dispatchEvent(new StorageEvent("storage", { key: `swarm.queue.${thread}` }));
const lost = () => new transport.RpcTimeoutError("agent_send_turn", 30_000);
const texts = () => sent().map(([, text]) => text);
/** A storage without room, as a browser has it: a longer value is refused, and the one before it stays. */
function fill() {
  const { setItem } = Storage.prototype;
  return vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
    this: Storage,
    key,
    value,
  ) {
    if (value.length > (this.getItem(key) ?? "").length) {
      throw new DOMException("Full", "QuotaExceededError");
    }
    setItem.call(this, key, value);
  });
}
/** The queue of `thread` as another window left it. */
function leave(messages: readonly object[], owner = "gone", thread = A): void {
  const queue = { owner, why: null, also: null, messages };
  localStorage.setItem(`swarm.queue.${thread}`, JSON.stringify(queue));
}
const waiting = (text: string) => ({ id: text, text, at: 0, sending: false, now: false });
const DOUBT = "No Answer Came. It May Have Gone Out Already";

beforeEach(() => {
  localStorage.clear();
  useAgentSessionStore.setState(useAgentSessionStore.getInitialState(), true);
  useWorkerStore.setState({ workers: new Map() });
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
  for (const workerId of [A, B]) {
    setSession(workerId, {
      workerId,
      provider: "claude_code",
      sessionKey: "s",
      cwd: "/",
      model: "",
      capabilities,
    });
  }
  // A daemon from before the reply answers nothing.
  send.mockReset().mockResolvedValue(null);
  vi.mocked(agentCancel).mockReset().mockResolvedValue(undefined);
});

describe("the queue of a thread", () => {
  it("sends one message at a time, each after the turn before it has ended", async () => {
    installPageLocks();
    const { enqueue, texts } = await openWindow();
    const turn = begin();
    enqueue(A, "First");
    enqueue(A, "Second");
    enqueue(B, "For B");
    await settle();
    expect(sent()).toEqual([[B, "For B"]]);
    end(turn);
    await settle();
    expect(sent()).toEqual([
      [B, "For B"],
      [A, "First"],
    ]);
    expect(texts()).toEqual(["Second"]);
    runSent();
    await settle();
    expect(sent().at(-1)).toEqual([A, "Second"]);
    runSent();
    await settle();
    expect(texts()).toEqual([]);
    expect(send).toHaveBeenCalledTimes(3);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("waits while a question is open, and while the worker is paused", async () => {
    installPageLocks();
    const { enqueue, isIdle } = await openWindow();
    end(begin());
    const idle = useAgentSessionStore.getState().transcripts.get(A);
    if (idle === undefined) throw new Error("There is no chat");
    const chat = (waitingApprovals: number) =>
      useAgentSessionStore.setState({ transcripts: new Map([[A, { ...idle, waitingApprovals }]]) });
    const worker = (state: "paused" | "running") =>
      useWorkerStore.setState({
        workers: new Map([[A, { id: A, state, startedAt: "2026-12-24T12:00:00Z" }]]),
      });
    expect(isIdle(A)).toBe(true);
    chat(1);
    expect(isIdle(A)).toBe(false);
    enqueue(A, "Later");
    await settle();
    worker("paused");
    chat(0);
    expect(isIdle(A)).toBe(false);
    await settle();
    expect(send).not.toHaveBeenCalled();
    worker("running");
    await settle();
    expect(sent()).toEqual([[A, "Later"]]);
  });

  it("keeps what was never sent when the thread is killed", async () => {
    installPageLocks();
    const { enqueue, texts } = await openWindow();
    const turn = begin();
    enqueue(A, "Later");
    end(turn);
    removeSession(A);
    await settle();
    expect(send).not.toHaveBeenCalled();
    expect(texts()).toEqual(["Later"]);
  });

  it("stops after a turn that did not end well, and goes on at a word", async () => {
    installPageLocks();
    const { enqueue, queue, release } = await openWindow();
    const turn = begin();
    enqueue(A, "Then this");
    end(turn, "error");
    await settle();
    expect(send).not.toHaveBeenCalled();
    expect(queue()).toMatchObject({ held: "failed", why: "The Turn Before It Did Not Finish" });
    release(A);
    await settle();
    expect(sent()).toEqual([[A, "Then this"]]);
  });

  it("holds a message that was refused, first and whole, with the reason", async () => {
    installPageLocks();
    const { enqueue, queue, texts } = await openWindow();
    const turn = begin();
    enqueue(A, "One");
    enqueue(A, "Two");
    send.mockRejectedValueOnce(new Error("The Queue Is Full"));
    end(turn);
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    expect(queue()).toMatchObject({ held: "failed", why: "The Queue Is Full" });
    expect(texts()).toEqual(["One", "Two"]);
  });

  it("holds nothing because the server is away, and goes on when it is back", async () => {
    installPageLocks();
    const { enqueue, queue, useLink } = await openWindow();
    const turn = begin();
    enqueue(A, "One");
    enqueue(A, "Two");
    // The connection goes while the first one is on its way out: nobody refused it, and it never left.
    send.mockImplementationOnce(async () => {
      useLink.setState({ up: false });
      throw new Error("WebSocket Connection Failed.");
    });
    end(turn);
    await settle();
    const waits = { held: null, why: null, messages: [{ sending: false }, { sending: false }] };
    expect(queue()).toMatchObject(waits);
    // Whatever is heard meanwhile, nothing is tried.
    useWorkerStore.setState({ listed: true });
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    expect(queue()).toMatchObject(waits);
    // The lists that are read after an attach.
    useLink.setState({ up: true });
    useWorkerStore.setState({ listed: true });
    await settle();
    runSent();
    await settle();
    expect(sent().map(([, text]) => text)).toEqual(["One", "One", "Two"]);
    expect(queue()).toBeUndefined();
  });

  it("never sends again by itself what may have gone out", async () => {
    installPageLocks();
    const { enqueue, queue, release, stopAndSend } = await openWindow();
    const turn = begin();
    enqueue(A, "Once");
    send.mockRejectedValueOnce(new transport.RpcTimeoutError("agent_send_turn", 30_000));
    end(turn);
    await settle();
    expect(queue()).toMatchObject({ held: "failed", messages: [{ text: "Once", sending: true }] });
    expect(JSON.parse(localStorage.getItem(KEY) ?? "").messages).toMatchObject([{ sending: true }]);
    release(A);
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    const id = queue()?.messages[0]?.id;
    await stopAndSend(A, "Once", id);
    expect(send).toHaveBeenCalledTimes(2);
    expect(queue()).toBeUndefined();
  });

  it("is in no doubt about a message that the log names, and goes on behind it", async () => {
    installPageLocks();
    const { enqueue, queue, texts } = await openWindow();
    const turn = begin();
    enqueue(A, "Once");
    enqueue(A, "Then this");
    send.mockRejectedValueOnce(new transport.RpcTimeoutError("agent_send_turn", 30_000));
    end(turn);
    await settle();
    expect(queue()?.held).toBe("failed");
    const id = queue()?.messages[0]?.id ?? "";
    expect(send.mock.lastCall?.[2]).toBe(id);
    applyEvent(named(id));
    expect(queue()?.held).toBeNull();
    expect(texts()).toEqual(["Then this"]);
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    runNamed(id);
    await settle();
    expect(sent().map(([, text]) => text)).toEqual(["Once", "Then this"]);
  });

  it("asks the log after a reload, when no chat knows what went out", async () => {
    installPageLocks();
    const messages = ["1", "2"].map((id) => ({ id, text: id, at: 0, sending: id === "1" }));
    localStorage.setItem(KEY, JSON.stringify({ owner: "gone", why: null, messages }));
    const { askLog, queue, texts } = await openWindow();
    askLog(foldLog([{ ...named("other"), ts: 1 }]));
    expect(texts()).toEqual(["1", "2"]);
    askLog(foldLog([{ ...named("1"), ts: 1 }]));
    await settle();
    expect(texts()).toEqual(["2"]);
    // The window that wrote it is gone all the same.
    expect(queue()?.held).toBe("restored");
    expect(send).not.toHaveBeenCalled();
  });

  it("goes on waiting for the answer it never got when another message goes first", async () => {
    installPageLocks();
    const { enqueue, queue, release, stopAndSend } = await openWindow();
    send.mockRejectedValueOnce(new transport.RpcTimeoutError("agent_send_turn", 30_000));
    enqueue(A, "Once");
    await settle();
    const turn = begin();
    await stopAndSend(A, "Now");
    send.mockRejectedValueOnce(new Error("The Queue Is Full"));
    end(turn);
    await settle();
    release(A);
    await settle();
    runSent();
    await settle();
    expect(sent().map(([, text]) => text)).toEqual(["Once", "Now", "Now"]);
    expect(queue()).toMatchObject({ held: "failed", messages: [{ text: "Once", sending: true }] });
    await stopAndSend(A, "Once", queue()?.messages[0]?.id);
    expect(send).toHaveBeenCalledTimes(4);
    expect(queue()).toBeUndefined();
  });

  it("gives a message a bubble of its own each time it is sent", async () => {
    installPageLocks();
    const { enqueue, queue, release, useCompose } = await openWindow();
    const bubbles = () => useAgentSessionStore.getState().transcripts.get(A)?.items ?? [];
    send.mockRejectedValueOnce(new Error("The Queue Is Full"));
    enqueue(A, "Once");
    await settle();
    const [failed] = bubbles();
    expect(useCompose.getState().refusals.get(A)?.ids).toEqual(new Set([failed?.id]));
    expect(queue()?.messages[0]?.id).not.toBe(failed?.id);
    release(A);
    await settle();
    expect(bubbles()).toMatchObject([
      { text: "Once", id: failed?.id },
      { text: "Once", id: expect.not.stringMatching(failed?.id ?? "") },
    ]);
  });

  it("holds a message sent past it when nobody can say whether it arrived", async () => {
    installPageLocks();
    const { queue, sendFailed, useCompose } = await openWindow();
    sendFailed(A, "1", "Once", new transport.RpcTimeoutError("agent_send_turn", 30_000));
    sendFailed(A, "2", "Again", new Error("The Queue Is Full"));
    expect(queue()).toMatchObject({ held: "failed", messages: [{ id: "1", sending: true }] });
    const { drafts, refusals } = useCompose.getState();
    expect([...drafts]).toEqual([[`thread:${A}`, "Again"]]);
    expect(refusals.get(A)?.ids).toEqual(new Set(["1", "2"]));
  });

  it("does not hold one whose reply was lost after the log had named it", async () => {
    installPageLocks();
    const { enqueue, queue, sendFailed, sendNow } = await openWindow();
    const lost = new transport.RpcTimeoutError("agent_send_turn", 30_000);
    send.mockImplementation(async (thread, _, id = "") => {
      applyEvent(named(id, thread));
      throw lost;
    });
    await expect(sendNow(A, "Once", "1")).rejects.toBe(lost);
    sendFailed(A, "1", "Once", lost);
    expect(queue()).toBeUndefined();
    enqueue(B, "For B");
    await settle();
    expect(localStorage.getItem(`swarm.queue.${B}`)).toBeNull();
  });

  it("goes on at once when the turn ended before the reply to its message came", async () => {
    installPageLocks();
    const { enqueue, texts } = await openWindow();
    const reply = Promise.withResolvers<null>();
    send.mockReturnValueOnce(reply.promise);
    enqueue(A, "One");
    enqueue(A, "Two");
    await settle();
    runSent();
    reply.resolve(null);
    await settle();
    expect(sent().map(([, text]) => text)).toEqual(["One", "Two"]);
    expect(texts()).toEqual([]);
  });

  it("waits for the end of a turn that is over by the server's list alone", async () => {
    installPageLocks();
    const { enqueue, queue } = await openWindow();
    const missed = (): string => {
      const turn = begin();
      enqueue(A, "Then this");
      useAgentSessionStore.setState(({ transcripts }) => {
        const chat = transcripts.get(A);
        if (chat === undefined) throw new Error("There is no chat");
        return { transcripts: new Map(transcripts).set(A, { ...chat, currentTurnId: null }) };
      });
      return turn;
    };
    const first = missed();
    await settle();
    expect(send).not.toHaveBeenCalled();
    expect(queue()).toMatchObject({
      held: "failed",
      why: "Nobody Has Said How The Turn Before It Ended",
    });
    end(first);
    await settle();
    expect(sent()).toEqual([[A, "Then this"]]);
    runSent();
    await settle();
    const second = missed();
    end(second, "error");
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    expect(queue()?.why).toBe("The Turn Before It Did Not Finish");
  });

  it("goes on waiting for a word when the log ends the doubt about a message sent past it", async () => {
    installPageLocks();
    const messages = [{ id: "old", text: "Old", at: 0, sending: false }];
    localStorage.setItem(KEY, JSON.stringify({ owner: "gone", why: null, messages }));
    const { queue, sendFailed, sendNow, stopAndSend, texts } = await openWindow();
    const lost = new transport.RpcTimeoutError("agent_send_turn", 30_000);
    send.mockRejectedValue(lost);
    await expect(sendNow(A, "Past", "1")).rejects.toBe(lost);
    sendFailed(A, "1", "Past", lost);
    expect(queue()?.why).toBe("No Answer Came. It May Have Gone Out Already");
    applyEvent(named("1"));
    runNamed("1");
    await settle();
    expect(texts()).toEqual(["Old"]);
    expect(queue()?.held).toBe("failed");
    await stopAndSend(A, "Now");
    const id = queue()?.messages[0]?.id ?? "";
    applyEvent(named(id));
    runNamed(id);
    await settle();
    expect(texts()).toEqual(["Old"]);
    expect(queue()?.held).toBe("failed");
    expect(sent().map(([, text]) => text)).toEqual(["Past", "Now"]);
  });

  it.each([
    ["refused", new Error("The Queue Is Full"), "The Message Before It Was Not Sent"],
    [
      "lost",
      new transport.RpcTimeoutError("agent_send_turn", 30_000),
      "No Answer Came. It May Have Gone Out Already",
    ],
  ])("sends nothing behind a message that was sent past it and is %s", async (_, error, why) => {
    // Without Web Locks nothing stands between the failure and the next message.
    const { enqueue, queue, sendFailed, sendNow } = await openWindow();
    send.mockRejectedValueOnce(error);
    const failed = sendNow(A, "Before", "1").catch((reason: unknown) =>
      sendFailed(A, "1", "Before", reason),
    );
    enqueue(A, "Behind");
    await failed;
    await settle();
    expect(sent()).toEqual([[A, "Before"]]);
    expect(queue()).toMatchObject({ held: "failed", why });
  });

  it("takes an answer that nobody can read for one that never came", async () => {
    installPageLocks();
    const { enqueue, queue } = await openWindow();
    const cause = z.string().safeParse(1).error;
    send.mockRejectedValueOnce(new Error("An Unexpected Shape", { cause }));
    enqueue(A, "Once");
    await settle();
    expect(queue()).toMatchObject({ held: "failed", messages: [{ text: "Once", sending: true }] });
  });

  it("sends a message once, however often its button is pressed", async () => {
    installPageLocks();
    const { enqueue, queue, remove, stopAndSend } = await openWindow();
    const turn = begin();
    enqueue(A, "One");
    enqueue(A, "Two");
    end(turn, "error");
    await settle();
    const [one, two] = queue()?.messages ?? [];
    if (one === undefined || two === undefined) throw new Error("Nothing is queued");
    const press = () => stopAndSend(A, "One", one.id);
    const reply = Promise.withResolvers<null>();
    send.mockReturnValueOnce(reply.promise);
    const first = press();
    await settle();
    // It was handed over, and nobody has answered yet.
    expect(send).toHaveBeenCalledTimes(1);
    await press();
    reply.resolve(null);
    await first;
    runSent();
    await settle();
    // It has gone out, and a list that was not drawn again yet still offers it.
    await press();
    await settle();
    expect(sent()).toEqual([[A, "One"]]);
    // Nor does a second press of an undo bring back what went out after the first.
    const undo = remove(A, two.id);
    undo();
    await stopAndSend(A, "Two", two.id);
    undo();
    runSent();
    await settle();
    expect(sent()).toEqual([
      [A, "One"],
      [A, "Two"],
    ]);
    expect(queue()).toBeUndefined();
  });

  it("leaves to another window what that one is sending, and hears from the log for it", async () => {
    installPageLocks();
    const first = await openWindow();
    const turn = begin();
    first.enqueue(A, "One");
    first.enqueue(A, "Two");
    end(turn, "error");
    await settle();
    const id = first.queue()?.messages[0]?.id ?? "";
    const reply = Promise.withResolvers<null>();
    send.mockReturnValueOnce(reply.promise);
    const sending = first.stopAndSend(A, "One", id);
    const second = await openWindow();
    await settle();
    await second.stopAndSend(A, "One", id);
    expect(first.queue()?.messages).toMatchObject([{ id, sending: true }, { text: "Two" }]);
    second.askLog(foldLog([{ ...named(id), ts: 1 }]));
    expect(second.texts()).toEqual(["Two"]);
    reply.reject(new transport.RpcTimeoutError("agent_send_turn", 30_000));
    await sending;
    // Nothing is in doubt any more, and what held the queue before still does.
    expect(first.queue()).toMatchObject({
      held: "failed",
      why: "The Turn Before It Did Not Finish",
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("sends what another window's queue holds once, also where the storage is full", async () => {
    installPageLocks();
    const first = await openWindow();
    const turn = begin();
    first.enqueue(A, "From the first");
    const second = await openWindow();
    await settle();
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Full", "QuotaExceededError");
    });
    second.enqueue(A, "From the second");
    expect(second.texts()).toEqual(["From the first", "From the second"]);
    full.mockRestore();
    const tell = () => window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
    end(turn);
    await settle();
    tell();
    expect(second.texts()).toEqual(["From the second"]);
    const next = begin();
    second.enqueue(A, "Last");
    tell();
    end(next);
    await settle();
    runSent();
    await settle();
    expect(sent().map(([, text]) => text)).toEqual(["From the first", "From the second", "Last"]);
  });

  it("is not given back by a second press of an undo what another window sent since", async () => {
    installPageLocks();
    const first = await openWindow();
    const turn = begin();
    first.enqueue(A, "One");
    const second = await openWindow();
    await settle();
    const undo = second.remove(A, second.queue()?.messages[0]?.id ?? "");
    undo();
    end(turn);
    await settle();
    tell();
    expect(texts()).toEqual(["One"]);
    undo();
    expect(second.texts()).toEqual([]);
  });

  it("sends nothing after a reload until it is told to", async () => {
    installPageLocks();
    const before = await openWindow();
    const turn = begin();
    before.enqueue(A, "From before");
    before.stop();
    // The window is gone, and with it the lock that says it lives.
    installPageLocks();
    const after = await openWindow();
    end(turn);
    await settle();
    expect(send).not.toHaveBeenCalled();
    expect(after.queue()).toMatchObject({ held: "restored", messages: [{ text: "From before" }] });
    after.release(A);
    await settle();
    expect(sent()).toEqual([[A, "From before"]]);
  });

  it("is sent by the window that wrote it, never by two", async () => {
    installPageLocks();
    const first = await openWindow();
    const turn = begin();
    first.enqueue(A, "From the first");
    const second = await openWindow();
    await settle();
    expect(second.queue()).toMatchObject({ held: null });
    second.enqueue(A, "From the second");
    window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
    expect(first.texts()).toEqual(["From the first", "From the second"]);
    end(turn);
    await settle();
    expect(sent()).toEqual([[A, "From the first"]]);
    runSent();
    await settle();
    expect(sent()).toEqual([
      [A, "From the first"],
      [A, "From the second"],
    ]);
  });

  it("holds, and sends nothing, when the lock is never given back", async () => {
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
    const { hold } = installPageLocks();
    await hold(`swarm-queue-${A}`);
    const { enqueue, queue } = await openWindow();
    enqueue(A, "Later");
    await settle();
    expect(send).not.toHaveBeenCalled();
    expect(queue()).toMatchObject({ held: "failed", why: "Another Window Holds This Queue" });
  });

  it("changes, removes and puts back, but not what has gone out", async () => {
    installPageLocks();
    const { edit, enqueue, queue, remove, texts } = await openWindow();
    const turn = begin();
    for (const text of ["One", "Two", "Three"]) enqueue(A, text);
    const [one, two] = queue()?.messages ?? [];
    if (one === undefined || two === undefined) throw new Error("Nothing is queued");
    expect(edit(A, two.id, "Second")).toBe(true);
    const undo = remove(A, two.id);
    expect(texts()).toEqual(["One", "Three"]);
    undo();
    undo();
    expect(texts()).toEqual(["One", "Second", "Three"]);
    end(turn);
    await settle();
    expect(edit(A, one.id, "Too late")).toBe(false);
    expect(texts()).toEqual(["Second", "Three"]);
  });

  it.each([
    { was: "failed", owner: null, why: "The Turn Before It Did Not Finish", sending: false },
    { was: "failed", owner: null, why: "It May Have Gone Out Already", sending: true },
    { was: "restored", owner: "gone", why: null, sending: false },
  ])("puts a message back as it was held: $was, $why", async ({ was, owner, why, sending }) => {
    installPageLocks();
    const { enqueue, id, queue, remove, runQueues, texts } = await openWindow();
    const messages = [{ id: "1", text: "Old", at: 0, sending, now: false }];
    localStorage.setItem(KEY, JSON.stringify({ owner: owner ?? id, why, messages }));
    onTestFinished(runQueues());
    expect(queue()).toMatchObject({ held: was, why });
    remove(A, "1")();
    await settle();
    expect(queue()).toMatchObject({ held: was, why, messages });
    // Also into a queue that began meanwhile and waits for nothing.
    const undo = remove(A, "1");
    const turn = begin();
    enqueue(A, "New");
    undo();
    end(turn);
    await settle();
    expect(texts()).toEqual(["Old", "New"]);
    expect(queue()?.held).toBe("failed");
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps a message that this browser did not take, for as long as the window lives", async () => {
    installPageLocks();
    const { enqueue, texts, useCompose } = await openWindow();
    const turn = begin();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Full", "QuotaExceededError");
    });
    enqueue(A, "One");
    enqueue(A, "Two");
    expect(texts()).toEqual(["One", "Two"]);
    expect(useCompose.getState().keeps).toBe(false);
    end(turn);
    await settle();
    expect(sent()).toEqual([[A, "One"]]);
    expect(texts()).toEqual(["Two"]);
  });
});

describe("a message that was handed over past the queue", () => {
  const PAST = `swarm.past.${A}.1`;
  /** It goes out, and no answer comes. */
  async function handOver() {
    installPageLocks();
    const before = await openWindow();
    send.mockReturnValue(new Promise(() => {}));
    void before.sendNow(A, "Once", "1");
    return before;
  }

  it("is held as one that may have gone out when its window goes before the answer comes", async () => {
    const after = await reload(await handOver());
    const messages = [{ id: "1", text: "Once", sending: true }];
    expect(after.queue()).toMatchObject({ why: DOUBT, sender: "here", messages });
    expect(send).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(PAST)).toBeNull();
  });

  it("stands nowhere but in the log once that names it, whichever is read first", async () => {
    const before = await handOver();
    const log = { lanes: new Map([[A, { prompts: [{ client: "1" }] }]]) } as never;
    before.stop();
    installPageLocks();
    const after = await openWindow();
    after.askLog(log);
    await settle();
    expect(after.queue()).toBeUndefined();
  });

  it("is its own window's for as long as that lives", async () => {
    await handOver();
    const second = await openWindow();
    await settle();
    expect(second.queue()).toBeUndefined();
    expect(localStorage.getItem(PAST)).not.toBeNull();
  });

  it.each([
    ["taken", null],
    ["refused", new Error("Refused")],
    ["lost", lost()],
  ])("leaves nothing behind once it is %s", async (_, error) => {
    installPageLocks();
    const { sendNow } = await openWindow();
    if (error !== null) send.mockRejectedValueOnce(error);
    await sendNow(A, "Once", "1").catch(() => {});
    expect(localStorage.getItem(PAST)).toBeNull();
  });

  it("does not come back while the storage is full, once a person has decided on it", async () => {
    const before = await handOver();
    fill();
    const after = await reload(before);
    expect(after.texts()).toEqual(["Once"]);
    after.remove(A, "1");
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
    expect(after.queue()).toBeUndefined();
  });
});

describe("a storage without room", () => {
  it("never makes a message go out twice: the disk says that it was handed over", async () => {
    installPageLocks();
    const before = await openWindow();
    const turn = begin();
    await before.stopAndSend(A, "Deploy");
    fill();
    before.enqueue(A, "x".repeat(400));
    send.mockReturnValueOnce(new Promise(() => {}));
    end(turn, "error");
    await settle();
    expect(texts()).toEqual(["Deploy"]);
    const after = await reload(before);
    expect(after.queue()).toMatchObject({ held: "restored", messages: [{ sending: true }] });
    after.release(A);
    expect(after.queue()?.held).toBe("restored");
    await after.stopAndSend(A, "Something else");
    runSent();
    await settle();
    expect(texts()).toEqual(["Deploy", "Something else"]);
  });

  it("holds nothing of a message that has arrived", async () => {
    installPageLocks();
    const before = await openWindow();
    const turn = begin();
    before.enqueue(A, "One");
    fill();
    before.enqueue(A, "x".repeat(400));
    expect(before.useCompose.getState().keeps).toBe(false);
    end(turn);
    await settle();
    expect(texts()).toEqual(["One"]);
    expect(before.texts()).toEqual(["x".repeat(400)]);
    // It took the shorter queue, and still not all that is shown.
    expect(before.useCompose.getState().keeps).toBe(false);
    const after = await reload(before);
    expect(after.queue()).toBeUndefined();
  });

  it("hides nothing of what another window did with the queue since", async () => {
    installPageLocks();
    leave([waiting("One")]);
    const { edit, queue } = await openWindow();
    fill();
    edit(A, "One", "x".repeat(400));
    expect(queue()?.messages).toMatchObject([{ text: "x".repeat(400), sending: false }]);
    leave([{ ...waiting("One"), sending: true }]);
    tell();
    expect(queue()?.messages).toMatchObject([{ text: "One", sending: true }]);
  });

  it("holds nothing of the queue when it does not even take the mark", async () => {
    installPageLocks();
    const { enqueue, queue, texts: shown } = await openWindow();
    const turn = begin();
    enqueue(A, "One");
    enqueue(A, "Two");
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Blocked", "SecurityError");
    });
    send.mockReturnValueOnce(new Promise(() => {}));
    end(turn);
    await settle();
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(shown()).toEqual(["One", "Two"]);
    expect(queue()).toMatchObject({ held: null, messages: [{ sending: true }, {}] });
  });
});

/** The queue of `thread` as another window left it, held for a reason. */
function leaveHeld(why: string, messages: readonly object[], owner = "gone"): void {
  localStorage.setItem(KEY, JSON.stringify({ owner, why, also: null, messages }));
}

describe("a word for a held queue that the storage does not take", () => {
  it("lets it go on, whatever reason the disk still names", async () => {
    installPageLocks();
    leaveHeld("Held", [waiting("One"), waiting("Two")]);
    const { queue, release, texts: shown } = await openWindow();
    fill();
    expect(queue()).toMatchObject({ held: "failed", why: "Held" });
    release(A);
    expect(queue()).toMatchObject({ held: null, why: null });
    await settle();
    expect(texts()).toEqual(["One"]);
    runSent();
    await settle();
    expect(texts()).toEqual(["One", "Two"]);
    expect(shown()).toEqual([]);
  });

  it("is a word also where the window that held it still runs, and nothing goes out twice", async () => {
    installPageLocks();
    const first = await openWindow();
    leaveHeld("Held", [waiting("One"), waiting("Two")], first.id);
    const second = await openWindow();
    await settle();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Blocked", "SecurityError");
    });
    second.release(A);
    expect(second.queue()).toMatchObject({ held: null, why: null });
    await settle();
    expect(texts()).toEqual(["One"]);
    first.release(A);
    runSent();
    await settle();
    runSent();
    await settle();
    expect(texts().toSorted()).toEqual(["One", "Two"]);
  });

  it("does not outlast a reason that another window writes after it", async () => {
    installPageLocks();
    leaveHeld("Held", [waiting("One"), waiting("Two")]);
    const { queue, release } = await openWindow();
    const full = fill();
    const turn = begin();
    release(A);
    expect(queue()?.held).toBeNull();
    full.mockRestore();
    leaveHeld("The Queue Is Full", [waiting("One"), waiting("Two")]);
    fill();
    tell();
    expect(queue()).toMatchObject({ held: "failed", why: "The Queue Is Full" });
    end(turn);
    await settle();
    expect(send).not.toHaveBeenCalled();
    release(A);
    await settle();
    expect(texts()).toEqual(["One"]);
  });
});

describe("a queue that another window wrote over", () => {
  it("does not send again what it brings back after it went out", async () => {
    installPageLocks();
    const { enqueue, texts: shown } = await openWindow();
    const turn = begin();
    enqueue(A, "One");
    // Read by a window that was busy when it went out, and written back with one more.
    const { id = "" } = JSON.parse(localStorage.getItem(KEY) ?? "").messages[0];
    end(turn);
    await settle();
    leave([{ ...waiting("One"), id }, waiting("Two")]);
    tell();
    expect(shown()).toEqual(["Two"]);
  });

  it.each([
    ["arrived", null],
    ["may have", lost()],
  ])("sends once what %s", async (_, error) => {
    installPageLocks();
    const { enqueue, id: owner, queue } = await openWindow();
    const turn = begin();
    enqueue(A, "One");
    const [message] = queue()?.messages ?? [];
    if (error !== null) send.mockRejectedValueOnce(error);
    end(turn);
    await settle();
    leave([message ?? {}, waiting("Two")], owner);
    tell();
    runSent();
    await settle();
    expect(texts()).toEqual(error === null ? ["One", "Two"] : ["One"]);
    if (error !== null) {
      expect(queue()).toMatchObject({
        held: "failed",
        why: DOUBT,
        messages: [{ sending: true }, {}],
      });
    }
  });

  it("holds one that was sent past the queue, and lost, by what became of it here", async () => {
    installPageLocks();
    const { id: owner, queue, sendFailed } = await openWindow();
    sendFailed(A, "1", "Once", lost());
    leave([{ ...waiting("Once"), id: "1" }], owner);
    tell();
    await settle();
    expect(queue()).toMatchObject({ why: DOUBT, messages: [{ sending: true }] });
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps a message that the log named and the server then refused", async () => {
    installPageLocks();
    const { enqueue, queue, texts: shown } = await openWindow();
    const reply = Promise.withResolvers<null>();
    send.mockReturnValueOnce(reply.promise);
    enqueue(A, "Once");
    await settle();
    applyEvent(named(queue()?.messages[0]?.id ?? ""));
    reply.reject(new Error("The Log Took Too Long"));
    await settle();
    expect(shown()).toEqual(["Once"]);
    expect(queue()?.why).toBe("The Log Took Too Long");
  });

  it("drops what the log names, whatever the storage says of it", async () => {
    installPageLocks();
    leave([waiting("1"), waiting("2")]);
    const { askLog, texts: shown } = await openWindow();
    askLog(foldLog([{ ...named("1"), ts: 1 }]));
    expect(shown()).toEqual(["2"]);
  });

  it("does not take a press on a message that has gone out meanwhile for a word to send it again", async () => {
    installPageLocks();
    leave([waiting("One")]);
    const { stopAndSend } = await openWindow();
    leave([{ ...waiting("One"), sending: true }]);
    await stopAndSend(A, "One", "One");
    await settle();
    expect(send).not.toHaveBeenCalled();
  });
});

describe("the doubt about a message", () => {
  it.each([
    ["here, whose answer was lost", "here", DOUBT, true],
    ["here, out of a held queue", "here", "The Turn Before It Did Not Finish", false],
    ["elsewhere", "elsewhere", null, false],
    ["in a window that is gone", "gone", null, true],
    ["in a window that is gone, out of a held queue", "gone", "The Queue Is Full", true],
  ] as const)("is there for one that was sent %s: %s", async (_, sender, why, isIt) => {
    const { isInDoubt } = await openWindow();
    const message = { ...waiting("Once"), sending: true };
    const queue = { messages: [message], held: null, why, sender };
    expect(isInDoubt(queue, message)).toBe(isIt);
    expect(isInDoubt(queue, waiting("Next"))).toBe(false);
  });

  /** "First" was handed over and no answer came; "Second" stands behind it. */
  async function inDoubt() {
    installPageLocks();
    const opened = await openWindow();
    send.mockRejectedValueOnce(lost());
    opened.enqueue(A, "First");
    opened.enqueue(A, "Second");
    await settle();
    expect(opened.queue()).toMatchObject({ held: "failed", why: DOUBT });
    return { ...opened, first: opened.queue()?.messages[0]?.id ?? "" };
  }

  it("stays when the message after it is refused, and says that too", async () => {
    installPageLocks();
    const { enqueue, isInDoubt, queue, release, remove, stopAndSend, texts } = await openWindow();
    send.mockRejectedValueOnce(lost());
    enqueue(A, "One");
    await settle();
    enqueue(A, "Two");
    const [one, two] = queue()?.messages ?? [];
    if (one === undefined || two === undefined) throw new Error("Not queued");
    send.mockRejectedValueOnce(new Error("The Queue Is Full"));
    await stopAndSend(A, "Two", two.id);
    await settle();
    const doubts = () => {
      const all = queue();
      return all?.messages.filter((message) => isInDoubt(all, message)).map(({ text }) => text);
    };
    expect(texts()).toEqual(["Two", "One"]);
    expect(doubts()).toEqual(["One"]);
    expect(queue()).toMatchObject({ held: "failed", why: DOUBT, also: "The Queue Is Full" });
    remove(A, queue()?.messages[0]?.id ?? "");
    expect(doubts()).toEqual(["One"]);
    remove(A, one.id);
    enqueue(A, "Three");
    await settle();
    expect(sent().at(-1)).toEqual([A, "Three"]);
    release(A);
  });

  it("goes with it when it is removed, and comes back with an undo", async () => {
    const { first, queue, remove } = await inDoubt();
    const turn = begin();
    const undo = remove(A, first);
    expect(queue()).toMatchObject({ held: null, why: null, messages: [{ text: "Second" }] });
    // What stops the queue meanwhile is not what is to be said of this one.
    end(turn, "error");
    await settle();
    expect(queue()?.why).toBe("The Turn Before It Did Not Finish");
    undo();
    expect(queue()).toMatchObject({
      held: "failed",
      why: DOUBT,
      messages: [{ sending: true }, {}],
    });
  });

  it("goes with it when it is removed, and lets the next one go", async () => {
    const { first, remove } = await inDoubt();
    remove(A, first);
    await settle();
    expect(texts()).toEqual(["First", "Second"]);
  });

  it("goes also when another window removes it, and the one that sends goes on", async () => {
    const { first } = await inDoubt();
    const second = await openWindow();
    second.remove(A, first);
    tell();
    await settle();
    expect(texts()).toEqual(["First", "Second"]);
  });

  it("goes with it when it is sent again", async () => {
    const { first, stopAndSend } = await inDoubt();
    await stopAndSend(A, "First", first);
    runSent();
    await settle();
    expect(texts()).toEqual(["First", "First", "Second"]);
    expect(send.mock.calls[1]?.[2]).not.toBe(first);
  });

  it("goes when the log names the message, and lets the next one go", async () => {
    const { askLog, first } = await inDoubt();
    askLog(foldLog([{ ...named(first), ts: 1 }]));
    await settle();
    expect(texts()).toEqual(["First", "Second"]);
  });

  it("leaves the queue held by the turn that was stopped for it when it is removed", async () => {
    installPageLocks();
    const { enqueue, queue, remove, stopAndSend } = await openWindow();
    const turn = begin();
    enqueue(A, "Waits");
    await stopAndSend(A, "Now");
    send.mockRejectedValueOnce(lost());
    end(turn, "error");
    await settle();
    expect(queue()?.why).toBe(DOUBT);
    remove(A, queue()?.messages[0]?.id ?? "");
    await settle();
    expect(queue()?.why).toBe("The Turn Before It Did Not Finish");
    expect(texts()).toEqual(["Now"]);
  });

  it("does not come back with a message that was never in doubt", async () => {
    const { first, queue, remove } = await inDoubt();
    const undo = remove(A, queue()?.messages[1]?.id ?? "");
    begin();
    applyEvent(named(first));
    expect(queue()).toBeUndefined();
    undo();
    expect(queue()).toMatchObject({ held: null, why: null, messages: [{ text: "Second" }] });
  });

  it.each([
    ["arrived", null, ["Second"], null],
    ["was refused", new Error("Full"), ["First", "Second"], "Full"],
  ])("is none about a message that %s after it was removed", async (_, error, left, why) => {
    installPageLocks();
    const { enqueue, queue, remove, texts: shown } = await openWindow();
    const reply = Promise.withResolvers<null>();
    send.mockReturnValueOnce(reply.promise);
    enqueue(A, "First");
    enqueue(A, "Second");
    await settle();
    const undo = remove(A, queue()?.messages[0]?.id ?? "");
    begin();
    if (error === null) reply.resolve(null);
    else reply.reject(error);
    await settle();
    undo();
    expect(shown()).toEqual(left);
    expect(JSON.parse(localStorage.getItem(KEY) ?? "").messages).toHaveLength(left.length);
    expect(queue()).toMatchObject({ why, messages: left.map(() => ({ sending: false })) });
  });

  it("is over when the window that sent it says that it arrived", async () => {
    installPageLocks();
    const first = await openWindow();
    const reply = Promise.withResolvers<null>();
    send.mockReturnValueOnce(reply.promise);
    first.enqueue(A, "One");
    first.enqueue(A, "Two");
    await settle();
    const second = await openWindow();
    await settle();
    const now = second.stopAndSend(A, "Now");
    expect(second.queue()?.why).toBe(DOUBT);
    reply.resolve(null);
    await now;
    await settle();
    tell();
    runSent();
    await settle();
    tell();
    runSent();
    await settle();
    expect(texts()).toEqual(["One", "Now", "Two"]);
    expect(second.queue()).toBeUndefined();
  });
});

describe("the window that sends a queue", () => {
  const held = ({ useCompose }: Awaited<ReturnType<typeof openWindow>>) =>
    [A, B].map((thread) => useCompose.getState().queues.get(thread)?.held);

  it("is asked for once and judged for each of its queues", async () => {
    const { hold } = installPageLocks();
    const gone = await hold("swarm-page-other");
    for (const thread of [A, B]) {
      begin(thread);
      leave([waiting("Waits")], "other", thread);
    }
    const opened = await openWindow();
    await settle();
    expect(held(opened)).toEqual([null, null]);
    gone();
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
    expect(held(opened)).toEqual(["restored", "restored"]);
  });

  it("is asked for when another window writes", async () => {
    const { hold } = installPageLocks();
    await hold("swarm-page-other");
    const opened = await openWindow();
    begin();
    leave([waiting("Waits")], "other");
    tell();
    await settle();
    expect(opened.queue()?.held).toBeNull();
  });

  it("is asked for again while its queue stands still, though nothing else happens", async () => {
    const { hold } = installPageLocks();
    const gone = await hold("swarm-page-other");
    const turn = begin();
    leave([waiting("Waits")], "other");
    onTestFinished(() => void vi.useRealTimers());
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const opened = await openWindow();
    // Asked for a moment ago, and the turn ends now.
    await vi.advanceTimersByTimeAsync(10);
    end(turn);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(opened.queue()?.held).toBeNull();
    gone();
    await vi.advanceTimersByTimeAsync(5000);
    expect(opened.queue()?.held).toBe("restored");
    // It is known now, and nobody is asked for ever.
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("a queue that this version cannot read whole", () => {
  it("keeps the messages that it can read, and puts what it was aside", async () => {
    installPageLocks();
    leave([waiting("Good"), { id: 2, text: "Odd" }]);
    const was = localStorage.getItem(KEY);
    const { enqueue, texts: shown } = await openWindow();
    expect(shown()).toEqual(["Good"]);
    enqueue(A, "New");
    expect(shown()).toEqual(["Good", "New"]);
    enqueue(A, "Newer");
    const aside = Object.keys(localStorage).filter((key) => key.startsWith("swarm.unread."));
    expect(aside.map((key) => localStorage.getItem(key))).toEqual([was]);
  });

  it("is put aside once, however often a queue that has no room is changed", async () => {
    installPageLocks();
    leave([waiting("Good"), waiting("Better"), { id: 2, text: "Odd" }]);
    const was = localStorage.getItem(KEY);
    const { setItem } = Storage.prototype;
    // The copy fits; the queue, once it is longer, does not.
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (key === KEY && value.length > (this.getItem(key) ?? "").length) {
        throw new DOMException("Full", "QuotaExceededError");
      }
      setItem.call(this, key, value);
    });
    const copies = () =>
      Object.keys(localStorage)
        .filter((key) => key.startsWith("swarm.unread."))
        .map((key) => localStorage.getItem(key));
    const before = await openWindow();
    begin();
    before.enqueue(A, "x".repeat(400));
    before.enqueue(A, "y".repeat(400));
    before.edit(A, "Good", "z".repeat(400));
    expect(copies()).toEqual([was]);
    // What it can read leaves the disk, and what it cannot stays there.
    before.remove(A, "Good");
    before.edit(A, "Better", "z".repeat(400));
    expect(localStorage.getItem(KEY)).not.toBe(was);
    expect(copies()).toEqual([was]);
    const after = await reload(before);
    after.enqueue(A, "x".repeat(400));
    expect(copies()).toEqual([was]);
    // Something else that cannot be read has a copy of its own.
    leave([{ id: 3, text: "Odder" }]);
    after.enqueue(A, "x".repeat(400));
    expect(copies()).toHaveLength(2);
  });

  it("does not write over it where there is no room to put it aside", async () => {
    installPageLocks();
    const was = JSON.stringify(["From a later version", "x".repeat(400)]);
    localStorage.setItem(KEY, was);
    fill();
    const { enqueue, texts: shown, useCompose } = await openWindow();
    begin();
    enqueue(A, "New");
    expect(shown()).toEqual(["New"]);
    expect(useCompose.getState().keeps).toBe(false);
    expect(localStorage.getItem(KEY)).toBe(was);
  });

  it("takes a message that does not say whether it was sent for one that may have been", async () => {
    installPageLocks();
    leave([{ id: "1", text: "Once", at: 0 }]);
    const { queue, release } = await openWindow();
    release(A);
    await settle();
    expect(queue()?.messages).toMatchObject([{ sending: true }]);
    expect(send).not.toHaveBeenCalled();
  });

  it("shows nothing that will not go out when the storage was emptied elsewhere", async () => {
    installPageLocks();
    const { enqueue, queue, setDraft, useCompose } = await openWindow();
    begin();
    enqueue(A, "One");
    setDraft(`thread:${A}`, "Half a thought");
    localStorage.clear();
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    expect(queue()).toBeUndefined();
    expect(useCompose.getState().drafts.get(`thread:${A}`)).toBe("Half a thought");
  });
});

describe("the turn before a message", () => {
  it("is judged once more when the lock came late", async () => {
    const { hold } = installPageLocks();
    const { enqueue, queue } = await openWindow();
    const giveBack = await hold(`swarm-queue-${A}`);
    enqueue(A, "Then this");
    await settle();
    end(begin(), "error");
    giveBack();
    await settle();
    expect(send).not.toHaveBeenCalled();
    expect(queue()).toMatchObject({ held: "failed", why: "The Turn Before It Did Not Finish" });
  });

  it("holds nothing when it had failed before the queue began", async () => {
    installPageLocks();
    const { enqueue } = await openWindow();
    end(begin(), "error");
    enqueue(A, "After it");
    await settle();
    expect(texts()).toEqual(["After it"]);
  });

  it("holds nothing at a word, whatever failed until then", async () => {
    installPageLocks();
    leave([waiting("Old")]);
    const { release } = await openWindow();
    end(begin(), "error");
    release(A);
    await settle();
    expect(texts()).toEqual(["Old"]);
  });
});

describe("a message that is being changed", () => {
  it("does not go out until the change is over", async () => {
    installPageLocks();
    const { edit, enqueue, queue, rewrite } = await openWindow();
    const turn = begin();
    enqueue(A, "Delete it");
    const id = queue()?.messages[0]?.id ?? "";
    rewrite(A, id);
    end(turn);
    await settle();
    expect(send).not.toHaveBeenCalled();
    edit(A, id, "Keep it");
    rewrite(A, null);
    await settle();
    expect(texts()).toEqual(["Keep it"]);
  });
});

describe("stopAndSend", () => {
  it("asks to cancel a turn that has no id yet", async () => {
    installPageLocks();
    const { stopAndSend } = await openWindow();
    const requestCancel = vi.fn();
    useAgentSessionStore.setState({ requestCancel });
    useAgentSessionStore.getState().addUserTurn(A, "1", "Runs");
    await stopAndSend(A, "Now");
    expect(requestCancel).toHaveBeenCalledWith(A);
    expect(agentCancel).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("stops the turn, then sends before all that waits", async () => {
    installPageLocks();
    const { enqueue, stopAndSend, texts } = await openWindow();
    const turn = begin();
    enqueue(A, "Waits");
    await stopAndSend(A, "Now");
    expect(vi.mocked(agentCancel).mock.calls).toEqual([[A, turn]]);
    expect(send).not.toHaveBeenCalled();
    end(turn, "error");
    await settle();
    expect(sent()).toEqual([[A, "Now"]]);
    expect(texts()).toEqual(["Waits"]);
  });

  it("leaves the message first in the queue when the turn is not stopped", async () => {
    installPageLocks();
    vi.mocked(agentCancel).mockRejectedValue(new Error("Not Now"));
    const { stopAndSend, texts } = await openWindow();
    const turn = begin();
    await expect(stopAndSend(A, "Now")).rejects.toThrow("Not Now");
    expect(texts()).toEqual(["Now"]);
    end(turn);
    await settle();
    expect(sent()).toEqual([[A, "Now"]]);
  });

  it("lets nothing else out of a queue that waits for a word", async () => {
    installPageLocks();
    const old = [{ id: "1", text: "Old", at: 0, sending: false, now: true }];
    localStorage.setItem(KEY, JSON.stringify({ owner: "gone", why: null, messages: old }));
    const { queue, stopAndSend, texts } = await openWindow();
    // It was asked for at once in a window that is gone: that word does not outlive it.
    await stopAndSend(A, "Now");
    await settle();
    runSent();
    await settle();
    expect(sent()).toEqual([[A, "Now"]]);
    expect(texts()).toEqual(["Old"]);
    expect(queue()?.held).toBe("failed");
  });
});

describe("a draft", () => {
  it("is written while it is typed, and not only when the window goes", async () => {
    const { setDraft } = await openWindow();
    onTestFinished(() => void vi.useRealTimers());
    vi.useFakeTimers();
    setDraft(`thread:${A}`, "Half a thought");
    vi.advanceTimersByTime(400);
    expect(localStorage.getItem(`swarm.draft.thread:${A}`)).toBe("Half a thought");
  });

  it("stays as it was changed here when another window writes, also before it was written", async () => {
    const { setDraft, useCompose } = await openWindow();
    const key = `thread:${A}` as const;
    setDraft(key, "Mine");
    localStorage.setItem(`swarm.draft.${key}`, "Theirs");
    window.dispatchEvent(new StorageEvent("storage", { key: `swarm.draft.${key}` }));
    expect(useCompose.getState().drafts.get(key)).toBe("Mine");
  });

  it("is there again after a reload, and not once it was sent", async () => {
    const before = await openWindow();
    before.setDraft(`thread:${A}`, "Half a thought");
    before.setDraft("new:", "A task");
    window.dispatchEvent(new Event("pagehide"));
    before.setDraft("new:", "");
    const { drafts } = await openWindow();
    expect([...drafts]).toEqual([[`thread:${A}`, "Half a thought"]]);
  });

  it("goes from every window where nobody changed it, and stays where somebody did", async () => {
    const key = `thread:${A}` as const;
    const tell = () =>
      window.dispatchEvent(new StorageEvent("storage", { key: `swarm.draft.${key}` }));
    const write = () => window.dispatchEvent(new Event("pagehide"));
    const [a, b] = [await openWindow(), await openWindow()];
    const words = ({ useCompose }: typeof a) => useCompose.getState().drafts.get(key);
    a.setDraft(key, "Mine");
    write();
    tell();
    expect(words(b)).toBe("Mine");
    a.setDraft(key, "");
    tell();
    expect(words(b)).toBeUndefined();
    a.setDraft(key, "Mine");
    write();
    tell();
    b.setDraft(key, "Mine, and more");
    write();
    a.setDraft(key, "");
    expect(localStorage.getItem(`swarm.draft.${key}`)).toBe("Mine, and more");
    expect(words(b)).toBe("Mine, and more");
  });
});

describe("the message of a ship", () => {
  it("`ship:` is a key like the others: it is stored while it is typed, read again after a reload, and gone once it is emptied", async () => {
    const key = `ship:${A}` as const;
    const { setDraft } = await openWindow();
    onTestFinished(() => void vi.useRealTimers());
    vi.useFakeTimers();
    setDraft(key, "fix: the tide");
    vi.advanceTimersByTime(400);
    expect(localStorage.getItem(`swarm.draft.${key}`)).toBe("fix: the tide");
    vi.useRealTimers();
    const after = await openWindow();
    expect([...after.drafts]).toEqual([[key, "fix: the tide"]]);
    after.setDraft(key, "");
    expect(localStorage.getItem(`swarm.draft.${key}`)).toBeNull();
    expect((await openWindow()).drafts.size).toBe(0);
  });
});

describe("one draft in two windows that both hold words", () => {
  const key = `thread:${A}` as const;
  /** Each window writes what is not written yet, and hears of what the other wrote. */
  const write = () => {
    window.dispatchEvent(new Event("pagehide"));
    window.dispatchEvent(new StorageEvent("storage", { key: `swarm.draft.${key}` }));
  };
  const kept = () => Object.keys(localStorage).filter((name) => name.startsWith("swarm.aside."));
  /** `a` got a message back, and `b` typed meanwhile. */
  async function apart() {
    const [a, b] = [await openWindow(), await openWindow()];
    const words = ({ useCompose }: typeof a) => useCompose.getState().drafts.get(key);
    b.setDraft(key, "Another thou");
    a.giveBack(A, "1", "Refused", "The Queue Is Full");
    window.dispatchEvent(new Event("pagehide"));
    b.setDraft(key, "Another thought");
    write();
    return { a, b, words };
  }

  it("leaves the words of a refused message in their box while somebody types in the other", async () => {
    const { a, b, words } = await apart();
    expect(words(a)).toContain("Refused");
    expect(a.useCompose.getState().refusals.get(A)?.reason).toBe("The Queue Is Full");
    expect(words(b)).toBe("Another thought");
    // Whoever types on in the one takes nothing from the other.
    a.setDraft(key, "Refused, and more");
    write();
    expect([words(a), words(b)]).toEqual(["Refused, and more", "Another thought"]);
    b.setDraft(key, "Another thought, longer");
    write();
    expect([words(a), words(b)]).toEqual(["Refused, and more", "Another thought, longer"]);
  });

  it("has all of them in the box of the window that opens next, and none once they were sent", async () => {
    const { a, b, words } = await apart();
    a.setDraft(key, "Refused, and more");
    write();
    a.stop();
    b.stop();
    const next = await openWindow();
    const text = words(next) ?? "";
    expect(text.split("\n\n").toSorted()).toEqual(["Another thought", "Refused, and more"]);
    next.setDraft(key, "");
    expect(kept()).toEqual([]);
    expect(localStorage.getItem(`swarm.draft.${key}`)).toBeNull();
    expect(words(await openWindow())).toBeUndefined();
  });

  it("does not bring back what one of them sent, and keeps what the other holds", async () => {
    const { a, b, words } = await apart();
    b.setDraft(key, "");
    write();
    expect(words(a)).toContain("Refused");
    expect(words(b)).toBeUndefined();
    a.setDraft(key, "");
    write();
    expect(kept()).toEqual([]);
    expect(words(await openWindow())).toBeUndefined();
  });

  describe("whose box began with what was put aside", () => {
    /** Every window hears of `name`; without one, of the draft and of what was put aside. */
    const hear = (name?: string) => {
      const names = name === undefined ? [`swarm.draft.${key}`, ...aside] : [name];
      for (const one of names) {
        window.dispatchEvent(new StorageEvent("storage", { key: one }));
      }
    };
    /** The names of what was put aside, also once it is gone. */
    let aside: string[] = [];
    /** As `apart`, and then `a`, `b` or both go, and another window opens for each. */
    async function again(...which: readonly ("a" | "b")[]) {
      const { a, b, words } = await apart();
      aside = kept();
      expect(aside).toHaveLength(1);
      if (which.includes("a")) a.stop();
      if (which.includes("b")) b.stop();
      const c = which.includes("a") ? await openWindow() : a;
      const d = which.includes("b") ? await openWindow() : b;
      return { c, d, words };
    }
    // What `a` holds was put aside, and what `b` holds is the draft.
    const BOTH = "Refused\n\nAnother thought";

    it("lets go of the draft once another window has sent it", async () => {
      const { c, d, words } = await again("a");
      expect(words(c)).toBe(BOTH);
      d.setDraft(key, "");
      hear();
      expect(words(c)).toBe("Refused");
    });

    it("lets go of what was put aside once the window that shows it has sent it", async () => {
      const { c, d, words } = await again("b");
      expect(words(d)).toBe(BOTH);
      c.setDraft(key, "");
      // Of the draft nothing is told: it stands as it did.
      hear(aside[0]);
      expect(words(d)).toBe("Another thought");
    });

    it.each(["the draft", "what was put aside"])(
      "holds nothing that the other one sent, which began with all of it too, told first of %s",
      async (first) => {
        const { c, d, words } = await again("a", "b");
        expect([words(c), words(d)]).toEqual([BOTH, BOTH]);
        c.setDraft(key, "");
        if (first === "the draft") hear();
        else for (const name of [...aside, `swarm.draft.${key}`]) hear(name);
        expect(words(d)).toBeUndefined();
      },
    );

    it("follows what is typed on in another one, and keeps all of it once somebody typed here", async () => {
      const { c, d, words } = await again("a", "b");
      c.setDraft(key, `${BOTH}, and more`);
      window.dispatchEvent(new Event("pagehide"));
      hear();
      expect(words(d)).toBe(`${BOTH}, and more`);
      d.setDraft(key, `${BOTH}, and mine`);
      c.setDraft(key, "");
      hear();
      expect(words(d)).toBe(`${BOTH}, and mine`);
    });

    it("keeps its draft where a third window wrote over that, and lets go of the rest all the same", async () => {
      const { c, d, words } = await again("b");
      const third = `swarm.aside.${key}.third`;
      localStorage.setItem(third, "Another thought");
      hear(third);
      localStorage.setItem(`swarm.draft.${key}`, "Third");
      hear(`swarm.draft.${key}`);
      expect(words(d)).toBe(BOTH);
      c.setDraft(key, "");
      hear(aside[0]);
      expect(words(d)).toBe("Another thought");
    });
  });

  it("writes over nothing that it could not put aside first", async () => {
    const [a, b] = [await openWindow(), await openWindow()];
    b.setDraft(key, "B");
    a.setDraft(key, "A, which is longer");
    b.stop();
    window.dispatchEvent(new Event("pagehide"));
    fill();
    // The window's own timer writes, as nothing else tells it to.
    await new Promise((resolve) => setTimeout(resolve, 450));
    expect(localStorage.getItem(`swarm.draft.${key}`)).toBe("A, which is longer");
    expect(b.useCompose.getState()).toMatchObject({ keeps: false });
    expect(b.useCompose.getState().drafts.get(key)).toBe("B");
  });
});

describe("a message that was refused", () => {
  it("comes back to its own box, in the order it was sent, above what was typed since", async () => {
    const { giveBack, setDraft, useCompose } = await openWindow();
    const draft = (thread = A) => useCompose.getState().drafts.get(`thread:${thread}`);
    setDraft(`thread:${A}`, "Typed");
    giveBack(A, "1", "One", "Full");
    giveBack(A, "2", "Two", "Full");
    expect(draft()).toBe("One\n\nTwo\n\nTyped");
    expect(draft(B)).toBeUndefined();
    setDraft(`thread:${A}`, "Won");
    giveBack(A, "3", "Three", "Still Full");
    expect(draft()).toBe("Three\n\nWon");
    expect(useCompose.getState().refusals.get(A)?.reason).toBe("Still Full");
    setDraft(`thread:${A}`, "");
    expect(useCompose.getState().refusals.get(A)).toMatchObject({
      reason: null,
      ids: new Set(["1", "2", "3"]),
    });
    giveBack(A, "4", "Four", "Full");
    expect(draft()).toBe("Four");
    expect(useCompose.getState().refusals.get(A)?.ids).toEqual(new Set(["1", "2", "3", "4"]));
  });
});
