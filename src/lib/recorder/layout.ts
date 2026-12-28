// What stands where on the strip: the lanes, the marks on them, the tabs over
// the folds and the grip among them. Pure, so what is drawn, what a pointer
// hits and what a test asks are one answer.

import { clock, DAY_MS } from "#lib/recorder/clock";
import { type Mark, markOf } from "#lib/recorder/marks";
import {
  type Lane,
  type Moment,
  type PermissionRequest,
  type Recording,
  SILENT_AFTER_MS,
  search,
  type Turn,
  waitedUntil,
} from "#lib/recorder/recording";
import type { Fold, Scale, Segment } from "#lib/recorder/scale";

/**
 * The ruler: a row for the grip and the flag, a row of tabs while a fold is in
 * view, then the times. Tabs that would collide stand on two rows, and edge
 * times on two lines of a higher row. All of it follows from the view and none
 * of it from the playhead, so a drag never moves the strip.
 */
export const GRIP_ROW = 24;
export const TAB_ROW = 24;
const TIME_ROW = 28;
const TIME_ROW_LIFTED = 40;
/** The strip's surface past its first and its last instant; the grip hangs over the right one. */
export const PAD_LEFT = 14;
export const PAD_RIGHT = 40;
/** The strip's margin above its first lane, where the scale is notched in, and below its last. */
const LIP = 8;
export const FOOT = 9;
/** Under this a lane has no room for a name, and the strip offers stretches of time instead. */
export const CROWD_BELOW = 14;
/**
 * A lane's name is pressed, and a target has 24 pixels at the least. A recorder from
 * `HIGH_BOX` on gives every lane that, for up to `LANES_ASK` of its height; a lower one
 * keeps its lanes on one page, where the list has the same marks in rows high enough.
 */
const LANE_TARGET = 24;
const HIGH_BOX = 800;
const LANES_ASK = 0.7;
const LANE_MAX = 60;
/** A finger's target of 44 pixels over the marks, and their height. */
const LANE_SLIM = 68;
/** Lanes of a fixed height that would make a page of more boxes than this are a crowd too. */
const SLIM_BOXES = 3;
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

/** The least height of a lane in a recorder of `box` pixels; with less for each the strip is crowded. */
export const leastLane = (box: number): number => (box >= HIGH_BOX ? LANE_TARGET : CROWD_BELOW);

/**
 * How high the strip must be so that each of `lanes` is a target, or null where the
 * recorder is low or that is too much of it. It follows from their number and not
 * from the height the strip has, so asking for it never moves the answer.
 */
export function heightFor(lanes: number, ruler: number, box: number): number | null {
  const need = ruler + LIP + FOOT + lanes * LANE_TARGET;
  return box >= HIGH_BOX && need <= box * LANES_ASK ? need : null;
}

/**
 * Sets the lanes into `height` pixels. `slim` gives each a fixed height and lets
 * the page scroll; `height` is then the box the page scrolls in. Lanes that would
 * be lower than `least` are a crowd.
 */
export function stageOf(
  recording: Recording,
  ids: readonly string[],
  {
    height,
    ruler,
    slim,
    least = CROWD_BELOW,
  }: { height: number; ruler: number; slim: boolean; least?: number },
): Stage {
  const lanes = ids.flatMap((id) => recording.lanes.get(id) ?? []);
  const room = (slim ? height / 2 : height) - ruler - LIP - FOOT;
  const even = room / Math.max(1, lanes.length);
  const crowded = slim ? lanes.length * LANE_SLIM > height * SLIM_BOXES : even < least;
  const fair = crowded ? (room - CROWD_FOOT) / lanes.length : even;
  const h = slim && !crowded ? LANE_SLIM : Math.min(LANE_MAX, fair);
  const bar = Math.max(3, Math.min(17, h * 0.38));
  const roomy = !slim && h >= 31;
  const rows = lanes.map((lane, i): Row => {
    const y = ruler + LIP + i * h;
    const low = roomy || (slim && !crowded);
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

/**
 * When a wait ends on the strip. One whose end nobody knows is drawn to where
 * it stops counting as waiting: the end of its worker's turn, when its adapter
 * answers by itself, or when its worker is presumed gone.
 */
export function waitEnd(request: PermissionRequest, lane: Lane, { now, waiting }: Present): number {
  const until = waitedUntil(request);
  if (until !== null) return Math.min(until, now);
  if (waiting.has(request.seq)) return now;
  const presumed = request.end ?? request.expires;
  return Math.min(presumed ?? Math.max(request.at, lane.last) + SILENT_AFTER_MS, now);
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

// ── The ruler ───────────────────────────────────────

const GAP = 4;

/** The width a tab or the grip takes for its words: its style sets it, so nothing has to be measured. */
export function tabWidth(words: string, least = TAB_ROW): number {
  return Math.max(least, Math.round(words.length * 6.5) + 16);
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
  least = TAB_ROW,
): Tab[] {
  const taken: [Tab[], Tab[]] = [[], []];
  const inView = scale.segments.filter(
    ({ fold, x0, x1 }) => fold !== null && x1 > offset && x0 - offset < width,
  );
  for (const { fold, x0, x1 } of inView.toSorted((a, b) => b.to - b.from - (a.to - a.from))) {
    if (fold === null) continue;
    const words = wordsFor(fold);
    const w = tabWidth(words, least);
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

/** Where the grip stands for a playhead at `x`: over its line, or at the end the line is past. */
export function placeGrip(x: number, w: number, width: number): number {
  return Math.max(0, Math.min(width - w, x - w / 2));
}

/** The clock time at one side of a fold. */
export interface Edge {
  readonly words: string;
  readonly left: number;
  readonly width: number;
  /** Whether it stands a line higher, because its neighbour has the lower one. */
  readonly lifted: boolean;
}

/** The digits' widths in the ruler's bold type, 0 to 9; they are not all alike, and only so do two times that fit share a line. */
const DIGITS = [7.7, 3.9, 6.4, 6.6, 7.1, 6.8, 7, 5.9, 6.9, 7];
const COLON = 2.7;
/** From a line on the ruler to the words beside it: a playhead that rests on a fold's edge stands between the two. */
export const EDGE_GAP = 6;
/** How far a time may reach over its own fold, where nothing else is written. */
const EDGE_OVER = 16;
/** A narrower fold stands in a view of days, where its times would say nothing. */
const EDGES_FROM = 20;

function timeWidth(words: string): number {
  return Array.from(words, (sign) => DIGITS[Number(sign)] ?? COLON).reduce((a, b) => a + b, 0);
}

/**
 * The times at both edges of the folds in view. Two that would meet between
 * their folds each move a little over their own one, and when that is not
 * enough the one whose own tab is above it is lifted to a second line, so that a
 * tab and the time right under it speak of the same fold. One that would still
 * lie on another is left out whole.
 */
export function placeEdges(
  scale: Scale,
  offset: number,
  width: number,
  tabs: readonly Tab[],
): Edge[] {
  const folds = scale.segments.filter(
    ({ fold, crease, x0, x1 }) =>
      fold !== null && crease > 0.02 && x1 - x0 >= EDGES_FROM && x1 > offset && x0 < offset + width,
  );
  const edges: Edge[] = [];
  /** A time beside its fold, `shift` pixels over it. */
  const place = (fold: Segment, side: "from" | "to", shift = 0, lifted = false) => {
    const words = clock(fold[side]);
    const w = timeWidth(words);
    const beside = side === "from" ? fold.x0 - EDGE_GAP - w + shift : fold.x1 + EDGE_GAP - shift;
    const left = beside - offset;
    const free = edges.every(
      (edge) =>
        edge.lifted !== lifted ||
        left >= edge.left + edge.width + GAP ||
        left + w <= edge.left - GAP,
    );
    if (free && left >= 0 && left + w <= width) edges.push({ words, left, width: w, lifted });
  };
  for (const [i, fold] of folds.entries()) {
    const last = folds[i - 1];
    if (last === undefined) {
      place(fold, "from");
      continue;
    }
    const need = timeWidth(clock(last.to)) + timeWidth(clock(fold.from)) + 2 * EDGE_GAP + GAP;
    const short = Math.max(0, need - (fold.x0 - last.x1)) / 2;
    const over = Math.min(EDGE_OVER, (last.x1 - last.x0) / 2, (fold.x1 - fold.x0) / 2) + EDGE_GAP;
    const lift = short > over;
    const earlier = ownTab(tabs, last) > ownTab(tabs, fold);
    place(last, "to", Math.min(over, short), lift && earlier);
    place(fold, "from", Math.min(over, short), lift && !earlier);
  }
  const end = folds.at(-1);
  if (end !== undefined) place(end, "to");
  return edges;
}

/** The row a fold's tab stands on: the second one is right above the times. */
function ownTab(tabs: readonly Tab[], { fold }: Segment): number {
  return tabs.find((tab) => tab.fold.key === fold?.key)?.row ?? -1;
}

/** What stands over the strip as it is pulled now, and how much height that takes. */
export interface Ruler {
  readonly tabs: readonly Tab[];
  readonly edges: readonly Edge[];
  readonly height: number;
}

export function rulerOf(
  scale: Scale,
  offset: number,
  width: number,
  wordsFor: (fold: Fold) => string,
  least = TAB_ROW,
): Ruler {
  const tabs = placeTabs(scale, offset, width, wordsFor, least);
  const edges = placeEdges(scale, offset, width, tabs);
  const rows = Math.max(0, ...tabs.map(({ row }) => row + 1));
  const times = edges.some(({ lifted }) => lifted) ? TIME_ROW_LIFTED : TIME_ROW;
  return { tabs, edges, height: GRIP_ROW + rows * TAB_ROW + times };
}

/**
 * The stretches a crowded strip is cut into: at every quiet of a night's
 * length, else at every quiet, else into quarters. One that begins within
 * `least` pixels of the one before is a part of it, so each can be pressed.
 */
export function clustersOf(
  recording: Recording,
  from: number,
  to: number,
  present: Present,
  { x, least }: { readonly x: (at: number) => number; readonly least: number },
): Cluster[] {
  const joined = (stretches: readonly { readonly from: number; readonly to: number }[]) => {
    const wide: { from: number; to: number }[] = [];
    for (const { from: start, to: end } of stretches) {
      const last = wide.at(-1);
      if (last !== undefined && x(start) - x(last.from) < least) last.to = end;
      else wide.push({ from: start, to: end });
    }
    return wide;
  };
  const cut = (quiet: readonly { readonly from: number; readonly to: number }[]) => {
    const edges = [from, ...quiet.flatMap((gap) => [gap.from, gap.to]), to];
    const between = Array.from({ length: edges.length / 2 }, (_, i) => ({
      from: edges[i * 2] ?? from,
      to: edges[i * 2 + 1] ?? to,
    }));
    return joined(between.filter((stretch) => stretch.to > stretch.from));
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
    // One whose start is not loaded was there from before the first loaded event on.
    const since = ({ first, spawn }: Lane) => (recording.earlier && spawn === null ? from : first);
    const active = lanes.filter((lane) => since(lane) <= stretch.to && lane.last >= stretch.from);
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
