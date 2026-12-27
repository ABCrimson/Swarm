import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionList, AgentSessionSnapshot } from "#lib/agent-events";
import type { DomainEvent } from "#lib/event-bus";
import { foldLog } from "#lib/recorder/recording";
import { turnsOf } from "#lib/thread/turns";
import { type AgentTranscriptEvent, useAgentSessionStore } from "#store/agent-sessions";
import { tailOf, useHeardTurns } from "#store/heard-turns";

const W = "00000000-0000-4000-8000-00000000000a";
const NOW = 1_798_117_260_000;

const listed: AgentSessionSnapshot = {
  workerId: W,
  provider: "claude_code",
  sessionKey: "own",
  model: "",
  cwd: "/w",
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
  startedAtMs: NOW - 60_000,
  turn: null,
  openPermissions: [],
};
const list = (asOfSeq: number, turnId: string | null): AgentSessionList => ({
  asOfSeq,
  turns: { limit: 3, running: 1, queued: 0 },
  sessions: [
    {
      ...listed,
      turn: turnId === null ? null : { turnId, startedAtMs: NOW - 9000, cancelling: false },
    },
  ],
});

const chat = useAgentSessionStore.getState;
const heard = () => useHeardTurns.getState().threads.get(W);

/** The log so far: what the chat hears is recorded with it. */
let log: DomainEvent[];
function hear(seq: number, type: AgentTranscriptEvent["type"], turnId: string, more: object): void {
  const event = { seq, ts: NOW + seq, type, payload: { workerId: W, turnId, ...more } };
  if (type !== "agent_turn_delta") log.push(event);
  chat().applyEvent(event as AgentTranscriptEvent);
}
const says = (seq: number, turnId: string, text: string): void =>
  hear(seq, "agent_block", turnId, {
    blockIndex: 0,
    kind: "text",
    content: { type: "text", text },
  });
const streams = (seq: number, turnId: string, text: string): void =>
  hear(seq, "agent_turn_delta", turnId, { blockIndex: 0, kind: "text", text });
const settles = (seq: number, turnId: string): void =>
  hear(seq, "agent_turn_settled", turnId, { status: "ok", durationMs: 1 });
/** Each turn on screen, with the message that stands above it. */
const shown = (): string[] =>
  turnsOf(
    foldLog(log, NOW),
    W,
    tailOf({ items: [], streaming: new Map(), ...chat().transcripts.get(W) }, heard()),
  ).map(
    ({ id, prompt, unstarted }) =>
      `${id}: ${prompt?.text ?? "-"}${unstarted === "waiting" ? ", Queued" : unstarted === "lost" ? ", Unknown" : ""}`,
  );

describe("the turns that this window heard", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    useAgentSessionStore.setState(useAgentSessionStore.getInitialState(), true);
    log = [{ seq: 1, ts: NOW, type: "worker_spawned", payload: { workerId: W, name: "Tides" } }];
  });

  it("keep a message off the turn that ran before it, also once that turn has settled", () => {
    // The page comes while turn A runs, of which nothing is recorded yet.
    chat().hydrate(list(100, "A"));
    chat().addUserTurn(W, "mine", "And The Moon?");
    says(105, "A", "Still At It.");
    expect(shown()).toEqual(["A: -", "mine: And The Moon?, Queued"]);
    settles(110, "A");
    expect(shown()).toEqual(["A: -", "mine: And The Moon?, Queued"]);
    says(111, "B", "It Is Full.");
    expect(shown()).toEqual(["A: -", "B: And The Moon?"]);
    settles(112, "B");
    expect(shown()).toEqual(["A: -", "B: And The Moon?"]);
  });

  it("keep a message off a turn whose first words streamed before it was typed", () => {
    chat().hydrate(list(100, null));
    streams(101, "theirs", "Answering ");
    chat().addUserTurn(W, "mine", "My Own Question");
    streams(102, "theirs", "the other window.");
    expect(shown()).toEqual(["theirs: -", "mine: My Own Question, Queued"]);
    says(103, "theirs", "Answering the other window.");
    settles(104, "theirs");
    expect(shown()).toEqual(["theirs: -", "mine: My Own Question, Queued"]);
    says(105, "own", "Answering you.");
    settles(106, "own");
    expect(shown()).toEqual(["theirs: -", "own: My Own Question"]);
  });

  it("give two messages to their turns in the order they were sent", () => {
    chat().hydrate(list(100, "A"));
    chat().addUserTurn(W, "one", "One");
    chat().addUserTurn(W, "two", "Two");
    settles(101, "A");
    says(102, "B", "First.");
    settles(103, "B");
    says(104, "C", "Second.");
    expect(shown()).toEqual(["A: -", "B: One", "C: Two"]);
  });

  it("do not give a refused message to any turn", () => {
    chat().hydrate(list(100, null));
    chat().addUserTurn(W, "one", "One");
    chat().failUserTurn(W, "one");
    chat().addUserTurn(W, "two", "Two");
    says(101, "A", "Hello.");
    expect(shown()).toEqual(["A: Two"]);
  });

  it("say what runs and what waits, and since when", () => {
    chat().hydrate(list(100, null));
    chat().addUserTurn(W, "one", "One");
    vi.setSystemTime(NOW + 1000);
    chat().addUserTurn(W, "two", "Two");
    expect(heard()).toMatchObject({ running: null, waiting: ["one", "two"] });
    expect(heard()?.at.get("one")).toBe(NOW);
    streams(101, "A", "Hello");
    expect(heard()).toMatchObject({ running: "A", waiting: ["two"] });
    // The time of the event that began it.
    expect(heard()?.at.get("A")).toBe(NOW + 101);
    // A message that waits when the session ends is in no queue any more.
    chat().endSession(W, 102);
    expect(heard()).toMatchObject({ running: null, waiting: [] });
    chat().removeSession(W);
    expect(heard()).toBeUndefined();
  });

  const receipt = (seq: number, turnId: string, error = "No Live Session For This Worker: gone") =>
    hear(seq, "agent_turn_settled", turnId, { status: "error", durationMs: 0, error });
  const [cut, gone] = ["Process Exited Without A Receipt", "worker_killed"];
  const kill = (seq: number): void => {
    log.push({ seq, ts: NOW + seq, type: gone, payload: { workerId: W } });
    chat().removeSession(W, seq);
  };
  /** One message that runs, and two that wait behind it. */
  const queue = (): void => {
    chat().hydrate(list(100, null));
    for (const text of ["One", "Two", "Three"]) chat().addUserTurn(W, text.toLowerCase(), text);
    says(101, "A", "At It.");
  };

  it.each([
    ["before", [102, 103, 104, 105]],
    ["after", [103, 104, 105, 102]],
  ] as const)(
    "keep the text of what never ran when its worker is killed, with receipts that came %s it",
    (_, [ended, second, third, killed]) => {
      queue();
      const all = [
        [ended, () => receipt(ended, "A", cut)],
        [second, () => receipt(second, "B")],
        [third, () => receipt(third, "C")],
        [killed, () => kill(killed)],
      ] as const;
      for (const [, happens] of all.toSorted(([a], [b]) => a - b)) happens();
      log.sort((a, b) => a.seq - b.seq);
      expect(shown()).toEqual(["A: One", "B: Two", "C: Three"]);
      expect(heard()).toMatchObject({ running: null, waiting: [] });
    },
  );

  it("say what waited when the worker was killed, and that nothing waits any more", () => {
    queue();
    kill(102);
    expect(shown()).toEqual(["A: One"]);
    expect(heard()).toMatchObject({ running: null, waiting: [], left: ["two", "three"] });
    // Its chat is gone, so only the log hears of the receipts.
    receipt(103, "B");
    expect(shown()).toEqual(["A: One", "B: Two"]);
    receipt(104, "C");
    expect(shown()).toEqual(["A: One", "B: Two", "C: Three"]);
  });

  it("give a message that waited when the session exited to the receipt that comes for it", () => {
    queue();
    settles(102, "A");
    chat().endSession(W, 103);
    expect(shown()).toEqual(["A: One"]);
    expect(heard()?.left).toEqual(["two", "three"]);
    receipt(104, "B");
    expect(shown()).toEqual(["A: One", "B: Two"]);
    expect(heard()?.left).toEqual(["three"]);
  });

  it("do not give a message that waited to a turn that ran", () => {
    queue();
    chat().endSession(W, 102);
    settles(103, "B");
    expect(shown()).toEqual(["A: One", "B: -"]);
  });

  it("do not begin a turn later than was known before", () => {
    says(101, "A", "At It.");
    expect(heard()?.at.get("A")).toBe(NOW);
    chat().hydrate(list(100, "A"));
    expect(heard()?.at.get("A")).toBe(NOW - 9000);
  });

  it("do not begin a turn later because a list names a later start", () => {
    says(101, "A", "At It.");
    vi.setSystemTime(NOW + 60_000);
    chat().hydrate({
      ...list(110, "A"),
      sessions: [{ ...listed, turn: { turnId: "A", startedAtMs: NOW + 5000, cancelling: false } }],
    });
    expect(heard()?.at.get("A")).toBe(NOW);
  });

  describe("of a worker that a newer list leaves out", () => {
    const without = (asOfSeq: number): AgentSessionList => ({
      ...list(asOfSeq, null),
      sessions: [],
    });

    it("say that nothing runs or waits there, and what was not sent", () => {
      queue();
      expect(heard()?.waiting).toEqual(["two", "three"]);
      // The daemon died with its queue, and came back.
      chat().hydrate(without(110));
      expect(heard()).toMatchObject({ running: null, waiting: [], left: ["two", "three"] });
      expect(shown()).toEqual(["A: One"]);
      // What was in the queue is not given to a turn of the session that comes next.
      chat().setSession(W, listed, 120);
      says(121, "B", "Hello Again.");
      expect(shown()).toEqual(["A: One", "B: -"]);
    });

    it("do not know of a message that no turn ran ahead of whether it was taken", () => {
      queue();
      settles(102, "A");
      chat().hydrate(without(110));
      expect(heard()).toMatchObject({ running: null, waiting: [], left: ["two", "three"] });
      expect(shown()).toEqual(["A: One", "two: Two, Unknown", "three: Three, Unknown"]);
      // The receipt that comes for one says more.
      receipt(111, "B");
      expect(shown()).toEqual(["A: One", "B: Two", "three: Three, Unknown"]);
    });

    it("wait on while no list was read, and when something newer than it was heard", () => {
      chat().setSession(W, listed, 100);
      chat().addUserTurn(W, "one", "One");
      expect(heard()?.waiting).toEqual(["one"]);
      chat().hydrate(list(110, null));
      says(120, "A", "At It.");
      chat().addUserTurn(W, "two", "Two");
      // Its head is behind what was heard.
      chat().hydrate(without(115));
      expect(heard()).toMatchObject({ running: "A", waiting: ["two"] });
    });

    it("go on when the session is newer than the list, or is on the next one", () => {
      queue();
      // Read before the last thing that was heard here.
      chat().hydrate(without(100));
      expect(heard()?.waiting).toEqual(["two", "three"]);
      chat().setSession(W, listed, 200);
      chat().addUserTurn(W, "new", "New");
      chat().hydrate(without(150));
      expect(heard()?.waiting).toContain("new");
      chat().hydrate(list(210, null));
      expect(heard()?.waiting).toContain("new");
    });
  });

  it("give a message that nobody acknowledged to its receipt, also when the session went first", () => {
    queue();
    settles(102, "A");
    chat().endSession(W, 103);
    receipt(
      104,
      "B",
      "Turn Rejected: AI Error: codex did not acknowledge turn/start within 30s; the session was shut down",
    );
    expect(shown()).toEqual(["A: One", "B: Two"]);
    expect(heard()?.left).toEqual(["three"]);
  });

  it("take the beginning of a turn from the server's list", () => {
    chat().hydrate(list(100, "A"));
    expect(heard()?.at.get("A")).toBe(NOW - 9000);
  });

  it("stay the same object while the text of a known turn streams", () => {
    streams(101, "A", "Hello");
    const before = useHeardTurns.getState().threads;
    streams(102, "A", " again");
    expect(useHeardTurns.getState().threads).toBe(before);
  });
});
