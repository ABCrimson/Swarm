import { describe, expect, it } from "vitest";
import { nameOf } from "#lib/thread/name";

describe("nameOf", () => {
  it.each([
    ["  Check the tides \nmore", "Check the tides"],
    [`${"tide ".repeat(20)}`, `${"tide ".repeat(12).trim()}`],
    ["x".repeat(500), "x".repeat(60)],
    ["\u{1F468}‍\u{1F469}‍\u{1F467}".repeat(80), "\u{1F468}‍\u{1F469}‍\u{1F467}".repeat(60)],
  ])("takes the first line and never cuts a letter: %j", (prompt, name) => {
    expect(nameOf(prompt)).toBe(name);
  });

  it("stays short where a few letters are very long", () => {
    const marks = `a${"\u0301".repeat(90)}`;
    expect(nameOf(marks.repeat(200))).toBe(marks.repeat(5));
    expect(nameOf(`a${"\u0301".repeat(9000)}`).length).toBeLessThanOrEqual(500);
  });
});
