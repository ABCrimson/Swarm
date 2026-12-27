// The swarm at an instant, checked against the recorded night's own clock.

import { describe, expect, it } from "vitest";
import type { DomainEvent } from "#lib/event-bus";
import { asOf, type LiveWorkers, momentOf } from "#lib/recorder/as-of";
import { answered } from "#lib/recorder/digest";
import { foldLog, SILENT_AFTER_MS } from "#lib/recorder/recording";
import { type NightMoment, type NightWorker, nightTime, recordedNight } from "#test/recorded-night";

const night = recordedNight();
const recording = foldLog(night.events);
const seqOf = (label: NightMoment) => night.seqOf(label);

/** One worker at a clock reading, or right after an event. */
function worker(name: NightWorker, point: string | number, live: LiveWorkers = null) {
  const at = typeof point === "string" ? { at: nightTime(point) } : { seq: point };
  const found = asOf(recording, at, live).lanes.find(({ lane }) => lane.id === night.workers[name]);
  if (found === undefined) throw new Error(`no lane for ${name}`);
  return found;
}

describe("asOf", () => {
  it.each<[string, NightWorker, string, string, string | null]>([
    ["before its spawn", "Invoice PDF", "03:00:00", "notStarted", null],
    ["in a turn", "API Pagination", "22:50:00", "working", "22:48:00"],
    ["before a turn's first event", "Flaky Ledger Test", "23:10:00", "working", "23:08:00"],
    ["between turns", "Flaky Ledger Test", "23:14:00", "idle", "23:13:08"],
    ["during the long wait", "CSV Importer", "01:23:00", "waiting", "00:31:09.030"],
    ["after the crash", "CSV Importer", "04:00:00", "silent", "02:40:12"],
    ["long after its last turn", "API Pagination", "02:00:00", "lastHeard", "00:19:00"],
    ["a chat turn at work", "Night Desk", "22:13:35", "working", "22:13:10"],
    ["a chat turn past its last effect", "Night Desk", "22:20:00", "lastHeard", "22:13:50"],
    ["a plain terminal", "Soak Test", "23:00:00", "terminal", "22:13:34"],
    ["a killed worker", "Rate Limiter", "00:13:00", "ended", "00:12:39.820"],
    ["an exited shell", "Soak Test", "00:25:00", "ended", "00:24:12"],
    ["still waiting at the end", "Search Index", "07:00:00", "waiting", "06:41:17.030"],
  ])("%s: %s at %s is %s", (_, name, clock, state, since) => {
    const found = worker(name, clock);
    expect(found.state).toBe(state);
    expect("since" in found ? found.since : null).toBe(since === null ? null : nightTime(since));
  });

  it("counts who works and who waits, and what had been written and spent", () => {
    const quiet = asOf(recording, { at: nightTime("01:23:00") });
    expect(quiet).toMatchObject({ waiting: 1, working: 0 });
    const end = asOf(recording, { at: recording.to });
    expect(end.dollars).toBeCloseTo(recording.spend.at(-1)?.dollars ?? 0);
    expect(end.files).toBe(new Set(recording.files.map(({ file }) => file)).size);
    expect(quiet.dollars).toBeLessThan(end.dollars);
    expect(quiet.files).toBeLessThan(end.files);
  });

  it("adds a worker's money up to that instant only", () => {
    const before = worker("Flaky Ledger Test", seqOf("failed") - 1);
    const after = worker("Flaky Ledger Test", seqOf("failed"));
    expect(after.dollars - before.dollars).toBeCloseTo(0.5);
    expect(worker("CSV Importer", "07:00:00")).toMatchObject({ dollars: 0 });
    expect(worker("CSV Importer", "07:00:00").tokens).toBeGreaterThan(0);
  });

  it("names the call that is known to have begun, and not one that may wait behind it", () => {
    const event = (seq: number, type: string, payload: object): DomainEvent => ({
      seq,
      ts: seq * 1000,
      type,
      payload: { workerId: "a", turnId: "t", ...payload },
    });
    const calls = (seq: number, id: string, name: string, input: object) =>
      event(seq, "agent_tool_call", { toolUseId: id, name, input });
    const log = foldLog([
      calls(1, "1", "Bash", { command: "sleep 8" }),
      calls(2, "2", "Bash", { command: "rm -rf old" }),
      event(3, "agent_tool_result", { toolUseId: "1", content: "" }),
      calls(4, "3", "Read", { file_path: "a" }),
    ]);
    const calledAt = (seq: number) => {
      const [lane] = asOf(log, { seq }).lanes;
      return lane?.state === "working" ? lane.call?.id : null;
    };
    expect([1, 2, 3, 4].map(calledAt)).toEqual(["1", "1", "2", "2"]);
  });

  it("names a call until its question comes, and once that was answered", () => {
    const event = (seq: number, type: string, payload: object): DomainEvent => ({
      seq,
      ts: seq * 1000,
      type,
      payload: { workerId: "a", turnId: "t", ...payload },
    });
    const input = { command: "rm -rf old" };
    const log = foldLog([
      event(1, "agent_tool_call", { toolUseId: "1", name: "Bash", input }),
      event(2, "agent_permission_request", { requestId: "q", tool: "Bash", input }),
    ]);
    expect(asOf(log, { seq: 1 }).lanes[0]).toMatchObject({ state: "working", call: { id: "1" } });
    expect(asOf(log, { seq: 2 }).lanes[0]?.state).toBe("waiting");
    // A chat of this window answered it: the log does not say so yet.
    const here = answered(log, [new Map([[2, 2000]])]);
    expect(asOf(here, { seq: 2 }).lanes[0]).toMatchObject({ state: "working", call: { id: "1" } });
  });

  it("names a call that was asked about again, whatever was answered then", () => {
    const event = (seq: number, type: string, payload: object): DomainEvent => ({
      seq,
      ts: seq * 1000,
      type,
      payload: { workerId: "a", turnId: "t", ...payload },
    });
    const input = { command: "touch a", itemId: "1" };
    const asks = { tool: "commandExecution", input };
    const log = foldLog([
      event(1, "agent_tool_call", { toolUseId: "1", name: "commandExecution", input }),
      event(2, "agent_permission_request", { requestId: "q", ...asks }),
      event(3, "agent_permission_resolved", { requestId: "q", by: "user", decision: "allow" }),
      event(4, "agent_permission_request", { requestId: "r", ...asks }),
      event(5, "agent_permission_resolved", { requestId: "r", by: "user", decision: "deny" }),
    ]);
    for (const seq of [3, 5]) {
      expect(asOf(log, { seq }).lanes[0]).toMatchObject({ state: "working", call: { id: "1" } });
    }
  });

  it("names the call that goes on, not the one with its id that was denied", () => {
    const event = (seq: number, type: string, payload: object): DomainEvent => ({
      seq,
      ts: seq * 1000,
      type,
      payload: { workerId: "a", turnId: "t", ...payload },
    });
    const tool = "commandExecution";
    const called = (seq: number, command: string) =>
      event(seq, "agent_tool_call", { toolUseId: "c", name: tool, input: { command } });
    for (const [command, goesOn] of [
      ["a", 2],
      ["b", 1],
    ] as const) {
      const input = { itemId: "c", command };
      const log = foldLog([
        called(1, "a"),
        called(2, "b"),
        event(3, "agent_permission_request", { requestId: "q", tool, input }),
        event(4, "agent_permission_resolved", { requestId: "q", by: "user", decision: "deny" }),
      ]);
      const [lane] = asOf(log, { seq: 4 }).lanes;
      expect(lane).toMatchObject({ state: "working", call: { seq: goesOn } });
    }
  });

  it("names a patch that Codex asked to try again outside its sandbox until its result comes", () => {
    const patch = (path: string) => ({ changes: [{ path, kind: { type: "add" }, diff: "x" }] });
    const [a, b] = [patch("/w/a"), patch("/w/b")];
    const tool = "fileChange";
    const calledAt = (last: number, ...rows: readonly (readonly [string, object])[]) => {
      const log = foldLog(
        rows.map(([type, payload], index) => ({
          seq: index + 1,
          ts: index * 1000,
          type: `agent_${type}`,
          payload: { workerId: "a", turnId: "t", toolUseId: "c", requestId: "q", ...payload },
        })),
      );
      const [lane] = asOf(log, { seq: last }).lanes;
      return lane?.state === "working" ? (lane.call?.seq ?? null) : lane?.state;
    };
    const asks = (reason: string | null, input: object = {}) =>
      ["permission_request", { tool, input: { itemId: "c", reason, ...input } }] as const;
    const denied = ["permission_resolved", { by: "user", decision: "deny" }] as const;
    const called = (input: object) => ["tool_call", { name: tool, input }] as const;
    const back = ["tool_result", { isError: true, content: { ...a, status: "declined" } }] as const;
    const again = [called(a), asks("Retry?", a), denied, back] as const;
    expect([1, 2, 3, 4].map((seq) => calledAt(seq, ...again))).toEqual([1, "waiting", 1, null]);
    // One that was denied at its first question never began.
    expect(calledAt(3, called(a), asks(null, a), denied, back)).toBeNull();
    // Nobody knows which of two that differ was asked about: one that was asked to be tried again had begun.
    expect(calledAt(4, called(a), called(b), asks(null), denied)).toBeNull();
    expect(calledAt(4, called(a), called(b), asks("Retry?"), denied)).toBe(2);
  });

  it("tells apart events that share a time when asked by seq", () => {
    expect(worker("Rate Limiter", seqOf("killed") - 1).state).toBe("agentGone");
    expect(worker("Rate Limiter", seqOf("killed")).state).toBe("ended");
  });

  it("names the action in progress", () => {
    // The first of three that were asked for at once: of the others nobody knows that they have begun.
    const found = worker("API Pagination", "22:49:32");
    expect(found.state === "working" && found.call?.input).toMatchObject({
      description: "Find callers that still pass an offset",
    });
  });

  it.each<[NightWorker, string, string, number | null]>([
    ["Search Index", "07:00:00", "asked", seqOf("stillWaiting")],
    ["CSV Importer", "04:00:00", "silent", seqOf("lastBeforeCrash")],
    ["Rate Limiter", "00:13:00", "killed", seqOf("killed")],
    ["Soak Test", "00:25:00", "exited", seqOf("shellExited")],
    ["Flaky Ledger Test", "23:14:00", "failed", seqOf("failed")],
    ["Soak Test", "23:00:00", "spawned", seqOf("spawnedByTool")],
    ["Night Desk", "22:13:35", "chat", seqOf("chatStarted")],
  ])("explains %s at %s by its %s mark", (name, clock, kind, seq) => {
    expect(worker(name, clock).explains).toMatchObject({ kind, seq });
  });

  it("explains a running turn by its start, never by an end still to come", () => {
    expect(worker("API Pagination", "22:50:00").explains).toMatchObject({
      kind: "running",
      at: nightTime("22:48:00"),
    });
  });

  it("names who killed a worker", () => {
    const found = worker("Rate Limiter", "00:13:00");
    expect(found.state === "ended" && found.end).toMatchObject({
      how: "killed",
      by: night.workers["Night Desk"],
    });
  });

  it("has nothing to say before the first event", () => {
    const before = asOf(recording, { at: recording.from - 1 });
    expect(before).toMatchObject({ seq: -1, waiting: 0, working: 0, dollars: 0, files: 0 });
    expect(new Set(before.lanes.map(({ state }) => state))).toEqual(new Set(["notStarted"]));
    expect(asOf(foldLog([]), { at: 5 }).lanes).toEqual([]);
  });

  it("lets waits grow and turns fall silent past the last event", () => {
    const late = asOf(recording, { at: recording.to + 60 * 60_000 });
    expect(late.waiting).toBe(1);
    expect(late.lanes.some(({ state }) => state === "idle")).toBe(false);
  });

  it("does not claim that a worker with an unloaded spawn had not started", () => {
    const cut = foldLog(night.events.slice(400));
    const states = asOf(cut, { at: cut.from - 1 }).lanes.map(({ state }) => state);
    expect(states).toContain("unknown");
  });
});

describe("a request nobody can answer any more", () => {
  const A = "00000000-0000-4000-8000-00000000000a";
  const agent = (provider: string): DomainEvent[] => [
    { seq: 1, ts: 0, type: "worker_spawned", payload: { workerId: A, name: "A" } },
    { seq: 2, ts: 0, type: "agent_session_started", payload: { workerId: A, provider } },
    {
      seq: 3,
      ts: 1000,
      type: "agent_permission_request",
      payload: { workerId: A, turnId: "t", requestId: "r", tool: "Bash", input: {} },
    },
  ];
  const state = (provider: string, at: number, live: LiveWorkers = null) =>
    asOf(foldLog(agent(provider)), { at }, live).lanes[0]?.state;

  it("waits on for as long as it takes while its worker lives", () => {
    expect(state("codex", 24 * 3_600_000, new Set([A]))).toBe("waiting");
  });

  it("stops waiting once a worker that no longer exists counts as silent", () => {
    expect(state("codex", 1000 + SILENT_AFTER_MS, new Set())).toBe("waiting");
    expect(state("codex", 1001 + SILENT_AFTER_MS, new Set())).toBe("silent");
  });

  it("stops waiting when Claude Code's adapter has denied it", () => {
    expect(state("claude_code", 1000 + 10 * 60_000 - 1)).toBe("waiting");
    expect(state("claude_code", 1000 + 10 * 60_000)).toBe("working");
  });
});

describe("momentOf", () => {
  it("finds a mark by its seq, and nothing for an event without one", () => {
    expect(momentOf(recording, seqOf("shipped"))?.kind).toBe("shipped");
    expect(momentOf(recording, seqOf("codexAnswered"))).toBeNull();
    expect(momentOf(recording, 1)).toBeNull();
    expect(momentOf(recording, Number.MAX_SAFE_INTEGER)).toBeNull();
  });
});
