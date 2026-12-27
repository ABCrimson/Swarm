import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionList } from "#lib/agent-events";
import type { PermissionRequest } from "#lib/recorder/recording";
import { agentPermissionRespond, listAgentSessions } from "#lib/tauri";
import { RpcConnectionLostError, RpcTimeoutError } from "#lib/transport";
import { type AgentTranscript, useAgentSessionStore } from "#store/agent-sessions";
import {
  answeredHere,
  askedInChats,
  decisionsIn,
  faultOf,
  openInChats,
  standingOf,
  useAnswers,
} from "#store/answers";

vi.mock("#lib/tauri", async (original) => ({
  ...(await original<typeof import("#lib/tauri")>()),
  agentPermissionRespond: vi.fn(),
  listAgentSessions: vi.fn(),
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
  callSeq: null,
  tool: "commandExecution",
  input: { command: "pnpm migrate" },
  reason: null,
  outcome: "waiting",
  end: null,
  endSeq: null,
  outlived: false,
  expires: null,
  answeredAt: null,
  by: null,
  note: null,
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
    useAnswers.setState({ answers: new Map(), reasons: new Map() });
    useAgentSessionStore.setState(useAgentSessionStore.getInitialState(), true);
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
    respond.mockReset().mockResolvedValue({ applied: true });
  });

  it("sends one command, whoever presses and however often", async () => {
    await Promise.all([answer(), answer(), answer(REQUEST, "deny")]);
    await answer(REQUEST, "deny");
    expect(respond.mock.calls).toEqual([[WORKER, "0", "allow"]]);
    expect(known()).toMatchObject({ state: "sent", decision: "allow" });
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

  it("sends nothing for a request whose id a newer one has: Codex counts from 0 again", async () => {
    chatAsks(90);
    await answer();
    expect(respond).not.toHaveBeenCalled();
    expect(known()).toEqual({ state: "failed", message: "This Request Is Over" });
    expect(rowState(90)).toBe("pending");
    await answer({ ...REQUEST, seq: 90 });
    expect(respond.mock.calls).toEqual([[WORKER, "0", "allow"]]);
  });

  it("sends nothing for a request that the log says is over", async () => {
    await answer({ ...REQUEST, outcome: "abandoned", end: 1, endSeq: 41 });
    expect(respond).not.toHaveBeenCalled();
    expect(known()).toEqual({ state: "failed", message: "This Request Is Over" });
  });

  it("answers a sub-agent's request that outlived its worker's turn", async () => {
    await answer({ ...REQUEST, outcome: "unanswered", end: 1, endSeq: 41, outlived: true });
    expect(respond).toHaveBeenCalledTimes(1);
  });

  it("sends what was written with a denial, and nothing with an allowance", async () => {
    await useAnswers.getState().answer(REQUEST, "deny", " Not Today \n");
    expect(respond).toHaveBeenLastCalledWith(WORKER, "0", "deny", "Not Today");
    await useAnswers.getState().answer({ ...REQUEST, seq: 41 }, "deny", "  ");
    expect(respond.mock.lastCall).toEqual([WORKER, "0", "deny"]);
    await useAnswers.getState().answer({ ...REQUEST, seq: 42 }, "allow", "Go");
    expect(respond.mock.lastCall).toEqual([WORKER, "0", "allow"]);
  });

  const written = () => [...useAnswers.getState().reasons.values()];
  it("keeps what is written until an answer went out, under whichever seq the question has", async () => {
    const { write, answer: send } = useAnswers.getState();
    write({ ...REQUEST, seq: 2 ** 52 }, "Not Today");
    respond.mockRejectedValueOnce(new Error("Gone"));
    await send(REQUEST, "deny", "Not Today");
    expect(known()).toEqual({ state: "failed", message: "Gone" });
    expect(written()).toEqual(["Not Today"]);
    await send(REQUEST, "deny", "Not Today");
    expect(written()).toEqual([]);
  });

  it("keeps what is written for each open question, and nothing of a turn before", () => {
    const { write } = useAnswers.getState();
    const other = { ...REQUEST, worker: "w-2" };
    write(other, "Elsewhere");
    write(REQUEST, "First");
    write({ ...REQUEST, requestId: "1" }, "Second");
    expect(written()).toEqual(["Elsewhere", "First", "Second"]);
    write({ ...REQUEST, requestId: "1" }, null);
    expect(written()).toEqual(["Elsewhere", "First"]);
    write({ ...REQUEST, turn: "t-2", requestId: "2" }, "Third");
    expect(written()).toEqual(["Elsewhere", "Third"]);
    // An answer to one of the turn before that is slow to go out.
    write(REQUEST, null);
    expect(written()).toEqual(["Elsewhere", "Third"]);
  });

  it("says of an answer that came too late that it counted for nothing", async () => {
    vi.useFakeTimers({ now: 1000 });
    chatAsks(40);
    respond.mockResolvedValueOnce({ applied: false });
    await answer();
    expect(known()).toEqual({ state: "late", at: 1000 });
    expect(rowState(40)).toBe("gone");
    const { answers } = useAnswers.getState();
    // The question is over, whoever ended it, and nobody here decided it.
    expect(answeredHere(answers, new Map())).toEqual(new Map([[40, 1000]]));
    expect(decisionsIn(answers, chat()?.items ?? [])).toEqual(new Map());
    await answer();
    expect(respond).toHaveBeenCalledTimes(1);
  });

  it("takes a daemon that answers nothing for one that counted it", async () => {
    respond.mockResolvedValueOnce(null);
    await answer();
    expect(known()).toMatchObject({ state: "sent", decision: "allow" });
  });

  it("leaves a row that the log has closed while the answer was on its way", async () => {
    chatAsks(40);
    const sent = answer();
    useAgentSessionStore.getState().applyEvent({
      type: "agent_permission_resolved",
      seq: 41,
      payload: { workerId: WORKER, turnId: "t-1", requestId: "0", by: "user", decision: "deny" },
    });
    await sent;
    expect(rowState(40)).toBe("deny");
  });

  it("can answer again after a failure, and says why it failed", async () => {
    chatAsks(40);
    respond.mockRejectedValueOnce(new Error("No Such Session"));
    await answer();
    expect(known()).toEqual({ state: "failed", message: "No Such Session" });
    expect(rowState(40)).toBe("pending");
    await answer(REQUEST, "deny");
    expect(respond).toHaveBeenLastCalledWith(WORKER, "0", "deny");
    expect(known()).toMatchObject({ state: "sent", decision: "deny" });
  });

  describe("when the reply was lost", () => {
    const LOST = new RpcConnectionLostError("agent_permission_respond");
    const standing = () =>
      standingOf(
        useAnswers.getState().answers,
        useAgentSessionStore.getState().transcripts,
        REQUEST,
      );
    /** The server's list, read again: it still asks, or it does not. */
    const list = (isOpen: boolean, asOfSeq = 41): AgentSessionList => ({
      asOfSeq,
      turns: { limit: 4, running: 1, queued: 0 },
      sessions: [
        {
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
          trustTier: "standard",
          startedAtMs: 0,
          turn: { turnId: "t-1", startedAtMs: 0, cancelling: false },
          openPermissions: isOpen
            ? [
                {
                  requestId: "0",
                  seq: 40,
                  turnId: "t-1",
                  toolUseId: null,
                  tool: "commandExecution",
                  input: { command: "pnpm migrate" },
                  inputTruncated: false,
                  message: null,
                  askedAtMs: 0,
                  expiresAtMs: null,
                },
              ]
            : [],
        },
      ],
    });

    beforeEach(() => {
      vi.mocked(listAgentSessions).mockReset().mockResolvedValue(null);
      chatAsks(40);
    });

    it("says that nobody knows whether it arrived, and takes no second one", async () => {
      respond.mockRejectedValueOnce(LOST);
      await answer(REQUEST, "deny");
      expect(standing()).toEqual({ state: "unknown", decision: "deny" });
      expect(faultOf(standing())).toBe(
        "You Pressed Deny. No Answer Came. It May Have Gone Out Already",
      );
      expect(rowState(40)).toBe("unknown");
      await answer();
      expect(respond).toHaveBeenCalledTimes(1);
      // It is neither decided nor closed: the thread goes on waiting for a person.
      const { answers } = useAnswers.getState();
      const { transcripts } = useAgentSessionStore.getState();
      expect(decisionsIn(answers, chat()?.items ?? []).size).toBe(0);
      expect(answeredHere(answers, askedInChats(transcripts)).size).toBe(0);
      expect(chat()?.waitingApprovals).toBe(1);
    });

    it("can be given again once the server's list still asks it, and says that it did not arrive", async () => {
      respond.mockRejectedValueOnce(LOST);
      await answer();
      useAgentSessionStore.getState().hydrate(list(true));
      expect(rowState(40)).toBe("pending");
      expect(faultOf(standing())).toBe("Your Answer Did Not Arrive. It Is Still Asked");
      await answer(REQUEST, "deny");
      expect(respond.mock.lastCall?.[2]).toBe("deny");
      expect(known()).toMatchObject({ state: "sent", decision: "deny" });
    });

    it.each([
      ["user", "allow", "allow"],
      ["user", "deny", "deny"],
      ["timeout", null, "expired"],
    ] as const)("follows the log that %s ended it (%s)", async (by, decision, state) => {
      respond.mockRejectedValueOnce(LOST);
      await answer();
      useAgentSessionStore.getState().applyEvent({
        type: "agent_permission_resolved",
        seq: 41,
        payload: { workerId: WORKER, turnId: "t-1", requestId: "0", by, decision },
      });
      expect(rowState(40)).toBe(state);
      expect(chat()?.waitingApprovals).toBe(0);
    });

    it("closes what the list of a daemon that was started anew does not name", async () => {
      respond.mockRejectedValueOnce(LOST);
      await answer();
      useAgentSessionStore.getState().hydrate({ ...list(false), sessions: [] });
      expect(rowState(40)).toBe("gone");
      await answer();
      expect(respond).toHaveBeenCalledTimes(1);
    });

    it("asks the list by itself when only the reply is missing and the connection stands", async () => {
      vi.mocked(listAgentSessions).mockResolvedValue(list(true));
      respond.mockRejectedValueOnce(new RpcTimeoutError("agent_permission_respond", 9000));
      await answer();
      await vi.waitFor(() => expect(rowState(40)).toBe("pending"));
    });

    it("holds a question whose answer the agent chat has lost", () => {
      useAgentSessionStore.getState().setPermissionState(WORKER, "0", "unknown");
      expect(standing()).toEqual({ state: "unknown" });
      expect(faultOf(standing())).toBe("No Answer Came. It May Have Gone Out Already");
    });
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

  it("sends nothing past the deadline, or without an id, and says why", async () => {
    vi.useFakeTimers({ now: 1000 });
    await answer({ ...REQUEST, expires: 1000 });
    expect(known()).toEqual({ state: "failed", message: "The Time To Answer Is Over" });
    await answer({ ...REQUEST, requestId: null });
    expect(known()?.state).toBe("failed");
    expect(respond).not.toHaveBeenCalled();
  });

  it("answers past the deadline what the chat still offers: the machine slept", async () => {
    vi.useFakeTimers({ now: 1000 });
    chatAsks(40);
    await answer({ ...REQUEST, expires: 1000, call: "c1" });
    expect(respond).toHaveBeenCalledTimes(1);
  });

  it("knows when either frame has sent an answer, and counts nothing that failed", () => {
    vi.useFakeTimers({ now: 1000 });
    const asked = () => askedInChats(useAgentSessionStore.getState().transcripts);
    chatAsks(40);
    chatAsks(41, "1");
    expect(asked()).toEqual(new Map([40, 41].map((seq) => [seq, null])));
    useAgentSessionStore.getState().setPermissionState(WORKER, "1", "answering");
    chatAsks(42, "2");
    useAgentSessionStore.getState().setPermissionState(WORKER, "2", "allow");
    const inChats = asked();
    expect(openInChats(inChats)).toEqual(new Set([40]));
    const answers = new Map([
      [6, { state: "sending", decision: "deny" }],
      [7, { state: "sent", decision: "allow", at: 900 }],
      [8, { state: "failed", message: "No" }],
    ] as const);
    // One that is on its way is later than all that was heard.
    expect(answeredHere(answers, inChats)).toEqual(
      new Map([
        [41, Number.POSITIVE_INFINITY],
        [42, 1000],
        [6, Number.POSITIVE_INFINITY],
        [7, 900],
      ]),
    );
  });
});
