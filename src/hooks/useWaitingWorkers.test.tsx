import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { useChatAsks } from "#hooks/useChatAsks";
import { useWaitingWorkers } from "#hooks/useWaitingWorkers";
import { publishToolApprovals } from "#lib/tool-approvals";
import { useAgentSessionStore } from "#store/agent-sessions";

const SESSION = "11111111-2222-4333-8444-555555555555";
const CHAT = "66666666-7777-4888-8999-aaaaaaaaaaaa";

const call = (id: string, workerId?: string) => ({
  id,
  tool: "run_command",
  input: {},
  sessionAllowed: true,
  ...(workerId !== undefined && { workerId }),
});

afterEach(() =>
  act(() => {
    publishToolApprovals([]);
    useAgentSessionStore.getState().removeSession(SESSION);
  }),
);

it("names each waiting worker once, from provider sessions and webview tool calls", () => {
  const { result } = renderHook(() => useWaitingWorkers());
  expect(result.current).toEqual([]);

  act(() => {
    const { setSession, applyEvent } = useAgentSessionStore.getState();
    setSession(SESSION, {
      workerId: SESSION,
      provider: "codex",
      sessionKey: "thread",
      model: "",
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
      type: "agent_permission_request",
      seq: 1,
      payload: { workerId: SESSION, turnId: "t1", requestId: "r1", tool: "shell", input: {} },
    });
    publishToolApprovals([call("a", CHAT), call("b", CHAT), call("c", SESSION), call("d")]);
  });
  expect(result.current).toEqual([SESSION, CHAT]);

  const asks = renderHook(() => useChatAsks()).result;
  const before = asks.current;
  expect(before).toEqual([new Map([[1, null]])]);
  // What streams into a chat is nothing to those who read its questions.
  act(() =>
    useAgentSessionStore.getState().applyEvent({
      type: "agent_turn_delta",
      seq: 2,
      payload: { workerId: SESSION, turnId: "t1", blockIndex: 0, kind: "text", text: "On It" },
    }),
  );
  expect(asks.current).toBe(before);

  act(() => useAgentSessionStore.getState().removeSession(SESSION));
  expect(result.current).toEqual([CHAT, SESSION]);

  act(() => publishToolApprovals([]));
  expect(result.current).toEqual([]);
});
