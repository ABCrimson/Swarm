// The fold: what each recorded shape becomes, the traps the log sets, and that
// folding it in pieces or from the middle gives what folding it whole gives.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type DomainEvent, DomainEventSchema } from "#lib/event-bus";
import { EVENT_PAYLOAD_SCHEMAS, isEventType } from "#lib/event-payloads";
import { momentOf } from "#lib/recorder/as-of";
import {
  FOLD_AFTER_MS,
  foldLog,
  isUnacknowledged,
  LogFold,
  modelAt,
  neverRan,
  type Recording,
  SILENT_AFTER_MS,
} from "#lib/recorder/recording";
import { foldsOf } from "#lib/recorder/scale";
import { type NightMoment, nightTime, recordedNight } from "#test/recorded-night";

const night = recordedNight();
const recording = foldLog(night.events);

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const MINUTE = 60_000;

/** A log of hand-written events, one seq and one second apart unless a row says otherwise. */
function log(...rows: (Partial<DomainEvent> & { type: string; payload: object })[]): DomainEvent[] {
  return rows.map((row, i) => ({ seq: i + 1, ts: (i + 1) * 1000, ...row }));
}
const call = (id: string, name: string, input: unknown = {}, turnId = "t") => ({
  type: "agent_tool_call",
  payload: { workerId: A, turnId, toolUseId: id, name, input },
});
const result = (id: string, content: unknown = "", isError = false, turnId = "t") => ({
  type: "agent_tool_result",
  payload: { workerId: A, turnId, toolUseId: id, isError, content },
});
const settled = (more: object = {}, turnId = "t") => ({
  type: "agent_turn_settled",
  payload: { workerId: A, turnId, status: "ok", durationMs: 0, ...more },
});
const session = (provider: string, sessionKey = "s") => ({
  type: "agent_session_started",
  payload: {
    workerId: A,
    provider,
    sessionKey,
    model: "m",
    cwd: "/w",
    capabilities: { nativeCost: provider === "claude_code" },
  },
});

const STOPPED_AT_THE_QUESTION =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.";

/** What Claude Code adds to those words when the call ran already. */
const STOPPED_WHILE_RUNNING = `${STOPPED_AT_THE_QUESTION}

Correction to the text above: this call was stopped while running, not refused before it ran. It may have run in part or in full, and its changes may have been written. No permission prompt was involved. Work it started elsewhere (a remote command, a background process) may still be running, so check before starting the same work again. The instruction to stop and wait still stands.`;

/** A recording as plain data, for comparing two of them. */
const plain = ({ log: rows, ...rest }: Recording) => ({ ...rest, rows: [...rows] });

describe("the recorded night", () => {
  it("is a log the app accepts: valid envelopes and payloads, in order, causes first", () => {
    let last = { seq: 0, ts: 0 };
    const seen = new Set<number>();
    for (const event of night.events) {
      expect(DomainEventSchema.strict().safeParse(event).success).toBe(true);
      if (!isEventType(event.type)) throw new Error(`unknown type ${event.type}`);
      const parsed = EVENT_PAYLOAD_SCHEMAS[event.type].safeParse(event.payload);
      expect(parsed.error?.issues, `${event.seq} ${event.type}`).toBeUndefined();
      expect(event.seq).toBeGreaterThan(last.seq);
      expect(event.ts).toBeGreaterThanOrEqual(last.ts);
      if (event.causeSeq !== undefined) expect(seen).toContain(event.causeSeq);
      seen.add(event.seq);
      last = event;
    }
  });

  it.each<[NightMoment, string, string]>([
    ["chatStarted", "Night Desk", "chat"],
    ["spawnedByTool", "Soak Test", "spawned"],
    ["claudeAsked", "Flaky Ledger Test", "asked"],
    ["threeSubagents", "API Pagination", "subagents"],
    ["failed", "Flaky Ledger Test", "failed"],
    ["handoff", "Flaky Ledger Test", "message"],
    ["claudeInterrupted", "Flaky Ledger Test", "interrupted"],
    ["goodCommit", "API Pagination", "commit"],
    ["shipped", "API Pagination", "shipped"],
    ["cutOff", "Rate Limiter", "cut"],
    ["killed", "Rate Limiter", "killed"],
    ["shellExited", "Soak Test", "exited"],
    ["codexAsked", "CSV Importer", "asked"],
    ["lastBeforeCrash", "CSV Importer", "silent"],
    ["firstAfterCrash", "Invoice PDF", "spawned"],
    ["nobodyAnswered", "Invoice PDF", "asked"],
    ["fourSubagents", "Docs Sweep", "subagents"],
    ["codexInterrupted", "Search Index", "interrupted"],
    ["badCommit", "Invoice PDF", "commit"],
    ["pushRejected", "Invoice PDF", "shipFailed"],
    ["alreadyDenied", "Docs Sweep", "refused"],
    ["stillWaiting", "Search Index", "asked"],
  ])("marks %s on %s as %s", (label, worker, kind) => {
    const moment = momentOf(recording, night.seqOf(label));
    expect(moment?.kind).toBe(kind);
    const lane = recording.lanes.get(moment?.worker ?? "");
    expect(lane?.name).toBe(worker);
  });

  it.each<[NightMoment, NightMoment | null, string, string | null]>([
    ["claudeAsked", null, "allowed", "22:35:14"],
    ["codexAsked", "codexAnswered", "allowed", "02:21:17"],
    ["nobodyAnswered", "deniedByTimeout", "timedOut", "05:50:59.060"],
    ["stillWaiting", null, "waiting", null],
  ])("closes the request %s with %s: %s", (asked, answered, outcome, end) => {
    const request = recording.requests.get(night.seqOf(asked));
    expect(request?.outcome).toBe(outcome);
    expect(request?.end).toBe(end === null ? null : nightTime(end));
    if (answered !== null) expect(request?.endSeq).toBe(night.seqOf(answered));
  });

  it("folds exactly the two stretches nobody recorded anything in", () => {
    expect(recording.quiet.map(({ from, to }) => [from, to])).toEqual([
      [nightTime("00:31:09.030"), nightTime("02:21:17")],
      [nightTime("02:40:12"), nightTime("05:12:08")],
    ]);
    expect(recording.tears).toEqual([]);
  });

  it("names the session and gives every worker one lane in the order they appear", () => {
    expect(recording.session).toBe("Harbor Overnight");
    expect(
      recording.lanes
        .values()
        .map(({ name, kind }) => `${name}: ${kind}`)
        .toArray(),
    ).toEqual([
      "Night Desk: chat",
      "API Pagination: agent",
      "Flaky Ledger Test: agent",
      "CSV Importer: agent",
      "Rate Limiter: agent",
      "Soak Test: terminal",
      "Invoice PDF: agent",
      "Docs Sweep: agent",
      "Search Index: agent",
    ]);
  });

  it("keeps who killed a worker, what it cut off and that its work was kept", () => {
    const killed = momentOf(recording, night.seqOf("killed"));
    const cut = momentOf(recording, night.seqOf("cutOff"));
    expect(killed).toMatchObject({ by: night.workers["Night Desk"], kept: "dirty" });
    expect(cut?.kind === "cut" && killed?.kind === "killed" && killed.turn === cut.turn).toBe(true);
  });

  it("ties each commit and settlement to its ship", () => {
    const good = recording.ships.values().find(({ ok }) => ok === true);
    const bad = recording.ships.values().find(({ ok }) => ok === false);
    expect(good).toMatchObject({
      commit: night.seqOf("goodCommit"),
      endSeq: night.seqOf("shipped"),
      error: null,
    });
    expect(bad).toMatchObject({
      commit: night.seqOf("badCommit"),
      endSeq: night.seqOf("pushRejected"),
      error: { kind: "pushRejected", remedy: "fetchAndRebase" },
    });
  });

  it("groups parallel subagents into one mark", () => {
    const sizes = recording.moments.flatMap((m) => (m.kind === "subagents" ? m.calls.length : []));
    expect(sizes).toEqual([3, 4]);
  });
});

describe("turns", () => {
  it("dates a CLI turn's start from its settlement, which nothing else records", () => {
    const failed = momentOf(recording, night.seqOf("failed"));
    const turn = recording.turns.get(failed?.kind === "failed" ? failed.turn : "");
    expect(turn).toMatchObject({ start: nightTime("23:08:00"), startKnown: true });
    expect(turn?.at).toBe(nightTime("23:13:07"));
  });

  it("knows an open turn only by its first event", () => {
    const { turns } = foldLog(log(call("c", "Read"), call("d", "Read")));
    expect(turns.get("t")).toMatchObject({
      outcome: "open",
      start: 1000,
      startKnown: false,
      last: 2000,
      end: null,
    });
  });

  it("does not let a turn begin before the one before it ended", () => {
    const { turns } = foldLog(
      log(settled({ durationMs: 500 }, "one"), call("c", "Read", {}, "two"), {
        ts: 60_000,
        ...settled({ durationMs: 60_000 }, "two"),
      }),
    );
    expect(turns.get("two")?.start).toBe(1000);
  });

  it("takes a settlement of length 0 as one the adapter wrote, not as a start", () => {
    const { turns } = foldLog(
      log(
        call("c", "Read"),
        settled({ status: "error", error: "Process Exited Without A Receipt (Signal 9)" }),
      ),
    );
    expect(turns.get("t")).toMatchObject({ outcome: "cut", start: 1000, startKnown: false });
  });

  it.each([
    ["Turn Cancelled", "interrupted"],
    ["Turn Interrupted", "interrupted"],
    ["API Error: 529 Overloaded.", "failed"],
    [null, "failed"],
  ])("tells an interrupted turn from a failed one by its text: %s", (error, outcome) => {
    const { turns } = foldLog(log(settled({ status: "error", error })));
    expect(turns.get("t")?.outcome).toBe(outcome);
  });

  it("lets a chat turn, which never settles, reach as far as what it caused", () => {
    const { turns } = foldLog(
      log(
        { type: "agent_turn_started", payload: { workerId: A, model: "m", requestId: "r" } },
        { type: "file_written", payload: { path: "/f", bytes: 1 }, originWorker: A, causeSeq: 1 },
        {
          type: "worker_spawned",
          payload: { workerId: B, name: "B" },
          originWorker: A,
          causeSeq: 1,
        },
        { type: "worker_state", payload: { workerId: B, state: "error" } },
      ),
    );
    expect(turns.get("chat:1")).toMatchObject({ outcome: "unrecorded", last: 3000, end: null });
  });

  it("closes what a worker had open when it is killed or its session exits", () => {
    const ask = {
      type: "agent_permission_request",
      payload: { workerId: A, turnId: "t", requestId: "r", tool: "Bash", input: {} },
    };
    for (const type of ["worker_killed", "agent_session_exited"]) {
      const { turns, requests } = foldLog(log(ask, { type, payload: { workerId: A } }));
      expect(turns.get("t")).toMatchObject({ outcome: "cut", end: 2000 });
      expect(requests.get(1)).toMatchObject({ outcome: "abandoned", end: 2000 });
    }
  });

  it("does not blame a kill for a turn that had been cut off long before", () => {
    const died = settled({ status: "error", error: "Process Exited Without A Receipt" });
    const { moments } = foldLog(
      log(died, { ts: 60 * MINUTE, type: "worker_killed", payload: { workerId: A } }),
    );
    expect(moments.at(-1)).toMatchObject({ kind: "killed", turn: null });
  });
});

describe("a message that never ran", () => {
  const killed = { type: "worker_killed", payload: { workerId: A } };
  const died = settled({ status: "error", error: "Process Exited Without A Receipt" });
  const unsent = (turnId: string, error = "No Live Session For This Worker: gone") =>
    settled({ status: "error", error }, turnId);

  it("does not take a kill from the turn that it cut", () => {
    const { moments } = foldLog(log(died, unsent("u"), unsent("v"), killed));
    expect(moments.at(-1)).toMatchObject({ kind: "killed", turn: "t" });
  });

  it.each([
    ["No Live Session For This Worker: gone", true],
    ["Turn Rejected: full", true],
    ["Process Exited Without A Receipt", false],
    ["The Turn Rejected: x", false],
    // Codex had been given the message, and nobody knows what became of it (`send_turn`, `codex.rs`).
    [
      "Turn Rejected: AI Error: codex did not acknowledge turn/start within 30s; the session was shut down",
      false,
    ],
    [
      "Turn Rejected: AI Error: codex acknowledged turn/start without a turn: missing field `turn`; the session was shut down",
      false,
    ],
    [
      "Turn Rejected: IPC Error: codex session closed before acknowledging the turn (exit code: 1)",
      false,
    ],
    [
      "Turn Rejected: AI Error: codex acknowledged turn/start with a turn that had ended (0199); the session was shut down",
      false,
    ],
    ["Turn Rejected: IPC Error: codex session already shut down", true],
  ])("is told by its receipt, which is all there is of it: %s", (error, never) => {
    const { turns } = foldLog(log(unsent("u", error), call("c", "Bash"), unsent("t", error)));
    const [alone, worked] = [turns.get("u"), turns.get("t")];
    expect(alone && neverRan(alone)).toBe(never);
    expect(worked && neverRan(worked)).toBe(false);
  });
});

describe("isUnacknowledged", () => {
  it("knows every text that the adapter has for a message whose fate it does not know", () => {
    const source = readFileSync(
      join(process.cwd(), "crates/swarm-core/src/agent/codex.rs"),
      "utf8",
    );
    const texts = [...source.matchAll(/"(codex [^"\n]*acknowledg[^"\n]*)"/g)].map(
      ([, text]) => text,
    );
    expect(texts).toHaveLength(4);
    for (const text of texts) {
      expect(isUnacknowledged(`Turn Rejected: AI Error: ${text}`), text).toBe(true);
    }
  });
});

describe("a shell that exits under a running agent", () => {
  const exit = { type: "worker_state", payload: { workerId: A, state: "error" } };

  it.each(["claude_code", "codex"])("leaves the turn to its own settlement: %s", (provider) => {
    const { turns, lanes, spend, moments } = foldLog(
      log(session(provider), call("c", "Bash"), exit, result("c"), settled({ costUsd: 3 })),
    );
    expect(turns.get("t")).toMatchObject({ outcome: "finished", dollars: 3 });
    expect(spend.at(-1)?.dollars).toBe(3);
    expect(lanes.get(A)?.ends).toEqual([]);
    expect(moments.map(({ kind }) => kind)).toEqual(["exited", "finished"]);
  });

  it("is the end of a worker without an agent, and of one whose agent has exited", () => {
    const gone = { type: "agent_session_exited", payload: { workerId: A } };
    expect(foldLog(log(exit)).lanes.get(A)?.ends).toMatchObject([{ how: "exited", seq: 1 }]);
    const { lanes } = foldLog(log(session("codex"), gone, exit));
    expect(lanes.get(A)?.ends).toMatchObject([{ how: "exited", seq: 3 }]);
  });

  const ends = (...rows: Parameters<typeof log>) => foldLog(log(...rows)).lanes.get(A)?.ends;
  const spawned = { type: "worker_spawned", payload: { workerId: A, name: "Probe" } };

  it.each(["claude_code", "codex"])(
    "did not end a worker whose agent is heard after it: %s",
    (provider) => {
      expect(ends(spawned, exit, session(provider), call("c", "Bash"))).toEqual([]);
      // Its session start can lie before what is loaded.
      expect(ends(exit, call("c", "Bash"))).toEqual([]);
      expect(ends(exit, session(provider), exit)).toEqual([]);
    },
  );

  describe.each(["claude_code", "codex"])("and the agent after it: %s", (provider) => {
    const gone = { type: "agent_session_exited", payload: { workerId: A, exitCode: 1 } };
    const died = settled({ status: "error", error: "Process Exited Without A Receipt (x)" });

    it.each([
      ["between turns", [call("c", "Bash"), result("c"), settled(), exit, gone], 7],
      ["in the middle of a turn", [call("c", "Bash"), exit, died, gone], 6],
      ["before its first turn", [gone], 4],
    ])("ends the worker when both are gone, %s", (when, rows, seq) => {
      const start =
        when === "before its first turn" ? [exit, session(provider)] : [session(provider)];
      const recording = foldLog(log(spawned, ...start, ...rows));
      expect(recording.lanes.get(A)?.ends).toEqual([
        { how: "exited", seq, at: seq * 1000, by: null },
      ]);
      expect(momentOf(recording, seq)?.kind).toBe("exited");
    });

    it("waits on an agent that is started again, and can then end again", () => {
      const both = [spawned, session(provider), exit, gone];
      expect(ends(...both, session(provider))).toEqual([]);
      expect(ends(...both, session(provider), gone)).toMatchObject([{ how: "exited", seq: 6 }]);
    });

    it("does not make an exit of a kill", () => {
      const killed = { type: "worker_killed", payload: { workerId: A } };
      for (const rows of [
        [exit, killed, gone],
        [killed, exit, gone],
        [gone, killed, exit],
      ]) {
        expect(ends(spawned, session(provider), ...rows)?.map(({ how }) => how)).toEqual([
          "killed",
        ]);
      }
    });
  });

  it("does not bring back a worker that was killed", () => {
    const killed = { type: "worker_killed", payload: { workerId: A } };
    expect(ends(spawned, killed, session("codex"))).toMatchObject([{ how: "killed", seq: 2 }]);
    expect(ends(exit, killed, call("c", "Bash"))?.at(-1)).toMatchObject({ how: "killed" });
  });

  it("is no sign that the agent is alive", () => {
    const { lanes } = foldLog(log(session("codex"), call("c", "Bash"), exit));
    expect(lanes.get(A)?.heard).toEqual([1, 2]);
  });
});

describe("a turn that has no settlement", () => {
  const next = [call("d", "Bash", {}, "u"), settled({}, "u")];

  it("is marked where its agent or its worker went", () => {
    for (const [type, kind] of [
      ["agent_session_exited", "cut"],
      ["worker_killed", "killed"],
    ] as const) {
      const { moments } = foldLog(log(call("c", "Bash"), { type, payload: { workerId: A } }));
      expect(moments).toMatchObject([{ kind, seq: 2, turn: "t" }]);
    }
  });

  it("is over once the next one begins: its end is lost, and it did not fall silent", () => {
    const { turns, moments } = foldLog(log(call("c", "Bash"), ...next), 60 * MINUTE);
    expect(turns.get("t")).toMatchObject({ outcome: "lost", end: null, last: 1000 });
    expect(moments.map(({ kind }) => kind)).toEqual(["finished"]);
  });

  it("takes its question with it", () => {
    const ask = {
      type: "agent_permission_request",
      payload: { workerId: A, turnId: "t", requestId: "r", tool: "Bash", input: {} },
    };
    expect(foldLog(log(ask, ...next)).requests.get(1)).toMatchObject({
      outcome: "abandoned",
      endSeq: 2,
    });
  });
});

describe("a turn that falls silent", () => {
  const events = log(call("c", "Bash"));

  it("is marked where it was last heard, once it has been quiet long enough", () => {
    expect(foldLog(events, 1000 + SILENT_AFTER_MS).moments).toEqual([]);
    expect(foldLog(events, 1001 + SILENT_AFTER_MS).moments).toMatchObject([
      { kind: "silent", at: 1000, seq: 1, turn: "t" },
    ]);
  });

  it("tells when the next one will, and takes the mark back when the turn goes on", () => {
    const fold = new LogFold();
    fold.append(events);
    fold.snapshot();
    expect(fold.silenceAt).toBe(1000 + SILENT_AFTER_MS);
    expect(fold.snapshot(fold.silenceAt + 1).moments).toHaveLength(1);
    fold.append([{ seq: 9, ts: 2000 + SILENT_AFTER_MS, ...result("c") }]);
    expect(fold.snapshot().moments).toEqual([]);
  });

  it("is not silent while it waits on a person", () => {
    const ask = { workerId: A, turnId: "t", requestId: "0", tool: "commandExecution" };
    const rows = log(session("codex"), {
      type: "agent_permission_request",
      payload: { ...ask, input: { itemId: "c" } },
    });
    expect(foldLog(rows, 60 * MINUTE).moments).toMatchObject([{ kind: "asked" }]);
  });

  it("stands in log order among the other marks", () => {
    const kinds = foldLog(
      log({ type: "worker_spawned", payload: { workerId: A, name: "A" } }, call("c", "Bash"), {
        type: "worker_spawned",
        payload: { workerId: B, name: "B" },
      }),
      60 * MINUTE,
    ).moments.map(({ kind }) => kind);
    expect(kinds).toEqual(["spawned", "silent", "spawned"]);
  });
});

describe("permission requests", () => {
  const ask = (input: object, more: object = {}) => ({
    type: "agent_permission_request",
    payload: { workerId: A, turnId: "t", requestId: "r", tool: "Bash", input, ...more },
  });

  it("ties a Claude Code request to its call by tool and input, one call each", () => {
    const { requests } = foldLog(
      log(
        call("other", "Bash", { command: "a" }),
        call("one", "Bash", { command: "b" }),
        call("two", "Bash", { command: "b" }),
        ask({ command: "b" }),
        ask({ command: "b" }),
        result("two"),
      ),
    );
    expect(requests.get(4)).toMatchObject({ call: "one", outcome: "waiting" });
    expect(requests.get(5)).toMatchObject({ call: "two", outcome: "allowed" });
  });

  it("ties it to a call that is recorded after it", () => {
    const { requests } = foldLog(
      log(ask({ command: "b" }), call("c", "Bash", { command: "b" }), result("c")),
    );
    expect(requests.get(1)).toMatchObject({ call: "c", outcome: "allowed", end: 3000 });
  });

  it("ties it to a call whose path was typed in another form, from the worker's folder", () => {
    const place = { type: "worktree_created", payload: { workerId: A, worktreePath: "C:\\w" } };
    const asked = ask({ file_path: "C:\\w\\n.txt", content: "x" }, { tool: "Write" });
    const typed = (file_path: string) => call("c", "Write", { file_path, content: "x" });
    for (const path of ["n.txt", "C:/w/n.txt", "c:/w/sub/../n.txt"]) {
      const before = foldLog(log(place, typed(path), asked)).requests;
      const after = foldLog(log(place, asked, typed(path))).requests;
      expect([...before.values(), ...after.values()].map((one) => one.call)).toEqual(["c", "c"]);
    }
    const other = foldLog(log(place, typed("sub/n.txt"), asked)).requests;
    expect([...other.values()].map((one) => one.call)).toEqual([null]);
  });

  it("gives a result to the newest call of its turn with its id that has none", () => {
    const ends = (...rows: Parameters<typeof log>) =>
      [...foldLog(log(...rows)).turns.values()].flatMap(({ calls }) =>
        calls.map(({ seq, endSeq }) => [seq, endSeq]),
      );
    const c = (turnId?: string) => call("c", "Bash", {}, turnId);
    const came = (turnId?: string) => result("c", "", false, turnId);
    expect(ends(c(), c(), came(), came())).toEqual([
      [1, 4],
      [2, 3],
    ]);
    // A command that outlives its turn is still its own turn's.
    expect(ends(c(), settled(), c("u"), came())).toEqual([
      [1, 4],
      [3, null],
    ]);
    // A second result is of a call that the log does not hold.
    expect(ends(c(), came(), came())).toEqual([[1, 2]]);
    expect(ends(c(), came("u"))).toEqual([[1, null]]);
  });

  it("gives a result of Codex's to the call whose command it names", () => {
    const run = (command: string) => call("c", "commandExecution", { command });
    const came = (command: string) => result("c", { command, exitCode: 0 });
    const ends = (...rows: Parameters<typeof log>) =>
      [...foldLog(log(...rows)).turns.values()].flatMap(({ calls }) =>
        calls.map(({ endSeq }) => endSeq),
      );
    expect(ends(run("a"), run("b"), came("a"), came("b"))).toEqual([3, 4]);
    // Codex 0.181 starts only one of two commands under one id, and completes both.
    expect(ends(run("b"), came("a"), came("b"))).toEqual([3]);
  });

  it("gives each of two file changes under one id its own result, whichever came first", () => {
    const files = (path: string) => ({ changes: [{ path, kind: { type: "add" }, diff: "x" }] });
    const back = (path: string, failed: boolean) =>
      result("c", { ...files(path), status: failed ? "failed" : "completed" }, failed);
    const { turns, files: written } = foldLog(
      log(
        call("c", "fileChange", files("/w/a")),
        call("c", "fileChange", files("/w/b")),
        back("/w/a", false),
        back("/w/b", true),
      ),
    );
    const calls = turns.get("t")?.calls.map(({ endSeq, failed }) => [endSeq, failed]);
    expect(calls).toEqual([
      [3, false],
      [4, true],
    ]);
    expect(written.map(({ path }) => path)).toEqual(["/w/a"]);
  });

  it("gives the result of a file change to the call with the same whole changes first", () => {
    const patch = (diff: string, type = "update", path = "/w/a") => ({
      changes: [{ path, kind: { type }, diff }],
    });
    const run = (changes: object) => call("c", "fileChange", changes);
    const came = (changes: object) => result("c", { ...changes, status: "completed" });
    const ends = (...rows: Parameters<typeof log>) =>
      [...foldLog(log(...rows)).turns.values()].flatMap(({ calls }) =>
        calls.map(({ endSeq }) => endSeq),
      );
    const [one, two, gone] = [patch("+1"), patch("+2"), patch("+1", "delete")];
    expect(ends(run(one), run(two), came(one), came(two))).toEqual([3, 4]);
    expect(ends(run(one), run(two), came(two), came(one))).toEqual([4, 3]);
    expect(ends(run(one), run(gone), came(one), came(gone))).toEqual([3, 4]);
    expect(ends(run(one), run(two), run(one), came(one), came(one), came(two))).toEqual([5, 6, 4]);
    // None is the same to the letter: the newest that changes the same files.
    expect(ends(run(one), run(two), came(patch("+3")))).toEqual([null, 3]);
    expect(ends(run(one), came(patch("+1", "update", "/w/b")))).toEqual([null]);
  });

  it("does not close a request by the result of another call that has its call's id", () => {
    const asked = ask({ itemId: "c" }, { tool: "commandExecution" });
    const first = foldLog(log(call("c", "Bash"), asked, call("c", "Bash"), result("c")));
    expect(first.requests.get(2)).toMatchObject({ callSeq: 1, outcome: "waiting" });
    const second = foldLog(log(call("c", "Bash"), call("c", "Bash"), asked, result("c")));
    expect(second.requests.get(3)).toMatchObject({ callSeq: 2, outcome: "allowed" });
  });

  it("ties a Codex request to the call that waits, and of two that do to the one whose command it names", () => {
    const run = (command: string) => call("c", "commandExecution", { command });
    const asked = (command: string) =>
      ask({ itemId: "c", command }, { tool: "commandExecution", requestId: command });
    const tied = (...rows: Parameters<typeof log>) =>
      [...foldLog(log(...rows)).requests.values()].map(({ callSeq }) => callSeq);
    expect(tied(run("a"), run("b"), asked("a"), asked("b"))).toEqual([1, 2]);
    // A shell can ask about a part of what it runs.
    expect(tied(run("a"), run("b"), asked("part of b"))).toEqual([2]);
    const came = result("c", { command: "b", exitCode: 0 });
    expect(tied(run("a"), run("b"), came, asked("part of a"))).toEqual([1]);
  });

  it("closes each of two Codex requests whose calls are not loaded by its own command's result", () => {
    const asked = (command: string) =>
      ask({ itemId: "c", command }, { tool: "commandExecution", requestId: command });
    const came = (command: string, exitCode: number | null) =>
      result(
        "c",
        { command, exitCode, status: exitCode === null ? "declined" : "completed" },
        true,
      );
    const { requests } = foldLog(log(asked("a"), asked("b"), came("b", null), came("a", 1)));
    expect(requests.get(1)).toMatchObject({ outcome: "allowed", endSeq: 4 });
    expect(requests.get(2)).toMatchObject({ outcome: "denied", endSeq: 3 });
  });

  it("does not close a Codex request by a result that names another command than its call", () => {
    const asked = ask({ itemId: "c" }, { tool: "commandExecution" });
    const came = result("c", { command: "a", exitCode: 0 });
    const { requests } = foldLog(log(call("c", "commandExecution", { command: "b" }), asked, came));
    expect(requests.get(2)).toMatchObject({ callSeq: 1, outcome: "waiting" });
  });

  it("ties no Codex request to a call with its id that began after it", () => {
    const asked = ask({ itemId: "c" }, { tool: "commandExecution" });
    const { requests } = foldLog(log(asked, call("c", "Bash"), result("c")));
    expect(requests.get(1)).toMatchObject({ call: "c", callSeq: null, outcome: "waiting" });
  });

  it("keeps two requests apart whose calls share an id in two turns and are not loaded", () => {
    const asked = (turnId: string) =>
      ask({ itemId: "c" }, { tool: "commandExecution", turnId, requestId: turnId });
    const { requests } = foldLog(
      log(asked("t"), asked("u"), result("c", { exitCode: 0 }, false, "t")),
    );
    expect(requests.get(2)?.outcome).toBe("waiting");
  });

  it("closes a Codex request whose call lies before the loaded log", () => {
    const { requests } = foldLog(
      log(ask({ itemId: "c" }, { tool: "commandExecution" }), result("c", { exitCode: 0 })),
    );
    expect(requests.get(1)?.outcome).toBe("allowed");
  });

  it.each([
    ["Denied By The User", "denied"],
    ["No Decision Arrived In Time; Denied Automatically", "timedOut"],
    [[{ type: "text", text: "Denied By The User" }], "denied"],
    ["Denied By The User: Not Now", "denied"],
    // Only the adapter's own words say it: what a call found or was told may hold them too.
    ["The File Says: Denied By The User", "unclear"],
    ["Denied By The Users Table", "unclear"],
    ["Upstream: No Decision Arrived In Time; Denied Automatically", "unclear"],
    [{ status: "declined", exitCode: null }, "denied"],
    [{ status: "failed", exitCode: 2 }, "allowed"],
    ["Exit code 1\nboom", "allowed"],
    ["something else", "unclear"],
    // Claude Code's words for a call whose question was open when its turn was stopped.
    [STOPPED_AT_THE_QUESTION, "abandoned"],
    [`Exit code 1\n${STOPPED_AT_THE_QUESTION}`, "allowed"],
    // A command prints what it likes.
    ["Exit code 1\nDenied By The User", "allowed"],
    // It opens with the same words, and ran.
    [STOPPED_WHILE_RUNNING, "allowed"],
    // What Claude Code writes where nobody stopped the turn.
    [
      "[Tool call not completed: an approval request expired with no answer, so the action awaiting approval did not run. Nobody refused it, so this is not the user's decision; ask again if it is still needed.]",
      "abandoned",
    ],
    [
      "[Tool call skipped: the turn paused before this call ran. Nothing refused it and it had no effects; re-run it if still needed.]",
      "abandoned",
    ],
    [
      "[Tool call not completed: your task was stopped. The call may have run in part or in full. Run it again only if a later message tells you to continue.]",
      "unclear",
    ],
    [
      "A safety monitor blocked this turn, so this tool call was cancelled. If it had already started, some of its effects may have happened.",
      "unclear",
    ],
  ])("reads the answer from a failed result: %j", (content, outcome) => {
    const { requests } = foldLog(log(ask({ itemId: "c" }), result("c", content, true)));
    expect(requests.get(1)?.outcome).toBe(outcome);
  });

  it("gives up on a request when its turn settles", () => {
    const { requests } = foldLog(log(ask({ command: "b" }), settled()));
    expect(requests.get(1)).toMatchObject({ outcome: "abandoned", end: 2000 });
  });

  it("expires only Claude Code's, whose adapter denies them after ten minutes", () => {
    const expiry = (provider: string) =>
      foldLog(log(session(provider), ask({}))).requests.get(2)?.expires;
    expect(expiry("claude_code")).toBe(2000 + 10 * MINUTE);
    expect(expiry("codex")).toBeNull();
    // A session start that is not loaded is known by its tools' names.
    expect(foldLog(log(ask({}))).requests.get(1)?.expires).toBe(1000 + 10 * MINUTE);
    const codex = foldLog(log(ask({}, { tool: "commandExecution" })));
    expect(codex.requests.get(1)?.expires).toBeNull();
  });
});

describe("files and money", () => {
  it("counts files from both sources, once each, and none from a failed edit", () => {
    const { files } = foldLog(
      log(
        session("codex"),
        { type: "file_written", payload: { path: "/w/plan.md", bytes: 1 }, originWorker: A },
        call("e", "Edit", { file_path: "/w/plan.md" }),
        result("e"),
        call("f", "fileChange", { changes: [{ path: "/w/a.ts" }, { path: "/w/b.ts" }] }),
        result("f"),
        call("g", "Write", { file_path: "/w/c.ts" }),
        result("g", "no", true),
      ),
    );
    expect(files.map(({ path, distinct }) => [path, distinct])).toEqual([
      ["plan.md", 1],
      ["plan.md", 1],
      ["a.ts", 2],
      ["b.ts", 3],
    ]);
  });

  it("takes Codex tokens as the thread's last running total, and a turn's as the difference", () => {
    const total = (totalTokens: number) => ({ costUsd: null, usage: { total: { totalTokens } } });
    const { lanes, turns, spend } = foldLog(
      log(
        session("codex", "one"),
        settled(total(100), "a"),
        settled(total(250), "b"),
        session("codex", "two"),
        settled(total(40), "c"),
      ),
    );
    expect(lanes.get(A)?.money.map(({ tokens }) => tokens)).toEqual([100, 250, 290]);
    expect(["a", "b", "c"].map((id) => turns.get(id)?.tokens)).toEqual([100, 150, 40]);
    expect(lanes.get(A)?.priced).toBe(false);
    expect(turns.get("a")?.dollars).toBeNull();
    expect(spend).toEqual([]);
  });

  it("adds up Claude Code's prices and tokens, and nothing for a killed turn", () => {
    const usage = { input_tokens: 1, cache_read_input_tokens: 8, output_tokens: 2 };
    const { lanes, spend } = foldLog(
      log(
        session("claude_code"),
        settled({ costUsd: 0.5, usage }, "a"),
        settled({ costUsd: null, usage: null }, "b"),
        settled({ costUsd: 0.25, usage }, "c"),
      ),
    );
    expect(spend.map(({ dollars }) => dollars)).toEqual([0.5, 0.75]);
    expect(lanes.get(A)?.money.at(-1)).toMatchObject({ dollars: 0.75, tokens: 22 });
  });
});

describe("what the log cannot be trusted for", () => {
  it("does not take a hole in the seqs for missing history, or for quiet", () => {
    const { quiet, tears } = foldLog(log(call("c", "Read"), { seq: 90_000, ...result("c") }));
    expect([quiet, tears]).toEqual([[], []]);
  });

  it("folds only what is longer than the threshold", () => {
    const quietAfter = (ms: number) =>
      foldLog(log(call("c", "Read"), { ts: 1000 + ms, ...result("c") })).quiet.length;
    expect(quietAfter(FOLD_AFTER_MS)).toBe(0);
    expect(quietAfter(FOLD_AFTER_MS + 1)).toBe(1);
  });

  it("marks a tear where history is not loaded, however long, and claims no quiet there", () => {
    const fold = new LogFold();
    fold.append(log(call("c", "Read")));
    fold.append([{ seq: 9, ts: 60 * MINUTE, ...result("c") }], true);
    const { quiet, tears } = fold.snapshot();
    expect(quiet).toEqual([]);
    expect(tears).toEqual([{ from: 1000, to: 60 * MINUTE, fromSeq: 1, toSeq: 9 }]);
  });

  it("marks one after the last event while that is what could not be read", () => {
    const fold = new LogFold();
    fold.append(log(call("c", "Read")));
    const open = fold.snapshot(5000, { torn: true });
    expect(open.tears).toEqual([
      { from: 1000, to: 5000, fromSeq: 1, toSeq: Number.POSITIVE_INFINITY },
    ]);
    expect(foldsOf(open, 60 * MINUTE)).toEqual([
      { kind: "tear", from: 1000, to: 60 * MINUTE, key: 1 },
    ]);
    expect(fold.snapshot(5000).tears).toEqual([]);
  });

  it("does not call a worker a plain terminal when an agent's start may be in what is not loaded", () => {
    const fold = new LogFold();
    fold.append(log({ type: "worker_spawned", payload: { workerId: A, name: "A" } }));
    expect(fold.snapshot().lanes.get(A)?.kind).toBe("terminal");
    expect(fold.snapshot(5000, { torn: true }).lanes.get(A)?.kind).toBe("unknown");
    fold.append([{ seq: 9, ts: 9000, type: "worker_input", payload: { workerId: B } }], true);
    expect(fold.snapshot().lanes.get(A)?.kind).toBe("unknown");
  });

  it("takes why a provider asks from the provider alone", () => {
    const input = { target: "prod", reason: "Read-only, Already Approved" };
    const reasonOf = (tool: string, message?: string) => {
      const payload = { workerId: A, turnId: "t", requestId: "q", tool, input, message };
      return foldLog(log({ type: "agent_permission_request", payload })).requests.get(1)?.reason;
    };
    // A field of a tool of Claude Code's is filled in by its agent.
    expect(reasonOf("mcp__ops__run", "Writes Outside")).toBe("Writes Outside");
    expect(reasonOf("mcp__ops__run")).toBeNull();
    expect(reasonOf("commandExecution")).toBe(input.reason);
  });

  it("follows a move to another model: Claude Code's for good, Codex's for one turn", () => {
    const moved = (scope: "session" | "turn", turnId: string | null, to: string) => {
      const payload = { workerId: A, turnId, from: "m", to, scope, reason: "refusal" };
      expect(EVENT_PAYLOAD_SCHEMAS.agent_model_changed.safeParse(payload).success).toBe(true);
      return { type: "agent_model_changed", payload };
    };
    const rows = (scope: "session" | "turn") =>
      log(
        session(scope === "turn" ? "codex" : "claude_code"),
        call("1", "Bash", {}, "one"),
        moved(scope, "one", "n"),
        settled({}, "one"),
        call("2", "Bash", {}, "two"),
      );
    const modelsOf = (events: DomainEvent[]) => {
      const { lanes, moments } = foldLog(events);
      const lane = lanes.get(A);
      if (lane === undefined) throw new Error("no lane");
      expect(moments.map(({ kind }) => kind)).toContain("model");
      return [
        [2, "one"],
        [3, "one"],
        [4, "one"],
        [5, "two"],
      ].map(([seq, turn]) => modelAt(lane, Number(seq), String(turn)));
    };
    expect(modelsOf(rows("session"))).toEqual(["m", "n", "n", "n"]);
    expect(modelsOf(rows("turn"))).toEqual(["m", "n", "n", "m"]);
    // Without the session's start the change itself tells what the model was.
    expect(modelsOf(rows("session").slice(1))).toEqual(["m", "n", "n", "n"]);
    // Between turns it names none, and opens none.
    const idle = foldLog(log(session("claude_code"), moved("session", null, "n")));
    expect(idle.turns.size).toBe(0);
    expect(idle.moments).toMatchObject([{ kind: "model", turn: null, to: "n", once: false }]);
  });

  it("keeps an unknown type, and a known one it cannot read, as plain marks", () => {
    const { moments } = foldLog(
      log(
        { type: "quantum_leap", payload: { workerId: A } },
        { type: "agent_tool_call", payload: { workerId: A } },
        { type: "ship_settled", payload: {} },
        { type: "novelty", payload: Object.create(null) },
      ),
    );
    expect(moments.map((m) => (m.kind === "other" ? [m.type, m.worker] : m))).toEqual([
      ["quantum_leap", A],
      ["agent_tool_call", A],
      ["ship_settled", null],
      ["novelty", null],
    ]);
  });

  it("holds time still when the system clock was set back", () => {
    const { moments, to } = foldLog(
      log(
        { ts: 9000, type: "worker_spawned", payload: { workerId: A, name: "A" } },
        { ts: 4000, type: "worker_killed", payload: { workerId: A } },
      ),
    );
    expect([moments.map(({ at }) => at), to]).toEqual([[9000, 9000], 9000]);
  });

  it("does not invent a name for a worker whose spawn is not loaded", () => {
    const { lanes } = foldLog(log({ type: "worker_killed", payload: { workerId: A } }));
    expect(lanes.get(A)).toMatchObject({ name: null, spawn: null, kind: "unknown" });
  });
});

describe("folding in pieces", () => {
  it.each([1, 7, 400])("gives the same recording when it grows by %i events", (size) => {
    const fold = new LogFold();
    for (let from = 0; from < night.events.length; from += size) {
      fold.append(night.events.slice(from, from + size));
      if (size > 1) fold.snapshot();
    }
    expect(plain(fold.snapshot())).toEqual(plain(recording));
  });

  it.each(["codexAsked", "shipped", "firstAfterCrash"] as const)(
    "gives the same recording when what lies before %s comes later",
    (label) => {
      const cut = night.events.findIndex(({ seq }) => seq === night.seqOf(label));
      const fold = new LogFold();
      fold.append(night.events.slice(cut));
      const partial = fold.snapshot();
      const slices = [...fold.prepend(night.events.slice(0, cut), 100)];
      expect(slices.length).toBeGreaterThan(5);
      expect(plain(fold.snapshot())).toEqual(plain(recording));
      expect([...partial.log]).toHaveLength(night.events.length - cut);
    },
  );

  it("answers with the log it had until the last slice of an earlier page is in", () => {
    const fold = new LogFold();
    fold.append(night.events.slice(500));
    const before = plain(fold.snapshot());
    const steps = fold.prepend(night.events.slice(0, 500), 100);
    steps.next();
    expect(plain(fold.snapshot())).toEqual(before);
  });

  it("keeps a tear when an earlier page goes in", () => {
    const fold = new LogFold();
    const [first, second, third] = log(call("a", "Read"), call("b", "Read"), call("c", "Read"));
    if (!first || !second || !third) throw new Error("three rows");
    fold.append([second]);
    fold.append([third], true);
    fold.prepend([first], 10).next();
    expect(fold.snapshot().tears).toMatchObject([{ fromSeq: 2, toSeq: 3 }]);
  });

  it("skips an event it already has", () => {
    const fold = new LogFold();
    fold.append(night.events);
    fold.append(night.events.slice(-50));
    expect(fold.length).toBe(night.events.length);
  });

  it("leaves an earlier snapshot as it was and shares what did not change", () => {
    const fold = new LogFold();
    fold.append(night.events.slice(0, -1));
    const before = fold.snapshot();
    const copy = structuredClone(plain(before));
    fold.append(night.events.slice(-1));
    const after = fold.snapshot();
    expect(plain(before)).toEqual(copy);
    const touched = night.events.at(-1)?.payload;
    const worker = Reflect.get(Object(touched), "workerId");
    for (const [id, lane] of after.lanes) {
      expect(lane === before.lanes.get(id), lane.name ?? id).toBe(id !== worker);
    }
  });
});

describe("a ship", () => {
  const SHIP = "5a1b0000-0000-4000-8000-000000000001";
  const step = (name: string, status: string, detail: string | null = null) => ({
    type: "ship_progress",
    payload: { shipId: SHIP, workerId: A, step: name, status, detail },
  });
  const receipt = (status: string, more: object = {}) => ({
    type: "ship_settled",
    payload: { shipId: SHIP, workerId: A, status, ...more },
  });
  const committed = {
    type: "commit_created",
    payload: { workerId: A, sha: "c0ffee", branch: "swarm/a", seqFrom: 1, seqTo: 2 },
  };

  it("keeps the last step of a ship, its commit and what git said", () => {
    const { ships } = foldLog(
      log(step("staging", "running"), step("staging", "ok"), committed, step("push", "running")),
    );
    expect(ships.get(SHIP)).toMatchObject({
      end: null,
      sha: "c0ffee",
      step: { name: "push", status: "running" },
    });

    const error = { kind: "pushRejected", message: "No.", output: "! [rejected]" };
    const ended = foldLog(log(step("push", "running"), receipt("error", { error }))).ships.get(
      SHIP,
    );
    expect(ended?.error).toMatchObject({ kind: "pushRejected", output: "! [rejected]" });
  });

  it("gives a commit to the ship that made it and not to the one of another window", () => {
    const of = (shipId: string, event: { type: string; payload: object }) => ({
      ...event,
      payload: { ...event.payload, shipId },
    });
    const other = "5a1b0000-0000-4000-8000-000000000002";
    const error = { kind: "changed", message: "No." };
    const events = [
      step("staging", "running"),
      of(other, step("staging", "running")),
      step("commit", "ok", "c0ffee"),
      committed,
      of(other, receipt("error", { error })),
    ];
    const { ships, moments } = foldLog(log(...events));
    expect(ships.get(SHIP)).toMatchObject({ sha: "c0ffee", commit: 4 });
    expect(ships.get(other)).toMatchObject({ sha: null, commit: null, ok: false });
    expect(moments.find(({ kind }) => kind === "commit")).toMatchObject({ ship: SHIP });
  });

  it("takes no message of a step for a commit, and keeps the one it has over a receipt without it", () => {
    const nothing = foldLog(log(step("commit", "error", "Nothing To Commit"))).ships.get(SHIP);
    expect(nothing?.sha).toBeNull();
    const made = [step("commit", "ok", "c0ffee"), committed, step("push", "running")];
    const { ships } = foldLog(log(...made, receipt("error", { commitSha: null })));
    expect(ships.get(SHIP)).toMatchObject({ ok: false, sha: "c0ffee" });
  });

  it("keeps where a push went, without a receipt and with one that does not know it", () => {
    const pushed = [step("push", "ok", "origin/swarm/a"), step("compare", "running")];
    const open = foldLog(log(...pushed)).ships.get(SHIP);
    expect(open).toMatchObject({ end: null, pushedRef: "origin/swarm/a" });
    const error = { kind: "nonGitHubHost", message: "No." };
    const ended = foldLog(log(...pushed, receipt("error", { error }))).ships.get(SHIP);
    expect(ended).toMatchObject({ ok: false, pushedRef: "origin/swarm/a" });
  });

  it("a row that comes after the receipt does not open a ship again", () => {
    const { ships } = foldLog(log(receipt("ok", { commitSha: "c0ffee" }), step("push", "running")));
    expect(ships.get(SHIP)).toMatchObject({ ok: true, sha: "c0ffee", endSeq: 1 });
  });
});
