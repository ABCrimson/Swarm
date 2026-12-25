import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PermissionRequest } from "#lib/recorder/recording";
import { agentPermissionRespond } from "#lib/tauri";
import { type AgentTranscript, useAgentSessionStore } from "#store/agent-sessions";
import { answeredHere, answeredInChats, useAnswers } from "#store/answers";

vi.mock("#lib/tauri", async (original) => ({
  ...(await original<typeof import("#lib/tauri")>()),
  agentPermissionRespond: vi.fn(),
}));

const respond = vi.mocked(agentPermissionRespond);
const WORKER = "w-1";
const REQUEST: PermissionRequest = {
  seq: 40,
  requestId: "0",
  at: 0,
  worker: WORKER,
  turn: "t-1",
  subagent: null,
  call: null,
  tool: "commandExecution",
  input: { command: "pnpm migrate" },
  reason: null,
  outcome: "waiting",
  end: null,
  endSeq: null,
  outlived: false,
  expires: null,
  answeredAt: null,
};

/** The agent chat's row of a request, as `agent_permission_request` makes it. */
function chatAsks(seq: number, requestId = "0"): void {
  useAgentSessionStore.getState().applyEvent({
    type: "agent_permission_request",
    seq,
    payload: {
      workerId: WORKER,
      turnId: "t-1",
      requestId,
      tool: "commandExecution",
      input: { command: "pnpm migrate" },
    },
  });
}

const chat = (): AgentTranscript | undefined =>
  useAgentSessionStore.getState().transcripts.get(WORKER);
const rowState = (seq: number) => {
  const row = chat()?.items.find(({ id }) => id === `${seq}`);
  return row?.kind === "permission" ? row.state : null;
};
const answer = (request = REQUEST, decision: "allow" | "deny" = "allow") =>
  useAnswers.getState().answer(request, decision);
const known = (seq = REQUEST.seq) => useAnswers.getState().answers.get(seq);

describe("useAnswers", () => {
  beforeEach(() => {
    useAnswers.setState({ answers: new Map() });
    useAgentSessionStore.setState({ transcripts: new Map() });
    useAgentSessionStore.getState().setSession(WORKER, {
      workerId: WORKER,
      provider: "codex",
      sessionKey: "key",
      model: "gpt-6-astra",
      cwd: "/w",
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
    respond.mockReset().mockResolvedValue(undefined);
  });

  it("sends one command, whoever presses and however often", async () => {
    await Promise.all([answer(), answer(), answer(REQUEST, "deny")]);
    await answer(REQUEST, "deny");
    expect(respond.mock.calls).toEqual([[WORKER, "0", "allow"]]);
    expect(known()).toEqual({ state: "sent", decision: "allow" });
  });

  it("moves the agent chat's row with it, and leaves the chat's own answer alone", async () => {
    chatAsks(40);
    const sent = answer();
    expect(rowState(40)).toBe("answering");
    await sent;
    expect(rowState(40)).toBe("allow");

    chatAsks(50, "1");
    useAgentSessionStore.getState().setPermissionState(WORKER, "1", "answering");
    await answer({ ...REQUEST, seq: 50, requestId: "1" }, "deny");
    expect(respond).toHaveBeenCalledTimes(1);
  });

  it.each(["allow", "deny"] as const)(
    "sends nothing once the chat has sent %s",
    async (decision) => {
      chatAsks(40);
      useAgentSessionStore.getState().setPermissionState(WORKER, "0", decision);
      await answer();
      expect(respond).not.toHaveBeenCalled();
      expect(rowState(40)).toBe(decision);
    },
  );

  it.each([
    ["sent", undefined],
    ["failed", new Error("No Such Request")],
  ])(
    "leaves the row expired when the turn is over before the answer has %s",
    async (state, error) => {
      chatAsks(40);
      if (error !== undefined) respond.mockRejectedValueOnce(error);
      const sent = answer();
      useAgentSessionStore.getState().setPermissionState(WORKER, "0", "expired");
      await sent;
      expect(known()?.state).toBe(state);
      expect(rowState(40)).toBe("expired");
    },
  );

  it("answers a row that the chat receives while the answer is on its way", async () => {
    const sent = answer();
    chatAsks(40);
    await sent;
    expect(rowState(40)).toBe("allow");
  });

  it("leaves what the chat itself has sent when its own answer fails", async () => {
    respond.mockRejectedValueOnce(new Error("No Such Session"));
    const sent = answer();
    chatAsks(40);
    useAgentSessionStore.getState().setPermissionState(WORKER, "0", "deny");
    await sent;
    expect(rowState(40)).toBe("deny");
  });

  it("does not move the row of an older request that had the same id", async () => {
    chatAsks(12);
    await answer();
    expect(rowState(12)).toBe("pending");
    expect(respond).toHaveBeenCalledTimes(1);
  });

  it("can answer again after a failure, and says why it failed", async () => {
    chatAsks(40);
    respond.mockRejectedValueOnce(new Error("No Such Session"));
    await answer();
    expect(known()).toEqual({ state: "failed", message: "No Such Session" });
    expect(rowState(40)).toBe("pending");
    await answer(REQUEST, "deny");
    expect(respond).toHaveBeenLastCalledWith(WORKER, "0", "deny");
    expect(known()).toEqual({ state: "sent", decision: "deny" });
  });

  it("does not bring back a row of the agent chat whose turn is over", async () => {
    chatAsks(40);
    useAgentSessionStore.getState().setPermissionState(WORKER, "0", "expired");
    respond.mockRejectedValueOnce(new Error("No Such Request"));
    const sent = answer();
    expect(rowState(40)).toBe("expired");
    await sent;
    expect(rowState(40)).toBe("expired");
    expect(known()).toEqual({ state: "failed", message: "No Such Request" });
  });

  it("sends nothing past the deadline, or without an id", async () => {
    vi.useFakeTimers({ now: 1000 });
    await answer({ ...REQUEST, expires: 1000 });
    expect(known()).toBeUndefined();
    await answer({ ...REQUEST, requestId: null });
    expect(known()?.state).toBe("failed");
    expect(respond).not.toHaveBeenCalled();
  });

  it("counts what either frame has sent, and nothing that failed", async () => {
    chatAsks(40);
    chatAsks(41, "1");
    expect(answeredInChats(useAgentSessionStore.getState().transcripts)).toEqual([]);
    useAgentSessionStore.getState().setPermissionState(WORKER, "1", "answering");
    const inChats = answeredInChats(useAgentSessionStore.getState().transcripts);
    expect(inChats).toEqual([41]);
    chatAsks(42, "2");
    useAgentSessionStore.getState().setPermissionState(WORKER, "2", "allow");
    expect(answeredInChats(useAgentSessionStore.getState().transcripts)).toEqual([41, 42]);
    const answers = new Map([
      [7, { state: "sent", decision: "allow" }],
      [8, { state: "failed", message: "No" }],
    ] as const);
    expect([...answeredHere(answers, inChats)].toSorted((a, b) => a - b)).toEqual([7, 41]);
  });
});
