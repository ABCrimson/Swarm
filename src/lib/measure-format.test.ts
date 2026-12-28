import { describe, expect, it } from "vitest";
import { formatMb, formatPercent, formatTokens } from "#lib/measure-format";

describe("formatMb", () => {
  it("says gigabytes from 1024 MB up", () => {
    expect([512, 1023, 1024, 8192].map(formatMb)).toEqual([
      "512 MB",
      "1023 MB",
      "1.0 GB",
      "8.0 GB",
    ]);
  });
});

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
