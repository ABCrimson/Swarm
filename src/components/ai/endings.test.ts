// What the classic chat says of a call that Claude Code refused by itself, from
// the rows that its store makes of the events.

import { beforeEach, expect, it } from "vitest";
import { type AgentTranscriptEvent, useAgentSessionStore } from "#store/agent-sessions";
import { DENIED_PATH, MOVED_AWAY, SHELL_LOST } from "#test/claude-refusals";
import { endingsOf } from "./endings.ts";

const W = "00000000-0000-4000-8000-00000000000a";
const chat = useAgentSessionStore.getState;
let seq = 0;
const hear = (type: string, payload: object): void => {
  const event = { seq: ++seq, type, payload: { workerId: W, turnId: "t", ...payload } };
  chat().applyEvent(event as unknown as AgentTranscriptEvent);
};
const comesBack = (toolUseId: string, name: string, input: object, content: string): void => {
  hear("agent_tool_call", { toolUseId, name, input });
  hear("agent_tool_result", { toolUseId, isError: true, content });
};
const said = (turn: string | null) => {
  const items = chat().transcripts.get(W)?.items ?? [];
  const running = { provider: "claude_code", root: "/w", turn, over: turn === null } as const;
  return [...endingsOf(items, running).calls.values()];
};

beforeEach(() => {
  seq = 0;
  useAgentSessionStore.setState(useAgentSessionStore.getInitialState(), true);
});

it("a call that Claude Code refused by itself was not run", () => {
  const env = { file_path: "/w/.env" };
  comesBack("a", "Read", env, DENIED_PATH);
  comesBack("b", "Write", { ...env, content: "x" }, DENIED_PATH);
  const input = { command: "rm -rf old" };
  hear("agent_tool_call", { toolUseId: "c", name: "Bash", input });
  hear("agent_permission_request", { requestId: "q", toolUseId: "c", tool: "Bash", input });
  hear("agent_permission_resolved", { requestId: "q", by: "user", decision: "allow" });
  hear("agent_tool_result", { toolUseId: "c", isError: true, content: MOVED_AWAY });
  comesBack("d", "Bash", input, SHELL_LOST);
  comesBack("e", "Bash", input, `Exit code 1\n${MOVED_AWAY}`);
  const all = [...Array(4).fill("not_run"), "error"];
  expect(said("t")).toEqual(all);
  // The same when it is over, and when the end of the turn names what a rule denied.
  hear("agent_permission_request", {
    requestId: "a",
    tool: "Read",
    input: env,
    suggestedDecision: "deny",
  });
  expect(said(null)).toEqual(all);
});
