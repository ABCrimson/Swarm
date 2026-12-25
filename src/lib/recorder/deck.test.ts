// The playhead, the window on the strip, the selection and playing, without a page.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Deck, type DeckInput, gripWords } from "#lib/recorder/deck";
import { foldLog } from "#lib/recorder/recording";
import { type NightMoment, nightTime, recordedNight } from "#test/recorded-night";

const night = recordedNight();
const recording = foldLog(night.events);
const input: DeckInput = { recording, now: recording.to, live: null, left: null };
const WIDTH = 926;

let deck: Deck;
const state = () => deck.store.getState();
const momentOf = (name: NightMoment) => {
  const moment = recording.moments.find(({ seq }) => seq === night.seqOf(name));
  if (moment === undefined) throw new Error(`no moment ${name}`);
  return moment;
};
const xOf = (at: number) => state().scale.x(at) - state().offset;

beforeEach(() => {
  vi.useFakeTimers();
  deck = new Deck(input, { from: null });
  deck.resize(WIDTH);
});

afterEach(() => {
  deck.rest();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("opening", () => {
  it("shows all of the night, at the present", () => {
    expect(Deck.longer(state())).toBe(false);
    expect(state().atNow).toBe(true);
    expect(gripWords(state()).words).toBe("Now");
    expect(state().rows).toHaveLength(9);
  });

  it("opens on the stretch since a late leaving", () => {
    deck = new Deck(input, { from: nightTime("06:20:00") });
    deck.resize(WIDTH);
    const { scale, offset } = state();
    expect(Deck.longer(state())).toBe(true);
    expect(scale.at(offset)).toBeGreaterThan(nightTime("06:00:00"));
    expect(scale.at(offset)).toBeLessThan(nightTime("06:20:00"));
  });
});

describe("the growing log", () => {
  const later = (minutes: number): DeckInput => ({
    ...input,
    now: recording.to + minutes * 60_000,
  });

  it("carries a playhead that is at the present along", () => {
    deck.load(later(5));
    expect(state()).toMatchObject({ atNow: true, head: { at: recording.to + 300_000 } });
  });

  it("leaves a playhead in the past, and the stretch in view, where they are", () => {
    deck.show(nightTime("22:30:00"), nightTime("23:00:00"));
    deck.goTo(nightTime("22:40:00"));
    const before = state().scale.at(state().offset);
    deck.load(later(5));
    expect(state()).toMatchObject({ atNow: false, head: { at: nightTime("22:40:00") } });
    expect(Math.abs(state().scale.at(state().offset) - before)).toBeLessThan(50);
    deck.end();
    expect(state().atNow).toBe(true);
  });
});

describe("the window", () => {
  it("stretches around the pointer and never past the ends", () => {
    const at = state().scale.at(state().offset + 700);
    deck.stretch(3, 700);
    expect(Math.abs(xOf(at) - 700)).toBeLessThan(0.5);
    deck.stretch(1e-6, 10);
    expect(Deck.longer(state())).toBe(false);
  });

  it("says when all of it is in view", () => {
    deck.stretchStep(1);
    expect(state().said).toMatch(/ In View, Stretched$/);
    deck.showAll();
    expect(state().said).toBe("All Of The Recording Is In View");
  });

  it("pulls the strip along when the playhead is held at its edge", () => {
    deck.show(nightTime("22:30:00"), nightTime("23:00:00"));
    const { offset } = state();
    deck.drag(WIDTH - 2);
    expect(state().offset).toBeGreaterThan(offset);
  });
});

describe("folds", () => {
  it("opens one to true scale under the pointer and folds it again", () => {
    const [fold] = state().scale.tape.folds;
    if (fold === undefined) throw new Error("the night has a fold");
    const middle = (fold.from + fold.to) / 2;
    const x = xOf(middle);
    deck.toggleFold(fold.key, x);
    vi.advanceTimersByTime(500);
    expect(state().said).toBe("1 h 50 min Of Quiet, Opened");
    expect(state().scale.foldAt(middle)).toBeNull();
    expect(Math.abs(xOf(middle) - x)).toBeLessThan(1);
    deck.toggleFold(fold.key);
    vi.advanceTimersByTime(500);
    expect(state().scale.foldAt(middle)).not.toBeNull();
    expect(Deck.folded(state())).toBe(true);
  });

  it("names the fold the playhead is in", () => {
    deck.goTo(nightTime("01:30:00"));
    expect(gripWords(state()).words).toMatch(/, Quiet 1 h 50 min$/);
  });

  it("does not leave a fold half open when a second one follows at once", () => {
    const [a, b] = state().scale.tape.folds;
    if (a === undefined || b === undefined) throw new Error("the night has two folds");
    deck.toggleFold(a.key);
    vi.advanceTimersByTime(50);
    deck.toggleFold(b.key);
    vi.advanceTimersByTime(500);
    expect([...state().scale.tape.open.values()]).toEqual([1, 1]);
  });
});

describe("stepping", () => {
  it("goes through every mark once, also where marks share a time", () => {
    const seen: string[] = [];
    deck.home();
    for (let i = 0; i <= recording.moments.length; i++) {
      deck.step(1);
      const { picked } = state();
      if (state().said === "No Later Mark") break;
      seen.push(`${picked?.kind}:${picked?.seq}`);
    }
    expect(seen).toHaveLength(new Set(seen).size);
    expect(seen.length).toBeGreaterThanOrEqual(recording.moments.length - 1);
  });

  it("goes back from the present to a mark that was recorded just now", () => {
    const last = recording.moments.at(-1);
    deck = new Deck({ ...input, now: last?.at ?? 0 }, { from: null });
    deck.step(-1);
    expect(state().picked).toBe(last);
  });

  it("keeps to a lane, after End too, until Escape", () => {
    deck.moveLane(1);
    expect(state().lane).toBe(night.workers["Night Desk"]);
    deck.end();
    deck.step(-1);
    expect(state().picked?.worker).toBe(night.workers["Night Desk"]);
    deck.clear();
    expect(state()).toMatchObject({ picked: null, lane: night.workers["Night Desk"] });
    deck.clear();
    expect(state()).toMatchObject({ lane: null, said: "All Workers" });
  });

  it("walks a count around and says its place in it", () => {
    const list = recording.moments.filter(({ kind }) => kind === "failed" || kind === "cut");
    deck.walk("unfinished", list);
    expect(state().said).toMatch(/^1 Of 2\. /);
    deck.walk("unfinished", list);
    deck.walk("unfinished", list);
    expect(state().said).toMatch(/^1 Of 2\. /);
  });

  it("finds what waits on the person, and says when nothing does", () => {
    deck.nextWaiting();
    expect(state().picked?.seq).toBe(night.seqOf("stillWaiting"));
    deck.load({ ...input, live: new Set() });
    deck.nextWaiting();
    expect(state().said).toBe("Nothing Is Waiting On You");
  });
});

describe("selecting", () => {
  it("puts the playhead on the mark and lights its thread", () => {
    deck.pick(momentOf("pushRejected"));
    expect(state().head).toEqual({
      at: momentOf("pushRejected").at,
      seq: night.seqOf("pushRejected"),
    });
    expect(state().lit?.moments.size).toBeGreaterThan(1);
    deck.zoomToThread();
    expect(state().said).toMatch(/ In View, The Whole Thread$/);
    deck.drag(100);
    expect(state()).toMatchObject({ picked: null, lit: null, atNow: false });
  });
});

describe("playing", () => {
  it("runs over a fold quickly and stops at the present", () => {
    deck.togglePlay();
    vi.advanceTimersByTime(30_000);
    expect(state().playing).toBe(true);
    // Nine hours at five minutes a second would take 106 seconds without the folds' own pace.
    vi.advanceTimersByTime(40_000);
    expect(state()).toMatchObject({ playing: false, atNow: true });
  });

  it("goes from mark to mark when motion is reduced", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    deck.togglePlay();
    const times: number[] = [];
    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(600);
      times.push(state().head.at);
    }
    const marks = new Set(recording.moments.map(({ at }) => at));
    expect(times.every((at) => marks.has(at))).toBe(true);
    expect(new Set(times).size).toBe(5);
  });

  it("stops at any other action", () => {
    deck.togglePlay();
    deck.drag(300);
    expect(state().playing).toBe(false);
  });
});
