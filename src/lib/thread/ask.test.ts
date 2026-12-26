import { describe, expect, it, vi } from "vitest";
import type { DomainEvent } from "#lib/event-bus";
import { LogFold, type PermissionRequest } from "#lib/recorder/recording";
import {
  askedInShort,
  type Evidence,
  exactOf,
  readEvidence,
  recordedEvidence,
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
const call: DomainEvent = {
  seq: 600_000,
  ts: NOW,
  type: "agent_tool_call",
  payload: {
    workerId: worker,
    turnId: "7128e3e7-3296-79e5-8ad0-9b0b7587d2fa",
    toolUseId: "call_patch",
    name: "fileChange",
    input: {
      changes: [
        {
          path: "/w/src/a.ts",
          kind: { type: "update", move_path: null },
          diff: "@@ -1 +1 @@\n-a\n+b\n",
        },
        { path: "/w/old.ts", kind: { type: "delete" }, diff: "" },
      ],
    },
  },
};
const asksToPatch: DomainEvent = {
  seq: PATCH_SEQ,
  ts: NOW,
  type: "agent_permission_request",
  payload: {
    workerId: worker,
    turnId: "7128e3e7-3296-79e5-8ad0-9b0b7587d2fa",
    requestId: "1",
    tool: "fileChange",
    input: { itemId: "call_patch", threadId: "t", turnId: "u", grantRoot: "/srv" },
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

/** On a card that says all that one can. */
const onCard = (all: Evidence, tool: string) =>
  exactOf(all, tool, new Set(["cwd", "description", "reason"]));

/** The log as `events_since` reads it. */
const reader = (events: readonly DomainEvent[]) =>
  vi.fn(async (after: number, limit: number) => ({
    events: events.filter(({ seq }) => seq > after).slice(0, limit),
    through: null,
  }));

describe("exactOf", () => {
  it("is the command as it was sent, one line for each of its own", () => {
    const { what, lines } = onCard(recordedEvidence(requestAt(BACKFILL), recording) ?? {}, "Bash");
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
  it("takes a patch from the call that the request names", () => {
    const later = threadRecording([call, asksToPatch], NOW + 1);
    const request = later.requests.get(PATCH_SEQ);
    expect(request && onCard(recordedEvidence(request, later) ?? {}, "fileChange")).toEqual({
      what: "Patch",
      lines: PATCH,
      folded: [],
    });
  });

  it("is not whole until that call is loaded", () => {
    const later = threadRecording([asksToPatch], NOW + 1);
    const request = later.requests.get(PATCH_SEQ);
    expect(request && recordedEvidence(request, later)).toBeNull();
  });

  it.each([
    ["the call holds no changes", {}, "call_patch"],
    ["its changes are none", { changes: [] }, "call_patch"],
    ["the request names no call", { changes: [{ path: "/w/a", diff: "+a" }] }, null],
  ])("is not whole when %s", async (_name, written, itemId) => {
    const ids = { workerId: worker, turnId: "7128e3e7-3296-79e5-8ad0-9b0b7587d2fa" };
    const tool = "fileChange";
    const log: DomainEvent[] = [
      { ...call, payload: { ...ids, toolUseId: "call_patch", name: tool, input: written } },
      { ...asksToPatch, payload: { ...ids, requestId: "1", tool, input: { itemId } } },
    ];
    const later = threadRecording(log, NOW + 1);
    const request = later.requests.get(PATCH_SEQ);
    if (request === undefined) throw new Error("The request was not recorded");
    expect(recordedEvidence(request, later)).toBeNull();
    await expect(readEvidence(request, reader(log))).rejects.toThrow(
      "The Log Does Not Hold The Patch",
    );
  });

  describe("of a patch whose call shares its id with another one", () => {
    const TURN = "7128e3e7-3296-79e5-8ad0-9b0b7587d2fa";
    const written = (path: string) => ({
      changes: [{ path, kind: { type: "add" }, diff: "+a" }],
    });
    const at = (seq: number, input: object, turnId = TURN): DomainEvent => ({
      ...call,
      seq,
      payload: { ...(call.payload as object), turnId, input },
    });
    const came = (seq: number, path = "/w/b"): DomainEvent => ({
      ...at(seq, {}),
      type: "agent_tool_result",
      payload: {
        workerId: worker,
        turnId: TURN,
        toolUseId: "call_patch",
        isError: false,
        content: { status: "completed", ...written(path) },
      },
    });
    const asks = (seq: number, more: object = {}): DomainEvent => {
      const { input, ...rest } = asksToPatch.payload as { readonly input: object };
      return { ...asksToPatch, seq, payload: { ...rest, input: { ...input, ...more } } };
    };
    const again = { reason: "Retry Without Sandbox?" };

    it.each<[string, readonly DomainEvent[], string | null]>([
      ["one that came later", [at(1, written("/w/a")), asks(2), at(3, written("/w/b"))], "/w/a"],
      ["the only one, that came later", [asks(2), at(3, written("/w/b"))], null],
      [
        "an earlier one that is over",
        [at(-1, written("/w/a")), came(0, "/w/a"), at(1, written("/w/b")), asks(2)],
        "/w/b",
      ],
      // The question does not say which of the two it is about, and no result says it afterwards.
      ["one that waits as well", [at(0, written("/w/a")), at(1, written("/w/b")), asks(2)], null],
      [
        "one that waited as well",
        [at(0, written("/w/a")), at(1, written("/w/b")), asks(2), came(3)],
        null,
      ],
      ["one that waits and says more", [at(0, written("/w/a")), at(1, {}), asks(2)], null],
      [
        "one that an earlier question was alone with",
        [at(-1, written("/w/a")), asks(0), at(1, written("/w/b")), asks(2)],
        "/w/b",
      ],
      // It asks again about a patch that failed in its sandbox, which may be either of them.
      [
        "one that it may ask about again",
        [at(-1, written("/w/a")), asks(0), at(1, written("/w/b")), asks(2, again)],
        null,
      ],
      ["another one, asked about again", [at(0, written("/w/a")), asks(1), asks(2, again)], "/w/a"],
      ["one of another turn", [at(1, written("/w/a"), "turn-before"), asks(2)], null],
      // The newest of them is done, so the other one asks.
      [
        "one that has its result",
        [at(-1, written("/w/a")), at(0, written("/w/b")), came(1), asks(2)],
        "/w/a",
      ],
    ])("is that of its own, not of %s", async (_name, rows, path) => {
      const log = rows.map((one) => ({ ...one, seq: 600_010 + one.seq }));
      const later = threadRecording(log, NOW + 1);
      const request = later.requests.get(600_012);
      if (request === undefined) throw new Error("The request was not recorded");
      const recorded = recordedEvidence(request, later);
      const read = await readEvidence(request, reader(log)).catch(() => null);
      for (const all of [recorded, read]) {
        expect(all && onCard(all, "fileChange").lines[0]).toBe(path && `Add ${path}`);
      }
    });

    it("says so where several could be meant", async () => {
      const log = [at(600_010, written("/w/a")), at(600_011, written("/w/b")), asks(600_012)];
      const request = threadRecording(log, NOW + 1).requests.get(600_012);
      if (request === undefined) throw new Error("The request was not recorded");
      await expect(readEvidence(request, reader(log))).rejects.toThrow(
        "Several File Changes Share One Id, So Nobody Can Say Which This Is",
      );
    });

    it("is read from the log where a part between the two is not loaded", async () => {
      const log = [
        at(600_009, written("/w/a")),
        came(600_010, "/w/a"),
        at(600_011, written("/w/b")),
        asks(600_012),
      ];
      const fold = new LogFold();
      const [first] = log;
      const last = log.at(-1);
      if (first === undefined || last === undefined) throw new Error("No rows");
      fold.append([first]);
      fold.append([last], true);
      const torn = fold.snapshot(NOW + 1);
      const request = torn.requests.get(600_012);
      if (request === undefined) throw new Error("The request was not recorded");
      expect(recordedEvidence(request, torn)).toBeNull();
      const { lines } = onCard(await readEvidence(request, reader(log)), "fileChange");
      expect(lines[0]).toBe("Add /w/b");
    });
  });

  it("does not take the server's cut copy for the request", () => {
    const listed = { ...requestAt(BACKFILL), seq: 777_777 };
    expect(recordedEvidence(listed, recording)).toBeNull();
    expect(recordedEvidence(listed, null)).toBeNull();
    const cut = { ...requestAt(BACKFILL), input: { command: "set -e" } };
    expect(onCard(recordedEvidence(cut, recording) ?? {}, "Bash").lines).toHaveLength(17);
  });

  it("reads the patch from this worker's call, not from what else bears its id", async () => {
    const input = { changes: [{ path: "/w/else", kind: { type: "add" }, diff: "no" }] };
    const names = { toolUseId: "call_patch", name: "fileChange", input };
    const log: DomainEvent[] = [
      call,
      { ...call, seq: call.seq + 1, payload: { ...names, workerId: "w-other" } },
      {
        ...call,
        seq: call.seq + 2,
        type: "agent_tool_result",
        payload: { ...names, workerId: worker },
      },
      { ...asksToPatch, seq: call.seq + 3 },
    ];
    const request = { ...requestAt(BACKFILL), seq: call.seq + 3, worker, requestId: "1" };
    expect(onCard(await readEvidence(request, reader(log)), "fileChange").lines).toEqual(PATCH);
  });

  it.each([
    ["the event is a later one", { seq: PATCH_SEQ + 1 }],
    ["the event is no request", { type: "agent_block" }],
    ["another worker asked", { payload: { workerId: "w-other", requestId: "1", tool: "Bash" } }],
  ])("refuses when %s", async (_name, other) => {
    const request = { ...requestAt(BACKFILL), seq: PATCH_SEQ, worker, requestId: "1" };
    const log = [call, { ...asksToPatch, ...other }];
    await expect(readEvidence(request, reader(log))).rejects.toThrow(
      "The Log Does Not Hold This Request",
    );
  });

  it("reads one event by its seq, and the patch from the 5,000 before it", async () => {
    const read = reader([...threadEvents, call, asksToPatch]);
    const whole = await readEvidence(
      { ...requestAt(BACKFILL), input: { command: "set -e" } },
      read,
    );
    expect(onCard(whole, "Bash").lines).toHaveLength(17);
    expect(read.mock.calls).toEqual([[BACKFILL - 1, 1]]);
    const patch = {
      ...requestAt(BACKFILL),
      seq: PATCH_SEQ,
      worker,
      requestId: "1",
      tool: "fileChange",
    };
    expect(onCard(await readEvidence(patch, read), "fileChange").lines).toEqual(PATCH);
    expect(read.mock.lastCall).toEqual([PATCH_SEQ - 5001, 5000]);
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
