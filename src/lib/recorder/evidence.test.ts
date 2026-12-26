import { describe, expect, it } from "vitest";
import {
  answerFor,
  askedOf,
  type CallState,
  callStates,
  heardCalls,
  type KnownCall,
  type QuestionState,
} from "#lib/recorder/evidence";
import type { PermissionRequest } from "#lib/recorder/recording";
import type { AgentTranscriptItem } from "#store/agent-sessions";

/** Claude Code's words for a call that it rejected, whether that waited or, in an older one, ran. */
const REJECTED =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file).";
const INVALID =
  "<tool_use_error>InputValidationError: Bash failed due to the following issue:\nAn unexpected parameter `note` was provided</tool_use_error>";
const NO_TOOL = "<tool_use_error>Error: No such tool available: Bsh</tool_use_error>";
const LEFT_OUT =
  "[Tool call skipped: The run reached its limit before this call ran. Nothing was changed.]";

/** A call by its tool, how its question stands, and the words of a failure that came back. */
function call(name: string, asked: QuestionState | null = null, back?: string): KnownCall {
  const end = back === undefined ? null : 2;
  const failed = back !== undefined;
  return {
    call: { id: name, seq: 1, at: 1, end, endSeq: end, name, input: {}, failed },
    result: () => back,
    asked,
  };
}
const claude = (...calls: readonly KnownCall[]) => callStates(calls, "claude_code");

describe("what became of a call that has a result", () => {
  it.each<[words: string, name: string, asked: QuestionState | null, back: string, CallState]>([
    ["ran, and failed", "Bash", null, "Exit code 1", "ran"],
    ["was denied", "Bash", "denied", "Denied By The User", "notRun"],
    ["was denied, whatever the result says", "Bash", "denied", "Boom", "notRun"],
    ["was rejected and never asked about", "Bash", null, REJECTED, "notRun"],
    // Allowed, and then its turn was stopped: the same words stand there whether it had begun or not.
    ["was allowed and then rejected", "Write", "allowed", REJECTED, "requested"],
    ["was refused for what it was given", "Bash", null, INVALID, "notRun"],
    ["was refused for what it was given once allowed", "Bash", "allowed", INVALID, "notRun"],
    ["names no tool", "Bsh", null, NO_TOOL, "notRun"],
    ["was left out once allowed", "Bash", "allowed", LEFT_OUT, "notRun"],
    // A server writes its own results, so their words prove nothing.
    ["of a server was refused in the server's words", "mcp__x__do", null, REJECTED, "requested"],
    ["of a server has the words of a refused input", "mcp__x__do", null, INVALID, "requested"],
    ["of a server was allowed and then rejected", "mcp__x__do", "allowed", REJECTED, "requested"],
    ["of a server was rejected at its question", "mcp__x__do", "untold", REJECTED, "notRun"],
    ["of a server was denied", "mcp__x__do", "denied", "Denied By The User", "notRun"],
  ])("one that %s", (_, name, asked, back, state) => {
    expect(claude(call(name, asked, back))).toEqual([state]);
  });
});

describe("what became of a call that has no result", () => {
  const states = (provider: string | null, ...names: readonly (string | KnownCall)[]) =>
    callStates(
      names.map((one) => (typeof one === "string" ? call(one) : one)),
      provider,
    );

  it("began only as the first, or among those that only read", () => {
    expect(states("claude_code", "Bash", "Bash")).toEqual(["began", "requested"]);
    expect(states("claude_code", "WebFetch", "WebSearch", "Read", "Glob", "Grep", "Bash")).toEqual([
      ...Array(5).fill("began"),
      "requested",
    ]);
  });

  it("does not begin behind a reading whose question is not known to be answered", () => {
    expect(states("claude_code", call("Read", "untold"), "Read")).toEqual([
      "requested",
      "requested",
    ]);
    expect(states("claude_code", call("Read", "open"), "Read")).toEqual(["held", "requested"]);
    expect(states("claude_code", call("Read", "allowed"), "Read")).toEqual(["began", "began"]);
  });

  it("began if it is Codex's, which reports a call as it starts it", () => {
    expect(states("codex", "commandExecution", "github.create_issue")).toEqual(["began", "began"]);
    // Its own names say so where no start of its session is loaded.
    expect(states(null, "github.create_issue", "commandExecution", "github.create_issue")).toEqual([
      "began",
      "began",
      "requested",
    ]);
  });

  it("is not known to be the first where a part of its turn is not loaded", () => {
    const some = (provider: string, ...names: readonly string[]) =>
      callStates(
        names.map((name) => call(name)),
        provider,
        true,
      );
    expect(some("claude_code", "Bash")).toEqual(["requested"]);
    expect(some("claude_code", "Read", "Read")).toEqual(["requested", "requested"]);
    expect(some("codex", "commandExecution")).toEqual(["began"]);
  });
});

describe("what a chat holds of two calls that are alike", () => {
  const input = { command: "ls" };
  const row = (seq: number, back: string | null = null) => ({
    kind: "tool_call",
    id: `${seq}`,
    payload: { turnId: "t", toolUseId: `c${seq}`, name: "Bash", input },
    result: back === null ? null : { isError: true, content: back },
  });
  const ask = (requestId: string, state: string, more: object = {}) => ({
    kind: "permission",
    id: "9",
    payload: { turnId: "t", requestId, tool: "Bash", input, ...more },
    state,
  });
  const states = (...items: readonly object[]) =>
    claude(
      ...(heardCalls(items as unknown as readonly AgentTranscriptItem[], null).get("t") ?? []),
    );

  it("ties a refusal of the provider to the call that it names", () => {
    const refusal = ask("c2", "report", { suggestedDecision: "deny" });
    expect(states(row(1), row(2, "Not In This Mode"), refusal)).toEqual(["began", "notRun"]);
  });

  it("ties an open question to the one that has no result", () => {
    expect(states(row(1, "Exit code 2"), row(2), ask("q", "pending"))).toEqual(["ran", "held"]);
  });
});

describe("what a question says", () => {
  const request = (more: Partial<PermissionRequest>): PermissionRequest => ({
    seq: 1,
    requestId: "q",
    at: 1,
    worker: "w",
    turn: "t",
    subagent: null,
    call: null,
    tool: "Bash",
    input: {},
    reason: null,
    outcome: "waiting",
    end: null,
    endSeq: null,
    outlived: false,
    expires: null,
    answeredAt: null,
    by: null,
    note: null,
    ...more,
  });

  it("is what this window answered only until the log says what ended it", () => {
    expect(answerFor(request({}), "allow")).toBe("allow");
    const withdrawn = request({ by: "provider", outcome: "abandoned" });
    expect(answerFor(withdrawn, "allow")).toBeNull();
    expect(askedOf(withdrawn, "allow")).toBe("untold");
    expect(askedOf(request({ by: "turn_cancelled", outcome: "abandoned" }), "allow")).toBe(
      "denied",
    );
  });
});
