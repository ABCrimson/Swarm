import { describe, expect, it } from "vitest";
import type { DomainEvent } from "#lib/event-bus";
import { foldLog, LogFold } from "#lib/recorder/recording";
import { placeOf, type WayEntry, wayOf } from "#lib/thread/way";
import { threadRecording } from "#test/threads-fixture";

const names = (entries: readonly WayEntry[] | undefined) =>
  entries?.map(({ name, link }) => `${name} ${link}`);

describe("wayOf", () => {
  it("knows nothing of an event that is not loaded", () => {
    expect(wayOf(threadRecording(), 1)).toBeNull();
  });

  it("names an event that nobody here knows an event, whatever it is called", () => {
    const event = (type: string, seq: number): DomainEvent => ({ seq, ts: seq, type, payload: {} });
    const log = foldLog([event("constructor", 1), event("toString", 2)], 10);
    expect(wayOf(log, 1)?.here.name).toBe("Event");
    expect(wayOf(log, 2)?.here.name).toBe("Event");
  });
});

describe("wayOf in a log that names no cause", () => {
  const rows: readonly DomainEvent[] = [
    ["agent_block", { turnId: "t", kind: "text", text: "First" }],
    ["agent_tool_call", { turnId: "t", toolUseId: "c", name: "Bash", input: { command: "ls" } }],
    ["agent_tool_result", { turnId: "t", toolUseId: "c", isError: false, content: "" }],
    ["agent_turn_settled", { turnId: "t", status: "ok" }],
  ].map(([type, payload], index) => ({
    seq: index + 1,
    ts: (index + 1) * 1000,
    type: String(type),
    payload: { workerId: "00000000-0000-4000-8000-00000000000a", ...Object(payload) },
  }));
  const log = foldLog(rows, 60_000);

  it("offers the request of the same turn, and says that it only shares the turn", () => {
    const way = wayOf(log, 2);
    expect(way?.here.name).toBe("Step");
    expect(names(way?.before)).toEqual(["Request sameTurn"]);
    expect(way?.begins).toBe(false);
    expect(names(way?.after)).toEqual(["Result sameCall"]);
  });

  it("lets the words of an agent stand in their turn, which the recorder does not", () => {
    const said = foldLog(
      [
        ...rows,
        {
          seq: 5,
          ts: 5000,
          type: "agent_block",
          payload: { workerId: "00000000-0000-4000-8000-00000000000a", turnId: "t", kind: "text" },
        },
      ],
      60_000,
    );
    expect(names(wayOf(said, 5)?.before)).toEqual(["Request sameTurn"]);
    expect(wayOf(said, 5)?.here.name).toBe("Answer");
  });

  it("names the end of a turn", () => {
    expect(wayOf(log, 4)?.here.name).toBe("Turn End");
  });
});
describe("wayOf in a log that names its causes", () => {
  const recording = threadRecording();

  it("goes from a step to the message, and says the request once", () => {
    const caused = [...recording.turns.values()].find(
      ({ prompt, calls }) => prompt !== null && calls.length > 0,
    );
    const [call] = caused?.calls ?? [];
    if (call === undefined) throw new Error("The fixture has no message with a step");
    const way = wayOf(recording, call.seq);
    expect(way?.begins).toBe(true);
    expect(way?.before[0]?.moment.kind).toBe("sent");
    expect(way?.before.filter(({ name }) => name === "Request")).toHaveLength(1);
    const message = caused?.prompt == null ? null : wayOf(recording, caused.prompt);
    expect(message?.here.name).toBe("Request");
    expect(message?.after.length).toBeGreaterThan(0);
    expect(message?.after.filter(({ name }) => name === "Request")).toEqual([]);
  });

  it.each([
    ["Stopped", "Not Sent"],
    // It was handed over, and nothing proves that it was not taken.
    ["codex did not acknowledge turn/start", "Not Confirmed"],
  ])("does not say that a turn ended where a message was never sent: %s", (error, name) => {
    const asked = { workerId: "w", requestId: "r", prompt: "Go" };
    const log = foldLog(
      [
        { seq: 1, ts: 1, type: "agent_turn_requested", payload: asked },
        {
          seq: 2,
          ts: 2,
          type: "agent_turn_settled",
          payload: {
            workerId: "w",
            turnId: "x",
            requestId: "r",
            status: "error",
            error,
          },
          causeSeq: 1,
        },
      ],
      10,
    );
    expect(names(wayOf(log, 1)?.after)).toEqual([`${name} recordedCause`]);
    expect(wayOf(log, 2)?.here.name).toBe(name);
  });
});

describe("wayOf in a log that is loaded in part", () => {
  const event = (seq: number, type: string, payload: object, causeSeq?: number): DomainEvent => ({
    seq,
    ts: seq * 1000,
    type,
    payload: { workerId: "w", turnId: "t", ...payload },
    ...(causeSeq !== undefined && { causeSeq }),
  });
  const step = event(20, "agent_tool_call", { toolUseId: "c", name: "Bash", input: {} });
  const fold = (rows: readonly DomainEvent[], earlier: boolean, tornAt?: number) => {
    const log = new LogFold();
    for (const row of rows) log.append([row], row.seq === tornAt);
    return log.snapshot(60_000, { earlier });
  };
  const spawned = event(10, "worker_spawned", { turnId: undefined });

  it("does not call the first event that is here the start of its turn", () => {
    expect(wayOf(fold([step], true), 20)?.unloaded).toBe("before");
    expect(wayOf(fold([spawned, step], false, 20), 20)?.unloaded).toBe("between");
    // Here nothing is missing: an older build recorded no start.
    expect(wayOf(fold([step], false), 20)?.unloaded).toBeNull();
    expect(wayOf(fold([spawned, step], true), 20)?.unloaded).toBeNull();
  });

  it("knows a turn whose start is here, or that names its message", () => {
    const start = event(19, "agent_turn_dispatched", {});
    expect(wayOf(fold([start, step], true), 20)).toMatchObject({ unloaded: null, missing: null });
    expect(wayOf(fold([{ ...step, causeSeq: 7 }], true), 20)).toMatchObject({
      unloaded: null,
      missing: 7,
    });
  });

  it("says where an event lies that is not here, and that nothing is missing where nothing is", () => {
    const log = fold([spawned, step], true, 20);
    expect([5, 15, 25].map((seq) => placeOf(log, seq))).toEqual(["before", "between", null]);
  });
});

it("tells an event that names its cause elsewhere from one that names none", () => {
  const recording = threadRecording();
  const calls = [...recording.turns.values()].flatMap((turn) => turn.calls);
  const seq = calls.find((call) => {
    const result = call.endSeq === null ? undefined : recording.log.find(call.endSeq);
    return result?.causeSeq !== undefined;
  })?.endSeq;
  const [, asked] = wayOf(recording, seq ?? -1)?.before ?? [];
  // The result was caused by the message, which stands above its call.
  expect(asked).toMatchObject({ name: "Step", link: "sameCall", cited: true });
});
