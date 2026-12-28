import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionStartedPayload } from "#lib/agent-events";
import {
  type AgentTranscriptEvent,
  useAgentSessionStore,
  useSessionModel,
} from "#store/agent-sessions";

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

describe("a long turn", () => {
  it("has no row copied for a result but that of its call", () => {
    const of = { workerId: W, turnId: "t1" };
    for (let at = 0; at < 300; at++) {
      const payload = { ...of, toolUseId: `${at}`, name: "Bash", input: { command: `${at}` } };
      store().applyEvent({ type: "agent_tool_call", seq: at + 1, payload });
    }
    // Immer makes a proxy of each object that it hands out to be written to.
    const proxies = vi.spyOn(Proxy, "revocable");
    const payload = { ...of, toolUseId: "7", isError: false, content: "ok" };
    store().applyEvent({ type: "agent_tool_result", seq: 301, payload });
    const drafted = proxies.mock.calls.length;
    proxies.mockRestore();
    expect(store().transcripts.get(W)?.items[7]).toMatchObject({ result: payload });
    expect(drafted).toBeLessThan(20);
  });
});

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
    const asks = store().transcripts.get(W)?.asks;
    expect(asks?.get(1)).toBeGreaterThan(0);
    expect(asks?.get(2)).toBeNull();
    store().applyEvent(settle(3, "t1"));
    expect(store().transcripts.get(W)?.asks.has(2)).toBe(false);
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

describe("useSessionModel", () => {
  const model = () => renderHook(() => useSessionModel(W)).result.current;
  const change = (scope: "session" | "turn", to: string): void =>
    store().changeModel({ workerId: W, turnId: "t1", from: "opus", to, scope, reason: "cyber" });

  it("keeps a session change after the turn settles", () => {
    change("session", "haiku");
    expect(model()).toBe("haiku");

    store().applyEvent(settle(1, "t1"));
    expect(model()).toBe("haiku");
  });

  it("reverts a turn change when that turn settles, and only then", () => {
    change("turn", "haiku");
    expect(model()).toBe("haiku");

    store().applyEvent(settle(1, "t0"));
    expect(model()).toBe("haiku");
    store().applyEvent(settle(2, "t1"));
    expect(model()).toBe("opus");
  });

  it("shows the same model after a replay of the log", () => {
    const play = (): void => {
      store().setSession(W, SESSION);
      change("session", "sonnet");
      store().applyEvent(settle(1, "t1"));
      store().changeModel({
        workerId: W,
        turnId: "t2",
        from: "sonnet",
        to: "haiku",
        scope: "turn",
        reason: "x",
      });
    };
    play();
    const live = model();
    store().removeSession(W);
    expect(model()).toBe("");
    play();

    expect(live).toBe("haiku");
    expect(model()).toBe(live);
  });

  it("puts a change within a turn into the chat once, in its place, and none of a worker that is gone", () => {
    const at = (seq: number, turnId: string | null = "t1"): void =>
      store().changeModel(
        { workerId: W, turnId, from: "opus", to: "haiku", scope: "session", reason: "x" },
        seq,
      );
    const rows = () =>
      store()
        .transcripts.get(W)
        ?.items.map(({ id, kind }) => [id, kind]);
    store().applyEvent(settle(5, "t1"));
    at(3);
    at(3);
    // Between turns it is no turn's.
    at(7, null);
    expect(rows()).toEqual([
      ["3", "model"],
      ["5", "settled"],
    ]);
    store().removeSession(W, 8);
    at(9);
    expect(rows()).toBeUndefined();
  });

  it("forgets a turn's model when the session is replaced", () => {
    change("turn", "haiku");
    store().setSession(W, SESSION);

    expect(model()).toBe("opus");
  });
});
