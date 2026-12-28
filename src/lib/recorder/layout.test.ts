// Where lanes, spots, tabs and the grip go, and what a pointer is on.

import { describe, expect, it } from "vitest";
import { clock } from "#lib/recorder/clock";
import {
  clustersOf,
  heightFor,
  hitAt,
  lanesIn,
  leastLane,
  marksByLane,
  type Present,
  placeEdges,
  placeGrip,
  placeTabs,
  rulerOf,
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
const wide = { height: 409, ruler: 76, slim: false };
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

  it("is crowded when a lane has no room for a name", () => {
    const many = Array.from({ length: 5 }, () => ids).flat();
    expect(stageOf(recording, many, wide).crowded).toBe(true);
  });

  it("makes each lane a target of 24 pixels in a high recorder, and scrolls for that up to a point", () => {
    const need = heightFor(20, 76, 900) ?? 0;
    const twenty = Array.from({ length: 20 }, (_, i) => ids[i % ids.length] ?? "");
    const set = (height: number, box: number) =>
      stageOf(recording, twenty, { height, ruler: 76, slim: false, least: leastLane(box) });
    expect(set(need, 900).rows.map(({ h }) => h)).toEqual(twenty.map(() => 24));
    expect(set(need - 1, 900).crowded).toBe(true);
    expect(heightFor(30, 76, 900)).toBeNull();
    // A low one stays on one page.
    expect(heightFor(4, 76, 768)).toBeNull();
    expect(set(need - 1, 768).crowded).toBe(false);
  });

  it("lets a slim window scroll through its lanes, up to a few boxes of them", () => {
    const slim = { height: 780, ruler: 76, slim: true };
    const some = stageOf(recording, ids, slim);
    expect(some.crowded).toBe(false);
    expect(some.rows.every(({ h }) => h === 68)).toBe(true);
    const many = stageOf(recording, Array.from({ length: 5 }, () => ids).flat(), slim);
    expect(many.crowded).toBe(true);
    expect(many.height).toBeLessThan(slim.height);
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

  it("keeps the grip over its line and inside the window", () => {
    expect(placeGrip(450, 74, 900)).toBe(413);
    for (const x of [-500, 0, 899, 5000]) {
      const left = placeGrip(x, 74, 900);
      expect(left).toBeGreaterThanOrEqual(0);
      expect(left + 74).toBeLessThanOrEqual(900);
    }
  });
});

describe("the times beside the folds", () => {
  const words = () => "1 h 50 min";
  const placed = (width: number) => {
    const fitted = fitScale(tape, tape.from, tape.to, width);
    const tabs = placeTabs(fitted, 0, width, words);
    return { fitted, tabs, edges: placeEdges(fitted, 0, width, tabs) };
  };

  it("are all there, in order and apart", () => {
    for (const width of [1500, 900, 480, 330]) {
      const { edges } = placed(width);
      expect(edges.map(({ words: time }) => time)).toEqual(
        folds.flatMap(({ from, to }) => [clock(from), clock(to)]),
      );
      for (const lifted of [true, false]) {
        const line = edges.filter((edge) => edge.lifted === lifted);
        for (const [i, edge] of line.entries()) {
          const next = line[i + 1];
          if (next !== undefined) expect(edge.left + edge.width).toBeLessThan(next.left);
        }
      }
    }
  });

  it("are left out whole where they would lie on each other", () => {
    // A word every half an hour, for ten hours.
    const workerId = "00000000-0000-4000-8000-000000000001";
    const said = Array.from({ length: 20 }, (_, i) => ({
      seq: i + 1,
      ts: tape.from + i * 30 * 60_000,
      type: "worker_state",
      payload: { workerId, state: "running" },
    }));
    const log = foldLog(said);
    const quiet = foldsOf(log, log.to);
    const close = fitScale(
      { from: log.from, to: log.to, folds: quiet, open: new Map() },
      log.from,
      log.to,
      480,
    );
    const edges = placeEdges(close, 0, 480, placeTabs(close, 0, 480, words));
    expect(edges.length).toBeGreaterThan(8);
    expect(edges.length).toBeLessThan(2 * quiet.length);
    const lying = edges.filter((a, i) =>
      edges
        .slice(0, i)
        .some(
          (b) =>
            a.lifted === b.lifted && !(a.left >= b.left + b.width || b.left >= a.left + a.width),
        ),
    );
    expect(lying).toEqual([]);
  });

  it("leave a playhead that rests on the edge six pixels, where there is room for that", () => {
    const { fitted, edges } = placed(1500);
    const [before, after] = edges;
    const [fold] = folds;
    if (!(before && after && fold)) throw new Error("the night has a fold");
    expect(fitted.x(fold.from) - (before.left + before.width)).toBeCloseTo(6);
    expect(after.left - fitted.x(fold.to)).toBeCloseTo(6);
  });

  it("stand on one line while they have room, and make the ruler higher when they do not", () => {
    expect(placed(1500).edges.some(({ lifted }) => lifted)).toBe(false);
    expect(placed(330).edges.filter(({ lifted }) => lifted)).toHaveLength(1);
    const height = (width: number) =>
      rulerOf(fitScale(tape, tape.from, tape.to, width), 0, width, words).height;
    expect(height(1500)).toBe(76);
    expect(height(330)).toBe(112);
  });

  it("lifts the time of the fold whose tab is right above it", () => {
    const { tabs, edges } = placed(330);
    const lower = tabs.find(({ row }) => row === 1);
    const lifted = edges.find((edge) => edge.lifted);
    if (lower === undefined || lifted === undefined) throw new Error("nothing is stacked");
    expect([clock(lower.fold.from), clock(lower.fold.to)]).toContain(lifted.words);
  });
});

describe("rulerOf", () => {
  it("has no row of tabs where no fold is in view", () => {
    const close = fitScale(tape, nightTime("22:30:00"), nightTime("22:50:00"), 900);
    const offset = close.x(nightTime("22:30:00"));
    expect(rulerOf(close, offset, 900, () => "x")).toMatchObject({ tabs: [], height: 52 });
  });
});

describe("clustersOf", () => {
  const every = { x: (at: number) => scale.x(at), least: 0 };
  it("always has more than one stretch to press", () => {
    const clusters = clustersOf(recording, tape.from, tape.to, present, every);
    expect(clusters.length).toBe(folds.length + 1);
    expect(clusters.at(-1)).toMatchObject({ workers: 3, waited: 2 });
    const calm = clustersOf(
      recording,
      nightTime("22:10:00"),
      nightTime("22:50:00"),
      present,
      every,
    );
    expect(calm).toHaveLength(4);
  });

  it("joins stretches that begin too close to be pressed apart, and never all of them", () => {
    const apart = clustersOf(recording, tape.from, tape.to, present, every);
    const [first, second] = apart;
    const end = apart.at(-1);
    if (first === undefined || second === undefined) throw new Error("the night has stretches");
    const gap = scale.x(second.from) - scale.x(first.from);
    const joined = clustersOf(recording, tape.from, tape.to, present, { ...every, least: gap + 1 });
    expect(joined.length).toBeLessThan(apart.length);
    expect(joined[0]?.from).toBe(first.from);
    expect(joined[0]?.to).toBeGreaterThanOrEqual(second.to);
    expect(joined.at(-1)?.to).toBe(end?.to);
    for (const [i, { from }] of joined.entries()) {
      const next = joined[i + 1];
      if (next) expect(scale.x(next.from) - scale.x(from)).toBeGreaterThan(gap);
    }
    // A press on the only one would open what is open already.
    const wide = clustersOf(recording, tape.from, tape.to, present, { ...every, least: 5000 });
    expect(wide.length).toBeGreaterThan(1);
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
