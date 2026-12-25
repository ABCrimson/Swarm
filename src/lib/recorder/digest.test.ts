// The counts of an interval, what still needs a person, and one part of the swarm.

import { describe, expect, it } from "vitest";
import type { DomainEvent } from "#lib/event-bus";
import { digest, narrow, needs } from "#lib/recorder/digest";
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
