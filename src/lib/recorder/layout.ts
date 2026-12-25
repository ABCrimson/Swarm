// What stands where on the strip: the lanes, the marks on them, the tabs over
// the folds and the grip among them. Pure, so what is drawn, what a pointer
// hits and what a test asks are one answer.

import { DAY_MS } from "#lib/recorder/clock";
import { type Mark, markOf } from "#lib/recorder/marks";
import {
  type Lane,
  type Moment,
  type PermissionRequest,
  type Recording,
  SILENT_AFTER_MS,
  search,
  type Turn,
} from "#lib/recorder/recording";
import type { Fold, Scale, Segment } from "#lib/recorder/scale";

/** The ruler: a row of tabs, then the times. Tabs that would collide stand on two rows. */
export const TAB_ROW = 24;
const TIME_ROW = 28;
/** The strip's margin above its first lane, where the scale is notched in, and below its last. */
const LIP = 8;
export const FOOT = 9;
/** Under this a lane has no room for a name, and the strip offers stretches of time instead. */
export const CROWD_BELOW = 14;
const LANE_MAX = 60;
const LANE_SLIM = 58;
/** Room for a cluster's words under its lanes. */
const CROWD_FOOT = 40;
/** Quiet this long separates one night's work from the next. */
const NIGHT_APART_MS = 6 * 3_600_000;

export interface Row {
  readonly lane: Lane;
  readonly y: number;
  readonly h: number;
  /** The middle and the height of the lane's bar. */
  readonly cy: number;
  readonly bar: number;
  /** The radius of a mark; under 4 it is only a notch. */
  readonly radius: number;
  /** Whether marks carry words. */
  readonly roomy: boolean;
}

/** One or more marks too close to be drawn apart. */
export interface Spot {
  readonly row: Row;
  readonly x: number;
  readonly moments: readonly Moment[];
  /** The most serious of them, which is the one drawn. */
  readonly top: Moment;
  readonly mark: Mark;
}

export interface Tab {
  readonly fold: Fold;
  readonly words: string;
  readonly left: number;
  readonly width: number;
  readonly row: 0 | 1;
}

/** A stretch of activity, offered whole where lanes are too thin to name. */
export interface Cluster {
  readonly from: number;
  readonly to: number;
  readonly workers: number;
  readonly waited: number;
}

/** What the strip needs to know beyond the recording. */
export interface Present {
  readonly now: number;
  /** The seqs of the requests that wait at `now`. */
  readonly waiting: ReadonlySet<number>;
}

/** How a worker's marks are looked up without a pass over the whole recording. */
export type MarksByLane = ReadonlyMap<string | null, readonly Moment[]>;

export function marksByLane(recording: Recording): MarksByLane {
  return Map.groupBy(recording.moments, ({ worker }) => worker);
}

/** The lanes whose line crosses the stretch, in the recording's order; all of an empty stretch would be blank. */
export function lanesIn(
  recording: Recording,
  from: number,
  to: number,
  waiting: ReadonlySet<number>,
): string[] {
  const lanes = [...recording.lanes.values()];
  const crossing = lanes.filter(
    (lane) =>
      lane.first <= to && (lane.last >= from || lane.requests.some(({ seq }) => waiting.has(seq))),
  );
  return (crossing.length > 0 ? crossing : lanes.slice(-8)).map(({ id }) => id);
}

export interface Stage {
  readonly rows: readonly Row[];
  /** The height of the ruler. */
  readonly ruler: number;
  readonly height: number;
  /** Whether the lanes are too thin to name. */
  readonly crowded: boolean;
}

/** Sets the lanes into `height` pixels; `slim` gives each a fixed height and lets the page scroll. */
export function stageOf(
  recording: Recording,
  ids: readonly string[],
  { height, stacked, slim }: { height: number; stacked: boolean; slim: boolean },
): Stage {
  const ruler = TIME_ROW + TAB_ROW * (stacked ? 2 : 1);
  const lanes = ids.flatMap((id) => recording.lanes.get(id) ?? []);
  const room = height - ruler - LIP - FOOT;
  const even = room / Math.max(1, lanes.length);
  const crowded = !slim && even < CROWD_BELOW;
  const h = slim
    ? LANE_SLIM
    : Math.min(LANE_MAX, crowded ? (room - CROWD_FOOT) / lanes.length : even);
  const bar = Math.max(3, Math.min(17, h * 0.38));
  const roomy = !slim && h >= 31;
  const rows = lanes.map((lane, i): Row => {
    const y = ruler + LIP + i * h;
    const low = slim || roomy;
    return {
      lane,
      y,
      h,
      bar,
      roomy,
      cy: low ? y + h - bar / 2 - Math.max(4, h * 0.12) : y + h / 2,
      radius: h >= 28 ? 8 : h >= CROWD_BELOW ? 6 : 2.2,
    };
  });
  const used = Math.round(ruler + LIP + FOOT + h * lanes.length + (crowded ? CROWD_FOOT : 0));
  return { rows, ruler, height: used, crowded };
}

/** The marks of a lane between two times, those that would overlap gathered into one spot. */
export function spotsOn(
  recording: Recording,
  row: Row,
  moments: readonly Moment[],
  scale: Scale,
  { from, to, present }: { from: number; to: number; present: Present },
): Spot[] {
  const start = search(moments.length, (i) => (moments[i]?.at ?? from) < from);
  const spots: { x: number; moments: Moment[] }[] = [];
  for (let i = start; i < moments.length; i++) {
    const moment = moments[i];
    if (moment === undefined || moment.at > to) break;
    // A finished turn is its bar.
    if (moment.kind === "finished") continue;
    const x = scale.x(moment.at);
    const last = spots.at(-1);
    if (last !== undefined && x - last.x < row.radius * 2 + 2) last.moments.push(moment);
    else spots.push({ x, moments: [moment] });
  }
  return spots.flatMap((spot): Spot[] => {
    const marks = spot.moments.map((moment) => ({
      moment,
      mark: markOf(recording, moment, present),
    }));
    const [first] = marks;
    if (first === undefined) return [];
    const top = marks.reduce((a, b) => (b.mark.weight > a.mark.weight ? b : a), first);
    return [{ row, x: spot.x, moments: spot.moments, top: top.moment, mark: top.mark }];
  });
}

/** When a wait ends on the strip. One the log never closes ends when its worker is presumed gone. */
export function waitEnd(request: PermissionRequest, lane: Lane, { now, waiting }: Present): number {
  if (request.end !== null) return request.end;
  if (waiting.has(request.seq)) return now;
  return Math.min(request.expires ?? now, Math.max(request.at, lane.last) + SILENT_AFTER_MS, now);
}

/** How far a turn's bar reaches, and whether it frays out there for want of a recorded end. */
export function turnReach(
  turn: Turn,
  { now, waiting }: Present,
): { readonly end: number; readonly frayed: boolean } {
  if (turn.end !== null) return { end: turn.end, frayed: false };
  if (turn.outcome === "unrecorded") return { end: turn.last, frayed: false };
  if (turn.requests.some((seq) => waiting.has(seq))) return { end: turn.last, frayed: false };
  return now - turn.last > SILENT_AFTER_MS
    ? { end: turn.last, frayed: true }
    : { end: now, frayed: false };
}

/** What a pointer at `x`, `y` is on: a spot within 12 pixels, else the turn or the wait under it. */
export type Hit =
  | { readonly on: "spot"; readonly spot: Spot }
  | { readonly on: "wait"; readonly row: Row; readonly request: PermissionRequest }
  | { readonly on: "turn"; readonly row: Row; readonly turn: Turn }
  | { readonly on: "fold"; readonly segment: Segment }
  | { readonly on: "lane"; readonly row: Row };

export function hitAt(
  {
    rows,
    spots,
    scale,
    present,
  }: {
    rows: readonly Row[];
    spots: readonly Spot[];
    scale: Scale;
    present: Present;
  },
  x: number,
  y: number,
): Hit | null {
  const row = rows.find((candidate) => y >= candidate.y && y < candidate.y + candidate.h);
  if (row !== undefined) {
    let nearest: Spot | null = null;
    for (const spot of spots) {
      if (spot.row.lane.id !== row.lane.id || Math.abs(spot.x - x) > 12) continue;
      if (nearest === null || Math.abs(spot.x - x) < Math.abs(nearest.x - x)) nearest = spot;
    }
    if (nearest !== null) return { on: "spot", spot: nearest };
    if (Math.abs(y - row.cy) <= Math.max(8, row.bar / 2 + 3)) {
      const { lane } = row;
      const wait = lane.requests.findLast(
        (request) => x >= scale.x(request.at) && x <= scale.x(waitEnd(request, lane, present)),
      );
      if (wait !== undefined) return { on: "wait", row, request: wait };
      const turn = lane.turns.findLast(
        (candidate) =>
          x >= scale.x(candidate.start) && x <= scale.x(turnReach(candidate, present).end),
      );
      if (turn !== undefined) return { on: "turn", row, turn };
    }
  }
  const segment = scale.segments.find(
    (candidate) => candidate.fold !== null && x > candidate.x0 && x < candidate.x1,
  );
  if (segment !== undefined && segment.crease > 0.5) return { on: "fold", segment };
  return row === undefined ? null : { on: "lane", row };
}

// ── The ruler's first row ───────────────────────────

const GAP = 4;

/** The width a tab or the grip takes for its words: its style sets it, so nothing has to be measured. */
export function tabWidth(words: string): number {
  return Math.max(TAB_ROW, Math.round(words.length * 6.5) + 16);
}

/**
 * Tabs for the folds in view, the longest quiet first: centred on the fold,
 * nudged while it still touches it, else on the second row. One that fits on
 * neither is left out whole, because half a label says nothing.
 */
export function placeTabs(
  scale: Scale,
  offset: number,
  width: number,
  wordsFor: (fold: Fold) => string,
): Tab[] {
  const taken: [Tab[], Tab[]] = [[], []];
  const inView = scale.segments.filter(
    ({ fold, x0, x1 }) => fold !== null && x1 > offset && x0 - offset < width,
  );
  for (const { fold, x0, x1 } of inView.toSorted((a, b) => b.to - b.from - (a.to - a.from))) {
    if (fold === null) continue;
    const words = wordsFor(fold);
    const w = tabWidth(words);
    const spots = [(x0 + x1 - w) / 2, x1 - w, x0].map((left) =>
      Math.max(0, Math.min(width - w, left - offset)),
    );
    for (const row of [0, 1] as const) {
      const left = spots.find((at) =>
        taken[row].every((tab) => at >= tab.left + tab.width + GAP || at + w <= tab.left - GAP),
      );
      if (left === undefined) continue;
      taken[row].push({ fold, words, left, width: w, row });
      break;
    }
  }
  return taken.flat().sort((a, b) => a.fold.from - b.fold.from);
}

/**
 * Where the grip stands for a playhead at `x`. It gives way to the tabs beside
 * it as far as it can and still touch its line; a tab it cannot clear, and the
 * one whose fold it is in, are left out for that moment, never half covered.
 */
export function placeGrip(
  x: number,
  w: number,
  width: number,
  tabs: readonly Tab[],
  inside: number | null,
): { readonly left: number; readonly hides: ReadonlySet<number> } {
  const others = tabs.filter(({ row, fold }) => row === 0 && fold.key !== inside);
  const clear = (left: number) =>
    others.every((tab) => left >= tab.left + tab.width + GAP || left + w <= tab.left - GAP);
  const held = (left: number) => Math.max(0, Math.min(width - w, left));
  const middle = held(x - w / 2);
  const beside = others
    .flatMap((tab) => [tab.left - GAP - w, tab.left + tab.width + GAP])
    .filter((left) => left <= x - 6 && left + w >= x + 6 && left === held(left))
    .sort((a, b) => Math.abs(a - middle) - Math.abs(b - middle));
  const left = [middle, ...beside].find(clear) ?? middle;
  const covered = others.filter(
    (tab) => left < tab.left + tab.width + GAP && left + w > tab.left - GAP,
  );
  const hides = new Set(covered.map(({ fold }) => fold.key));
  if (inside !== null) hides.add(inside);
  return { left, hides };
}

/**
 * The stretches a crowded strip is cut into: at every quiet of a night's
 * length, else at every quiet, else into quarters, so there is always
 * something large enough to press.
 */
export function clustersOf(
  recording: Recording,
  from: number,
  to: number,
  present: Present,
): Cluster[] {
  const cut = (quiet: readonly { readonly from: number; readonly to: number }[]) => {
    const edges = [from, ...quiet.flatMap((gap) => [gap.from, gap.to]), to];
    return Array.from({ length: edges.length / 2 }, (_, i) => ({
      from: edges[i * 2] ?? from,
      to: edges[i * 2 + 1] ?? to,
    })).filter((stretch) => stretch.to > stretch.from);
  };
  const quiet = [...recording.quiet, ...recording.tears]
    .filter((gap) => gap.from >= from && gap.to <= to)
    .sort((a, b) => a.from - b.from);
  let stretches = cut(quiet.filter((gap) => gap.to - gap.from >= NIGHT_APART_MS));
  if (stretches.length < 2) stretches = cut(quiet);
  if (stretches.length < 2) {
    const quarter = (to - from) / 4;
    stretches = [0, 1, 2, 3].map((i) => ({
      from: from + i * quarter,
      to: from + (i + 1) * quarter,
    }));
  }
  const lanes = [...recording.lanes.values()];
  return stretches.map((stretch) => {
    const active = lanes.filter((lane) => lane.first <= stretch.to && lane.last >= stretch.from);
    const waited = active.filter((lane) =>
      lane.requests.some(
        (request) => request.at <= stretch.to && waitEnd(request, lane, present) >= stretch.from,
      ),
    );
    return { ...stretch, workers: active.length, waited: waited.length };
  });
}

// ── The ruler's scale ───────────────────────────────

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const STEPS = [
  10 * SECOND,
  30 * SECOND,
  ...[1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440].map((minutes) => minutes * MINUTE),
];

/** The steps between labelled and unlabelled ticks: labels need 74 pixels, ticks 8. */
export function ticksFor(ppm: number): { readonly major: number; readonly minor: number } {
  const pixels = (step: number) => (step / MINUTE) * ppm;
  const major = STEPS.find((step) => pixels(step) >= 74) ?? DAY_MS * Math.ceil(74 / pixels(DAY_MS));
  const minor =
    STEPS.findLast((step) => step < major && major % step === 0 && pixels(step) >= 8) ?? major;
  return { major, minor };
}
