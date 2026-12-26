// The server's session list meeting the event stream (#store/agent-sessions
// `hydrate`): the list is newer than every event at or below its `asOfSeq`,
// an event past it is newer than the list, and either may come first.

import { beforeEach, describe, expect, it } from "vitest";
import type {
  AgentPermissionRequestPayload,
  AgentSessionList,
  AgentSessionSnapshot,
  AgentSessionStartedPayload,
  OpenPermission,
} from "#lib/agent-events";
import {
  type AgentTranscript,
  type AgentTranscriptEvent,
  askSeq,
  type PermissionItem,
  useAgentSessionStore,
} from "#store/agent-sessions";

const W = "11111111-2222-4333-8444-555555555555";

const STARTED: AgentSessionStartedPayload = {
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

const question = (over: Partial<OpenPermission> = {}): OpenPermission => ({
  requestId: "r1",
  seq: 40,
  turnId: "t1",
  tool: "Bash",
  input: { command: "ls" },
  inputTruncated: false,
  askedAtMs: 1000,
  ...over,
});

const list = (
  asOfSeq: number,
  over: Partial<AgentSessionSnapshot> | null = {},
): AgentSessionList => ({
  asOfSeq,
  turns: { limit: 3, running: 1, queued: 2 },
  sessions:
    over === null
      ? []
      : [
          {
            ...STARTED,
            trustTier: "standard",
            startedAtMs: 10,
            turn: { turnId: "t1", startedAtMs: 20, cancelling: false },
            openPermissions: [],
            ...over,
          },
        ],
});

const asked = (
  seq: number,
  over: Partial<AgentPermissionRequestPayload> = {},
): AgentTranscriptEvent => ({
  type: "agent_permission_request",
  seq,
  ts: 5000,
  payload: {
    workerId: W,
    turnId: "t1",
    requestId: "r1",
    tool: "Bash",
    input: { command: "ls" },
    ...over,
  },
});

const block = (seq: number, turnId: string): AgentTranscriptEvent => ({
  type: "agent_block",
  seq,
  payload: {
    workerId: W,
    turnId,
    blockIndex: 0,
    kind: "text",
    content: { type: "text", text: "x" },
  },
});

const settled = (seq: number, turnId: string): AgentTranscriptEvent => ({
  type: "agent_turn_settled",
  seq,
  payload: { workerId: W, turnId, status: "error", durationMs: 1 },
});

const store = () => useAgentSessionStore.getState();
const chat = (): AgentTranscript => {
  const transcript = store().transcripts.get(W);
  if (!transcript) throw new Error("no transcript");
  return transcript;
};
const asks = (): readonly PermissionItem[] =>
  chat().items.filter((item): item is PermissionItem => item.kind === "permission");

beforeEach(() => useAgentSessionStore.setState(useAgentSessionStore.getInitialState(), true));

describe("hydrate", () => {
  it("shows a listed session with its running turn and its open question", () => {
    store().hydrate(list(50, { openPermissions: [question({ toolUseId: "c1" })] }));

    expect(store().listed).toBe(true);
    expect(store().slots).toEqual({ limit: 3, running: 1, queued: 2 });
    expect(store().sessions.get(W)).toMatchObject({ trustTier: "standard", startedAtMs: 10 });
    expect(chat().currentTurnId).toBe("t1");
    expect(chat().waitingApprovals).toBe(1);
    expect(chat().asks.get(40)).toBeNull();
    const payload = { workerId: W, requestId: "r1", toolUseId: "c1" };
    expect(asks()).toMatchObject([{ state: "pending", payload }]);
  });

  it("keeps a listed question's one row, with its id, when its event arrives as well", () => {
    store().hydrate(
      list(50, {
        openPermissions: [question({ seq: null, input: { command: "l" }, inputTruncated: true })],
      }),
    );
    const id = asks()[0]?.id;

    store().applyEvent(asked(40));

    expect(asks()).toHaveLength(1);
    expect(asks()[0]).toMatchObject({
      id,
      seq: 40,
      inputTruncated: false,
      state: "pending",
      payload: { input: { command: "ls" } },
    });
    expect(chat().waitingApprovals).toBe(1);
  });

  it("does not ask again for a request that was already on screen, and fills in nothing it had", () => {
    store().setSession(W, STARTED, 1);
    store().applyEvent(asked(40));

    store().hydrate(
      list(50, { openPermissions: [question({ input: { command: "l" }, inputTruncated: true })] }),
    );

    expect(asks()).toHaveLength(1);
    expect(asks()[0]?.payload.input).toEqual({ command: "ls" });
    expect(asks()[0]?.inputTruncated ?? false).toBe(false);
  });

  it("closes a question the newer list does not name, and says neither who nor why", () => {
    store().setSession(W, STARTED, 1);
    store().applyEvent(asked(40));

    store().hydrate(list(50));

    expect(asks()[0]?.state).toBe("gone");
    expect(chat().waitingApprovals).toBe(0);
    expect(chat().asks.has(40)).toBe(false);
  });

  it("closes a question of a session the list leaves out, and keeps the session", () => {
    store().setSession(W, STARTED, 1);
    store().applyEvent(asked(40));
    store().applyEvent(asked(60, { requestId: "r2" }));

    store().hydrate(list(50, null));

    expect(asks().map((ask) => ask.state)).toEqual(["gone", "pending"]);
    expect(chat().waitingApprovals).toBe(1);
    expect(store().sessions.get(W)?.openPermissions).toMatchObject([{ requestId: "r2" }]);
  });

  it("keeps a question asked after the list was read", () => {
    store().setSession(W, STARTED, 1);
    store().applyEvent(asked(60));

    store().hydrate(list(50));

    expect(asks()[0]?.state).toBe("pending");
  });

  it("leaves an answer in flight alone, though the server no longer lists the question", () => {
    store().setSession(W, STARTED, 1);
    store().applyEvent(asked(40));
    store().setPermissionState(W, "r1", "answering");

    store().hydrate(list(50));

    expect(asks()[0]?.state).toBe("answering");
  });

  it("lets a late event add its row, in its place, without moving the turn back", () => {
    store().hydrate(
      list(50, {
        turn: { turnId: "t2", startedAtMs: 20, cancelling: false },
        openPermissions: [question({ turnId: "t2" })],
      }),
    );

    store().applyEvent(block(30, "t1"));
    store().applyEvent(settled(31, "t1"));

    expect(chat().currentTurnId).toBe("t2");
    expect(chat().items.map((item) => item.kind)).toEqual(["block", "settled", "permission"]);
    expect(asks()[0]?.state).toBe("pending");
  });

  it("draws a late request the list did not name as closed", () => {
    store().hydrate(list(50));
    store().applyEvent(asked(40));
    expect(asks()[0]?.state).toBe("gone");
  });

  it("does not run a turn again that settled after the list was read", () => {
    store().setSession(W, STARTED, 1);
    store().applyEvent(asked(40));
    store().applyEvent(settled(60, "t1"));

    store().hydrate(list(50, { openPermissions: [question()] }));

    expect(chat().currentTurnId).toBeNull();
    expect(store().sessions.get(W)?.turn).toBeNull();
    expect(asks().map((ask) => ask.state)).toEqual(["expired"]);
  });

  it("keeps the turn the list named when the one before it settles after", () => {
    store().hydrate(list(50, { turn: { turnId: "t2", startedAtMs: 20, cancelling: false } }));

    store().applyEvent(settled(51, "t1"));

    expect(chat().currentTurnId).toBe("t2");
    expect(store().sessions.get(W)?.turn?.turnId).toBe("t2");
  });

  it.each([
    ["", false],
    [", with a message sent here on its way", true],
  ])(
    "closes the question of the turn the list named when the next one begins%s",
    (_name, sends) => {
      if (sends) store().addUserTurn(W, crypto.randomUUID(), "next");
      const turn = { turnId: "t1", startedAtMs: 20, cancelling: false };
      store().hydrate(list(50, { turn, openPermissions: [question()] }));

      store().applyEvent({
        type: "agent_turn_dispatched",
        seq: 51,
        payload: { workerId: W, turnId: "t2" },
      });

      expect(asks().map((ask) => ask.state)).toEqual(["gone"]);
      expect(chat().currentTurnId).toBe("t2");
    },
  );

  it.each([
    ["", false],
    [", with a message sent here on its way", true],
  ])("keeps the question of the turn the list named when that turn goes on%s", (_name, sends) => {
    if (sends) store().addUserTurn(W, crypto.randomUUID(), "next");
    const turn = { turnId: "t1", startedAtMs: 20, cancelling: false };
    store().hydrate(list(50, { turn, openPermissions: [question()] }));

    store().applyEvent({
      type: "agent_turn_delta",
      seq: 51,
      payload: { workerId: W, turnId: "t1", blockIndex: 0, kind: "text", text: "On " },
    });

    expect(asks().map((ask) => ask.state)).toEqual(["pending"]);
  });

  it("keeps the question the list named when the turn before it says its last after", () => {
    const turn = { turnId: "t2", startedAtMs: 20, cancelling: false };
    store().hydrate(list(50, { turn, openPermissions: [question({ turnId: "t2", seq: 55 })] }));
    // A message that waits is recorded between, so the list is not all that is known.
    const requestId = "aaaaaaaa-0000-4000-8000-000000000002";
    store().applyEvent({
      type: "agent_turn_requested",
      seq: 51,
      payload: { workerId: W, requestId },
    });
    store().applyEvent(settled(52, "t1"));

    expect(asks().map((ask) => ask.state)).toEqual(["pending"]);
  });

  it("keeps the turn and the model that newer events named", () => {
    store().setSession(W, STARTED, 1);
    store().changeModel(
      { workerId: W, turnId: "t2", from: "opus", to: "sonnet", scope: "session", reason: "x" },
      60,
    );
    store().applyEvent(block(61, "t2"));

    store().hydrate(list(50));

    expect(chat().currentTurnId).toBe("t2");
    expect(store().sessions.get(W)?.model).toBe("sonnet");
  });

  it("does not bring back a session that ended after the list was read", () => {
    store().setSession(W, STARTED, 1);
    store().endSession(W, 60);

    store().hydrate(list(50));

    expect(store().sessions.has(W)).toBe(false);
  });

  it("does not bring back a worker killed after the list was read", () => {
    store().hydrate(list(50));
    // A kill ends the session first; the event of the worker's own end follows it.
    store().endSession(W, 60);
    store().removeSession(W, 61);

    store().hydrate(list(60, { openPermissions: [question()] }));

    expect([store().sessions.has(W), store().transcripts.has(W)]).toEqual([false, false]);
  });

  it("brings back a session that ended before the list was read", () => {
    store().setSession(W, STARTED, 1);
    store().endSession(W, 40);

    store().hydrate(list(50));

    expect([store().sessions.has(W), store().ended.has(W)]).toEqual([true, false]);
  });

  it("drops a turn's own model once the list names another turn", () => {
    const reroute = { workerId: W, from: "opus", to: "haiku", scope: "turn", reason: "x" } as const;
    store().setSession(W, STARTED, 1);
    store().applyEvent(block(30, "t1"));
    store().changeModel({ ...reroute, turnId: "t1" }, 31);

    store().hydrate(list(40));
    expect(store().turnModels.get(W)?.model).toBe("haiku");

    store().hydrate(list(50, { turn: { turnId: "t2", startedAtMs: 20, cancelling: false } }));
    expect(store().turnModels.has(W)).toBe(false);
  });

  it("does not take the next message sent here for the one that started the running turn", () => {
    store().hydrate(list(50));
    store().addUserTurn(W, "mine", "next");
    store().applyEvent(settled(60, "t1"));

    const bubble = chat().items.find((item) => item.id === "mine");
    expect(bubble).toMatchObject({ failure: null });
    expect(chat().pendingTurns).toBe(1);
  });

  it("ignores a start, an exit and a model change the list is newer than", () => {
    store().hydrate(list(50, { model: "sonnet" }));
    store().setSession(W, STARTED, 2);
    store().changeModel(
      { workerId: W, turnId: null, from: "x", to: "haiku", scope: "session", reason: "x" },
      3,
    );
    store().endSession(W, 4);

    expect(store().sessions.get(W)).toMatchObject({ model: "sonnet", trustTier: "standard" });
  });
});

describe("what a session says of itself", () => {
  it("follows the events after the list", () => {
    store().hydrate(list(50, { openPermissions: [question({ expiresAtMs: 9000 })] }));
    store().applyEvent(asked(60, { requestId: "r2", turnId: "t1" }));
    expect(store().sessions.get(W)?.openPermissions).toMatchObject([
      { requestId: "r1", seq: 40, askedAtMs: 1000, expiresAtMs: 9000 },
      { requestId: "r2", seq: 60, askedAtMs: 5000, inputTruncated: false },
    ]);

    store().setPermissionState(W, "r1", "deny");
    expect(
      store()
        .sessions.get(W)
        ?.openPermissions?.map((ask) => ask.requestId),
    ).toEqual(["r2"]);

    store().applyEvent(settled(61, "t1"));
    expect(store().sessions.get(W)).toMatchObject({ turn: null, openPermissions: [] });
  });
});

describe("endSession", () => {
  it("keeps the chat, expires its questions, marks what never ran and drops the session", () => {
    store().setSession(W, STARTED, 1);
    store().applyEvent(asked(40));
    store().addUserTurn(W, "mine", "next");

    store().endSession(W, 60);

    expect(store().sessions.has(W)).toBe(false);
    expect(store().ended.get(W)).toEqual({ seq: 60, provider: "claude_code" });
    expect(asks()[0]?.state).toBe("expired");
    expect(chat()).toMatchObject({ waitingApprovals: 0, pendingTurns: 0, currentTurnId: null });
    expect(chat().items.find((item) => item.id === "mine")).toMatchObject({ failure: "unsent" });
  });
});

describe("a request without a session", () => {
  it("waits for an answer: a question nobody can place is still a question", () => {
    store().applyEvent(asked(40));
    expect(asks()[0]?.state).toBe("pending");
  });
});

describe("a list and the events it is newer than, in either order", () => {
  it("draws a late request of a worker the list left out as closed", () => {
    store().hydrate(list(50, null));
    store().applyEvent(asked(40));
    store().applyEvent(asked(60, { requestId: "r2" }));

    expect(asks().map((ask) => ask.state)).toEqual(["gone", "pending"]);
  });

  it("does not take a message sent after the list for the start of a late turn", () => {
    store().hydrate(list(50));
    store().addUserTurn(W, "mine", "next");
    store().applyEvent(block(30, "t0"));
    store().applyEvent(settled(31, "t0"));

    expect(chat().items.map((item) => item.kind)).toEqual(["block", "settled", "user"]);
    expect(chat().items.at(-1)).toMatchObject({ id: "mine", failure: null });
    expect(chat()).toMatchObject({ pendingTurns: 1, unmappedBubbles: ["mine"] });
  });

  it("gives a late turn to the message sent before the list was read", () => {
    store().setSession(W, STARTED, 1);
    store().addUserTurn(W, "mine", "next");
    store().hydrate(list(50));
    store().applyEvent(block(45, "t1"));
    store().applyEvent(settled(60, "t1"));

    expect(chat().items.find((item) => item.id === "mine")).toMatchObject({ failure: "turn" });
    expect(chat().pendingTurns).toBe(0);
  });

  it("does not put an ended session's question on the one that started after the list", () => {
    store().setSession(W, STARTED, 1);
    store().endSession(W, 55);
    store().setSession(W, { ...STARTED, model: "sonnet" }, 60);

    store().hydrate(list(50, { openPermissions: [question()] }));

    expect(store().sessions.get(W)?.model).toBe("sonnet");
    expect(store().transcripts.has(W)).toBe(false);
  });

  it("ignores a list older than the last one", () => {
    store().hydrate(list(50));
    store().hydrate(list(40, { model: "haiku", openPermissions: [question({ seq: 30 })] }));

    expect(store().sessions.get(W)).toMatchObject({ model: "opus", asOfSeq: 50 });
    expect(chat().waitingApprovals).toBe(0);
  });

  it("keeps when a newer turn began and when its question was asked", () => {
    store().setSession(W, STARTED, 1);
    store().applyEvent(asked(60, { turnId: "t2" }));

    store().hydrate(list(50));

    expect(store().sessions.get(W)).toMatchObject({
      turn: { turnId: "t2", startedAtMs: 5000 },
      openPermissions: [{ requestId: "r1", askedAtMs: 5000 }],
    });
  });

  it("does not reopen in the Recorder a question that was answered here", () => {
    store().setSession(W, STARTED, 1);
    store().hydrate(list(50, { openPermissions: [question({ seq: null })] }));
    store().setPermissionState(W, "r1", "allow");

    store().hydrate(list(50, { openPermissions: [question()] }));

    expect(asks()[0]?.state).toBe("allow");
    expect(chat().asks.get(40)).toBeGreaterThan(0);
  });
});

describe("what is read back from the log", () => {
  it("completes a listed part in its own row", () => {
    store().hydrate(list(50, { openPermissions: [question({ seq: null, inputTruncated: true })] }));
    const id = asks()[0]?.id;

    store().completeRequest(40, {
      workerId: W,
      turnId: "t1",
      requestId: "r1",
      tool: "Bash",
      input: { command: "ls -la" },
    });

    expect(asks()).toMatchObject([
      { id, seq: 40, inputTruncated: false, payload: { input: { command: "ls -la" } } },
    ]);
    expect(store().sessions.get(W)?.openPermissions).toMatchObject([
      { seq: 40, inputTruncated: false, askedAtMs: 1000 },
    ]);
  });

  it("holds a patch's call once, before its question, also when its event comes too", () => {
    const call = { workerId: W, turnId: "t1", toolUseId: "patch", name: "fileChange", input: {} };
    store().hydrate(list(50, { openPermissions: [question()] }));

    store().addPatchCall(39, call);
    store().addPatchCall(39, call);
    store().applyEvent({ type: "agent_tool_call", seq: 39, payload: call });

    expect(chat().items.map((item) => item.id)).toEqual(["39", "40"]);
  });
});

describe("removeSession", () => {
  it("drops the chat, the end and what was heard", () => {
    store().setSession(W, STARTED, 1);
    store().applyEvent(asked(40));
    store().endSession(W, 60);

    store().removeSession(W);

    const { transcripts, ended, heard } = store();
    expect([transcripts.has(W), ended.has(W), heard.has(W)]).toEqual([false, false, false]);
  });
});

describe("askSeq", () => {
  it("never guesses a seq from an id that is not one", () => {
    expect(askSeq({ id: "40" })).toBe(40);
    expect(askSeq({ id: "listed:r1", seq: null })).toBeNull();
    expect(askSeq({ id: "listed:r1" })).toBeNull();
  });
});
