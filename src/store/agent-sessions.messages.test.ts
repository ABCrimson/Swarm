// What the log says of a message and of a question, joined on ids: which bubble
// a turn answers, whether a message ever left, and who or what ended a question.

import { beforeEach, describe, expect, it } from "vitest";
import type { AgentPermissionResolvedPayload, AgentSessionList } from "#lib/agent-events";
import { type AgentTranscriptEvent, useAgentSessionStore } from "#store/agent-sessions";

const W = "11111111-2222-4333-8444-555555555555";
const R1 = "aaaaaaaa-0000-4000-8000-000000000001";
const R2 = "aaaaaaaa-0000-4000-8000-000000000002";

const store = () => useAgentSessionStore.getState();
const chat = () => {
  const transcript = store().transcripts.get(W);
  if (transcript === undefined) throw new Error("no transcript");
  return transcript;
};
const failures = () =>
  chat().items.flatMap((item) => (item.kind === "user" ? [[item.id, item.failure]] : []));

const requested = (
  seq: number,
  requestId: string,
  clientRequestId?: string,
): AgentTranscriptEvent => ({
  type: "agent_turn_requested",
  seq,
  payload: { workerId: W, requestId, clientRequestId },
});
const started = (seq: number, turnId: string, requestId?: string): AgentTranscriptEvent => ({
  type: "agent_turn_dispatched",
  seq,
  payload: { workerId: W, turnId, requestId },
});
const settled = (seq: number, turnId: string, requestId?: string): AgentTranscriptEvent => ({
  type: "agent_turn_settled",
  seq,
  payload: { workerId: W, turnId, requestId, status: "error", error: "Boom", durationMs: 1 },
});
const asked = (seq: number): AgentTranscriptEvent => ({
  type: "agent_permission_request",
  seq,
  payload: { workerId: W, turnId: "t1", requestId: "r", tool: "Bash", input: {} },
});
const resolved = (
  seq: number,
  by: AgentPermissionResolvedPayload["by"],
  decision?: "allow" | "deny",
): AgentTranscriptEvent => ({
  type: "agent_permission_resolved",
  seq,
  ts: 7000,
  payload: { workerId: W, turnId: "t1", requestId: "r", by, decision },
});
const play = (...events: AgentTranscriptEvent[]) => events.forEach(store().applyEvent);

beforeEach(() => useAgentSessionStore.setState(useAgentSessionStore.getInitialState(), true));

describe("a message and its turn", () => {
  it("belong together by id, whatever order the turns come in", () => {
    store().addUserTurn(W, "first", "a");
    store().addUserTurn(W, "second", "b");
    play(requested(1, R1, "first"), requested(2, R2, "second"));
    play(started(3, "t2", R2), settled(4, "t2", R2));
    expect(failures()).toEqual([
      ["first", null],
      ["second", "turn"],
    ]);
    expect(chat().pendingTurns).toBe(1);
  });

  it("are running as soon as the log says so, and a Cancel that waited finds its turn", () => {
    store().addUserTurn(W, "first", "a");
    store().requestCancel(W);
    play(requested(1, R1, "first"));
    expect(store().takeCancelRequest(W)).toBeNull();
    play(started(2, "t1", R1));
    expect(chat().currentTurnId).toBe("t1");
    expect(store().takeCancelRequest(W)).toBe("t1");
  });

  it("another window's message takes no bubble of this one, recorded in view or before", () => {
    store().addUserTurn(W, "mine", "a");
    play(requested(1, R1, "theirs"), started(2, "t1", R1), settled(3, "t1", R1));
    play(started(4, "t2", R2), settled(5, "t2", R2));
    expect(failures()).toEqual([["mine", null]]);
    expect(chat().pendingTurns).toBe(1);
    expect(chat().unmappedBubbles).toEqual(["mine"]);
  });

  it("are matched in order where the client gave no id", () => {
    store().addUserTurn(W, "first", "a");
    store().addUserTurn(W, "second", "b");
    play(requested(1, R1), requested(2, R2), started(3, "t1", R1), settled(4, "t1", R1));
    expect(failures()).toEqual([
      ["first", "turn"],
      ["second", null],
    ]);
  });

  it("a turn that Codex runs by itself is no message's, runs, and ends", () => {
    const own = (seq: number, type: "agent_turn_dispatched" | "agent_turn_settled") =>
      play(type === "agent_turn_settled" ? settled(seq, "g") : started(seq, "g"));
    own(1, "agent_turn_dispatched");
    // Sent while it runs, and not recorded yet: nothing says that it joined it.
    store().addUserTurn(W, "mine", "a");
    store().requestCancel(W);
    expect(store().takeCancelRequest(W)).toBeNull();
    expect(chat().currentTurnId).toBe("g");
    own(2, "agent_turn_settled");
    expect(chat().currentTurnId).toBeNull();
    expect(chat().pendingTurns).toBe(1);
    expect(failures()).toEqual([["mine", null]]);
  });

  it("a message that joins a turn of Codex's own is ended by that turn", () => {
    play(started(1, "g"));
    store().addUserTurn(W, "mine", "a");
    play(requested(2, R1, "mine"), started(3, "g", R1), settled(4, "g", R1));
    expect(failures()).toEqual([["mine", "turn"]]);
    expect(chat().pendingTurns).toBe(0);
  });

  it("a message that ended without a start was never sent, also after its session ended", () => {
    store().addUserTurn(W, "first", "a");
    store().addUserTurn(W, "second", "b");
    play(requested(1, R1, "first"), requested(2, R2, "second"), settled(3, "fresh", R1));
    expect(failures()).toEqual([
      ["first", "unsent"],
      ["second", null],
    ]);
    expect(chat().pendingTurns).toBe(1);
    store().endSession(W, 4);
    play(settled(5, "fresher", R2));
    expect(failures()).toEqual([
      ["first", "unsent"],
      ["second", "unsent"],
    ]);
    expect(chat().pendingTurns).toBe(0);
  });

  it("a send that failed here and was recorded all the same gives its place back once", () => {
    store().addUserTurn(W, "first", "a");
    store().addUserTurn(W, "second", "b");
    // The socket went before the reply came, so the first counts as unsent already.
    store().failUserTurn(W, "first");
    play(requested(1, R1, "first"), requested(2, R2, "second"), settled(3, "fresh", R1));
    expect(failures()).toEqual([
      ["first", "unsent"],
      ["second", null],
    ]);
    expect(chat().pendingTurns).toBe(1);
  });

  it("an ending that follows the kill brings nothing of the worker back", () => {
    store().addUserTurn(W, "first", "a");
    play(requested(1, R1, "first"));
    store().removeSession(W, 2);
    play(settled(3, "fresh", R1));
    expect(store().transcripts.has(W)).toBe(false);
  });
});

describe("a question that ended", () => {
  const row = () => chat().items.find((item) => item.kind === "permission");

  it.each([
    ["user", "allow", "allow"],
    ["user", "deny", "deny"],
    ["timeout", undefined, "expired"],
    ["turn_cancelled", undefined, "expired"],
    ["provider", undefined, "gone"],
    ["turn_ended", undefined, "expired"],
    ["session_closed", undefined, "expired"],
  ] as const)("is closed by what the log says: %s %s", (by, decision, state) => {
    play(asked(1), resolved(2, by, decision));
    expect(row()).toMatchObject({ state, by });
    expect(chat().waitingApprovals).toBe(0);
    expect(chat().asks.get(1)).toBe(by === "user" ? 7000 : undefined);
  });

  it("is told as the log tells it, not as this window's reply would", () => {
    play(asked(1));
    store().setPermissionState(W, "r", "answering");
    play(resolved(2, "user", "deny"));
    expect(store().setPermissionState(W, "r", "allow", "answering")).toBe(false);
    expect(row()).toMatchObject({ state: "deny" });
  });

  it("stays closed when a list that was read before it arrives after it", () => {
    play(resolved(12, "user", "allow"));
    const list: AgentSessionList = {
      asOfSeq: 11,
      turns: { limit: 3, running: 1, queued: 0 },
      sessions: [
        {
          workerId: W,
          provider: "claude_code",
          sessionKey: "key",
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
          trustTier: "standard",
          startedAtMs: 1,
          turn: { turnId: "t1", startedAtMs: 2, cancelling: false },
          openPermissions: [
            {
              requestId: "r",
              seq: 9,
              turnId: "t1",
              tool: "Bash",
              input: {},
              inputTruncated: false,
              askedAtMs: 3,
            },
          ],
        },
      ],
    };
    store().hydrate(list);
    expect(chat().waitingApprovals).toBe(0);
    expect(store().sessions.get(W)?.openPermissions).toEqual([]);
  });
});
