// Time to pixels and back over folds, and the ruler's steps.

import { describe, expect, it } from "vitest";
import { foldLog } from "#lib/recorder/recording";
import { type Fold, fitScale, foldsOf, Scale, type Tape } from "#lib/recorder/scale";
import { nightTime, recordedNight } from "#test/recorded-night";

const MINUTE = 60_000;
const recording = foldLog(recordedNight().events);
const folds = foldsOf(recording, recording.to);
const tape: Tape = { from: recording.from, to: recording.to, folds, open: new Map() };

describe("Scale", () => {
  it("finds the time again from its pixel, in and out of folds", () => {
    const scale = new Scale(tape, 3);
    for (const clock of ["22:30:00", "00:20:10", "01:30:00", "04:00:00", "06:41:17"]) {
      const at = nightTime(clock);
      expect(Math.abs(scale.at(scale.x(at)) - at)).toBeLessThan(2);
    }
    expect(scale.x(tape.from - MINUTE)).toBe(0);
    expect(scale.x(tape.to + MINUTE)).toBe(scale.width);
    expect(scale.at(-5)).toBe(tape.from);
    expect(scale.at(scale.width + 5)).toBe(tape.to);
  });

  it("gives a closed fold the same width whatever it hides, and an opened one its true length", () => {
    const closed = new Scale(tape, 2);
    const widths = closed.segments.filter(({ fold }) => fold).map(({ x0, x1 }) => x1 - x0);
    expect(widths).toHaveLength(folds.length);
    expect(new Set(widths.map(Math.round)).size).toBe(1);
    const [first] = folds;
    const open = new Scale({ ...tape, open: new Map([[first?.key ?? 0, 1]]) }, 2);
    const segment = open.segments.find(({ fold }) => fold?.key === first?.key);
    expect((segment?.x1 ?? 0) - (segment?.x0 ?? 0)).toBeCloseTo(
      (((first?.to ?? 0) - (first?.from ?? 0)) / MINUTE) * 2,
    );
    expect(segment?.crease).toBe(0);
  });

  it("says which closed fold a time is in, and none for an opened one or an edge", () => {
    const [first] = folds;
    if (first === undefined) throw new Error("the night has quiet in it");
    const middle = (first.from + first.to) / 2;
    expect(new Scale(tape, 2).foldAt(middle)?.fold).toBe(first);
    expect(new Scale(tape, 2).foldAt(first.from)).toBeNull();
    expect(new Scale({ ...tape, open: new Map([[first.key, 1]]) }, 2).foldAt(middle)).toBeNull();
  });

  it("never opens a tear: what is in it is not loaded", () => {
    const tear: Fold = { kind: "tear", from: MINUTE, to: 90 * MINUTE, key: 7 };
    const torn: Tape = { from: 0, to: 100 * MINUTE, folds: [tear], open: new Map([[7, 1]]) };
    expect(new Scale(torn, 2).foldAt(30 * MINUTE)?.fold).toBe(tear);
  });
});

describe("foldsOf", () => {
  it("folds the time since the last event once it is long", () => {
    const later = foldsOf(recording, recording.to + 3 * 60 * MINUTE);
    expect(foldsOf(recording, recording.to + MINUTE)).toHaveLength(folds.length);
    expect(later.at(-1)).toMatchObject({ kind: "quiet", from: recording.to });
  });
});

describe("fitScale", () => {
  it("fits a stretch with folds in it to a width", () => {
    const scale = fitScale(tape, tape.from, tape.to, 900);
    expect(scale.width).toBeGreaterThan(898);
    expect(scale.width).toBeLessThanOrEqual(900);
  });
});
