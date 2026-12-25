// agent_session_started / agent_session_exited -> useAgentSessionStore
// setSession / endSession, and the list read on attach, with the event bus
// mocked (same harness as useWorkerEvents.test.tsx).

import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAgentSessionEvents } from "#hooks/useAgentSessionEvents";
import type { Capabilities } from "#lib/agent-events";
import { listAgentSessions } from "#lib/tauri";
import { useAgentSessionStore } from "#store/agent-sessions";
import type { LooseHandler } from "#test/mock-types";

type Handler = LooseHandler<{ payload: unknown }>;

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
}));

function resetStore(): void {
  for (const [id] of useAgentSessionStore.getState().sessions) {
    useAgentSessionStore.getState().removeSession(id);
  }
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

describe("useAgentSessionEvents", () => {
  beforeEach(() => {
    resetStore();
    registered.clear();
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
      },
    });

    const session = useAgentSessionStore.getState().sessions.get(workerId);
    expect(session?.provider).toBe("claude_code");
    expect(session?.model).toBe("claude-sonnet-5");
  });

  it("reads the server's list each time the stream attaches, after it subscribed", async () => {
    const workerId = "22222222-3333-4333-8444-555555555555";
    vi.mocked(listAgentSessions).mockImplementation(async () => {
      expect(registered.has("agent_session_started")).toBe(true);
      return {
        asOfSeq: 9,
        turns: { limit: 3, running: 0, queued: 0 },
        sessions: [
          {
            workerId,
            provider: "codex",
            sessionKey: "thread",
            model: "gpt",
            cwd: "/repo",
            capabilities: CAPABILITIES,
            trustTier: "standard",
            startedAtMs: 1,
            openPermissions: [],
          },
        ],
      };
    });
    renderHook(() => useAgentSessionEvents());

    attach();
    await vi.waitFor(() =>
      expect(useAgentSessionStore.getState().sessions.get(workerId)?.provider).toBe("codex"),
    );
    attach();
    expect(listAgentSessions).toHaveBeenCalledTimes(2);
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
