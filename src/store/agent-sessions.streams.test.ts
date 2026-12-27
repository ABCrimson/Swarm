// Streamed words are in no log: where the stream was not heard, some may be missing, and what a
// server that died had sent is in this window alone.

import { beforeEach, describe, expect, it } from "vitest";
import { type AgentTranscriptEvent, useAgentSessionStore } from "#store/agent-sessions";

const W = "11111111-2222-4333-8444-555555555555";
const store = () => useAgentSessionStore.getState();
const streams = () =>
  [...(store().transcripts.get(W)?.streaming.values() ?? [])].map(({ text, breaks = [] }) => [
    text,
    breaks,
  ]);

let seq = 0;
const hear = (type: string, payload: object = {}): void => {
  seq += 1;
  const of = { workerId: W, turnId: "t1", ...payload };
  store().applyEvent({ type, seq, payload: of } as unknown as AgentTranscriptEvent);
};
const wrote = (text: string, blockIndex = 0): void =>
  hear("agent_turn_delta", { blockIndex, kind: "text", text });

beforeEach(() => {
  useAgentSessionStore.setState(useAgentSessionStore.getInitialState(), true);
  seq = 0;
});

describe("words that stream", () => {
  it("are whole where their turn began in sight", () => {
    store().breakStreams();
    hear("agent_turn_dispatched");
    wrote("One. ");
    wrote("Two.");
    expect(streams()).toEqual([["One. Two.", []]]);
  });

  it("may lack their beginning where the window opened in the middle of the turn, until the next block", () => {
    store().breakStreams();
    wrote("Three. ");
    wrote("Four.");
    expect(streams()).toEqual([["Three. Four.", [0]]]);
    hear("agent_block", { blockIndex: 0, kind: "text", content: { text: "All." } });
    wrote("Next.", 1);
    expect(streams()).toEqual([["Next.", []]]);
  });

  it("may lack some where the stream was lost, once and only where more came", () => {
    hear("agent_turn_dispatched");
    wrote("One. ");
    store().breakStreams();
    store().breakStreams();
    expect(streams()).toEqual([["One. ", []]]);
    wrote("Four. ");
    wrote("Five.");
    expect(streams()).toEqual([["One. Four. Five.", [5]]]);
  });

  it("are whole again when the request is made anew", () => {
    store().breakStreams();
    wrote("Three.");
    hear("agent_turn_delta", { blockIndex: 0, kind: "text", text: "", restart: true });
    wrote("One.");
    expect(streams()).toEqual([["One.", []]]);
  });

  it("stay when the server that sent them has died, and its next one knows no such session", () => {
    hear("agent_turn_dispatched");
    wrote("One. ");
    store().breakStreams();
    store().hydrate({
      asOfSeq: 90,
      turns: { limit: 3, running: 0, queued: 0 },
      sessions: [],
    });
    expect(streams()).toEqual([["One. ", []]]);
    expect(store().transcripts.get(W)?.currentTurnId).toBeNull();
  });
});
