import { createStore } from "jotai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetPersistedSettingsCache } from "#store/persisted";
import {
  frameAtom,
  type Place,
  reduceTiles,
  samePlace,
  type Tiles,
  tilesAtom,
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

  it("takes two pages that start different threads for two places", () => {
    const fresh: Place = { kind: "new", project: null, from: null };
    const on: Place = { ...fresh, from: "a" };
    const tiles: Tiles = { ...one, open: [fresh] };
    expect(reduceTiles(tiles, { do: "open", place: { ...fresh } })).toBe(tiles);
    expect(reduceTiles(tiles, { do: "open", place: on }).open).toEqual([on]);
  });

  it("changes nothing for a tile that is not there", () => {
    expect(reduceTiles(one, { do: "focus", index: 3 })).toBe(one);
  });
});

describe("what is kept", () => {
  beforeEach(() => {
    localStorage.clear();
    resetPersistedSettingsCache();
  });

  it("opens where it was left", () => {
    createStore().set(tilesAtom, { ...one, open: [a] });
    expect(createStore().get(tilesAtom).open).toEqual([a]);
  });

  it.each([
    ["a focus on no tile", { open: [home], focus: 1, sizes: [1] }],
    ["a tile without a width", { open: [home, a], focus: 0, sizes: [1] }],
    ["a tile of no width", { open: [home], focus: 0, sizes: [0] }],
    ["more than four tiles", { open: Array(5).fill(home), focus: 0, sizes: Array(5).fill(1) }],
    ["no tile", { open: [], focus: 0, sizes: [] }],
    ["a place of a later version", { open: [{ kind: "board" }], focus: 0, sizes: [1] }],
  ])("opens Home for %s", (_, stored) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    localStorage.setItem("swarm:ui:tiles", JSON.stringify(stored));
    expect(createStore().get(tilesAtom)).toEqual(one);
  });

  it("keeps the parts of the frame that it can read", () => {
    localStorage.setItem("swarm:ui:frame", JSON.stringify({ dense: true, byProject: "yes" }));
    expect(createStore().get(frameAtom)).toEqual({
      dense: true,
      byProject: false,
      panel: { open: false, tab: "why" },
    });
  });

  it.each([
    ["a tab of a later version", { open: true, tab: "board" }, { open: true, tab: "why" }],
    ["no panel at all", undefined, { open: false, tab: "why" }],
    ["a panel that is none", "open", { open: false, tab: "why" }],
    ["a panel without a width", { open: true, tab: "changes" }, { open: true, tab: "changes" }],
    ["a wide one", { open: true, tab: "why", wide: true }, { open: true, tab: "why", wide: true }],
    [
      "a width that is none",
      { open: true, tab: "family", wide: "very" },
      { open: true, tab: "family" },
    ],
  ])("keeps the rest of the frame for %s", (_, panel, kept) => {
    localStorage.setItem("swarm:ui:frame", JSON.stringify({ dense: true, byProject: true, panel }));
    expect(createStore().get(frameAtom)).toEqual({ dense: true, byProject: true, panel: kept });
  });
});

describe("a view", () => {
  const settings = { kind: "view", view: "settings" } as const;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    resetPersistedSettingsCache();
  });

  it("is one place for each page", () => {
    expect(samePlace(settings, { kind: "view", view: "settings" })).toBe(true);
    expect(samePlace(settings, { kind: "view", view: "tools" })).toBe(false);
    expect(samePlace(settings, { kind: "home" })).toBe(false);
  });

  it("is open again after a reload, and a page that this build does not know is Home", () => {
    const store = createStore();
    store.set(tilesAtom, { open: [settings], focus: 0, sizes: [1] });
    expect(createStore().get(tilesAtom).open).toEqual([settings]);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // The tab's own copy is read first (`ofWindow`).
    sessionStorage.setItem(
      "swarm:ui:tiles",
      JSON.stringify({ open: [{ kind: "view", view: "gone" }], focus: 0, sizes: [1] }),
    );
    resetPersistedSettingsCache();
    expect(createStore().get(tilesAtom).open).toEqual([{ kind: "home" }]);
  });
});
