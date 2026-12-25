import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentSessionStartedPayload } from "#lib/agent-events";
import { type AgentTranscriptEvent, useAgentSessionStore } from "#store/agent-sessions";

const W = "11111111-2222-4333-8444-555555555555";

const SESSION: AgentSessionStartedPayload = {
  workerId: W,
  provider: "claude_code",
  sessionKey: W,
  model: "opus",
  cwd: "/repo",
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
};

const store = () => useAgentSessionStore.getState();

const ask = (seq: number, requestId: string, turnId: string): AgentTranscriptEvent => ({
  type: "agent_permission_request",
  seq,
  payload: { workerId: W, turnId, requestId, tool: "Bash", input: {} },
});

const settle = (seq: number, turnId: string): AgentTranscriptEvent => ({
  type: "agent_turn_settled",
  seq,
  payload: { workerId: W, turnId, status: "ok", durationMs: 1 },
});

beforeEach(() => store().setSession(W, SESSION));
afterEach(() => store().removeSession(W));

describe("waitingApprovals", () => {
  const waiting = () => store().transcripts.get(W)?.waitingApprovals;

  it("rises on each question and falls once it is answered", () => {
    store().applyEvent(ask(1, "r1", "t1"));
    store().applyEvent(ask(2, "r2", "t1"));
    expect(waiting()).toBe(2);

    // An answer still in flight leaves the provider blocked.
    store().setPermissionState(W, "r1", "answering");
    expect(waiting()).toBe(2);
    store().setPermissionState(W, "r1", "allow", "answering");
    expect(waiting()).toBe(1);
  });

  it("drops the settled turn's questions and keeps another turn's", () => {
    store().applyEvent(ask(1, "r1", "t1"));
    store().applyEvent(ask(2, "r2", "t2"));

    store().applyEvent(settle(3, "t1"));

    expect(waiting()).toBe(1);
  });

  it("does not count a denial the provider only reports", () => {
    store().applyEvent({
      type: "agent_permission_request",
      seq: 1,
      payload: {
        workerId: W,
        turnId: "t1",
        requestId: "r1",
        tool: "Bash",
        input: {},
        suggestedDecision: "deny",
      },
    });

    expect(waiting()).toBe(0);
  });
});
