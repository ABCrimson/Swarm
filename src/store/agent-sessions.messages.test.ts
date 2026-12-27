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
/** Tells of no work, as the ending of a message that never became a turn does. */
const settled = (seq: number, turnId: string, requestId?: string): AgentTranscriptEvent => ({
  type: "agent_turn_settled",
  seq,
  payload: { workerId: W, turnId, requestId, status: "error", error: "Boom", durationMs: 0 },
});
const finished = (seq: number, turnId: string, requestId: string): AgentTranscriptEvent => ({
  type: "agent_turn_settled",
  seq,
  payload: { workerId: W, turnId, requestId, status: "ok", durationMs: 1 },
});
const wrote = (seq: number, turnId: string, causeSeq?: number): AgentTranscriptEvent => ({
  type: "agent_turn_delta",
  seq,
  causeSeq,
  payload: { workerId: W, turnId, blockIndex: 0, kind: "text", text: "x" },
});
const asked = (seq: number, command = "ls", turnId = "t1"): AgentTranscriptEvent => ({
  type: "agent_permission_request",
  seq,
  payload: { workerId: W, turnId, requestId: "r", tool: "Bash", input: { command } },
});
const resolved = (
  seq: number,
  by: AgentPermissionResolvedPayload["by"],
  decision?: "allow" | "deny",
  turnId = "t1",
): AgentTranscriptEvent => ({
  type: "agent_permission_resolved",
  seq,
  ts: 7000,
  payload: { workerId: W, turnId, requestId: "r", by, decision },
});
/** The commands of the questions here, with where each stands. */
const questions = () =>
  chat().items.flatMap((item) =>
    item.kind === "permission"
      ? [[(item.payload.input as { command: string }).command, item.state]]
      : [],
  );
/** The server's list, read at `asOfSeq`, with `turnId` running; without `open`, no session of the worker is in it. */
const list = (
  asOfSeq: number,
  open?: { seq: number | null; command: string },
  turnId = "t1",
): AgentSessionList => ({
  asOfSeq,
  turns: { limit: 3, running: 0, queued: 0 },
  sessions:
    open === undefined
      ? []
      : [
          {
            workerId: W,
            provider: "codex",
            sessionKey: "s",
            model: "m",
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
            trustTier: "standard",
            startedAtMs: 1,
            turn: { turnId, startedAtMs: 2, cancelling: false },
            openPermissions: [
              {
                requestId: "r",
                seq: open.seq,
                turnId,
                tool: "Bash",
                input: { command: open.command },
                inputTruncated: false,
                askedAtMs: 3,
              },
            ],
          },
        ],
});
const play = (...events: AgentTranscriptEvent[]) => events.forEach(store().applyEvent);

beforeEach(() => useAgentSessionStore.setState(useAgentSessionStore.getInitialState(), true));

describe("a message and its turn", () => {
  it("belong together by id, whatever order the turns come in", () => {
    store().addUserTurn(W, "first", "a");
    store().addUserTurn(W, "second", "b");
    play(requested(1, R1, "first"), requested(2, R2, "second"));
    play(started(3, "t2", R2), settled(4, "t2", R2));
    // The first was recorded before, so its turn came first: the log lost what became of it.
    expect(failures()).toEqual([
      ["first", "unknown"],
      ["second", "turn"],
    ]);
    expect(chat().pendingTurns).toBe(0);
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

  it("a late line of a turn that is over takes no waiting message", () => {
    store().applyEvent(started(1, "t1"));
    store().applyEvent(settled(2, "t1"));
    store().addUserTurn(W, "b1", "one");
    store().applyEvent(wrote(3, "t1"));
    store().applyEvent({
      type: "agent_block",
      seq: 4,
      payload: { workerId: W, turnId: "t1", blockIndex: 0, kind: "text", content: { text: "x" } },
    });
    expect(chat()).toMatchObject({ currentTurnId: null, unmappedBubbles: ["b1"] });
    expect([chat().streaming.size, chat().turnBubbles.size]).toEqual([0, 0]);
    expect(chat().items.map(({ kind }) => kind)).toEqual(["settled", "user", "block"]);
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
    // Nor does one that starts while it waits.
    play(started(3, "h"), settled(4, "h"));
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

  // The event writer drops the one row that it cannot append, and goes on.
  it.each([
    ["ended well", finished, null],
    ["failed", settled, "turn"],
  ] as const)(
    "a message whose start the log lost and whose turn %s is ended",
    (_, end, failure) => {
      // Its events name no cause, as those of a message recorded before this client attached.
      store().addUserTurn(W, "mine", "a");
      play(requested(1, R1, "mine"), wrote(3, "t1"), end(4, "t1", R1));
      expect(failures()).toEqual([["mine", failure]]);
      expect(chat()).toMatchObject({ pendingTurns: 0, unmappedBubbles: [], currentTurnId: null });
    },
  );

  it("a turn whose start the log lost is found by its cause, and a Cancel that waited finds it", () => {
    store().addUserTurn(W, "first", "a");
    play(requested(1, R1, "first"));
    store().requestCancel(W);
    // On its way: by order the turn would be this one's.
    store().addUserTurn(W, "second", "b");
    play(wrote(3, "t1", 1));
    expect(chat().unmappedBubbles).toEqual(["second"]);
    expect(store().takeCancelRequest(W)).toBe("t1");
    play(settled(4, "t1", R1));
    expect(failures()).toEqual([
      ["first", "turn"],
      ["second", null],
    ]);
    expect(chat().pendingTurns).toBe(1);
  });

  it("a turn of Codex's own is the message's that its events name, though the log lost the start that said so", () => {
    play(started(1, "g"));
    store().addUserTurn(W, "mine", "a");
    play(requested(2, R1, "mine"));
    store().requestCancel(W);
    play(wrote(4, "g", 2));
    expect(chat().turnBubbles.get("g")).toBe("mine");
  });

  it("a settle ends the message it names, though order had given its turn to another", () => {
    store().addUserTurn(W, "first", "a");
    play(requested(1, R1, "first"));
    store().addUserTurn(W, "second", "b");
    play(wrote(3, "t1"), finished(4, "t1", R1), requested(5, R2, "second"));
    expect(chat()).toMatchObject({ openBubbles: ["second"], unmappedBubbles: ["second"] });
    play(started(6, "t2", R2), finished(7, "t2", R2));
    expect(chat().pendingTurns).toBe(0);
  });

  it("another window's turn takes no message of this one, though the log lost its start", () => {
    play(requested(1, R1, "elsewhere"));
    store().addUserTurn(W, "mine", "a");
    play(wrote(3, "t1", 1), finished(4, "t1", R1));
    expect(chat()).toMatchObject({ openBubbles: ["mine"], unmappedBubbles: ["mine"] });
  });

  it("a message whose ending the log lost waits no more once the next one's turn starts", () => {
    store().addUserTurn(W, "first", "a");
    store().addUserTurn(W, "second", "b");
    play(requested(1, R1, "first"), requested(2, R2, "second"));
    play(started(3, "t1", R1), wrote(4, "t1"));
    play(started(8, "t2", R2));
    expect(failures()).toEqual([
      ["first", "unknown"],
      ["second", null],
    ]);
    expect([chat().streaming.size, chat().currentTurnId]).toEqual([0, "t2"]);
    play(finished(9, "t2", R2));
    expect(chat().pendingTurns).toBe(0);
    // What the log says of it later stands.
    play(finished(10, "t1", R1));
    expect(failures()).toEqual([
      ["first", null],
      ["second", null],
    ]);
  });

  // A session runs one turn at a time, one that Codex runs by itself included.
  it.each([
    ["its start", [started(6, "g")]],
    ["a word, its start lost", [wrote(6, "g")]],
    ["its settle, all else lost", [settled(6, "g")]],
  ])("a turn of Codex's own ends what ran before it and has no ending, by %s", (_, begins) => {
    store().addUserTurn(W, "first", "a");
    store().addUserTurn(W, "second", "b");
    play(requested(1, R1, "first"), requested(2, R2, "second"));
    play(started(3, "t1", R1), wrote(4, "t1"), asked(5));
    play(...begins);
    expect(failures()).toEqual([
      ["first", "unknown"],
      ["second", null],
    ]);
    expect(questions()).toEqual([["ls", "gone"]]);
    expect(chat()).toMatchObject({ openBubbles: ["second"], waitingApprovals: 0 });
    expect([...chat().streaming.values()].filter(({ turnId }) => turnId === "t1")).toEqual([]);
    // What the log says of it later stands.
    play(finished(9, "t1", R1));
    expect(failures()[0]).toEqual(["first", null]);
  });

  it.each([
    ["its start", [started(9, "g"), wrote(10, "g")]],
    ["a later line, its start lost", [wrote(10, "g")]],
    ["its settle, all else lost", [settled(10, "g")]],
  ])("a turn that a list named first ends what ran before it, by %s", (_, begins) => {
    store().addUserTurn(W, "first", "a");
    play(requested(1, R1, "first"), started(3, "t1", R1), wrote(4, "t1"));
    store().hydrate(list(9, { seq: 8, command: "ls" }, "g"));
    // The rest of the turn before may still come.
    expect(failures()).toEqual([["first", null]]);
    play(...begins);
    expect(failures()).toEqual([["first", "unknown"]]);
    expect(chat().pendingTurns).toBe(0);
    // What the log says of it later stands.
    play(finished(11, "t1", R1));
    expect(failures()).toEqual([["first", null]]);
  });

  it("a turn that a list named is the message's that its events name", () => {
    store().hydrate(list(9, { seq: 8, command: "ls" }, "g"));
    store().addUserTurn(W, "mine", "a");
    play(requested(10, R1, "mine"), wrote(11, "g", 10));
    expect(chat()).toMatchObject({ unmappedBubbles: [], turnBubbles: new Map([["g", "mine"]]) });
  });

  it("a turn that a list named ends nothing once a later one has begun", () => {
    store().hydrate(list(9, { seq: 8, command: "ls" }, "g"));
    store().addUserTurn(W, "first", "a");
    play(requested(10, R1, "first"), started(11, "t1", R1), settled(12, "g"));
    expect(failures()).toEqual([["first", null]]);
    expect(chat()).toMatchObject({ currentTurnId: "t1", pendingTurns: 1 });
  });

  it("a question of a turn whose ending the log lost waits no more once the next message's begins", () => {
    play(requested(1, R1), requested(2, R2), started(3, "t1", R1), asked(4));
    play(started(5, "t2", R2));
    expect(questions()).toEqual([["ls", "gone"]]);
    expect(chat().waitingApprovals).toBe(0);
  });

  it("a turn of Codex's own that is read after the list ends the one before it, not the one that runs", () => {
    store().addUserTurn(W, "first", "a");
    store().addUserTurn(W, "mine", "b");
    play(requested(1, R1, "first"), requested(2, R2, "mine"));
    store().hydrate(list(9, { seq: 8, command: "ls" }));
    play(started(3, "t0", R1), started(4, "g"), started(7, "t1", R2), wrote(10, "t1"));
    expect(failures()).toEqual([
      ["first", "unknown"],
      ["mine", null],
    ]);
    expect(questions()).toEqual([["ls", "pending"]]);
    play(started(5, "h"));
    expect(chat()).toMatchObject({ openBubbles: ["mine"], currentTurnId: "t1" });
    expect(chat().streaming.size).toBe(1);
  });

  describe("whose row never came here, but whose send was answered", () => {
    const sent = () => store().recordSend(W, "first", { requestId: R1, seq: 1 });

    it("is ended by its settle, and by a later turn", () => {
      for (const end of [finished(4, "t1", R1), started(4, "t2", R2)]) {
        useAgentSessionStore.setState(useAgentSessionStore.getInitialState(), true);
        store().addUserTurn(W, "first", "a");
        sent();
        play(requested(2, R2), started(3, "t1", R1), end);
        expect(chat()).toMatchObject({ pendingTurns: 0, unmappedBubbles: [] });
        expect(failures()).toEqual([
          ["first", end.type === "agent_turn_settled" ? null : "unknown"],
        ]);
      }
    });

    it("has an outcome that nobody knows once its session has exited, before the answer or after", () => {
      store().addUserTurn(W, "first", "a");
      sent();
      store().endSession(W, 5);
      expect(failures()).toEqual([["first", "unknown"]]);
      useAgentSessionStore.setState(useAgentSessionStore.getInitialState(), true);
      store().addUserTurn(W, "first", "a");
      store().endSession(W, 5);
      sent();
      expect(failures()).toEqual([["first", "unknown"]]);
      expect(chat().pendingTurns).toBe(0);
    });

    it("is ended by a settle that comes before the answer, and never ran where no turn did", () => {
      const ran = settled(3, "t1", R1);
      for (const [events, failure, unsent] of [
        [[settled(3, "fresh", R1)], "unsent", true],
        [[started(2, "t1", R1), ran], "turn", undefined],
        [[finished(3, "t1", R1)], null, undefined],
      ] as const) {
        useAgentSessionStore.setState(useAgentSessionStore.getInitialState(), true);
        store().addUserTurn(W, "first", "a");
        play(...events);
        sent();
        expect(failures()).toEqual([["first", failure]]);
        expect(chat()).toMatchObject({ pendingTurns: 0, unmappedBubbles: [] });
        expect(chat().requestBubbles.size).toBe(0);
        // Its settle says by this id whether a person stopped it.
        expect(chat().items.find(({ id }) => id === "first")).toMatchObject({ requestId: R1 });
        const row = chat().items.at(-1);
        expect(row?.kind === "settled" && row.unsent).toBe(unsent);
      }
    });

    it("is not opened again by an answer that comes after its ending", () => {
      store().addUserTurn(W, "first", "a");
      play(requested(1, R1, "first"), started(2, "t1", R1), finished(3, "t1", R1));
      sent();
      expect(chat()).toMatchObject({ pendingTurns: 0, requestBubbles: new Map() });
      expect(failures()).toEqual([["first", null]]);
    });
  });

  // A page that has just loaded hears of a turn that Codex runs by itself only by its rows.
  it.each(["error", "ok"] as const)(
    "a turn that began before the message was recorded is not the message's: %s",
    (status) => {
      store().addUserTurn(W, "mine", "a");
      play(wrote(8, "own"));
      play({
        type: "agent_turn_settled",
        seq: 9,
        payload: { workerId: W, turnId: "own", status, durationMs: 5 },
      });
      play(requested(10, R1, "mine"));
      expect(failures()).toEqual([["mine", null]]);
      expect(chat()).toMatchObject({ pendingTurns: 1, unmappedBubbles: ["mine"] });
      play(started(11, "t1", R1), wrote(12, "t1", 10), settled(13, "t1", R1));
      expect(failures()).toEqual([["mine", "turn"]]);
      expect(chat().pendingTurns).toBe(0);
    },
  );

  it("a turn that runs while the message is recorded gives it back, and one that names it keeps it", () => {
    store().addUserTurn(W, "mine", "a");
    play(wrote(8, "own"));
    store().requestCancel(W);
    play(requested(10, R1, "mine"));
    expect(chat()).toMatchObject({ currentTurnId: "own", unmappedBubbles: ["mine"] });
    expect(chat().turnBubbles.get("own")).toBe("");
    play(finished(11, "own", R2), started(12, "t1", R1));
    // The row itself, after the reply to the send had told of it.
    play(requested(10, R1, "mine"));
    expect(chat().turnBubbles.get("t1")).toBe("mine");
  });

  it("a message that ran in a log without ids is not called unsent when its session ends", () => {
    store().addUserTurn(W, "first", "a");
    play(wrote(3, "t1"));
    store().endSession(W, 4);
    expect(failures()).toEqual([["first", "unknown"]]);
  });

  // What the log can lose of a message recorded before one whose turn begins, and
  // which row first tells of the later turn.
  it.each([
    ["its ending", [started(3, "t1", R1), wrote(4, "t1")]],
    ["every row but its own", []],
  ])(
    "a message of which the log lost %s waits no more once a later one's turn begins",
    (_, had) => {
      for (const begins of [started(8, "t2", R2), wrote(8, "t2", 2), finished(8, "t2", R2)]) {
        useAgentSessionStore.setState(useAgentSessionStore.getInitialState(), true);
        store().addUserTurn(W, "first", "a");
        store().addUserTurn(W, "second", "b");
        play(requested(1, R1, "first"), requested(2, R2, "second"), ...had);
        expect(chat().pendingTurns).toBe(2);
        play(begins);
        expect(failures()).toEqual([
          ["first", "unknown"],
          ["second", null],
        ]);
        expect(chat().openBubbles).toEqual(begins.type === "agent_turn_settled" ? [] : ["second"]);
        expect(chat().unmappedBubbles).toEqual([]);
        expect([...chat().streaming.values()].filter(({ turnId }) => turnId === "t1")).toEqual([]);
        expect(chat().currentTurnId).toBe(begins.type === "agent_turn_settled" ? null : "t2");
      }
    },
  );

  it("an older turn that is read after the list leaves the words of the running one alone", () => {
    store().hydrate(list(9, { seq: 8, command: "ls" }));
    play(wrote(10, "t1"), requested(1, R1), started(2, "t0", R1), finished(3, "t0", R1));
    expect(chat().streaming.size).toBe(1);
    expect(chat().currentTurnId).toBe("t1");
  });

  it("a message recorded after its session had exited waits for nothing", () => {
    store().addUserTurn(W, "first", "a");
    store().endSession(W, 1);
    store().addUserTurn(W, "second", "b");
    play(requested(2, R2, "second"));
    expect(failures()[1]).toEqual(["second", "unknown"]);
    expect(chat()).toMatchObject({ pendingTurns: 0, unmappedBubbles: [] });
    play(settled(3, "fresh", R2));
    expect(failures()[1]).toEqual(["second", "unsent"]);
  });

  it("a Cancel pressed for a message whose ending the log lost does not hold up the next one", () => {
    store().addUserTurn(W, "first", "a");
    store().addUserTurn(W, "second", "b");
    play(requested(1, R1, "first"), requested(2, R2, "second"));
    store().requestCancel(W);
    expect(chat().cancelRequestedFor).toBe("first");
    play(started(3, "t2", R2));
    // The button is free, and nobody asked to stop this turn.
    expect(chat().cancelRequestedFor).toBeNull();
    expect(store().takeCancelRequest(W)).toBeNull();
  });

  it("the ending of a message that never became a turn says nothing of an earlier one", () => {
    store().addUserTurn(W, "first", "a");
    store().addUserTurn(W, "second", "b");
    play(requested(1, R1, "first"), requested(2, R2, "second"), wrote(3, "t1", 1));
    // Cancelled while it waited.
    play(settled(4, "fresh", R2));
    expect(failures()).toEqual([
      ["first", null],
      ["second", "unsent"],
    ]);
    expect(chat()).toMatchObject({ openBubbles: ["first"], currentTurnId: "t1" });
    expect(chat().streaming.size).toBe(1);
  });

  it("a cause whose message this window never saw recorded is no message of its own", () => {
    store().addUserTurn(W, "mine", "a");
    play(wrote(3, "t1", 1));
    expect(chat()).toMatchObject({ openBubbles: ["mine"], unmappedBubbles: ["mine"] });
  });

  it.each([
    ["that never became a turn", [], true],
    ["whose turn began", [started(2, "t1", R1)], undefined],
  ])("the ending of another window's message %s is told for what it is", (_, had, unsent) => {
    play(requested(1, R1, "elsewhere"), ...had, settled(3, "t1", R1));
    const row = chat().items.at(-1);
    expect(row?.kind === "settled" && row.unsent).toBe(unsent);
  });

  it("the ending of a message recorded before this window came is unsent only where a list shows that no turn ran", () => {
    const unsent = () =>
      chat().items.flatMap((item) =>
        item.kind === "settled" && item.unsent ? [item.payload.turnId] : [],
      );
    // The turn may have begun before the first event heard here.
    play(settled(3, "t0", R1));
    expect(unsent()).toEqual([]);
    store().hydrate(list(9, { seq: 8, command: "ls" }));
    play(settled(10, "fresh", R2), settled(11, "t1", R1), settled(4, "older", R2));
    // The list has "t1" running, and does not reach back to the last one.
    expect(unsent()).toEqual(["fresh"]);
  });

  it("the ending of a turn whose session closes is no unsent message, though the list leaves it out", () => {
    const unsent = () => chat().items.some((item) => item.kind === "settled" && item.unsent);
    // The list was read while the process of "t1" was being ended.
    store().hydrate(list(4));
    play(settled(5, "t1", R1));
    expect(unsent()).toBe(false);
    // Nor does an older list with the session in it say what the newest does not.
    store().hydrate(list(9, { seq: 8, command: "ls" }));
    store().hydrate(list(12));
    play(settled(13, "t2", R2));
    expect(unsent()).toBe(false);
  });

  it("a turn that only the list told of ran, though its settle tells of no work", () => {
    store().addUserTurn(W, "mine", "a");
    play(requested(1, R1, "mine"));
    store().hydrate(list(9, { seq: 8, command: "ls" }));
    play(settled(10, "t1", R1));
    expect(failures()).toEqual([["mine", "turn"]]);
  });

  it("nobody can say what became of a recorded message whose session ended, and its late ending can", () => {
    store().addUserTurn(W, "ran", "a");
    store().addUserTurn(W, "queued", "b");
    play(requested(1, R1, "ran"), requested(2, R2, "queued"), started(3, "t1", R1), wrote(4, "t1"));
    store().addUserTurn(W, "sending", "c");
    store().endSession(W, 5);
    expect(failures()).toEqual([
      ["ran", "unknown"],
      ["queued", "unknown"],
      ["sending", "unsent"],
    ]);
    expect(chat()).toMatchObject({ pendingTurns: 0, unmappedBubbles: [], currentTurnId: null });
    play(finished(6, "t1", R1), settled(7, "fresh", R2));
    expect(failures().slice(0, 2)).toEqual([
      ["ran", null],
      ["queued", "unsent"],
    ]);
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

  it("a message that ran was sent, though the reply to its send was lost", () => {
    store().addUserTurn(W, "first", "a");
    store().failUserTurn(W, "first", "unknown");
    expect(failures()).toEqual([["first", "unknown"]]);
    expect(chat().pendingTurns).toBe(0);
    play(requested(1, R1, "first"));
    expect(failures()).toEqual([["first", null]]);
    expect(chat()).toMatchObject({ pendingTurns: 1, unmappedBubbles: ["first"] });
    play(started(2, "t1", R1));
    expect(chat()).toMatchObject({ pendingTurns: 1, unmappedBubbles: [], currentTurnId: "t1" });
    play(finished(3, "t1", R1));
    expect(failures()).toEqual([["first", null]]);
    expect(chat()).toMatchObject({ pendingTurns: 0, currentTurnId: null });
  });

  it("a message that ran and failed says so, also when its session's end came between", () => {
    store().addUserTurn(W, "first", "a");
    play(requested(1, R1, "first"));
    store().endSession(W, 2);
    expect(failures()).toEqual([["first", "unknown"]]);
    play(started(3, "t1", R1));
    expect(failures()).toEqual([["first", null]]);
    expect(chat().pendingTurns).toBe(1);
    play(settled(4, "t1", R1));
    expect(failures()).toEqual([["first", "turn"]]);
    expect(chat().pendingTurns).toBe(0);
  });

  it("a refusal that comes after the log told of the message changes nothing", () => {
    store().addUserTurn(W, "first", "a");
    store().addUserTurn(W, "second", "b");
    play(requested(1, R1, "first"), requested(2, R2, "second"));
    store().failUserTurn(W, "second", "unknown");
    play(started(3, "t1", R1));
    store().failUserTurn(W, "first");
    expect(chat().pendingTurns).toBe(2);
    play(finished(4, "t1", R1));
    store().failUserTurn(W, "first");
    expect(failures()).toEqual([
      ["first", null],
      ["second", null],
    ]);
    expect(chat().pendingTurns).toBe(1);
  });

  it("a turn whose client gave no id, and which ran before, takes no message of this window", () => {
    play(requested(1, R1), started(2, "t1", R1));
    store().addUserTurn(W, "mine", "a");
    play(wrote(3, "t1"), requested(4, R2, "mine"), settled(5, "t1", R1));
    expect(failures()).toEqual([["mine", null]]);
    expect(chat()).toMatchObject({ pendingTurns: 1, unmappedBubbles: ["mine"] });
  });

  it("a turn without an id takes the message that no recorded one names", () => {
    store().addUserTurn(W, "first", "a");
    store().addUserTurn(W, "second", "b");
    store().addUserTurn(W, "third", "c");
    play(requested(1, R1, "first"), requested(2, R2, "second"));
    play(wrote(3, "old"), settled(4, "old"));
    expect(failures()).toEqual([
      ["first", null],
      ["second", null],
      ["third", "turn"],
    ]);
    expect(chat().pendingTurns).toBe(2);
  });

  it("a message that failed in an unnamed turn is not told as unsent", () => {
    store().addUserTurn(W, "first", "a");
    play(settled(1, "t1"));
    expect(failures()).toEqual([["first", "turn"]]);
  });

  it("wait no more once a newer list has no session for them, and say no more than is known", () => {
    store().addUserTurn(W, "ran", "a");
    store().addUserTurn(W, "queued", "b");
    play(requested(1, R1, "ran"), requested(2, R2, "queued"), started(3, "t1", R1), wrote(4, "t1"));
    // On its way: nothing recorded it yet, and its own reply will say.
    store().addUserTurn(W, "sending", "c");
    store().requestCancel(W);
    store().hydrate(list(20));
    expect(failures()).toEqual([
      ["ran", "unknown"],
      ["queued", "unknown"],
      ["sending", null],
    ]);
    expect(chat()).toMatchObject({
      pendingTurns: 1,
      unmappedBubbles: ["sending"],
      currentTurnId: null,
      streaming: new Map(),
    });
    // The endings were only late.
    play(finished(5, "t1", R1), settled(6, "fresh", R2));
    expect(failures()).toEqual([
      ["ran", null],
      ["queued", "unsent"],
      ["sending", null],
    ]);
    expect(chat().pendingTurns).toBe(1);
  });

  it("do not start to wait when the log is read after the list that has no session for them", () => {
    store().addUserTurn(W, "first", "a");
    store().hydrate(list(20));
    expect(chat().pendingTurns).toBe(1);
    play(requested(1, R1, "first"));
    expect(failures()).toEqual([["first", "unknown"]]);
    play(started(2, "t1", R1));
    expect(failures()).toEqual([["first", "unknown"]]);
    expect(chat()).toMatchObject({ pendingTurns: 0, currentTurnId: null });
    play(finished(3, "t1", R1));
    expect(failures()).toEqual([["first", null]]);
  });

  it("wait when the log is read after a list that has their session", () => {
    store().addUserTurn(W, "first", "a");
    store().hydrate(list(9, { seq: 8, command: "ls" }));
    play(requested(7, R1, "first"));
    expect(failures()).toEqual([["first", null]]);
    expect(chat().pendingTurns).toBe(1);
  });

  it("still wait when something newer than the list was heard", () => {
    store().addUserTurn(W, "first", "a");
    play(requested(21, R1, "first"), started(22, "t1", R1));
    store().hydrate(list(20));
    expect(failures()).toEqual([["first", null]]);
    expect(chat()).toMatchObject({ pendingTurns: 1, currentTurnId: "t1" });
  });

  it("a start that a newer list covers does not run again", () => {
    store().hydrate(list(9, { seq: 8, command: "ls" }));
    play(started(3, "t0", R1));
    expect(chat().currentTurnId).toBe("t1");
  });

  it("an ending that follows the kill brings nothing of the worker back", () => {
    store().addUserTurn(W, "first", "a");
    play(requested(1, R1, "first"));
    store().removeSession(W, 2);
    play(settled(3, "fresh", R1));
    expect(store().transcripts.has(W)).toBe(false);
  });
});

describe("a question that names its thread", () => {
  const MAIN = "main";
  const asks = (seq: number, turnId: string, threadId: string, causeSeq?: number) => ({
    type: "agent_permission_request" as const,
    seq,
    causeSeq,
    payload: {
      workerId: W,
      turnId,
      requestId: `of ${threadId}`,
      tool: "commandExecution",
      input: { threadId, command: threadId },
    },
  });

  it("is Claude Code's own, whatever keys its tool's input has", () => {
    const { sessions, ...rest } = list(1, { seq: 1, command: "ls" });
    const [listed] = sessions;
    if (!listed) throw new Error("no session");
    const session = {
      ...listed,
      provider: "claude_code" as const,
      turn: null,
      openPermissions: [],
    };
    store().hydrate({ ...rest, sessions: [session] });
    play(asks(4, "t1", "a thread of its tool"));
    expect(chat().currentTurnId).toBe("t1");
  });

  // Before the first list, while the list cannot be read, and with a daemon that has none.
  describe("while the session is unknown", () => {
    it("ends neither the message that runs nor what its turn asks", () => {
      store().addUserTurn(W, "first", "a");
      play(wrote(3, "t1"), asks(4, "t1", MAIN), asks(5, "child", "sub"));
      expect(failures()).toEqual([["first", null]]);
      expect(questions()).toEqual([
        [MAIN, "pending"],
        ["sub", "pending"],
      ]);
      expect(chat()).toMatchObject({ currentTurnId: "t1", pendingTurns: 1 });
    });

    it("takes no message that waits, and outlives the turns of the worker", () => {
      store().addUserTurn(W, "first", "a");
      play(asks(3, "child", "sub"));
      expect(chat()).toMatchObject({ currentTurnId: null, unmappedBubbles: ["first"] });
      play(wrote(4, "t1"), finished(5, "t1", R1), wrote(6, "t2"));
      expect(questions()).toEqual([["sub", "pending"]]);
    });

    it("starts the turn of the message it names as its cause, so that a Cancel finds it", () => {
      store().addUserTurn(W, "first", "a");
      play(requested(1, R1, "first"), asks(3, "t1", MAIN, 1));
      expect(chat()).toMatchObject({ currentTurnId: "t1", unmappedBubbles: [] });
    });

    it("stays open for a list that names it beside the one of the turn that runs", () => {
      play(asks(4, "t1", MAIN), asks(5, "child", "sub"));
      const { sessions, ...rest } = list(5, { seq: 4, command: MAIN });
      const [listed] = sessions;
      const ask = listed?.openPermissions[0];
      if (!listed || !ask) throw new Error("no question");
      const openPermissions = [
        { ...ask, requestId: `of ${MAIN}` },
        { ...ask, requestId: "of sub", turnId: "child", seq: 5 },
      ];
      store().hydrate({ ...rest, sessions: [{ ...listed, openPermissions }] });
      expect(questions()).toEqual([
        [MAIN, "pending"],
        ["sub", "pending"],
      ]);
    });
  });
});

describe("the ending of a question", () => {
  it("says whose its turn is, and that every turn before it is over", () => {
    store().addUserTurn(W, "first", "a");
    store().addUserTurn(W, "second", "b");
    // The log lost the start of the second one's turn, and the ending of the first one's.
    play(requested(1, R1, "first"), requested(2, R2, "second"), started(3, "t1", R1));
    play({ ...resolved(5, "user", "allow", "t2"), causeSeq: 2 });
    expect(failures()).toEqual([
      ["first", "unknown"],
      ["second", null],
    ]);
    expect(chat()).toMatchObject({ currentTurnId: "t2", pendingTurns: 1 });
    expect(chat().turnBubbles.get("t2")).toBe("second");
  });

  it("starts no turn where it names no message, or its turn is over", () => {
    play(resolved(5, "user", "allow", "child"));
    expect(chat().currentTurnId).toBeNull();
    play(finished(6, "t1", R1), { ...resolved(7, "provider"), causeSeq: 1 });
    expect(chat().currentTurnId).toBeNull();
  });
});

describe("a result", () => {
  const of = (turnId: string) => ({ workerId: W, turnId, toolUseId: "c" });
  const called = (seq: number, turnId = "t1"): AgentTranscriptEvent => ({
    type: "agent_tool_call",
    seq,
    payload: { ...of(turnId), name: "Bash", input: {} },
  });
  const came = (seq: number, turnId = "t1"): AgentTranscriptEvent => ({
    type: "agent_tool_result",
    seq,
    payload: { ...of(turnId), isError: false, content: seq },
  });
  /** Two commands of Codex's, whose results name them. */
  const ran = (seq: number, command: string): AgentTranscriptEvent => ({
    type: "agent_tool_call",
    seq,
    payload: { ...of("t1"), name: "commandExecution", input: { command } },
  });
  const ended = (seq: number, command: string): AgentTranscriptEvent => ({
    type: "agent_tool_result",
    seq,
    payload: { ...of("t1"), isError: false, content: { command, exitCode: 0 } },
  });
  /** What each call here came back with, by the call's seq. */
  const results = () =>
    chat().items.flatMap((item) => {
      if (item.kind !== "tool_call") return [];
      const content = item.result?.content ?? null;
      const isNamed = typeof content === "object" && content !== null && "command" in content;
      return [[item.id, isNamed ? content.command : content]];
    });

  it.each([
    [
      "the newest call that has none",
      [called(1), called(2), came(3), came(4)],
      [
        [1, 4],
        [2, 3],
      ],
    ],
    [
      "none that has one",
      [called(1), came(2), came(3)],
      [
        [1, 2],
        [3, 3],
      ],
    ],
    [
      "its own turn's",
      [called(1), called(2, "t2"), came(3)],
      [
        [1, 3],
        [2, null],
      ],
    ],
    [
      "no other turn's",
      [called(1), came(2, "t2")],
      [
        [1, null],
        [2, 2],
      ],
    ],
    [
      "none that came after it",
      [called(1), called(5), came(2)],
      [
        [1, 2],
        [5, null],
      ],
    ],
    [
      "the one whose command it names",
      [ran(1, "a"), ran(2, "b"), ended(3, "a"), ended(4, "b")],
      [
        [1, "a"],
        [2, "b"],
      ],
    ],
    [
      "none whose command it does not name",
      [ran(1, "b"), ended(2, "a"), ended(3, "b")],
      [
        [1, "b"],
        [2, "a"],
      ],
    ],
  ])("whose id names several calls is %s", (_, events, expected) => {
    play(...events);
    expect(results()).toEqual(expected.map(([seq, came]) => [`${seq}`, came]));
  });

  it.each([
    ["in the order of their calls", ["+one", "+two"]],
    ["in the other order", ["+two", "+one"]],
  ])("of a patch belongs to the call with the same whole changes: %s", (_, order) => {
    const patch = (diff: string) => ({ changes: [{ path: "/w/a", kind: { type: "add" }, diff }] });
    const calls = ["+one", "+two"].map(
      (diff, at): AgentTranscriptEvent => ({
        type: "agent_tool_call",
        seq: at + 1,
        payload: { ...of("t1"), name: "fileChange", input: patch(diff) },
      }),
    );
    const ends = order.map(
      (diff, at): AgentTranscriptEvent => ({
        type: "agent_tool_result",
        seq: at + 3,
        payload: { ...of("t1"), isError: false, content: { ...patch(diff), status: "completed" } },
      }),
    );
    play(...calls, ...ends);
    expect(results()).toMatchObject([
      ["1", patch("+one")],
      ["2", patch("+two")],
    ]);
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
    store().hydrate(list(11, { seq: 9, command: "ls" }));
    expect(chat().waitingApprovals).toBe(0);
    expect(store().sessions.get(W)?.openPermissions).toEqual([]);
  });

  it("does not open when its event comes after its ending", () => {
    play(resolved(2, "timeout"), asked(1));
    expect(questions()).toEqual([["ls", "gone"]]);
  });

  it("leaves the list of the open ones", () => {
    store().hydrate(list(5, { seq: 4, command: "ls" }));
    expect(store().sessions.get(W)?.openPermissions).toHaveLength(1);
    play(resolved(6, "timeout"));
    expect(store().sessions.get(W)?.openPermissions).toEqual([]);
  });

  it("is another one than an open one that has its id in a later turn", () => {
    play(asked(1, "old"), asked(2, "new", "t2"), resolved(3, "timeout"));
    expect(questions()).toEqual([
      ["old", "expired"],
      ["new", "pending"],
    ]);
    expect(chat().waitingApprovals).toBe(1);
  });
});

describe("a question asked again under its id in one turn", () => {
  const both = [
    ["first", "gone"],
    ["again", "pending"],
  ];

  it("opens in a row of its own, and stays open for a list that names it", () => {
    play(asked(2, "first"), resolved(3, "provider"), asked(4, "again"));
    expect(questions()).toEqual(both);
    expect(chat().waitingApprovals).toBe(1);
    store().hydrate(list(9, { seq: 4, command: "again" }));
    expect(questions()).toEqual(both);
    expect(chat().waitingApprovals).toBe(1);
  });

  it("opens from the list that names it before its event comes", () => {
    play(asked(2, "first"), resolved(3, "provider"));
    store().hydrate(list(9, { seq: 4, command: "again" }));
    expect(questions()).toEqual(both);
    play(asked(4, "again"));
    expect(questions()).toEqual(both);
  });

  it("opens where only the ending of the first was seen, from its event and from the list", () => {
    play(resolved(3, "provider"));
    store().hydrate(list(9, { seq: 4, command: "again" }));
    expect(questions()).toEqual([["again", "pending"]]);
    play(asked(4, "again"));
    expect(questions()).toEqual([["again", "pending"]]);
    expect(chat().waitingApprovals).toBe(1);
  });

  it("opens from a list that does not know its seq yet", () => {
    play(asked(2, "first"), resolved(3, "provider"));
    store().hydrate(list(9, { seq: null, command: "again" }));
    expect(questions()).toEqual(both);
    play(asked(10, "again"));
    expect(questions()).toEqual(both);
    play(resolved(11, "user", "allow"));
    expect(questions()).toEqual([
      ["first", "gone"],
      ["again", "allow"],
    ]);
  });

  it("is not ended by the first one's ending when that is read later", () => {
    store().hydrate(list(9, { seq: 4, command: "again" }));
    play(asked(2, "first"), resolved(3, "provider"));
    expect(questions()).toEqual(both);
  });

  it("is not ended by the first one's ending while its own seq is unknown", () => {
    store().hydrate(list(9, { seq: null, command: "again" }));
    play(resolved(3, "provider"));
    expect(questions()).toEqual([["again", "pending"]]);
  });

  it("takes the place of one that no ending was recorded for", () => {
    play(asked(2, "first"), asked(4, "again"));
    expect(questions()).toEqual(both);
    expect(chat().waitingApprovals).toBe(1);
  });

  it("does not take over the first one's ending when its own comes without it", () => {
    play(asked(2, "first"), resolved(3, "provider"), resolved(5, "timeout"));
    expect(questions()).toEqual([["first", "gone"]]);
    store().hydrate(list(4, { seq: 4, command: "again" }));
    expect(chat().waitingApprovals).toBe(0);
  });
});
