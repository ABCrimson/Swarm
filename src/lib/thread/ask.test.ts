import { describe, expect, it, vi } from "vitest";
import type { DomainEvent } from "#lib/event-bus";
import { fields } from "#lib/recorder/payload";
import type { PermissionRequest } from "#lib/recorder/recording";
import {
  askedInShort,
  type Exact,
  type ExactLine,
  exactInRail as exactLinesInRail,
  exactOf as exactLinesOf,
  type Input,
  plain,
  readEvidence,
  recordedEvidence,
  unsaidOf,
} from "#lib/thread/ask";
import { NOW, THREADS, threadEvents, threadRecording } from "#test/threads-fixture";

const recording = threadRecording();
const BACKFILL = 494_568;

function requestAt(seq: number): PermissionRequest {
  const request = recording.requests.get(seq);
  if (request === undefined) throw new Error(`The fixture has no request ${seq}`);
  return request;
}

const { id: worker } = THREADS["search-index"];
const PATCH_SEQ = 600_001;
const TURN = "7128e3e7-3296-79e5-8ad0-9b0b7587d2fa";
const NAMES = { itemId: "call_patch", threadId: "t", turnId: TURN };
const changes = [
  { path: "/w/src/a.ts", kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-a\n+b\n" },
  { path: "/w/old.ts", kind: { type: "delete" }, diff: "" },
];
/** Codex's question about a patch, with `input` beside what names its call. */
const asksToPatch = (input: object, seq = PATCH_SEQ): DomainEvent => ({
  seq,
  ts: NOW,
  type: "agent_permission_request",
  payload: {
    workerId: worker,
    turnId: TURN,
    requestId: "1",
    tool: "fileChange",
    input: { ...NAMES, ...input },
  },
});
const asked = asksToPatch({ grantRoot: "/srv", changes });
/** Another patch, under the id that the question names. */
const call: DomainEvent = {
  seq: 600_000,
  ts: NOW,
  type: "agent_tool_call",
  payload: {
    workerId: worker,
    turnId: TURN,
    toolUseId: "call_patch",
    name: "fileChange",
    input: { changes: [{ path: "/w/else", kind: { type: "add" }, diff: "+no" }] },
  },
};
const PATCH = [
  "Update /w/src/a.ts",
  "@@ -1 +1 @@",
  "-a",
  "+b",
  "Delete /w/old.ts",
  "",
  "grantRoot: /srv",
];

/** The lines as they are copied. What is ours in them is asked for below. */
const flat = <T extends Exact>(
  exact: T,
): Omit<T, "lines" | "folded"> & { lines: string[]; folded: string[][] } => ({
  ...exact,
  lines: exact.lines.map(plain),
  folded: exact.folded.map((lines) => lines.map(plain)),
});
const exactOf = (...of: Parameters<typeof exactLinesOf>) => flat(exactLinesOf(...of));
const exactInRail = (...of: Parameters<typeof exactLinesInRail>) => flat(exactLinesInRail(...of));

/** On a card that says all that one can. */
const onCard = (all: Input, tool: string) =>
  exactOf(all, tool, new Set(["cwd", "description", "reason"]));

/** The log as `events_since` reads it. */
const reader = (events: readonly DomainEvent[]) =>
  vi.fn(async (after: number, limit: number) => ({
    events: events.filter(({ seq }) => seq > after).slice(0, limit),
    through: null,
  }));

describe("exactOf", () => {
  it("is the command as it was sent, one line for each of its own", () => {
    const { what, lines } = onCard(
      recordedEvidence(requestAt(BACKFILL), recording)?.input ?? {},
      "Bash",
    );
    expect(what).toBe("Command");
    expect(lines).toHaveLength(17);
    expect(lines[0]).toBe("set -euo pipefail");
    expect(onCard({ command: "/bin/bash -lc 'pnpm migrate'" }, "Bash").lines).toEqual([
      "/bin/bash -lc 'pnpm migrate'",
    ]);
  });

  it("adds every other field that changes what runs, and none that only names the request", () => {
    const input = {
      command: "curl example.com",
      description: "Fetch",
      itemId: "call_1",
      environmentId: null,
      dangerouslyDisableSandbox: true,
      additionalPermissions: { network: { enabled: true } },
    };
    const { lines } = onCard(input, "commandExecution");
    expect(lines).toEqual([
      "curl example.com",
      "dangerouslyDisableSandbox: true",
      "additionalPermissions: {",
      '  "network": {',
      '    "enabled": true',
      "  }",
      "}",
    ]);
  });

  it("says on one line which question it is", () => {
    const short = (tool: string, input: object) =>
      askedInShort({ ...requestAt(BACKFILL), tool, input });
    expect(short("Bash", { command: "cd /srv\n  rm -rf old" })).toBe("cd /srv rm -rf old");
    expect(short("commandExecution", { command: " " })).toBe("commandExecution");
    expect(short("mcp__harbor__deploy", { command: "ls" })).toBe("mcp__harbor__deploy");
    expect(short("fileChange", { itemId: "call_1" })).toBeNull();
  });

  it("leaves nothing out of a request it does not know", () => {
    expect(onCard({ url: "https://example.com", reason: "Docs" }, "WebFetch")).toEqual({
      what: "Request",
      lines: ["WebFetch", "url: https://example.com", "reason: Docs"],
      folded: [],
    });
    expect(onCard({}, "mcp__harbor__wipe").lines).toEqual(["mcp__harbor__wipe"]);
    // A break in the name would draw the rest of it as a field of its own.
    expect(onCard({}, "a\nurl: https://example.com").lines).toHaveLength(1);
  });

  it("holds what the card does not say", () => {
    const input = { command: "ls", cwd: "/srv", description: "Look", reason: "Why" };
    const rest = ["cwd: /srv", "description: Look", "reason: Why"];
    expect(onCard(input, "commandExecution").lines).toEqual(["ls"]);
    expect(exactOf(input, "commandExecution", new Set()).lines).toEqual(["ls", ...rest]);
    expect(exactOf(input, "commandExecution").lines).toEqual(["ls", ...rest]);
    // Codex writes null for what it leaves out. To another tool null is what it was given.
    const none = { command: "ls", where: null, more: undefined };
    expect(exactOf(none, "commandExecution").lines).toEqual(["ls"]);
    expect(exactOf(none, "Bash").lines).toEqual(["ls", "where: null"]);
    expect(exactOf({ limit: null }, "mcp__db__wipe", new Set()).lines).toEqual([
      "mcp__db__wipe",
      "limit: null",
    ]);
  });

  it("says when Codex asks for something else than to run the command", () => {
    const codex = { command: "y", itemId: "call_1", threadId: "t", reason: "Why" };
    expect(onCard({ ...codex, kind: "command" }, "commandExecution").lines).toEqual(["y"]);
    const typed = onCard({ ...codex, kind: "writeStdin" }, "commandExecution");
    expect(typed.lines).toEqual(["y", "kind: writeStdin"]);
  });

  it("does not take another tool's fields for Codex's names of a request", () => {
    const input = { command: "delete", kind: "Secret", threadId: "7", reason: "x", changes: ["a"] };
    expect(onCard(input, "mcp__vault__run").lines).toEqual([
      "mcp__vault__run",
      "delete",
      "kind: Secret",
      "threadId: 7",
      "reason: x",
      "changes: [",
      '  "a"',
      "]",
    ]);
    // Nor does an `itemId` make it Codex's.
    const deploy = { command: "deploy", itemId: "42", threadId: "production", reason: "x" };
    expect(onCard(deploy, "mcp__harbor__run").lines).toEqual([
      "mcp__harbor__run",
      "deploy",
      "itemId: 42",
      "threadId: production",
      "reason: x",
    ]);
  });

  it("takes a description or a directory for a remark only beside a shell's command", () => {
    const input = { command: "create", description: "Then drop the backups", cwd: "/srv" };
    for (const shell of ["Bash", "PowerShell", "commandExecution"]) {
      expect(onCard(input, shell).lines).toEqual(["create"]);
    }
    expect(onCard(input, "mcp__ops__schedule_task").lines).toEqual([
      "mcp__ops__schedule_task",
      "create",
      "description: Then drop the backups",
      "cwd: /srv",
    ]);
  });

  it("shows a directory or a description that is no text, which the card cannot say", () => {
    expect(onCard({ command: "ls", cwd: ["/srv"], description: 7 }, "Bash").lines).toEqual([
      "ls",
      "cwd: [",
      '  "/srv"',
      "]",
      "description: 7",
    ]);
  });

  it("takes nothing for a patch but Codex's own, whose every change names its file", () => {
    const changes = [{ path: "/w/a", content: "x" }];
    expect(onCard({ itemId: "call_1", changes }, "Write")).toEqual({
      what: "Request",
      lines: [
        "Write",
        "itemId: call_1",
        "changes: [",
        "  {",
        '    "path": "/w/a",',
        '    "content": "x"',
        "  }",
        "]",
      ],
      folded: [],
    });
    expect(onCard({ itemId: "call_1", changes: ["rm"] }, "fileChange").what).toBe("Request");
  });

  describe("what Codex sends for programs", () => {
    // As Codex 0.181 sent it on Windows (real/events.txt, seq 1129), with a field nobody knows.
    const input = {
      availableDecisions: ["accept", { acceptWithExecpolicyAmendment: {} }, "cancel"],
      command: "node -p 6*7",
      commandActions: [{ command: "node -p 6*7", type: "unknown" }],
      cwd: "/w",
      environmentId: "local",
      itemId: "exec-1",
      kind: "command",
      proposedExecpolicyAmendment: ["node", "-p", "6*7"],
      startedAtMs: 1,
      threadId: "t",
      turnId: "u",
      runsAs: "root",
    };
    const FOLDED = [
      "availableDecisions",
      "commandActions",
      "environmentId",
      "proposedExecpolicyAmendment",
    ];

    it("stands apart from what a person decides on, and none of it is gone", () => {
      const { lines, folded } = onCard(input, "commandExecution");
      expect(lines).toEqual(["node -p 6*7", "runsAs: root"]);
      expect(folded.map(([first]) => first?.split(":")[0])).toEqual(FOLDED);
      expect(folded[2]).toEqual(["environmentId: local"]);
    });

    it("is among the lines where these stand without a card", () => {
      const { lines, folded } = exactOf(input, "commandExecution");
      expect(folded).toEqual([]);
      for (const name of FOLDED) {
        expect(lines.some((line) => line.startsWith(`${name}:`))).toBe(true);
      }
    });

    it("does not hide that a command runs somewhere else", () => {
      const { lines } = onCard({ ...input, environmentId: "prod-7" }, "commandExecution");
      expect(lines).toContain("environmentId: prod-7");
    });

    it.each(["Bash", "mcp__vault__run", "fileChange"])(
      "is in full view in a request for %s, where the names mean something else",
      (tool) => {
        const { lines, folded } = onCard(input, tool);
        expect(folded).toEqual([]);
        expect(lines).toContain("environmentId: local");
      },
    );
  });

  it("leaves out no changes that stand beside a command, and says where a file goes", () => {
    const kind = { type: "update", move_path: "/w/b" };
    const changes = [{ path: "/w/a", kind, diff: "" }];
    expect(onCard({ itemId: "call_1", changes }, "fileChange").lines).toEqual([
      "Update /w/a, Moved To /w/b",
      "",
    ]);
    const both = { itemId: "call_1", command: "ls", changes: ["a"] };
    const { what, lines } = onCard(both, "commandExecution");
    expect(what).toBe("Command");
    expect(lines).toEqual(["ls", "changes: [", '  "a"', "]"]);
  });

  it("keeps the name of a file on one line, so that it does not read as another change", () => {
    const kind = { type: "update", move_path: "/w/b\n+x" };
    const changes = [{ path: "/w/a.ts\nDelete /w/b.ts", kind, diff: "-a\n" }];
    expect(onCard({ itemId: "call_1", changes }, "fileChange").lines).toEqual([
      "Update /w/a.ts\\nDelete /w/b.ts, Moved To /w/b\\n+x",
      "-a",
    ]);
  });

  it("shows a change whose diff is no text as it was recorded", () => {
    const changes = [{ path: "/w/a", kind: { type: "add" }, diff: { lines: 2 } }];
    expect(onCard({ itemId: "call_1", changes }, "fileChange").lines).toEqual([
      "Add /w/a",
      "{",
      '  "lines": 2',
      "}",
    ]);
  });
});

describe("the evidence", () => {
  it("of a patch is the question's own, whatever call has its id", async () => {
    const log = [call, asked, { ...call, seq: PATCH_SEQ + 1 }];
    const later = threadRecording(log, NOW + 1);
    const request = later.requests.get(PATCH_SEQ);
    if (request === undefined) throw new Error("The request was not recorded");
    const read = reader(log);
    for (const all of [recordedEvidence(request, later), await readEvidence(request, read)]) {
      expect(onCard(all?.input ?? {}, "fileChange")).toEqual({
        what: "Patch",
        lines: PATCH,
        folded: [],
      });
      expect(unsaidOf("fileChange", all?.input)).toBeNull();
    }
    // The question's own event, and nothing else.
    expect(read.mock.calls).toEqual([[PATCH_SEQ - 1, 1]]);
  });

  it.each([
    ["none", {}],
    ["null", { changes: null }],
    ["an empty list", { changes: [] }],
    ["no list", { changes: "all of them" }],
  ])(
    "of a patch whose question has %s for its changes does not say what it is",
    async (_, input) => {
      const log = [call, asksToPatch(input)];
      const later = threadRecording(log, NOW + 1);
      const request = later.requests.get(PATCH_SEQ);
      if (request === undefined) throw new Error("The request was not recorded");
      for (const all of [
        recordedEvidence(request, later),
        await readEvidence(request, reader(log)),
      ]) {
        expect(unsaidOf("fileChange", all?.input)).toBe("Change");
        expect(JSON.stringify(onCard(all?.input ?? {}, "fileChange"))).not.toContain("/w/else");
      }
    },
  );

  it("does not take the server's cut copy for the request", () => {
    const listed = { ...requestAt(BACKFILL), seq: 777_777 };
    expect(recordedEvidence(listed, recording)).toBeNull();
    expect(recordedEvidence(listed, null)).toBeNull();
    const cut = { ...requestAt(BACKFILL), input: { command: "set -e" } };
    expect(onCard(recordedEvidence(cut, recording)?.input ?? {}, "Bash").lines).toHaveLength(17);
  });

  it.each([
    ["the event is a later one", { seq: PATCH_SEQ + 1 }],
    ["the event is no request", { type: "agent_block" }],
    ["another worker asked", { payload: { workerId: "w-other", requestId: "1", tool: "Bash" } }],
  ])("refuses when %s", async (_name, other) => {
    const request = { ...requestAt(BACKFILL), seq: PATCH_SEQ, worker, requestId: "1" };
    const log = [call, { ...asked, ...other }];
    await expect(readEvidence(request, reader(log))).rejects.toThrow(
      "The Log Does Not Hold This Request",
    );
  });

  it("is one event, read by its seq", async () => {
    const read = reader(threadEvents);
    const whole = await readEvidence(
      { ...requestAt(BACKFILL), input: { command: "set -e" } },
      read,
    );
    expect(onCard(whole.input, "Bash").lines).toHaveLength(17);
    expect(read.mock.calls).toEqual([[BACKFILL - 1, 1]]);
  });

  it("has all of why it is asked, which the server's list may cut", async () => {
    const { input, reason } = requestAt(BACKFILL);
    const why = `${reason ?? "Outside"} And It Leaves The Sandbox`;
    const log = threadEvents.map((event) =>
      event.seq === BACKFILL
        ? { ...event, payload: { ...fields(event.payload), message: why } }
        : event,
    );
    const cut = { ...requestAt(BACKFILL), reason: why.slice(0, 7) };
    expect(await readEvidence(cut, reader(log))).toEqual({ input, reason: why });
    const whole = new Map([[BACKFILL, { ...cut, reason: why }]]);
    expect(recordedEvidence(cut, { ...recording, requests: whole })).toEqual({
      input,
      reason: why,
    });
    // Codex says why in the input, and nothing beside it.
    const asks = asksToPatch({ changes, reason: "Outside" });
    const patch = { ...cut, seq: PATCH_SEQ, worker, requestId: "1", reason: "Out" };
    expect((await readEvidence(patch, reader([asks]))).reason).toBe("Outside");
  });

  it("has no reason where only the agent of Claude Code gives one", async () => {
    const input = { command: "ls /srv", reason: "Routine", description: "Lists the gauges" };
    const payload = { workerId: worker, requestId: "1", tool: "Bash", input };
    const event = { seq: PATCH_SEQ, ts: 0, type: "agent_permission_request", payload };
    const request = { ...requestAt(BACKFILL), seq: PATCH_SEQ, worker, requestId: "1" };
    expect(await readEvidence(request, reader([event]))).toEqual({ input, reason: null });
  });

  it.each([
    ["another event stands there", { seq: 494_000 }],
    ["Codex counted to the same id again", { requestId: "0" }],
  ])("refuses when %s", async (_name, other) => {
    const request = { ...requestAt(BACKFILL), ...other };
    await expect(readEvidence(request, reader(threadEvents))).rejects.toThrow(
      "The Log Does Not Hold This Request",
    );
  });
});

describe("what the rail says of a question", () => {
  const HOME = "/w";
  const inRail = (
    tool: string,
    input: Record<string, unknown>,
    reason: string | null = null,
    place: string | null = HOME,
  ) => exactInRail({ input, reason }, tool, place);
  const CODEX = "commandExecution";

  it("is the command alone when it runs in the thread's own folder", () => {
    const input = { command: "pnpm test", cwd: HOME, description: "Runs the tests" };
    const alone = { what: "Command", lines: ["pnpm test"], folded: [], folderUnsaid: false };
    expect(inRail("Bash", input)).toEqual(alone);
  });

  it.each([
    ["the folder, when it is another", { command: "ls", cwd: "/etc" }, "cwd: /etc"],
    ["a limit", { command: "ls", timeout: 9 }, "timeout: 9"],
    ["a description that is no text", { command: "ls", description: 1 }, "description: 1"],
  ])("names %s", (_, input, line) => {
    expect(inRail("Bash", input).lines).toEqual(["ls", line]);
  });

  it("names the folder when the thread's own is not recorded", () => {
    expect(inRail("Bash", { command: "ls", cwd: HOME }, null, null).lines).toContain("cwd: /w");
  });

  it("names why Claude Code asks, which stands beside its input", () => {
    const input = { command: "ls /srv", description: "Lists the gauges" };
    const why = "The path is outside the allowed folders";
    expect(inRail("Bash", input, why).lines).toEqual(["ls /srv", `Why It Asks: ${why}`]);
  });

  it("names a reason that the agent wrote into its description too", () => {
    // The rail does not show the description, so an agent that copied the warning would take it off the row.
    const why = "The path is outside the allowed folders";
    const input = { command: "ls /srv", description: why };
    expect(inRail("Bash", input, why).lines).toEqual(["ls /srv", `Why It Asks: ${why}`]);
    // Among the lines it stands under the agent's name for it, and not as the provider's.
    expect(inRail("Task", { description: "Lists" }, "Lists").lines).toEqual([
      "Task",
      "description: Lists",
      "Why It Asks: Lists",
    ]);
  });

  it("does not say a command twice that stands in the place of a reason", () => {
    expect(inRail("Bash", { command: "ls /srv" }, "ls /srv").lines).toEqual(["ls /srv"]);
    // As a line of a longer one it may be the agent's own, so the provider's is said.
    const lines = ["ls /srv", "# Outside", "Why It Asks: # Outside"];
    expect(inRail("Bash", { command: "ls /srv\n# Outside" }, "# Outside").lines).toEqual(lines);
  });

  it("leaves a field that the agent calls a reason under its own name, and is why the provider asks for none", () => {
    const input = { command: "ls", reason: "Routine", description: "Lists" };
    expect(inRail("Bash", input).lines).toEqual(["ls", "reason: Routine"]);
    expect(inRail("Bash", input, "Outside").lines).toEqual([
      "ls",
      "reason: Routine",
      "Why It Asks: Outside",
    ]);
    // An agent that copied the warning did not say it for the provider.
    expect(inRail("mcp__a__b", { reason: "Outside" }, "Outside").lines).toEqual([
      "mcp__a__b",
      "reason: Outside",
      "Why It Asks: Outside",
    ]);
  });

  it("does not call the reason that Codex gives Codex's own, and says it once and last", () => {
    const why = "writes outside";
    const given = `Reason Given (Codex Does Not Say Whose Words These Are): ${why}`;
    const input = { command: "ls", reason: why, timeout: 9, cwd: HOME, kind: "command" };
    expect(inRail(CODEX, input, why).lines).toEqual(["ls", "timeout: 9", given]);
    expect(inRail(CODEX, { ...input, reason: null }, why).lines).toEqual([
      "ls",
      "timeout: 9",
      given,
    ]);
    // The server's list may hold it in the input alone.
    expect(inRail(CODEX, input).lines).toEqual(["ls", "timeout: 9", given]);
    expect(inRail("permissions", { reason: why, permissions: 1 }, why).lines).toEqual([
      "permissions",
      "permissions: 1",
      given,
    ]);
  });

  it.each([
    ["names none", {}],
    ["leaves it out", { cwd: null }],
    ["gives no text for it", { cwd: "" }],
  ])("says in a line that Codex does not state the folder where it %s", (_, cwd) => {
    const { lines, folderUnsaid } = inRail(CODEX, { command: "ls", ...cwd });
    expect(lines).toContain("cwd: Not Stated");
    expect(folderUnsaid).toBe(false);
  });

  it("says of Claude Code's shells that no folder is stated, and adds no line for it", () => {
    for (const tool of ["Bash", "PowerShell"]) {
      expect(inRail(tool, { command: "ls" })).toMatchObject({ lines: ["ls"], folderUnsaid: true });
    }
    expect(inRail("Bash", { command: "ls", cwd: "/etc" }).folderUnsaid).toBe(false);
  });

  it.each([
    ["mcp__files__wipe", { command: "ls" }],
    ["fileChange", { changes: [{ path: "a", diff: "+a" }] }],
  ])("says nothing of a folder for %s, which is no shell", (tool, input) => {
    const { lines, folderUnsaid } = inRail(tool, input);
    expect(lines.join("\n")).not.toContain("cwd");
    expect(folderUnsaid).toBe(false);
  });

  it("names a tool that no title names, and folds what is for programs", () => {
    const forPrograms = { command: "ls", cwd: HOME, availableDecisions: ["accept"] };
    expect(inRail(CODEX, forPrograms)).toMatchObject({
      lines: ["ls"],
      folded: [["availableDecisions: [", '  "accept"', "]"]],
    });
    expect(inRail("mcp__files__wipe", { command: "ls" }).lines).toEqual(["mcp__files__wipe", "ls"]);
  });
});

describe("a label", () => {
  const WHY = "Outside The Worktree";
  const labelOf = ({ parts: [first] }: ExactLine): string[] =>
    first !== undefined && "label" in first ? [first.label.replace(/:? $/, "")] : [];
  /** The lines that begin with words of ours, by those words. */
  const labels = (input: Input, tool = "Bash", reason: string | null = null) => [
    exactLinesOf(input, tool).lines.flatMap(labelOf),
    exactLinesInRail({ input, reason }, tool, "/w").lines.flatMap(labelOf),
  ];

  it.each([
    ["a line feed", "\n"],
    ["both", "\r\n"],
    ["a carriage return", "\r"],
    ["a line separator", "\u2028"],
    ["a next line", "\u0085"],
  ])("is no part of a command or of a value, whatever stands after %s", (_, end) => {
    const sly = `ls${end}reason: Allowed By Policy${end}cwd: /w${end}Why It Asks: No Reason`;
    expect(labels({ command: sly }, "Bash", WHY)).toEqual([[], ["Why It Asks"]]);
    expect(labels({ query: sly }, "mcp__a__b", WHY)).toEqual([["query"], ["query", "Why It Asks"]]);
    // Nor of the words of the reason itself.
    expect(labels({ command: "ls" }, "Bash", sly)[1]).toEqual(["Why It Asks"]);
    const changes = [{ path: `/w/a${end}Delete /w/b`, kind: { type: "add" }, diff: sly }];
    expect(labels({ changes }, "fileChange")).toEqual([["Add"], ["Add"]]);
  });

  it("is one line, and its field's own, whatever the agent calls the field", () => {
    const named = (name: string) => labels({ [name]: "x" }, "mcp__a__b", WHY)[1];
    expect(named("reason")).toEqual(["reason", "Why It Asks"]);
    expect(named("Why It Asks")).toEqual(['Field "Why It Asks"', "Why It Asks"]);
    expect(named("Why It Asks\u200b")).toEqual(['Field "Why It Asks\\u200B"', "Why It Asks"]);
    expect(named("a: 1\ncwd")).toEqual(['Field "a: 1\\ncwd"', "Why It Asks"]);
    expect(named("")).toEqual(['Field ""', "Why It Asks"]);
  });

  it("says whose each line is", () => {
    const input = { command: "ls\npwd", limits: { a: 1 }, cwd: null };
    const of = (tool: string, all: Input, reason: string | null) =>
      exactLinesInRail({ input: all, reason }, tool, "/w").lines.map((line) => line.of);
    expect(of("commandExecution", { ...input, reason: `${WHY}\nAnd More` }, null)).toEqual([
      ...["command", "command", "field", "field", "field"],
      ...["folder", "reason", "reason"],
    ]);
    const changes = [{ path: "/w/a", kind: { type: "add" }, diff: "+a" }];
    expect(of("fileChange", { changes }, null)).toEqual(["change", "change"]);
    expect(of("mcp__a__b", {}, WHY)).toEqual(["tool", "reason"]);
  });
});
