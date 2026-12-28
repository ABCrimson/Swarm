import { describe, expect, it, vi } from "vitest";
import type { DomainEvent } from "#lib/event-bus";
import {
  answerFor,
  askedOf,
  asksAhead,
  type CallState,
  callStates,
  heardCalls,
  type JudgedCall,
  type QuestionState,
  recordedCalls,
  recordedStates,
} from "#lib/recorder/evidence";
import { foldLog, LogFold, type PermissionRequest } from "#lib/recorder/recording";
import {
  type AgentTranscriptEvent,
  type AgentTranscriptItem,
  useAgentSessionStore,
} from "#store/agent-sessions";
import {
  DENIED_EDIT,
  DENIED_PATH,
  DENIED_WRITE,
  MOVED_AWAY,
  SHELL_LOST,
} from "#test/claude-refusals";
import { DECLINED, PATCH, retryOf } from "#test/codex-retry";

/** Claude Code's words for a call that it rejected, whether that waited or, in an older one, ran. */
const REJECTED =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file).";
const INVALID =
  "<tool_use_error>InputValidationError: Bash failed due to the following issue:\nAn unexpected parameter `note` was provided</tool_use_error>";
const NO_TOOL = "<tool_use_error>Error: No such tool available: Bsh</tool_use_error>";
const LEFT_OUT =
  "[Tool call skipped: The run reached its limit before this call ran. Nothing was changed.]";
const STOPPED = `${REJECTED}\n\nCorrection to the text above: this call was stopped while running.`;
const MONITOR =
  "A safety monitor blocked this turn, so this tool call was cancelled. If it had already started, some of its effects may have happened.";
const GIVEN_UP =
  "[Tool call not completed: your task was stopped. The call may have run in part or in full. Run it again only if a later message tells you to continue.]";
const INTERRUPTED =
  "[Tool call interrupted: the session ended before this call's result was recorded, so its outcome is unknown. Check whether it took effect before relying on it or running it again.]";

/** A call by its tool, how its question stands, and the words of a failure that came back. */
function call(name: string, asked: QuestionState | null = null, back?: string): JudgedCall {
  const end = back === undefined ? null : 2;
  const failed = back !== undefined;
  return {
    call: { id: name, seq: 1, at: 1, end, endSeq: end, name, input: {}, failed },
    result: () => back,
    asked,
  };
}
const claude = (...calls: readonly JudgedCall[]) => callStates(calls, "claude_code");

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
    // Asked about again, it had begun, whatever was answered then.
    ["had begun, and was denied when it was asked about again", "Bash", "begun", "Denied", "ran"],
    ["had begun by its questions, and says that it never did", "Bash", "begun", LEFT_OUT, "notRun"],
    ["was stopped while it ran", "Bash", null, STOPPED, "stopped"],
    ["was denied and has the words of one that ran", "Bash", "denied", STOPPED, "stopped"],
    // The provider's words leave open whether it had begun.
    ["was cancelled by a safety monitor", "Bash", null, MONITOR, "requested"],
    ["was cancelled by a safety monitor once allowed", "Bash", "allowed", MONITOR, "requested"],
    ["was cancelled by a safety monitor once denied", "Bash", "denied", MONITOR, "notRun"],
    ["was given up with its task", "Bash", null, GIVEN_UP, "requested"],
    ["was lost with its session", "Bash", null, INTERRUPTED, "requested"],
  ])("one that %s", (_, name, asked, back, state) => {
    expect(claude(call(name, asked, back))).toEqual([state]);
  });

  it.each([
    ["Read", DENIED_PATH],
    ["Edit", DENIED_EDIT],
    ["Write", DENIED_WRITE],
    ["Bash", MOVED_AWAY],
    ["Bash", SHELL_LOST],
    [
      "Bash",
      "This call was not run. Claude Code tried a cd to move the shell back to the directory where it was approved. It ended with this: No such file or directory",
    ],
    [
      "Bash",
      "This tool call was refused and did not run: the permission answer for it could not be matched to this call. Do not run it again unless the user asks you to.",
    ],
  ])(
    "one of %s never ran that Claude Code refused by itself, asked about or not: %s",
    (name, back) => {
      for (const asked of [null, "allowed", "untold", "denied"] as const) {
        expect(claude(call(name, asked, back))).toEqual(["notRun"]);
      }
      // A command that failed may print the same words, and it ran.
      expect(claude(call("Bash", null, `Exit code 1\n${back}`))).toEqual(["ran"]);
      expect(claude(call("Bash", null, `The log says: ${back}`))).toEqual(["ran"]);
      // So may one that did not fail.
      const read = call("Read", null, back);
      expect(claude({ ...read, call: { ...read.call, failed: false } })).toEqual(["ran"]);
      // A server writes its own results: it was reached.
      expect(claude(call("mcp__x__do", null, back))).toEqual(["ran"]);
      expect(claude(call("mcp__x__do", "begun", back))).toEqual(["ran"]);
    },
  );

  it.each([
    `${DENIED_PATH}\nMore`,
    MOVED_AWAY.replace("so the call was not run", "and the call was run"),
    "This call was not run. The tests were skipped.",
  ])("one ran whose words only begin like such a refusal: %s", (back) => {
    expect(claude(call("WebFetch", null, back))).toEqual(["ran"]);
  });

  // What a tool found or printed can hold the words with which Claude Code tells of a stop.
  it.each([
    "Exit code 1\nworker-3 stopped while running migration 12",
    "<tool_use_error>String to replace not found in file.\nString: so its outcome is unknown</tool_use_error>",
    "Exit code 1\nThe call may have run in part or in full",
    "Exit code 1\nIf it had already started, some of its effects may have happened.",
    `Exit code 1\n${STOPPED}`,
    `Exit code 1\n${MONITOR}`,
    `Exit code 1\n${GIVEN_UP}`,
    `Exit code 1\n${INTERRUPTED}`,
  ])("one ran and failed that only quotes such words: %s", (back) => {
    expect(claude(call("Bash", null, back))).toEqual(["ran"]);
  });

  it("one that was cut off by an error or an image may have begun", () => {
    for (const what of ["The turn ended on an error", "An image in this turn could not be sent"]) {
      const back = `${what}, so this tool call was cancelled. If it had already started, some of its effects may have happened.`;
      expect(claude(call("Bash", null, back))).toEqual(["requested"]);
    }
  });

  // Codex gives its answer to one of two calls with one id to the other one, and says so.
  it("one of Codex's that came back as declined did not run, whatever was answered", () => {
    const declined = (asked: QuestionState | null) =>
      callStates(
        [{ ...call("fileChange", asked, ""), result: () => ({ status: "declined" }) }],
        "codex",
      );
    for (const asked of [null, "allowed", "begun", "denied", "untold"] as const) {
      expect(declined(asked)).toEqual(["notRun"]);
    }
    expect(declined("maybeAsked")).toEqual(["notRun"]);
    // It says the same of one that failed in its sandbox and was not tried again.
    expect(declined("retried")).toEqual(["ran"]);
    expect(declined("maybeRetried")).toEqual(["requested"]);
  });

  it("one that did not fail ran, also where what came back speaks of a stop", () => {
    const { result, call: known } = call("Bash", null, "The worker was stopped while running.");
    const fine = { result, asked: null, call: { ...known, failed: false } };
    expect(claude(fine)).toEqual(["ran"]);
  });
});

describe("what became of a call that has no result", () => {
  const states = (provider: string | null, ...names: readonly (string | JudgedCall)[]) =>
    callStates(
      names.map((one) => (typeof one === "string" ? call(one) : one)),
      provider,
    );

  it("is told of those after an event alone, by all that came before it", () => {
    const at = (seq: number, one: JudgedCall): JudgedCall => ({
      ...one,
      call: { ...one.call, seq },
    });
    const unread = vi.fn(() => "Exit code 1");
    const calls = [
      at(1, { ...call("Bash", null, ""), result: unread }),
      at(2, call("Bash")),
      at(3, call("Bash")),
      at(4, call("Bash", null, "Exit code 1")),
    ];
    const all = callStates(calls, "claude_code");
    expect(all).toEqual(["ran", "began", "requested", "ran"]);
    unread.mockClear();
    expect(callStates(calls, "claude_code", false, 2)).toEqual(all.slice(2));
    expect(unread).not.toHaveBeenCalled();
  });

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

  it("began if it was asked about again, however that question ended", () => {
    expect(states("claude_code", "Bash", call("Bash", "begun"))).toEqual(["began", "began"]);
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

describe("what the log says of the calls of a turn", () => {
  const row = (seq: number, type: string, payload: object): DomainEvent => ({
    seq,
    ts: seq * 1000,
    type,
    payload: { workerId: "w", turnId: "t", ...payload },
  });
  const LS = { name: "Bash", input: { command: "ls" } };
  const states = (events: readonly DomainEvent[], earlier = false) => {
    const fold = new LogFold();
    fold.append(events);
    const recording = fold.snapshot(10_000, { earlier });
    const turn = recording.turns.get("t");
    if (turn === undefined) throw new Error("No turn");
    return recordedStates(recording, turn);
  };

  it("claims no beginning of a call where a part of the turn is not loaded", () => {
    const calls = [row(5, "agent_tool_call", { toolUseId: "a", ...LS })];
    expect(states(calls, true)).toEqual(["requested"]);
    expect(states([row(4, "agent_turn_dispatched", {}), ...calls])).toEqual(["began"]);
  });

  it("ties a question to the call that had no result yet, and takes no beginning back", () => {
    const asks = (seq: number, requestId: string, more: object = {}) =>
      row(seq, "agent_permission_request", { requestId, tool: "Bash", input: LS.input, ...more });
    const ends = (seq: number, requestId: string, decision: string) =>
      row(seq, "agent_permission_resolved", { requestId, by: "user", decision });
    const back = (seq: number, toolUseId: string) =>
      row(seq, "agent_tool_result", { toolUseId, isError: true, content: "Boom" });
    const first = [
      row(1, "agent_turn_dispatched", {}),
      row(2, "agent_tool_call", { toolUseId: "a", ...LS }),
    ];
    expect(
      states([
        ...first,
        back(3, "a"),
        row(4, "agent_tool_call", { toolUseId: "b", ...LS }),
        asks(5, "q"),
        ends(6, "q", "deny"),
      ]),
    ).toEqual(["ran", "notRun"]);
    const again = [
      ...first,
      asks(3, "q", { toolUseId: "a" }),
      ends(4, "q", "allow"),
      asks(5, "r", { toolUseId: "a" }),
    ];
    expect(states(again)).toEqual(["held"]);
    expect(states([...again, ends(6, "r", "deny")])).toEqual(["began"]);
    expect(states([...again, ends(6, "r", "deny"), back(7, "a")])).toEqual(["ran"]);
  });

  it("ties a question or a refusal under an id that came back to the call that is listed after it", () => {
    const RM = { name: "Bash", input: { command: "rm -rf old" } };
    const before = [
      row(1, "agent_turn_dispatched", {}),
      row(2, "agent_tool_call", { toolUseId: "x", name: "Bash", input: { command: "make" } }),
      row(3, "agent_tool_result", { toolUseId: "x", isError: false, content: "ok" }),
    ];
    const about = { requestId: "q", toolUseId: "x", tool: "Bash", input: RM.input };
    const listed = row(5, "agent_tool_call", { toolUseId: "x", ...RM });
    const denied = row(6, "agent_permission_resolved", {
      requestId: "q",
      by: "user",
      decision: "deny",
    });
    const rows = [...before, row(4, "agent_permission_request", about), listed];
    expect(states(rows)).toEqual(["ran", "held"]);
    expect(states([...rows, denied])).toEqual(["ran", "notRun"]);
    const refused = { ...about, requestId: "x", suggestedDecision: "deny" };
    const reported = [...before, row(4, "agent_permission_request", refused), listed];
    expect(states(reported)).toEqual(["ran", "notRun"]);
    // The question names a call that came back, and no later one is here.
    expect(states(rows.slice(0, 4))).toEqual(["ran"]);
  });

  it("does not tie a second question of Codex's to the call that the first one was alone with", () => {
    const files = (path: string) => ({ changes: [{ path, kind: { type: "add" }, diff: "x" }] });
    const patch = (seq: number, path: string) =>
      row(seq, "agent_tool_call", { toolUseId: "x", name: "fileChange", input: files(path) });
    const asks = (seq: number, requestId: string, reason: string | null = null) =>
      row(seq, "agent_permission_request", {
        requestId,
        tool: "fileChange",
        input: { itemId: "x", reason },
      });
    const ends = (seq: number, requestId: string, decision: string) =>
      row(seq, "agent_permission_resolved", { requestId, by: "user", decision });
    const rows = [patch(1, "/a"), asks(2, "q"), ends(3, "q", "allow"), patch(4, "/b")];
    const said = (...more: readonly DomainEvent[]) => {
      const fold = new LogFold();
      fold.append([row(0, "agent_turn_dispatched", {}), ...rows, ...more]);
      return [...fold.snapshot(10_000).requests.values()].map(({ callSeq }) => callSeq);
    };
    expect(said(asks(5, "r"))).toEqual([1, 4]);
    // A patch that failed in its sandbox is asked about again, with the reason.
    expect(said(asks(5, "r", "Retry Without Sandbox?"))).toEqual([1, 1]);
    // But not one that was denied, which never began.
    rows[2] = ends(3, "q", "deny");
    expect(said(asks(5, "r", "Retry Without Sandbox?"))).toEqual([1, 4]);
  });
});

describe("what the log and a chat say of a question to try outside the sandbox", () => {
  type Row = readonly [type: string, payload: object];
  const PATCHES = "fileChange";
  const COMMAND = "commandExecution";
  const LS = { command: "ls" };
  const other = { changes: [{ path: "/w/b.txt", kind: { type: "add" }, diff: "B" }] };
  const { changes: _, ...bare } = retryOf("s", "t");
  const calls = (name: string, input: object): Row => ["agent_tool_call", { name, input }];
  const asks = (tool: string, input: object, requestId = "0"): Row => [
    "agent_permission_request",
    { requestId, tool, input: { itemId: "call_0", ...input } },
  ];
  const ends = (by: string, decision?: string, requestId = "0"): Row => [
    "agent_permission_resolved",
    { requestId, by, ...(decision && { decision }) },
  ];
  const back = (content: object, isError = true): Row => [
    "agent_tool_result",
    { isError, content },
  ];
  const declined = (what: object) => back({ ...DECLINED, ...what });
  const retry = (command = "ls") => ({ command, approvalId: "sandbox-retry:7eada3ee" });

  /** The states of the calls of `rows`, which the log and a chat that heard them all must agree on. */
  const states = (...rows: readonly Row[]): CallState[] => {
    const events = [["agent_turn_dispatched", {}] as const, ...rows].map(
      ([type, payload], index): DomainEvent => ({
        seq: index + 1,
        ts: index,
        type,
        payload: { workerId: "w", turnId: "t", toolUseId: "call_0", ...payload },
      }),
    );
    const recording = foldLog(events);
    const turn = recording.turns.get("t");
    if (turn === undefined) throw new Error("No turn");
    useAgentSessionStore.setState(useAgentSessionStore.getInitialState(), true);
    const chat = useAgentSessionStore.getState();
    for (const event of events) chat.applyEvent(event as unknown as AgentTranscriptEvent);
    const items = useAgentSessionStore.getState().transcripts.get("w")?.items ?? [];
    const said = callStates(heardCalls(items, null).get("t") ?? [], "codex");
    expect(said).toEqual(recordedStates(recording, turn));
    return said;
  };

  it("is one about something that had begun, whatever was answered", () => {
    const patch = [calls(PATCHES, PATCH), asks(PATCHES, retryOf("s", "t"))];
    const command = [calls(COMMAND, LS), asks(COMMAND, retry())];
    for (const asked of [patch, command]) {
      expect(states(...asked)).toEqual(["held"]);
      for (const end of [
        ends("user", "deny"),
        ends("user", "allow"),
        ends("timeout"),
        ends("provider"),
        ends("turn_cancelled"),
        ends("session_closed"),
      ]) {
        expect(states(...asked, end)).toEqual(["began"]);
        expect(states(...asked, end, back({ status: "failed", exitCode: null }))).toEqual(["ran"]);
      }
    }
    // Codex says `declined` of a patch that was not tried again, and `failed` of a command: of that, `declined` is
    // the result of another call with its id.
    for (const [asked, state] of [
      [patch, "ran"],
      [command, "requested"],
    ] as const) {
      expect(states(...asked, ends("user", "deny"), back({ status: "declined" }))).toEqual([state]);
      // Its result is here before the end of its question, or that end was never recorded.
      expect(states(...asked, back({ status: "declined" }))).toEqual([state]);
    }
  });

  it("is of a patch, and not of a command with its id that never began", () => {
    const denied = [asks(COMMAND, LS), ends("user", "deny")];
    const both = [calls(PATCHES, PATCH), calls(COMMAND, LS), ...denied];
    const never = back({ ...LS, status: "declined", exitCode: null });
    for (const input of [retryOf("s", "t"), bare]) {
      const asked = [...both, asks(PATCHES, input, "1")];
      expect(states(...asked)).toEqual(["held", "notRun"]);
      const stopped = [...asked, ends("turn_cancelled", undefined, "1")];
      expect(states(...stopped)).toEqual(["began", "notRun"]);
      expect(states(...stopped, never, declined(PATCH))).toEqual(["ran", "notRun"]);
    }
    // Nor the other way round.
    const command = [calls(COMMAND, LS), calls(PATCHES, PATCH), asks(COMMAND, { reason: "Why" })];
    expect(states(...command, ends("user", "deny"))).toEqual(["notRun", "began"]);
  });

  it("is none about a part of a command, nor the first one about a patch", () => {
    const part = asks(COMMAND, { ...LS, approvalId: "7eada3ee" });
    const denied = [ends("user", "deny"), back({ status: "declined" })];
    expect(states(calls(COMMAND, LS), part, ...denied)).toEqual(["notRun"]);
    const first = asks(PATCHES, { ...retryOf("s", "t"), reason: null });
    expect(states(calls(PATCHES, PATCH), first, ...denied)).toEqual(["notRun"]);
    expect(states(calls(PATCHES, PATCH), first, ends("user", "deny"))).toEqual(["notRun"]);
  });

  it("does not say of which of two patches that differ it is", () => {
    const both = [calls(PATCHES, PATCH), calls(PATCHES, other)];
    const why = ends("provider");
    const said = [...both, asks(PATCHES, bare), why];
    expect(states(...said)).toEqual(["began", "began"]);
    // One of them may come back as declined that never began.
    expect(states(...said, declined(PATCH))).toEqual(["requested", "began"]);
    const applied = back({ ...DECLINED, ...other, status: "completed" }, false);
    expect(states(...said, declined(PATCH), applied)).toEqual(["requested", "ran"]);
    const plain = [asks(PATCHES, { ...bare, reason: null }, "1"), ends("provider", undefined, "1")];
    expect(states(...said, ...plain, declined(PATCH), declined(other))).toEqual([
      "requested",
      "requested",
    ]);
    // One that is over is not meant, also where the one that is has no row, and neither is one that began later.
    const gone = [calls(PATCHES, other), declined(other), asks(PATCHES, bare)];
    expect(states(...gone, ends("user", "deny"))).toEqual(["notRun"]);
    const over = [calls(PATCHES, other), declined(other), calls(PATCHES, PATCH)];
    expect(states(...over, asks(PATCHES, bare), why, declined(PATCH))).toEqual(["notRun", "ran"]);
    const later = [calls(PATCHES, PATCH), asks(PATCHES, bare), why, ...both.slice(1)];
    expect(states(...later, declined(PATCH), declined(other))).toEqual(["ran", "notRun"]);
  });

  it("is not about a patch that was denied before, which never began", () => {
    const first = [calls(PATCHES, PATCH), asks(PATCHES, { ...retryOf("s", "t"), reason: null })];
    const denied = [...first, ends("user", "deny"), calls(PATCHES, other)];
    const bySwarm: Row = [
      "agent_permission_resolved",
      { requestId: "1", by: "provider", note: "One Id" },
    ];
    for (const [reason, state, came] of [
      [null, "requested", "notRun"],
      ["Retry?", "began", "requested"],
    ] as const) {
      const asked = [...denied, asks(PATCHES, { ...bare, reason }, "1")];
      expect(states(...asked)).toEqual(["notRun", "held"]);
      expect(states(...asked, bySwarm)).toEqual(["notRun", state]);
      expect(states(...asked, bySwarm, declined(other))).toEqual(["notRun", came]);
    }
  });

  it("is of one of two that make the same patch, which nobody can tell apart", () => {
    const both = [calls(PATCHES, PATCH), calls(PATCHES, PATCH)];
    const asked = asks(PATCHES, retryOf("s", "t"));
    const applied = back({ ...DECLINED, status: "completed" }, false);
    const denied = ends("user", "deny");
    // The result that comes back as declined is given to the one that the question is tied to.
    expect(states(...both, asked, denied, declined(PATCH), applied)).toEqual(["ran", "ran"]);
    const again = [asks(PATCHES, retryOf("s", "t"), "1"), ends("provider", undefined, "1")];
    expect(
      states(...both, asked, ends("provider"), ...again, declined(PATCH), declined(PATCH)),
    ).toEqual(["requested", "ran"]);
  });
});

describe("what the log and a chat say where one id names several calls", () => {
  type Row = readonly [type: string, payload: object];
  const A = { changes: [{ path: "/w/a.txt", kind: { type: "add" }, diff: "A" }] };
  const B = { changes: [{ path: "/w/b.txt", kind: { type: "add" }, diff: "B" }] };
  const LS = { command: "ls" };
  const toolOf = (what: object) => ("command" in what ? "commandExecution" : "fileChange");
  const calls = (input: object): Row => ["agent_tool_call", { name: toolOf(input), input }];
  const asks = (requestId: string, tool: string, input: object = {}): Row => [
    "agent_permission_request",
    { requestId, tool, input: { itemId: "c", reason: null, ...input } },
  ];
  const ends = (requestId: string, by: string, more: object = {}): Row => [
    "agent_permission_resolved",
    { requestId, by, ...more },
  ];
  const [deny, allow] = (["deny", "allow"] as const).map(
    (decision) => (requestId: string) => ends(requestId, "user", { decision }),
  ) as [(id: string) => Row, (id: string) => Row];
  const refused = (requestId: string) => ends(requestId, "provider", { note: "One Id" });
  const back = (what: object, status: string): Row => [
    "agent_tool_result",
    { isError: status !== "completed", content: { ...what, status } },
  ];
  const states = (...rows: readonly Row[]): CallState[] => {
    const events = [["agent_turn_dispatched", {}] as const, ...rows].map(
      ([type, payload], index): DomainEvent => ({
        seq: index + 1,
        ts: index,
        type,
        payload: { workerId: "w", turnId: "t", toolUseId: "c", ...payload },
      }),
    );
    const recording = foldLog(events);
    const turn = recording.turns.get("t");
    if (turn === undefined) throw new Error("No turn");
    useAgentSessionStore.setState(useAgentSessionStore.getInitialState(), true);
    const chat = useAgentSessionStore.getState();
    for (const event of events) chat.applyEvent(event as unknown as AgentTranscriptEvent);
    const items = useAgentSessionStore.getState().transcripts.get("w")?.items ?? [];
    const said = callStates(heardCalls(items, null).get("t") ?? [], "codex");
    expect(said).toEqual(recordedStates(recording, turn));
    return said;
  };

  // The real Codex (0.181.0-alpha.18 on Linux, 2026-12-26) asked about the first, which Swarm declined, while the
  // second wrote its files unasked. Then the turn was stopped.
  it("does not say that a patch never ran because another one was asked about", () => {
    const asked = [calls(A), calls(B), asks("0", "fileChange")];
    expect(states(...asked)).toEqual(["began", "held"]);
    for (const end of [
      refused("0"),
      deny("0"),
      allow("0"),
      ends("0", "timeout"),
      ends("0", "turn_cancelled"),
      ends("0", "provider"),
    ]) {
      expect(states(...asked, end)).toEqual(["requested", "requested"]);
      expect(states(...asked, end, back(A, "declined"))).toEqual(["notRun", "requested"]);
      expect(
        states(...asked, end, back(B, "completed"), back(A, "declined")),
        "what came back decides",
      ).toEqual(["notRun", "ran"]);
      expect(states(...asked, end, back(B, "failed"))).toEqual(["requested", "ran"]);
    }
    const elsewhere: Row = ["agent_tool_call", { name: "fileChange", input: B, toolUseId: "d" }];
    const alone = [calls(A), elsewhere, asks("0", "fileChange"), refused("0")];
    expect(states(...alone)).toEqual(["notRun", "began"]);
  });

  it("lets a question that holds its patch say nothing of another call that makes the same", () => {
    const asked = [calls(A), calls(A), asks("0", "fileChange", A)];
    expect(states(...asked)).toEqual(["began", "held"]);
    expect(states(...asked, deny("0"))).toEqual(["began", "notRun"]);
  });

  it("knows a patch by its own question, whatever one said before that may have been about it", () => {
    const [first, second] = ["0", "1"].map((id) => asks(id, "fileChange")) as [Row, Row];
    const either = [calls(A), calls(B), first, refused("0")];
    const alone = [...either, back(A, "declined"), asks("1", "fileChange", B)];
    expect(states(...alone, deny("1"))).toEqual(["notRun", "notRun"]);
    expect(states(...alone, allow("1"))).toEqual(["notRun", "began"]);
    // One of them asks again to run outside the sandbox.
    const again = [asks("1", "fileChange", { reason: "Retry?" }), refused("1")];
    expect(states(...either, ...again)).toEqual(["began", "began"]);
    expect(states(...either, second, refused("1"))).toEqual(["requested", "requested"]);
  });

  it("knows that two patches that do the same both failed in the sandbox", () => {
    const retry = (id: string) => asks(id, "fileChange", { ...A, reason: "Retry?" });
    const both = [calls(A), retry("0"), deny("0"), calls(A), retry("1"), deny("1")];
    expect(states(...both)).toEqual(["began", "began"]);
    expect(states(...both, back(A, "declined"), back(A, "declined"))).toEqual(["ran", "ran"]);
  });

  it("counts a patch that was denied among those that a question may be about", () => {
    // Its result was given to the second, which makes the same and is the one that is asked about.
    const denied = [calls(A), asks("0", "fileChange", A), deny("0"), calls(A), calls(B)];
    const asked = [...denied, back(A, "declined"), asks("1", "fileChange"), refused("1")];
    expect(states(...asked)).toEqual(["notRun", "requested", "requested"]);
  });

  // The real Codex (0.181.0-alpha.18 on Windows, 2026-12-27) ran the first unasked and asked twice about the other,
  // of which it had listed one call by then. Swarm declined both questions.
  it("does not say that a command never ran because another one was asked about twice", () => {
    const ask = (id: string) => asks(id, "commandExecution", LS);
    const both = [calls({ command: "sleep 9" }), calls(LS), ask("0"), refused("0"), ask("1")];
    expect(states(...both)).toEqual(["began", "held"]);
    const over = [...both, refused("1")];
    expect(states(...over)[0]).toBe("began");
    const declined = [back(LS, "declined"), calls(LS), back(LS, "declined")];
    expect(states(...over, ...declined)).toEqual(["began", "notRun", "notRun"]);
    const ran = back({ command: "sleep 9" }, "completed");
    expect(states(...over, ...declined, ran)).toEqual(["ran", "notRun", "notRun"]);
  });

  it("does not say that a patch never ran while the one that does the same is asked about again", () => {
    const retry = (id: string) => asks(id, "fileChange", { ...A, reason: "Retry?" });
    const failed = [calls(A), retry("0"), calls(A), deny("0"), back(A, "declined"), retry("1")];
    expect(states(...failed)).toEqual(["held", "requested"]);
  });

  it("does not know which of two that do the same was declined, unless one of them was denied", () => {
    for (const what of [LS, A]) {
      const ask = (id: string) => asks(id, toolOf(what), what);
      const both = [calls(what), ask("0"), deny("0"), calls(what), ask("1")];
      const declined = back(what, "declined");
      // The result that is the first one's is given to the second, which was allowed.
      expect(states(...both, declined)).toEqual(["notRun", "requested"]);
      expect(states(...both, allow("1"), declined)).toEqual(["notRun", "requested"]);
      expect(states(...both, allow("1"), declined, back(what, "completed"))).toEqual([
        "ran",
        "requested",
      ]);
      expect(states(...both, deny("1"), declined, declined)).toEqual(["notRun", "notRun"]);
      const more = "command" in what ? { approvalId: "sandbox-retry:1" } : { reason: "Retry?" };
      const again = [allow("1"), asks("2", toolOf(what), { ...what, ...more }), allow("2")];
      expect(states(...both, ...again, declined, back(what, "completed"))).toEqual([
        "ran",
        "requested",
      ]);
    }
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

  it("ties a question that names no call to one that had no result when it was asked", () => {
    // The first came back before the second was called and asked about.
    const back = { ...row(1, "Boom"), resultSeq: 2 };
    expect(states(back, row(3), { ...ask("q", "deny"), id: "4" })).toEqual(["ran", "notRun"]);
    // A denial comes back as a result, too.
    const denied = { ...row(3, "Denied"), resultSeq: 5 };
    expect(states(back, denied, { ...ask("q", "deny"), id: "4" })).toEqual(["ran", "notRun"]);
  });

  it.each(["deny", "gone", "timeout", "session_closed"])(
    "keeps that a call had begun which was allowed and then asked about again: %s",
    (state) => {
      const about = { toolUseId: "c1" };
      const [first, again] = [ask("q", "allow", about), ask("r", state, about)];
      expect(states(row(1), first, again)).toEqual(["began"]);
      expect(states(row(1, "Denied"), first, again)).toEqual(["ran"]);
      expect(states(row(1), first, again, ask("s", "deny", about))).toEqual(["began"]);
      expect(states(row(1), first, ask("r", "pending", about))).toEqual(["held"]);
      // Withdrawn and asked again, it is not known to have begun.
      expect(states(row(1), ask("q", "gone", about), again)).not.toEqual(["began"]);
    },
  );

  it("knows a call of Codex to have begun once it is asked about twice", () => {
    const codex = { tool: "commandExecution", input: { ...input, itemId: "c1" } };
    const called = { ...row(1), payload: { ...row(1).payload, name: "commandExecution" } };
    const questions = [ask("q", "gone", codex), ask("r", "deny", codex)];
    expect(states(called, ...questions)).toEqual(["began"]);
  });

  describe("where Codex gave one id to several", () => {
    const named = (command: string) => ({
      tool: "commandExecution",
      input: { command, itemId: "c" },
    });
    /** The row of a result whose call is not here. */
    const only = (seq: number, command: string) => ({
      kind: "tool_call",
      id: `${seq}`,
      payload: { turnId: "t", toolUseId: "c", name: "Unknown Tool", input: {} },
      result: { isError: true, content: { command, status: "declined", exitCode: null } },
      resultSeq: seq,
      isResultOnly: true,
    });
    const asked = (seq: number, command: string, state = "deny") => ({
      ...ask(`${seq}`, state, named(command)),
      id: `${seq}`,
    });
    const says = (...items: readonly object[]) =>
      [
        ...(heardCalls(items as unknown as readonly AgentTranscriptItem[], null).get("t") ?? []),
      ].map((call) => call.asked);

    it("ties a question whose call is not here to its own result's row, which came after it", () => {
      expect(says(only(1, "a"), asked(2, "a"))).toEqual([null]);
      expect(says(asked(1, "a"), only(2, "b"), only(3, "a"))).toEqual([null, "denied"]);
      const twice = [asked(1, "a", "allow"), asked(2, "a"), only(3, "a"), only(4, "a")];
      expect(says(...twice)).toEqual(["allowed", "denied"]);
    });

    it("ties no question to a call that began after it", () => {
      const later = { ...row(3), payload: { ...row(3).payload, toolUseId: "c" } };
      expect(says(asked(2, "a"), later)).toEqual([null]);
    });
  });

  it("ties a question under an id that came back to the call that the chat heard after it", () => {
    const x = (seq: number, back: string | null) => ({
      ...row(seq, back),
      payload: { ...row(seq).payload, toolUseId: "x" },
    });
    const over = { ...x(1, "Exit code 1"), resultSeq: 2 };
    const question = { ...ask("q", "deny", { toolUseId: "x" }), id: "3" };
    expect(states(over, question, x(4, null))).toEqual(["ran", "notRun"]);
  });

  it("knows that nobody allowed what Swarm declined by itself", () => {
    const over = { ...ask("q", "gone"), by: "provider", why: "Two Calls Share One Id" };
    expect(states(row(1, "Denied"), over)).toEqual(["notRun"]);
  });

  it("waits for an answer that is on its way as for one that is not", () => {
    expect(states(row(1), ask("q", "answering"))).toEqual(["held"]);
  });

  it("does not know what was answered to a question that the provider ended", () => {
    const over = { ...ask("q", "gone"), by: "provider" };
    expect(states(row(1), over)).toEqual(["requested"]);
    expect(states(row(1, REJECTED), over)).toEqual(["notRun"]);
  });

  it("ties an open question to the one that has no result", () => {
    expect(states(row(1, "Exit code 2"), row(2), ask("q", "pending"))).toEqual(["ran", "held"]);
  });
});

describe("what a chat has heard of a question before the recording has it", () => {
  const RM = { command: "rm -rf old" };
  const log = (...more: readonly (readonly [string, object])[]) => {
    const fold = new LogFold();
    const call = ["agent_tool_call", { toolUseId: "c", name: "Bash", input: RM }] as const;
    fold.append(
      [["agent_turn_dispatched", {}] as const, call, ...more].map(([type, payload], index) => ({
        seq: index + 1,
        ts: index,
        type,
        payload: { workerId: "w", turnId: "t", ...payload },
      })),
    );
    return fold.snapshot(10_000);
  };
  const about = { requestId: "q", toolUseId: "c", tool: "Bash", input: RM };
  const asked = ["agent_permission_request", about] as const;
  const row = (id: string, state: string, more: object = {}, of: object = {}) => ({
    kind: "permission",
    id,
    payload: { workerId: "w", turnId: "t", ...about, ...of },
    state,
    ...more,
  });
  const says = (recording: ReturnType<typeof log>, ...items: readonly object[]) =>
    [
      ...asksAhead(
        recording,
        recording.turns,
        items as unknown as readonly AgentTranscriptItem[],
        null,
        new Map(),
      ),
    ].map(([turn, asks]) => [turn, ...asks]);

  it("is of the call that the recording has", () => {
    expect(says(log(), row("3", "pending"))).toEqual([["t", [2, "open"]]]);
    expect(says(log(), row("3", "deny"))).toEqual([["t", [2, "denied"]]]);
    // Nothing is tied to a call that does not wait, or of a turn that is not here.
    expect(says(log(), row("3", "pending", {}, { toolUseId: "d" }))).toEqual([["t"]]);
    expect(says(log(), row("3", "pending", {}, { turnId: "u" }))).toEqual([]);
  });

  it("is only of what the recording does not say itself", () => {
    expect(says(log(asked), row("3", "deny"))).toEqual([]);
    // One that the server listed before the log had acknowledged it.
    const listed = { seq: null };
    expect(says(log(), row("listed:t:q", "pending", listed))).toEqual([["t", [2, "open"]]]);
    expect(says(log(asked), row("listed:t:q", "deny", listed))).toEqual([]);
  });

  it("is of every patch that it may be about", () => {
    const files = (path: string) => ({ changes: [{ path, kind: { type: "add" }, diff: "x" }] });
    const patch = (path: string) =>
      ["agent_tool_call", { toolUseId: "c", name: "fileChange", input: files(path) }] as const;
    const either = { toolUseId: undefined, tool: "fileChange", input: { itemId: "c" } };
    const over = row("5", "gone", { by: "provider", why: "One Id" }, either);
    const recording = log(patch("/a"), patch("/b"));
    expect(says(recording, over)).toEqual([["t", [3, "maybeAsked"], [4, "maybeAsked"]]]);
    // What the log knows for sure of one of them stands.
    const about = { requestId: "q", tool: "fileChange", input: { itemId: "c", ...files("/a") } };
    for (const [decision, state] of [
      ["allow", "requested"],
      ["deny", "notRun"],
    ] as const) {
      const known = log(
        patch("/a"),
        ["agent_permission_request", { ...about, toolUseId: undefined }],
        ["agent_permission_resolved", { requestId: "q", by: "user", decision }],
        patch("/b"),
      );
      const turn = known.turns.get("t");
      if (turn === undefined) throw new Error("No turn");
      const heard = new Map([3, 6].map((seq) => [seq, "maybeAsked"] as const));
      const calls = recordedCalls(known, turn, new Map(), [], heard);
      expect(callStates(calls, "codex").slice(1)).toEqual([state, "requested"]);
    }
  });

  it("ties one that names no call to the one that waits, though the chat never had them", () => {
    const back = ["agent_tool_result", { toolUseId: "c", isError: true, content: "Boom" }] as const;
    const again = ["agent_tool_call", { toolUseId: "d", name: "Bash", input: RM }] as const;
    const nameless = { toolUseId: undefined };
    expect(says(log(back, again), row("5", "pending", {}, nameless))).toEqual([["t", [4, "open"]]]);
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
    callSeq: null,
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
