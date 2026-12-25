// The counts of an interval, what still needs a person, and one part of the swarm.

import { describe, expect, it } from "vitest";
import type { DomainEvent } from "#lib/event-bus";
import { digest, named, narrow, needs } from "#lib/recorder/digest";
import { foldLog, LogFold } from "#lib/recorder/recording";
import { thread } from "#lib/recorder/thread";
import { nightTime, recordedNight } from "#test/recorded-night";

const night = recordedNight();
const recording = foldLog(night.events);
const { workers } = night;
const nameOf = (id: string | null) => recording.lanes.get(id ?? "")?.name;

describe("digest", () => {
  it("counts the whole night", () => {
    const all = digest(recording, recording.from);
    const settled = night.events.filter(({ type }) => type === "agent_turn_settled");
    expect(all.finished.length + all.unfinished.length).toBe(settled.length + 1);
    expect(all.unfinished.map(({ kind }) => kind)).toEqual([
      "failed",
      "interrupted",
      "cut",
      "silent",
      "interrupted",
    ]);
    expect(all.asked).toHaveLength(4);
    expect(all.commits.map(({ seq }) => seq)).toEqual([
      night.seqOf("goodCommit"),
      night.seqOf("badCommit"),
    ]);
    expect(all.shipped.map(({ seq }) => seq)).toEqual([night.seqOf("shipped")]);
    expect(all.shipFailed.map(({ seq }) => seq)).toEqual([night.seqOf("pushRejected")]);
    expect(all.dollars).toBeCloseTo(recording.spend.at(-1)?.dollars ?? 0);
    expect(all.unpriced).toEqual(["codex"]);
  });

  it("counts only what lies in the interval", () => {
    const quiet = digest(recording, nightTime("00:32:00"), nightTime("02:20:00"));
    const { finished, unfinished, asked, commits, dollars } = quiet;
    expect([finished, unfinished, asked, commits, dollars]).toEqual([[], [], [], [], 0]);
    const morning = digest(recording, nightTime("05:00:00"));
    expect(morning.unfinished.map(({ seq }) => seq)).toEqual([night.seqOf("codexInterrupted")]);
    expect(morning.shipped).toEqual([]);
    expect(morning.to).toBe(recording.now);
  });
});

describe("needs", () => {
  it("names what waits on a person, then the rest worst first", () => {
    const { waiting, others } = needs(recording);
    expect(waiting.map(({ request }) => request.seq)).toEqual([night.seqOf("stillWaiting")]);
    expect(others.map(({ kind, moment }) => [kind, nameOf(moment.worker)])).toEqual([
      ["shipFailed", "Invoice PDF"],
      ["silent", "CSV Importer"],
      ["exited", "Soak Test"],
      ["killedWithWork", "Rate Limiter"],
    ]);
  });

  it("does not count a denial that was already decided, or an answered request", () => {
    const seqs = needs(recording).waiting.map(({ moment }) => moment.seq);
    expect(seqs).not.toContain(night.seqOf("alreadyDenied"));
    expect(seqs).not.toContain(night.seqOf("codexAsked"));
  });

  it("does not wait on a worker that no longer exists", () => {
    const at = recording.to + 60 * 60_000;
    expect(needs(recording, { at }).waiting).toHaveLength(1);
    expect(needs(recording, { at, live: new Set() }).waiting).toEqual([]);
  });

  const A = "00000000-0000-4000-8000-00000000000a";
  const row = (seq: number, type: string, more: object): DomainEvent => ({
    seq,
    ts: seq * 1000,
    type,
    payload: { workerId: A, ...more },
  });
  const kinds = (...rows: DomainEvent[]) => needs(foldLog(rows)).others.map(({ kind }) => kind);

  it("still names a request of an agent whose shell has exited", () => {
    const start = (provider: string) =>
      row(1, "agent_session_started", { provider, sessionKey: "s", capabilities: {} });
    const ask = (seq: number) =>
      row(seq, "agent_permission_request", {
        turnId: "t",
        requestId: "r",
        tool: "Bash",
        input: {},
      });
    const exit = (seq: number) => row(seq, "worker_state", { state: "error" });
    for (const provider of ["claude_code", "codex"]) {
      for (const rows of [
        [ask(2), exit(3)],
        [exit(2), ask(3)],
      ]) {
        const { waiting, others } = needs(foldLog([start(provider), ...rows]));
        expect(waiting).toHaveLength(1);
        expect(others).toEqual([]);
      }
    }
  });

  it.each([
    ["claude_code", "Bash", { command: "pnpm migrate" }],
    ["codex", "commandExecution", { itemId: "c", command: "pnpm migrate" }],
  ])(
    "names a request of an agent that was first heard after its shell's exit: %s",
    (provider, tool, input) => {
      const spawned = { name: "Probe" };
      const started = { provider, sessionKey: "s", capabilities: {} };
      const asks = { turnId: "t", requestId: "r", tool, input };
      const calls = { turnId: "t", toolUseId: "c", name: tool, input };
      const exit = { state: "error" };
      for (const rows of [
        // The shell dies while the agent is still being started.
        [
          row(1, "worker_spawned", spawned),
          row(2, "worker_state", exit),
          row(3, "agent_session_started", started),
          row(4, "agent_permission_request", asks),
        ],
        // The agent's start lies before what is loaded.
        [
          row(1, "worker_state", exit),
          row(2, "agent_tool_call", calls),
          row(3, "agent_permission_request", asks),
        ],
      ]) {
        const { waiting, others } = needs(foldLog(rows));
        expect(waiting).toHaveLength(1);
        expect(others).toEqual([]);
      }
    },
  );

  it("puts what happened since the person left before what is older, whatever its kind", () => {
    const HOUR = 3_600_000;
    const by = (workerId: string, seq: number, hours: number, type: string, more: object) => ({
      ...row(seq, type, { workerId, ...more }),
      ts: hours * HOUR,
    });
    // Two nights, each with an "Invoice PDF" that could not ship; the second also has a crash.
    const log = [
      by("a", 1, 1, "worker_spawned", { name: "Invoice PDF" }),
      by("a", 2, 1, "ship_settled", { shipId: "a", status: "error" }),
      by("b", 3, 25, "worker_spawned", { name: "Invoice PDF" }),
      by("b", 4, 25, "ship_settled", { shipId: "b", status: "error" }),
      by("c", 5, 25.5, "worker_state", { state: "error" }),
    ];
    const list = (since?: number) =>
      needs(foldLog(log), since === undefined ? {} : { since }).others.map((need) => [
        need.moment.seq,
        need.older,
      ]);
    // Without a time that the person left, the newest night is what is new.
    expect(list()).toEqual([
      [4, false],
      [5, false],
      [2, true],
    ]);
    expect(list(0)).toEqual([
      [4, false],
      [2, false],
      [5, false],
    ]);
    expect(list(26 * HOUR).map(([, older]) => older)).toEqual([true, true, true]);
  });

  it("lets go of a failure once a later attempt made it good", () => {
    const failedShip = row(1, "ship_settled", { shipId: "a", status: "error" });
    expect(kinds(failedShip)).toEqual(["shipFailed"]);
    expect(kinds(failedShip, row(2, "ship_settled", { shipId: "b", status: "ok" }))).toEqual([]);
    const turn = { status: "error", error: "Boom", durationMs: 1 };
    const failedTurn = row(1, "agent_turn_settled", { turnId: "a", ...turn });
    expect(kinds(failedTurn)).toEqual(["turnFailed"]);
    const next = { turnId: "b", status: "ok", durationMs: 1 };
    expect(kinds(failedTurn, row(2, "agent_turn_settled", next))).toEqual([]);
  });

  it("asks nothing about a worker killed with nothing to lose, or killed after its shell exited", () => {
    const exited = row(1, "worker_state", { state: "error" });
    expect(kinds(exited)).toEqual(["exited"]);
    expect(kinds(exited, row(2, "worker_killed", {}))).toEqual([]);
  });
});

describe("narrow", () => {
  const some = new Set([workers["Rate Limiter"], workers["CSV Importer"]]);
  const part = narrow(recording, some);

  it("keeps the lanes, marks, files and money of some workers", () => {
    expect([...part.lanes.keys()]).toEqual([workers["CSV Importer"], workers["Rate Limiter"]]);
    expect(new Set(part.moments.map(({ worker }) => worker))).toEqual(some);
    expect(part.spend).toEqual([]);
    expect(part.files.at(-1)?.distinct).toBe(4);
    const priced = narrow(recording, new Set([workers["API Pagination"]]));
    expect(priced.spend.at(-1)?.dollars).toBeCloseTo(
      recording.lanes.get(workers["API Pagination"])?.money.at(-1)?.dollars ?? 0,
    );
  });

  it("finds the quiet between their own events", () => {
    expect(part.quiet.length).toBeGreaterThan(0);
    expect(part.quiet).toContainEqual(expect.objectContaining({ from: nightTime("00:31:09.030") }));
    const lone = narrow(recording, new Set([workers["Soak Test"]]));
    const lane = recording.lanes.get(workers["Soak Test"]);
    expect([lone.from, lone.to]).toEqual([lane?.first, lane?.last]);
    expect(lone.quiet.map(({ from, to }) => [from, to])).toEqual([
      [nightTime("22:13:46"), nightTime("00:24:12")],
    ]);
  });

  it("holds time still over the whole log, as the marks do, when the clock is set back", () => {
    const spawn = (seq: number, minute: number, workerId: string): DomainEvent => ({
      seq,
      ts: minute * 60_000,
      type: "worker_spawned",
      payload: { workerId, name: workerId },
    });
    const log = [spawn(1, 0, "a"), spawn(2, 100, "b"), spawn(3, 40, "a"), spawn(4, 41, "a")];
    const { to, moments, quiet } = narrow(foldLog(log), new Set(["a"]));
    expect(to).toBe(100 * 60_000);
    expect(moments.at(-1)?.at).toBe(to);
    expect(quiet.map((gap) => [gap.from, gap.to])).toEqual([[0, to]]);
  });

  it("still follows a cause to a worker that is not shown", () => {
    const killed = part.moments.find(({ kind }) => kind === "killed");
    if (killed === undefined) throw new Error("no kill");
    expect(thread(part, killed).before.map(({ moment }) => moment.worker)).toEqual([
      workers["Night Desk"],
    ]);
  });

  it("claims no quiet across history that is not loaded", () => {
    const fold = new LogFold();
    const row = (seq: number, ts: number): DomainEvent => ({
      seq,
      ts,
      type: "worker_state",
      payload: { workerId: "a", state: "running" },
    });
    fold.append([row(1, 0)]);
    fold.append([row(2, 3_600_000)], true);
    fold.append([row(3, 7_200_000)]);
    const { quiet } = narrow(fold.snapshot(), new Set(["a"]));
    expect(quiet.map(({ fromSeq }) => fromSeq)).toEqual([2]);
  });
});

describe("named", () => {
  const later = foldLog(night.events.filter(({ seq }) => seq > night.seqOf("firstAfterCrash")));
  const id = workers["Search Index"];
  const nameless = foldLog([
    { seq: 1, ts: 0, type: "worker_input", payload: { workerId: id, preview: "ls" } },
  ]);

  it("names a lane whose spawn is not loaded, and leaves a recorded name alone", () => {
    expect(nameless.lanes.get(id)?.name).toBeNull();
    expect(named(nameless, new Map([[id, "Search Index"]])).lanes.get(id)?.name).toBe(
      "Search Index",
    );
    const recorded = named(recording, new Map([[id, "Another Name"]]));
    expect(recorded).toBe(recording);
  });

  it("is the same recording when it changes nothing", () => {
    expect(named(later, new Map())).toBe(later);
    expect(named(nameless, new Map([["other", "Other"]]))).toBe(nameless);
  });
});
