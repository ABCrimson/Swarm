import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { DomainEvent } from "#lib/event-bus";
import { type Mark, markOf } from "#lib/recorder/marks";
import { foldLog } from "#lib/recorder/recording";

const START = new Date(2026, 11, 24, 22).getTime();
const MINUTE = 60_000;

/** The marks of a log whose rows stand at the given minutes. */
function marks(...rows: (readonly [minute: number, type: string, payload: object])[]): Mark[] {
  const events = rows.map(
    ([minute, type, payload], i): DomainEvent => ({
      seq: i + 1,
      ts: START + minute * MINUTE,
      type,
      payload: { workerId: "00000000-0000-4000-8000-00000000000a", turnId: "t", ...payload },
    }),
  );
  const recording = foldLog(events);
  const present = { now: START + 60 * MINUTE, waiting: new Set<number>() };
  return recording.moments.map((moment) => markOf(recording, moment, present));
}
const settled = (error: string) =>
  [1, "agent_turn_settled", { status: "error", error, costUsd: 0, durationMs: 900 }] as const;

describe("a turn that ended without its work", () => {
  it("is a wait where the provider's limit ended it, with a shape of its own", () => {
    const [limit] = marks(settled("You've hit your session limit · resets 3pm"));
    const [failure] = marks(settled("Boom"));
    expect(limit?.label).toBe("Limit Reached");
    expect(limit?.glyph.tone).toBe("wait");
    expect(failure?.label).toBe("Turn Failed");
    expect(failure?.glyph.tone).toBe("fail");
    expect(limit?.glyph.path).not.toBe(failure?.glyph.path);
  });

  it("is a failure where only the words are like a limit's", () => {
    const [full] = marks(settled("The context window limit was exceeded"));
    expect(full?.label).toBe("Turn Failed");
  });
});

describe("a question that nobody answered", () => {
  it("was denied automatically, and says after how long", () => {
    const [asked] = marks(
      [
        0,
        "agent_permission_request",
        { requestId: "r", tool: "Bash", input: { itemId: "c", command: "ls" } },
      ],
      [
        10,
        "agent_tool_result",
        {
          toolUseId: "c",
          isError: true,
          content: "No Decision Arrived In Time; Denied Automatically",
        },
      ],
    );
    expect(asked?.label).toBe("Auto-Denied After 10 min");
  });
});

it("writes no word of the strip under 11 px", () => {
  expect(readFileSync("src/lib/recorder/paint.ts", "utf8")).not.toMatch(/\b(?:[1-9]|10)px \$/);
});
