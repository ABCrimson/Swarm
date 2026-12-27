import { createStore } from "jotai";
import { describe, expect, it } from "vitest";
import {
  draftsAtom,
  type Place,
  reduceTiles,
  refusalsAtom,
  returnMessageAtom,
  type Tiles,
  writeDraftAtom,
} from "#store/places";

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

describe("a message that was refused", () => {
  const make = () => {
    const store = createStore();
    return {
      type: (thread: string, text: string) => store.set(writeDraftAtom, thread, text),
      refuse: (thread: string, text: string, reason = "Full") =>
        store.set(returnMessageAtom, { thread, bubble: text, text, reason }),
      draft: (thread: string) => store.get(draftsAtom).get(thread),
      refusal: (thread: string) => store.get(refusalsAtom).get(thread),
    };
  };

  it("comes back to its own thread, above what was typed since", () => {
    const { type, refuse, draft, refusal } = make();
    type("a", "Second");
    type("b", "Other");
    refuse("a", "First");
    expect(draft("a")).toBe("First\n\nSecond");
    expect(draft("b")).toBe("Other");
    expect(refusal("a")?.reason).toBe("Full");
    expect(refusal("b")).toBeUndefined();
  });

  it("keeps the order in which messages were sent, also with words typed below", () => {
    const { type, refuse, draft } = make();
    refuse("a", "One");
    refuse("a", "Two");
    expect(draft("a")).toBe("One\n\nTwo");
    type("a", "One\n\nTwo\n\nTyped");
    refuse("a", "Three");
    expect(draft("a")).toBe("One\n\nTwo\n\nThree\n\nTyped");
  });

  it("is remembered by every bubble whose text came back", () => {
    const { refuse, refusal } = make();
    refuse("a", "One");
    refuse("a", "Two");
    expect(refusal("a")?.bubbles).toEqual(new Set(["One", "Two"]));
  });

  it("stands above words that were changed since the last one came back", () => {
    const { type, refuse, draft } = make();
    refuse("a", "One");
    type("a", "Won");
    refuse("a", "Two");
    expect(draft("a")).toBe("Two\n\nWon");
  });

  it("has no reason any more once the box is empty, and is known as returned for good", () => {
    const { type, refuse, draft, refusal } = make();
    refuse("a", "One");
    type("a", "");
    expect(refusal("a")?.reason).toBeNull();
    refuse("a", "Two");
    expect(draft("a")).toBe("Two");
    expect([...(refusal("a")?.bubbles ?? [])]).toEqual(["One", "Two"]);
  });
});
