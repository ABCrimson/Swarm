// The causal thread of every labelled moment of the recorded night.

import { describe, expect, it } from "vitest";
import type { DomainEvent } from "#lib/event-bus";
import { foldLog } from "#lib/recorder/recording";
import { momentAt, type Step, thread } from "#lib/recorder/thread";
import { type NightMoment, recordedNight } from "#test/recorded-night";

const night = recordedNight();
const recording = foldLog(night.events);

const words = ({ moment, link }: Step) => `${moment.kind} by ${link}`;
function threadOf(label: NightMoment) {
  const moment = momentAt(recording, night.seqOf(label));
  if (moment === null) throw new Error(`no moment for ${label}`);
  const { before, after, missing } = thread(recording, moment);
  expect(missing).toBeNull();
  return { kind: moment.kind, before: before.map(words), after: after.map(words) };
}

const began = "running by sameTurn";
const called = "called by sameCall";
const chat = "chat by recordedCause";

describe("thread", () => {
  it.each<[NightMoment, string, string[], string[]]>([
    [
      "chatStarted",
      "chat",
      [],
      ["file", "spawned", "input", "input", "message"].map((kind) => `${kind} by recordedCause`),
    ],
    ["spawnedByTool", "spawned", [chat], []],
    ["claudeAsked", "asked", [began, called], ["result by sameCall", "finished by sameTurn"]],
    ["threeSubagents", "subagents", [began], Array(3).fill("result by sameCall")],
    ["failed", "failed", [began], []],
    ["handoff", "message", [], []],
    ["claudeInterrupted", "interrupted", [began], []],
    ["goodCommit", "commit", ["shipStarted by sameShip"], ["shipped by sameShip"]],
    [
      "shipped",
      "shipped",
      ["shipStarted by sameShip", "commit by sameShip"],
      ["message by recordedCause"],
    ],
    ["cutOff", "cut", [chat, "killed by sameWorker"], []],
    ["killed", "killed", [chat], ["cut by sameWorker"]],
    ["shellExited", "exited", [chat, "input by sameWorker"], []],
    ["codexAsked", "asked", [began, called], ["result by sameCall", "finished by sameTurn"]],
    ["codexAnswered", "result", [began, called], []],
    ["lastBeforeCrash", "silent", [began], []],
    ["firstAfterCrash", "spawned", [], []],
    ["nobodyAnswered", "asked", [began, called], ["result by sameCall", "finished by sameTurn"]],
    ["deniedByTimeout", "result", [began, called], []],
    ["fourSubagents", "subagents", [began], Array(4).fill("result by sameCall")],
    ["codexInterrupted", "interrupted", [began], []],
    ["badCommit", "commit", ["shipStarted by sameShip"], ["shipFailed by sameShip"]],
    ["pushRejected", "shipFailed", ["shipStarted by sameShip", "commit by sameShip"], []],
    ["alreadyDenied", "refused", [began], []],
    ["stillWaiting", "asked", [began, called], []],
  ])("%s is %s", (label, kind, before, after) => {
    expect(threadOf(label)).toEqual({ kind, before, after });
  });

  const A = "00000000-0000-4000-8000-00000000000a";
  const row = (seq: number, type: string, more: object = {}, causeSeq?: number): DomainEvent => ({
    seq,
    ts: seq * 1000,
    type,
    payload: { workerId: A, ...more },
    ...(causeSeq !== undefined && { causeSeq }),
  });
  const at = (seq: number, ...rows: DomainEvent[]) => {
    const folded = foldLog(rows);
    const moment = momentAt(folded, seq);
    if (moment === null) throw new Error("not loaded");
    return thread(folded, moment);
  };

  it("says which cause is not loaded instead of passing for the root", () => {
    expect(at(9, row(9, "worker_killed", {}, 4))).toMatchObject({ before: [], missing: 4 });
  });

  it("ends on a row that cites itself or a later event", () => {
    const rows = [row(1, "worker_killed", {}, 2), row(2, "worker_killed", {}, 2)];
    expect(at(1, ...rows).before).toEqual([]);
    expect(at(2, ...rows).before).toEqual([]);
  });

  it("follows a turn to its requests and its end", () => {
    const step = { turnId: "t", tool: "Bash", requestId: "r", input: {} };
    const rows = [
      row(1, "agent_block", { turnId: "t" }),
      row(2, "agent_permission_request", step),
      row(3, "agent_turn_settled", { turnId: "t", status: "ok", durationMs: 1 }),
    ];
    const folded = foldLog(rows);
    const start = thread(folded, {
      kind: "running",
      turn: "t",
      worker: A,
      seq: 1,
      at: 1000,
      cause: null,
      by: null,
    });
    expect(start.after.map(words)).toEqual(["asked by sameTurn", "finished by sameTurn"]);
  });

  it("follows a tool call to its result, and an unknown event nowhere", () => {
    const step = { turnId: "t", toolUseId: "c", name: "Read" };
    const rows = [
      row(1, "agent_tool_call", step),
      row(2, "agent_tool_result", step),
      row(3, "novelty"),
    ];
    expect(at(1, ...rows).after.map(words)).toEqual(["result by sameCall"]);
    expect(at(3, ...rows)).toMatchObject({ before: [], after: [], moment: { type: "novelty" } });
  });

  it("falls back on the spawn for a shell nobody typed into", () => {
    const rows = [
      row(1, "worker_spawned", { name: "A" }),
      row(2, "worker_state", { state: "error" }),
    ];
    expect(at(2, ...rows).before.map(words)).toEqual(["spawned by sameWorker"]);
  });

  it("leaves a commit made outside a ship without a cause", () => {
    expect(at(1, row(1, "commit_created", { sha: "abc" }))).toMatchObject({
      before: [],
      after: [],
    });
  });
});
