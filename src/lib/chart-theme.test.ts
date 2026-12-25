import { describe, expect, it } from "vitest";
import { formatPercent, formatTokens } from "#lib/chart-theme";

describe("formatPercent", () => {
  it("rounds a widened f32 to one decimal", () => {
    expect(formatPercent(Math.fround(12.345678))).toBe("12.3%");
  });
});

describe("formatTokens", () => {
  it("rounds a float rate to a whole count", () => {
    expect(formatTokens((31 / 60) * 60)).toBe("31");
  });

  it("uses a k suffix from 1000 up", () => {
    expect(formatTokens(2300)).toBe("2.3k");
  });
});
