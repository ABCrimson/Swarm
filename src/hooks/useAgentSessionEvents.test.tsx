// agent_session_started / agent_session_exited -> useAgentSessionStore
// setSession / endSession, and the list read on attach, with the event bus
// mocked (same harness as useWorkerEvents.test.tsx).

import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { useAgentSessionEvents } from "#hooks/useAgentSessionEvents";
import type { AgentSessionList, Capabilities } from "#lib/agent-events";
import { agentCancel, listAgentSessions } from "#lib/tauri";
import { useAgentSessionStore } from "#store/agent-sessions";
import type { LooseHandler } from "#test/mock-types";

type Handler = LooseHandler<{ seq?: number; causeSeq?: number | undefined; payload: unknown }>;

const registered = new Map<string, Handler>();
/** What the hook runs when the stream attaches. */
let attach: () => void = () => {};

vi.mock(import("#lib/event-bus"), async (importOriginal) => ({
  ...(await importOriginal()),
  onAttached: vi.fn((handler: () => void) => {
    attach = handler;
    return () => {};
  }),
  onEvent: vi.fn((type: string, handler: Handler) => {
    registered.set(type, handler);
    return () => registered.delete(type);
  }),
}));

vi.mock(import("#lib/tauri"), async (importOriginal) => ({
  ...(await importOriginal()),
  listAgentSessions: vi.fn(),
  agentCancel: vi.fn(async () => {}),
}));

function resetStore(): void {
  useAgentSessionStore.setState(useAgentSessionStore.getInitialState(), true);
}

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

/** The server's list read at `asOfSeq`, naming an idle session of each worker. */
const list = (asOfSeq: number, ...workerIds: string[]): AgentSessionList => ({
  asOfSeq,
  turns: { limit: 3, running: 0, queued: 0 },
  sessions: workerIds.map((workerId) => ({
    workerId,
    provider: "codex",
    sessionKey: "thread",
    model: "gpt",
    cwd: "/repo",
    capabilities: CAPABILITIES,
    trustTier: "standard",
    startedAtMs: 1,
    openPermissions: [],
  })),
});

describe("useAgentSessionEvents", () => {
  beforeEach(() => {
    resetStore();
    registered.clear();
    vi.mocked(listAgentSessions).mockReset();
  });
  afterEach(resetStore);

  it("records a session on agent_session_started", () => {
    const workerId = "11111111-2222-3333-8444-555555555555";

    renderHook(() => useAgentSessionEvents());
    registered.get("agent_session_started")?.({
      payload: {
        workerId,
        provider: "claude_code",
        sessionKey: workerId,
        model: "claude-sonnet-5",
        cwd: "/repo",
        capabilities: CAPABILITIES,
        trustTier: "restricted",
      },
    });

    const session = useAgentSessionStore.getState().sessions.get(workerId);
    expect(session?.provider).toBe("claude_code");
    // At once: the server's list, which names it too, is read at the next attach.
    expect(session?.trustTier).toBe("restricted");
    expect(session?.model).toBe("claude-sonnet-5");
  });

  it("reads the server's list each time the stream attaches, after it subscribed", async () => {
    const workerId = "22222222-3333-4333-8444-555555555555";
    vi.mocked(listAgentSessions).mockImplementation(async () => {
      expect(registered.has("agent_session_started")).toBe(true);
      return list(9, workerId);
    });
    renderHook(() => useAgentSessionEvents());

    attach();
    await vi.waitFor(() =>
      expect(useAgentSessionStore.getState().sessions.get(workerId)?.provider).toBe("codex"),
    );
    attach();
    expect(listAgentSessions).toHaveBeenCalledTimes(2);
  });

  it("takes what streams on after the stream attached again for text with a hole", async () => {
    const workerId = "22222222-3333-4333-8444-555555555555";
    vi.mocked(listAgentSessions).mockResolvedValue(list(1, workerId));
    renderHook(() => useAgentSessionEvents());
    const of = { workerId, turnId: "t1" };
    const wrote = (seq: number, text: string) =>
      registered.get("agent_turn_delta")?.({
        seq,
        payload: { ...of, blockIndex: 0, kind: "text", text },
      });
    registered.get("agent_turn_dispatched")?.({ seq: 1, payload: of });
    wrote(2, "One. ");
    attach();
    wrote(9, "Four.");
    const chat = useAgentSessionStore.getState().transcripts.get(workerId);
    expect([...(chat?.streaming.values() ?? [])]).toMatchObject([
      { text: "One. Four.", breaks: [5] },
    ]);
    await vi.waitFor(() => expect(useAgentSessionStore.getState().listed).toBe(true));
  });

  it("stops reading the list when it unmounts between two tries", async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(listAgentSessions).mockRejectedValue(new Error("busy"));
    const { unmount } = renderHook(() => useAgentSessionEvents());
    attach();
    await vi.advanceTimersByTimeAsync(100);

    unmount();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(listAgentSessions).toHaveBeenCalledTimes(1);
  });

  it("reads the list again, once, for a session it left out that has begun to speak", async () => {
    const workerId = "44444444-5555-4666-8777-888888888888";
    const block = (seq: number) =>
      registered.get("agent_block")?.({
        seq,
        payload: { workerId, turnId: "t1", blockIndex: 0, kind: "text", content: {} },
      });
    // Attached between the head and the sessions of the first list: its start is at 3, below the head.
    vi.mocked(listAgentSessions)
      .mockResolvedValueOnce(list(5))
      .mockResolvedValue(list(5, workerId));
    renderHook(() => useAgentSessionEvents());
    attach();
    await vi.waitFor(() => expect(useAgentSessionStore.getState().listed).toBe(true));

    block(4);
    expect(listAgentSessions).toHaveBeenCalledTimes(1);

    block(6);
    block(7);
    await vi.waitFor(() =>
      expect(useAgentSessionStore.getState().sessions.get(workerId)?.provider).toBe("codex"),
    );
    block(8);
    expect(listAgentSessions).toHaveBeenCalledTimes(2);
  });

  it("asks once per attachment about a worker no list ever names", async () => {
    const workerId = "44444444-5555-4666-8777-999999999999";
    const block = (seq: number) =>
      registered.get("agent_block")?.({
        seq,
        payload: { workerId, turnId: "t1", blockIndex: 0, kind: "text", content: {} },
      });
    vi.mocked(listAgentSessions).mockResolvedValue(list(5));
    renderHook(() => useAgentSessionEvents());
    // Before any list there is nothing to have left it out.
    block(1);
    expect(listAgentSessions).not.toHaveBeenCalled();
    attach();
    await vi.waitFor(() => expect(useAgentSessionStore.getState().listed).toBe(true));

    block(6);
    await vi.waitFor(() => expect(listAgentSessions).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    block(7);
    block(8);
    expect(listAgentSessions).toHaveBeenCalledTimes(2);
  });

  it("does not read the list for the ending of a message that follows its worker's kill", async () => {
    const workerId = "44444444-5555-4666-8777-000000000000";
    vi.mocked(listAgentSessions).mockResolvedValue(list(5));
    renderHook(() => useAgentSessionEvents());
    attach();
    await vi.waitFor(() => expect(useAgentSessionStore.getState().listed).toBe(true));

    registered.get("worker_killed")?.({ seq: 6, payload: { workerId } });
    registered.get("agent_turn_settled")?.({
      seq: 7,
      payload: { workerId, turnId: "fresh", status: "error", error: "Stopped", durationMs: 0 },
    });
    expect(listAgentSessions).toHaveBeenCalledTimes(1);
    expect(useAgentSessionStore.getState().transcripts.has(workerId)).toBe(false);
  });

  it("does not bring a killed worker's session back from a list read before the kill", async () => {
    const workerId = "22222222-3333-4333-8444-777777777777";
    vi.mocked(listAgentSessions).mockResolvedValue(list(9, workerId));
    renderHook(() => useAgentSessionEvents());
    registered.get("agent_session_exited")?.({ seq: 10, payload: { workerId } });
    registered.get("worker_killed")?.({ seq: 11, payload: { workerId } });

    attach();
    await vi.waitFor(() => expect(useAgentSessionStore.getState().listed).toBe(true));

    expect(useAgentSessionStore.getState().sessions.has(workerId)).toBe(false);
  });

  it("sends a Cancel that waited to the turn whose cause is its message, though its start is lost", () => {
    const workerId = "77777777-3333-4333-8444-555555555555";
    renderHook(() => useAgentSessionEvents());
    const { addUserTurn, requestCancel } = useAgentSessionStore.getState();
    addUserTurn(workerId, "mine", "Go");
    registered.get("agent_turn_requested")?.({
      seq: 1,
      payload: { workerId, requestId: "r", clientRequestId: "mine" },
    });
    requestCancel(workerId);
    const block = { turnId: "t", blockIndex: 0, kind: "text", content: { text: "x" } };
    registered.get("agent_block")?.({ seq: 3, causeSeq: 1, payload: { workerId, ...block } });
    expect(agentCancel).toHaveBeenCalledExactlyOnceWith(workerId, "t");
  });

  it("keeps an ended session's chat, and drops it with its worker", () => {
    const workerId = "22222222-3333-4333-8444-666666666666";
    renderHook(() => useAgentSessionEvents());
    registered.get("agent_block")?.({
      payload: {
        workerId,
        turnId: "t1",
        blockIndex: 0,
        kind: "text",
        content: { type: "text", text: "done" },
      },
    });
    registered.get("agent_session_exited")?.({ payload: { workerId } });
    expect(useAgentSessionStore.getState().transcripts.get(workerId)?.items).toHaveLength(1);

    registered.get("worker_killed")?.({ payload: { workerId } });
    expect(useAgentSessionStore.getState().transcripts.has(workerId)).toBe(false);
  });

  it("moves the session to the new model on agent_model_changed", () => {
    const workerId = "33333333-4444-4555-8666-777777777777";
    useAgentSessionStore.getState().setSession(workerId, {
      workerId,
      provider: "claude_code",
      sessionKey: workerId,
      model: "opus",
      cwd: "/repo",
      capabilities: CAPABILITIES,
    });

    renderHook(() => useAgentSessionEvents());
    registered.get("agent_model_changed")?.({
      payload: {
        workerId,
        turnId: null,
        from: "opus",
        to: "sonnet",
        scope: "session",
        reason: "refusal",
      },
    });

    expect(useAgentSessionStore.getState().sessions.get(workerId)?.model).toBe("sonnet");
  });

  it("removes the session on agent_session_exited", () => {
    const workerId = "22222222-3333-4444-8555-666666666666";
    useAgentSessionStore.getState().setSession(workerId, {
      workerId,
      provider: "claude_code",
      sessionKey: workerId,
      model: "sonnet",
      cwd: "/repo",
      capabilities: CAPABILITIES,
    });

    renderHook(() => useAgentSessionEvents());
    registered.get("agent_session_exited")?.({ payload: { workerId, exitCode: 0 } });

    expect(useAgentSessionStore.getState().sessions.has(workerId)).toBe(false);
  });
});
