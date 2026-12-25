// Where lanes, spots, tabs and the grip go, and what a pointer is on.

import { describe, expect, it } from "vitest";
import {
  clustersOf,
  hitAt,
  lanesIn,
  marksByLane,
  type Present,
  placeGrip,
  placeTabs,
  type Spot,
  spotsOn,
  stageOf,
  ticksFor,
  turnReach,
  waitEnd,
} from "#lib/recorder/layout";
import { foldLog } from "#lib/recorder/recording";
import { fitScale, foldsOf } from "#lib/recorder/scale";
import { nightTime, recordedNight } from "#test/recorded-night";

const night = recordedNight();
const recording = foldLog(night.events);
const present: Present = { now: recording.to, waiting: new Set([night.seqOf("stillWaiting")]) };
const folds = foldsOf(recording, recording.to);
const tape = { from: recording.from, to: recording.to, folds, open: new Map() };
const scale = fitScale(tape, tape.from, tape.to, 900);
const ids = [...recording.lanes.keys()];
const wide = { height: 409, stacked: false, slim: false };
const stage = stageOf(recording, ids, wide);
const marks = marksByLane(recording);
const spots: Spot[] = stage.rows.flatMap((row) =>
  spotsOn(recording, row, marks.get(row.lane.id) ?? [], scale, {
    from: tape.from,
    to: tape.to,
    present,
  }),
);

describe("lanesIn", () => {
  it("keeps the lanes that cross the stretch, and one that waits beyond it", () => {
    const names = (from: string, to: string) =>
      lanesIn(recording, nightTime(from), nightTime(to), present.waiting).map(
        (id) => recording.lanes.get(id)?.name,
      );
    expect(names("05:30:00", "05:40:00")).toEqual(["Invoice PDF", "Docs Sweep", "Search Index"]);
    expect(names("22:09:00", "22:10:00")).toContain("Night Desk");
  });
});

describe("stageOf", () => {
  it("fills the height and keeps every lane inside it", () => {
    expect(stage.height).toBeLessThanOrEqual(wide.height);
    expect(stage.crowded).toBe(false);
    for (const { y, h, cy } of stage.rows) {
      expect(cy).toBeGreaterThan(y);
      expect(cy).toBeLessThan(y + h);
    }
  });

  it("is crowded when a lane has no room for a name, and never in a slim window", () => {
    const many = Array.from({ length: 5 }, () => ids).flat();
    expect(stageOf(recording, many, wide).crowded).toBe(true);
    const slim = stageOf(recording, many, { ...wide, slim: true });
    expect(slim.crowded).toBe(false);
    expect(slim.height).toBeGreaterThan(wide.height);
  });
});

describe("spotsOn", () => {
  it("gathers marks that would overlap under the weightiest and leaves out finished turns", () => {
    expect(spots.flatMap(({ moments }) => moments).some(({ kind }) => kind === "finished")).toBe(
      false,
    );
    for (const spot of spots) {
      const next = spots[spots.indexOf(spot) + 1];
      if (next?.row === spot.row) expect(next.x - spot.x).toBeGreaterThan(spot.row.radius * 2);
      expect(spot.moments).toContain(spot.top);
    }
    const failed = spots.find(({ moments }) =>
      moments.some(({ seq }) => seq === night.seqOf("pushRejected")),
    );
    expect(failed?.top.kind).toBe("shipFailed");
  });
});

describe("hitAt", () => {
  const on = (x: number, y: number) => hitAt({ rows: stage.rows, spots, scale, present }, x, y);

  it("takes the nearest spot within 12 pixels", () => {
    const [spot] = spots;
    if (spot === undefined) throw new Error("the night has marks");
    expect(on(spot.x + 7, spot.row.cy)).toEqual({ on: "spot", spot });
  });

  it("finds a wait, a fold and a bare lane", () => {
    const row = stage.rows.find(({ lane }) => lane.name === "CSV Importer");
    const [fold] = folds;
    if (row === undefined || fold === undefined) throw new Error("the night has both");
    const x = scale.x((fold.from + fold.to) / 2);
    expect(on(x, row.cy)?.on).toBe("wait");
    expect(on(x, row.y + 1)?.on).toBe("fold");
    expect(on(scale.x(nightTime("05:40:00")), row.y + 1)?.on).toBe("lane");
    expect(on(x, 0)?.on).toBe("fold");
  });
});

describe("a turn under the pointer", () => {
  it("is found between its marks", () => {
    const close = fitScale(tape, nightTime("22:30:00"), nightTime("22:50:00"), 900);
    const found = stage.rows.flatMap((row) =>
      row.lane.turns
        .filter(({ start, end }) => end !== null && close.x(end) - close.x(start) > 40)
        .map((turn) =>
          hitAt(
            { rows: stage.rows, spots: [], scale: close, present },
            (close.x(turn.start) + close.x(turn.end ?? turn.start)) / 2,
            row.cy,
          ),
        ),
    );
    expect(found.length).toBeGreaterThan(0);
    expect(found.every((hit) => hit?.on === "turn" || hit?.on === "wait")).toBe(true);
    expect(found.some((hit) => hit?.on === "turn")).toBe(true);
  });
});

describe("turnReach", () => {
  const [some] = recording.turns.values();
  if (some === undefined) throw new Error("the night has a turn");
  const open = { ...some, end: null, outcome: "open" as const, requests: [7], last: 1_000_000 };
  const nobody = new Set<number>();

  it("ends where the log says, and else as far as the turn was heard", () => {
    expect(turnReach({ ...open, end: 5 }, present)).toEqual({ end: 5, frayed: false });
    expect(turnReach({ ...open, outcome: "unrecorded" }, present).end).toBe(open.last);
  });

  it("runs to the present while it is heard, stops at its request, and frays in silence", () => {
    const soon = { now: open.last + 60_000, waiting: nobody };
    expect(turnReach(open, soon)).toEqual({ end: soon.now, frayed: false });
    expect(turnReach(open, { ...soon, waiting: new Set([7]) }).end).toBe(open.last);
    const late = { now: open.last + 3_600_000, waiting: nobody };
    expect(turnReach(open, late)).toEqual({ end: open.last, frayed: true });
  });
});

describe("waitEnd", () => {
  it("ends an unanswered request when its worker is presumed gone, never after the present", () => {
    const lane = recording.lanes.get(night.workers["Search Index"]);
    const request = lane?.requests.find(({ seq }) => seq === night.seqOf("stillWaiting"));
    if (lane === undefined || request === undefined) throw new Error("the night ends waiting");
    const far = { now: lane.last + 86_400_000, waiting: new Set<number>() };
    expect(waitEnd(request, lane, far)).toBe(lane.last + 15 * 60_000);
    expect(waitEnd(request, lane, { ...far, now: request.at + 1 })).toBe(request.at + 1);
  });

  it("lets a request that waits reach the present", () => {
    const lane = recording.lanes.get(night.workers["Search Index"]);
    const request = lane?.requests.find(({ seq }) => seq === night.seqOf("stillWaiting"));
    if (lane === undefined || request === undefined) throw new Error("the night ends waiting");
    expect(waitEnd(request, lane, present)).toBe(present.now);
  });
});

describe("tabs and the grip", () => {
  const tabs = placeTabs(scale, 0, 900, () => "1 h 50 min");
  const apart = (a: { left: number; width: number }, b: { left: number; width: number }) =>
    a.left + a.width <= b.left || b.left + b.width <= a.left;

  it("never lays two tabs over each other", () => {
    expect(tabs.length).toBe(folds.length);
    for (const a of tabs)
      for (const b of tabs) if (a !== b && a.row === b.row) expect(apart(a, b)).toBe(true);
  });

  it("moves a tab without room to the second row, and leaves out one that fits on neither", () => {
    const long = placeTabs(scale, 0, 170, () => "A Label That Is Long");
    expect(new Set(long.map(({ row }) => row)).size).toBe(long.length);
    expect(placeTabs(scale, 0, 900, () => "x".repeat(130)).length).toBeLessThanOrEqual(2);
  });

  it("leaves out the tab the grip covers, never half of it", () => {
    for (let x = 0; x <= 900; x += 3) {
      const { left, hides } = placeGrip(x, 74, 900, tabs, null);
      expect(left).toBeGreaterThanOrEqual(0);
      expect(left + 74).toBeLessThanOrEqual(900);
      for (const tab of tabs) {
        if (tab.row === 0 && !hides.has(tab.fold.key))
          expect(apart(tab, { left, width: 74 })).toBe(true);
      }
    }
  });

  it("hides the tab of the fold the playhead is in", () => {
    const [tab] = tabs;
    if (tab === undefined) throw new Error("the night has a fold");
    expect(placeGrip(tab.left, 74, 900, tabs, tab.fold.key).hides).toContain(tab.fold.key);
  });
});

describe("clustersOf", () => {
  it("always has more than one stretch to press", () => {
    const clusters = clustersOf(recording, tape.from, tape.to, present);
    expect(clusters.length).toBe(folds.length + 1);
    expect(clusters.at(-1)).toMatchObject({ workers: 3, waited: 2 });
    const calm = clustersOf(recording, nightTime("22:10:00"), nightTime("22:50:00"), present);
    expect(calm).toHaveLength(4);
  });
});

describe("ticksFor", () => {
  it("leaves a label its 74 pixels and divides the step evenly", () => {
    for (const ppm of [0.01, 0.4, 2, 9, 60, 1500]) {
      const { major, minor } = ticksFor(ppm);
      expect((major / 60_000) * ppm).toBeGreaterThanOrEqual(74);
      expect(major % minor).toBe(0);
    }
  });
});
