import { describe, expect, it } from "vitest";
import { remaining } from "#lib/thread/words";

describe("remaining", () => {
  it.each([
    [249_647, "4 min 09 s"],
    [59_999, "59 s"],
    [0, "0 s"],
    [-5000, "0 s"],
  ])("%i ms", (ms, words) => expect(remaining(ms)).toBe(words));
});
