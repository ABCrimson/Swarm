import { describe, expect, it } from "vitest";
import { type Place, reduceTiles, type Tiles } from "#store/places";

const home: Place = { kind: "home" };
const a: Place = { kind: "thread", id: "a" };
const b: Place = { kind: "thread", id: "b" };
const one: Tiles = { open: [home], focus: 0, sizes: [1] };

describe("reduceTiles", () => {
  it("opens a place in the focused tile", () => {
    expect(reduceTiles(one, { do: "open", place: a })).toEqual({ ...one, open: [a] });
    const two: Tiles = { open: [a, home], focus: 1, sizes: [1, 1] };
    expect(reduceTiles(two, { do: "open", place: b }).open).toEqual([a, b]);
  });

  it("focuses a place that is open, and never opens it twice", () => {
    const two: Tiles = { open: [a, b], focus: 0, sizes: [1, 1] };
    expect(reduceTiles(two, { do: "open", place: { kind: "thread", id: "b" } })).toEqual({
      ...two,
      focus: 1,
    });
    expect(reduceTiles(two, { do: "open", place: a })).toBe(two);
  });

  it("changes nothing for a tile that is not there", () => {
    expect(reduceTiles(one, { do: "focus", index: 3 })).toBe(one);
  });
});
