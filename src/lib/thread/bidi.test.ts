import { expect, it } from "vitest";
import { directionRuns } from "#lib/thread/bidi";

const cut = (text: string) =>
  directionRuns(text).map(({ start, end, rightToLeft }) =>
    rightToLeft ? [text.slice(start, end)] : text.slice(start, end),
  );

it("leaves a text of one direction whole", () => {
  expect(cut("rm -rf /srv/a")).toEqual(["rm -rf /srv/a"]);
  expect(cut("")).toEqual([]);
});

it("cuts out each word that runs from right to left, and nothing between two", () => {
  expect(cut("rm /srv/\u05D0\u05D1/../\u05D2\u05D3")).toEqual([
    "rm /srv/",
    ["\u05D0\u05D1"],
    "/../",
    ["\u05D2\u05D3"],
  ]);
  expect(cut("\u0645\u0644\u0641 \u0628")).toEqual([["\u0645\u0644\u0641"], " ", ["\u0628"]]);
});

it("does not tear a mark or a joiner from its letter", () => {
  const word = "\u0645\u064E\u06CC\u200C\u062E";
  expect(cut(`a${word}b`)).toEqual(["a", [word], "b"]);
  expect(cut("\u05D0\u0301x")).toEqual([["\u05D0\u0301"], "x"]);
});
