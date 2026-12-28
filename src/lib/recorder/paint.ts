// Draws the strip. The base canvas holds everything the recording and the
// view decide; the overlay holds a selection: a scrim that dims the base, and
// what belongs to the selection drawn again on top of it. So selecting never
// redraws the base, and dragging the playhead redraws neither.

import type { Chain, Step } from "#lib/recorder/chain";
import { clock, clockSeconds, DAY_MS, day, nextStep, onStep } from "#lib/recorder/clock";
import {
  EDGE_GAP,
  type Edge,
  FOOT,
  PAD_LEFT,
  PAD_RIGHT,
  type Present,
  type Row,
  type Spot,
  ticksFor,
  turnReach,
  waitEnd,
} from "#lib/recorder/layout";
import { type Glyph, keyOf, markOf, NOTABLE, type Tone } from "#lib/recorder/marks";
import {
  type Lane,
  type Moment,
  type PermissionRequest,
  type Recording,
  search,
  type ToolCall,
  type Turn,
} from "#lib/recorder/recording";
import type { Scale } from "#lib/recorder/scale";
import { callName } from "#lib/recorder/words";
import { isLimit } from "#lib/thread/status";

const MINUTE = 60_000;
/** From this many pixels a minute on, a tool call is drawn as long as it took. */
const CALLS_FROM_PPM = 22;
/** From this many on, it is named. */
const NAMES_FROM_PPM = 60;
/** How much of the bare strip lies over what is not selected. */
const SCRIM = 0.68;
/** A call's bar and its texture are counted in columns this wide. */
const COLUMN = 3;

/** The strip's colours, each a token of `tokens.css`. */
const INKS = {
  void: "var(--color-void)",
  strip: "var(--color-strip)",
  stripLit: "var(--color-strip-lit)",
  stripLine: "var(--color-strip-line)",
  stripEdge: "var(--color-strip-edge)",
  shade: "var(--color-strip-shade)",
  light: "var(--color-strip-light)",
  work: "var(--color-work)",
  workSoft: "var(--color-work-soft)",
  wait: "var(--color-amber)",
  waitSoft: "var(--color-wait-soft)",
  fail: "var(--color-rose)",
  failSoft: "var(--color-fail-soft)",
  still: "var(--color-still)",
  stillSoft: "var(--color-still-soft)",
  text: "var(--color-fg)",
  textStrong: "var(--color-fg-bright)",
  textSoft: "var(--color-fg-muted)",
  thread: "var(--color-thread)",
} as const;

export type Ink = Readonly<Record<keyof typeof INKS | "shadeOff" | "lightOff", string>>;

/** Resolves the inks where `host` stands: a canvas knows no custom properties. */
export function readInk(host: Element): Ink {
  const probe = document.createElement("i");
  // Forced colours have replaced the tokens themselves by system colours already.
  probe.style.setProperty("forced-color-adjust", "none");
  // Under reduced motion every element has a transition of 0.01 ms, and a colour
  // read as one starts is the colour before it.
  probe.style.transitionProperty = "none";
  host.append(probe);
  const resolve = (value: string): string => {
    probe.style.color = value;
    return getComputedStyle(probe).color;
  };
  // A fade to `transparent` would pass through grey; this is the same colour without strength.
  const off = (value: string) => resolve(`oklch(from ${value} l c h / 0)`);
  const ink = {
    void: resolve(INKS.void),
    strip: resolve(INKS.strip),
    stripLit: resolve(INKS.stripLit),
    stripLine: resolve(INKS.stripLine),
    stripEdge: resolve(INKS.stripEdge),
    shade: resolve(INKS.shade),
    light: resolve(INKS.light),
    work: resolve(INKS.work),
    workSoft: resolve(INKS.workSoft),
    wait: resolve(INKS.wait),
    waitSoft: resolve(INKS.waitSoft),
    fail: resolve(INKS.fail),
    failSoft: resolve(INKS.failSoft),
    still: resolve(INKS.still),
    stillSoft: resolve(INKS.stillSoft),
    text: resolve(INKS.text),
    textStrong: resolve(INKS.textStrong),
    textSoft: resolve(INKS.textSoft),
    thread: resolve(INKS.thread),
    shadeOff: off(INKS.shade),
    lightOff: off(INKS.light),
  };
  probe.remove();
  return ink;
}

/** Everything the strip is drawn from. The spots' `x` counts from the strip's start, as a pointer's does. */
export interface StripView {
  readonly recording: Recording;
  readonly present: Present;
  readonly scale: Scale;
  readonly offset: number;
  readonly width: number;
  readonly height: number;
  readonly ruler: number;
  readonly rows: readonly Row[];
  readonly spots: readonly Spot[];
  /** The times beside the folds. */
  readonly edges: readonly Edge[];
  /** When the person left; null when that is not known. */
  readonly left: number | null;
  /** Whether history before the strip's start exists and is not loaded. */
  readonly torn: boolean;
  readonly ink: Ink;
  readonly sans: string;
  readonly mono: string;
}

interface Crease {
  readonly x: number;
  readonly dip: number;
}

interface Pleat {
  readonly from: number;
  readonly to: number;
  readonly x0: number;
  readonly x1: number;
  readonly creases: readonly Crease[];
  readonly crease: number;
  readonly tear: boolean;
}

type Context = CanvasRenderingContext2D;
type Span = readonly [number, number];

/** What both canvases share: the strip's geometry, bent through its folds. */
class Pen {
  readonly ctx: Context;
  readonly view: StripView;
  readonly pleats: readonly Pleat[];
  readonly top: number;
  readonly bottom: number;
  readonly start: number;
  readonly end: number;
  /** The visible times, with a margin for what reaches in from outside. */
  readonly from: number;
  readonly to: number;

  constructor(ctx: Context, view: StripView) {
    this.ctx = ctx;
    this.view = view;
    const { scale, offset, width, rows } = view;
    this.top = view.ruler;
    this.bottom = view.height - FOOT;
    this.from = scale.at(offset - 40);
    this.to = scale.at(offset + width + 40);
    this.start = Math.max(-20, this.x(scale.tape.from) - PAD_LEFT);
    this.end = Math.min(width + 20, this.x(scale.tape.to) + PAD_RIGHT);
    // With thin lanes a deep dip would throw a bar into its neighbour's lane.
    const depth = (rows[0]?.h ?? 40) < 16 ? 0.024 : 0.07;
    this.pleats = scale.segments.flatMap(({ fold, crease, ...segment }): Pleat[] => {
      const x0 = segment.x0 - offset;
      const x1 = segment.x1 - offset;
      if (fold === null || crease <= 0.02 || x1 < -60 || x0 > width + 60) return [];
      const facets = x1 - x0 < 20 ? 2 : 4;
      const creases = Array.from({ length: facets + 1 }, (_, i) => ({
        x: x0 + ((x1 - x0) * i) / facets,
        dip: i % 2 === 1 && fold.kind === "quiet" ? depth * crease : 0,
      }));
      const { from, to } = fold;
      return [{ from, to, x0, x1, creases, crease, tear: fold.kind === "tear" }];
    });
  }

  x(at: number): number {
    return this.view.scale.x(at) - this.view.offset;
  }

  /** `y` at `x`, pulled to the middle where the strip dips. */
  y(x: number, y: number): number {
    const middle = (this.top + this.bottom) / 2;
    return middle + (y - middle) * (1 - this.#dip(x));
  }

  #dip(x: number): number {
    const pleat = this.pleats.find(({ x0, x1 }) => x > x0 && x < x1);
    if (pleat === undefined) return 0;
    const { creases } = pleat;
    const next = creases.findIndex((crease) => crease.x >= x);
    const a = creases[next - 1];
    const b = creases[next];
    if (a === undefined || b === undefined) return 0;
    return a.dip + ((x - a.x) / (b.x - a.x)) * (b.dip - a.dip);
  }

  /** The places where a run from `a` to `b` bends, its ends included. */
  bends(a: number, b: number): number[] {
    const between = this.pleats.flatMap(({ creases }) =>
      creases.filter(({ x }) => x > a && x < b).map(({ x }) => x),
    );
    return [a, ...between, b];
  }

  rule(a: number, b: number, y: number): void {
    const { ctx } = this;
    ctx.beginPath();
    for (const x of this.bends(a, b)) ctx.lineTo(x, this.y(x, y));
    ctx.stroke();
  }

  /** A path around a band of the strip. */
  band(a: number, b: number, y0: number, y1: number): void {
    const { ctx } = this;
    const xs = this.bends(a, b);
    ctx.beginPath();
    if (xs.length === 2 && this.y(a, y0) === y0 && this.y(b, y0) === y0) {
      ctx.roundRect(a, y0, b - a, y1 - y0, Math.min(2.5, (b - a) / 2));
      return;
    }
    for (const x of xs) ctx.lineTo(x, this.y(x, y0));
    for (const x of xs.toReversed()) ctx.lineTo(x, this.y(x, y1));
    ctx.closePath();
  }

  /** The strip's own outline, its left end torn where history is missing. */
  outline(): void {
    const { ctx, top, bottom, start } = this;
    const xs = this.bends(start, this.end);
    ctx.beginPath();
    for (const x of xs) ctx.lineTo(x, this.y(x, top));
    for (const x of xs.toReversed()) ctx.lineTo(x, this.y(x, bottom));
    if (this.view.torn && start > -20) this.#rip(start, bottom, top);
    ctx.closePath();
  }

  /** A torn edge at `x` from one height to another. */
  #rip(x: number, from: number, to: number): void {
    const teeth = Math.max(6, Math.round(Math.abs(to - from) / 13));
    for (let i = 1; i < teeth; i++) {
      const bite = [7, 1, 9, 3, 6, 0, 5, 2][i % 8] ?? 0;
      this.ctx.lineTo(x + bite, from + ((to - from) * i) / teeth);
    }
  }

  /** Light falls from the left, so a facet that turns away goes dark. A tear shows the page. */
  folds(): void {
    const { ctx, top, bottom } = this;
    const { ink } = this.view;
    for (const pleat of this.pleats) {
      if (pleat.tear) {
        ctx.fillStyle = ink.void;
        ctx.beginPath();
        ctx.moveTo(pleat.x0 + 2, top - 2);
        this.#rip(pleat.x0 + 2, top - 2, bottom + 2);
        ctx.lineTo(pleat.x0 + 2, bottom + 2);
        ctx.lineTo(pleat.x1 - 11, bottom + 2);
        this.#rip(pleat.x1 - 11, bottom + 2, top - 2);
        ctx.lineTo(pleat.x1 - 11, top - 2);
        ctx.closePath();
        ctx.fill();
        continue;
      }
      ctx.save();
      ctx.globalAlpha *= pleat.crease;
      for (const [i, { x: a }] of pleat.creases.entries()) {
        const b = pleat.creases[i + 1]?.x;
        if (b === undefined) break;
        const away = i % 2 === 0;
        const tone = ctx.createLinearGradient(a, 0, b, 0);
        tone.addColorStop(0, away ? ink.shadeOff : ink.light);
        tone.addColorStop(1, away ? ink.shade : ink.lightOff);
        ctx.fillStyle = tone;
        ctx.fillRect(a, top, b - a, bottom - top);
        if (away) continue;
        ctx.fillStyle = ink.light;
        ctx.fillRect(a, top, 1, bottom - top);
      }
      ctx.restore();
    }
  }

  // ── A lane's contents ──

  /** The bare lane: lit for as long as the worker is known to have been there, under a line. */
  ground(row: Row): void {
    if (row.h < 9) return;
    const { ctx } = this;
    const { ink, rows } = this.view;
    const ended = row.lane.ends.at(-1);
    const a = Math.max(this.start, this.x(row.lane.first) - PAD_LEFT);
    const b = ended === undefined ? this.end : Math.min(this.end, this.x(ended.at) + PAD_LEFT);
    if (b > a) {
      ctx.fillStyle = ink.stripLit;
      this.band(a, b, row.y + 1, row.y + row.h);
      ctx.fill();
    }
    if (row === rows[0]) return;
    ctx.strokeStyle = ink.stripLine;
    ctx.lineWidth = 1;
    this.rule(this.start, this.end, Math.round(row.y) + 0.5);
  }

  line(row: Row): void {
    const { ctx } = this;
    const { ink, present } = this.view;
    const { lane, cy } = row;
    if (row.h < 9) return;
    const start = Math.max(this.x(lane.first), this.start);
    const ended = lane.ends.at(-1);
    const last = this.x(ended?.at ?? lane.last);
    ctx.strokeStyle = ink.still;
    ctx.lineWidth = 1.5;
    if (last > start) this.rule(start, Math.min(last, this.end), cy);
    if (ended !== undefined || this.x(present.now) - last <= 6) return;
    // Not heard from again, and not known to have ended either.
    ctx.save();
    ctx.setLineDash([1.5, 5]);
    this.rule(Math.max(start, last + 4), this.end, cy);
    ctx.restore();
  }

  turn(row: Row, turn: Turn): void {
    const { ctx } = this;
    const { ink, present, recording } = this.view;
    const { end, frayed } = turnReach(turn, present);
    if (end < this.from || turn.start > this.to) return;
    const y0 = row.cy - row.bar / 2;
    const y1 = row.cy + row.bar / 2;
    const x0 = this.x(turn.start);
    const x1 = Math.max(x0 + 2, this.x(end) - (turn.end === null ? 0 : 1));
    if (turn.outcome === "unrecorded") {
      const tail = ctx.createLinearGradient(x0, 0, x1 + 26, 0);
      tail.addColorStop(0, ink.still);
      tail.addColorStop(1, ink.strip);
      ctx.fillStyle = tail;
      ctx.fillRect(x0, y0 + row.bar / 4, x1 + 26 - x0, row.bar / 2);
      return;
    }
    const tone = turnTone(turn);
    ctx.fillStyle = softOf(ink, tone);
    this.band(x0, x1, y0, y1);
    ctx.fill();
    if (frayed) {
      ctx.save();
      const strength = ctx.globalAlpha;
      for (let k = 0; k < 5; k++) {
        ctx.globalAlpha = strength * (0.9 - k * 0.17);
        this.band(x1 + 2 + k * 6, x1 + 5 + k * 6, y0, y1);
        ctx.fill();
      }
      ctx.restore();
    }
    const asked = new Set(turn.requests.map((seq) => recording.requests.get(seq)?.callSeq));
    this.#calls(turn.calls, asked, ink[tone], y0, row.bar);
  }

  /** Close up each call is as long as it took; from afar the bar swells where calls were dense. */
  #calls(
    calls: readonly ToolCall[],
    asked: ReadonlySet<number | null | undefined>,
    tone: string,
    y0: number,
    bar: number,
  ): void {
    const { ctx } = this;
    const { scale, offset, ink } = this.view;
    const first = search(calls.length, (i) => (calls[i]?.at ?? this.from) < this.from);
    if (scale.ppm >= CALLS_FROM_PPM) {
      // One call before the edge can still reach into view.
      for (const call of calls.slice(Math.max(0, first - 1))) {
        if (call.at > this.to) break;
        const x = this.x(call.at);
        const end = asked.has(call.seq) ? call.at : (call.end ?? call.at);
        ctx.fillStyle = call.failed ? ink.fail : tone;
        // One that failed is as high as its turn, so it is told without its colour.
        const inset = call.failed ? 0 : 3;
        this.band(x, x + Math.max(2, this.x(end) - x - 1), y0 + inset, y0 + bar - inset);
        ctx.fill();
      }
      return;
    }
    ctx.fillStyle = tone;
    const full = 1.6 + (COLUMN / scale.ppm) * 3.2;
    let column = Number.NaN;
    let count = 0;
    const flush = () => {
      if (count === 0) return;
      const tall = Math.max(2, Math.min(1, (0.6 + count) / full) * (bar - 1));
      ctx.fillRect(column * COLUMN - offset, y0 + (bar - tall) / 2, 2, tall);
    };
    for (const { at } of calls.slice(first)) {
      if (at > this.to) break;
      const next = Math.floor(scale.x(at) / COLUMN);
      if (next !== column) {
        flush();
        column = next;
        count = 0;
      }
      count += 1;
    }
    flush();
  }

  /** A wait is a stretch of time, so it is drawn as one. */
  wait(row: Row, request: PermissionRequest): void {
    const { ctx } = this;
    const { ink, offset, width, present } = this.view;
    const end = waitEnd(request, row.lane, present);
    if (end < this.from || request.at > this.to) return;
    const x0 = this.x(request.at);
    // One that is still unanswered runs off the end of the strip.
    const x1 = present.waiting.has(request.seq) ? this.end : this.x(end);
    if (x1 - x0 < 3) return;
    const y0 = row.cy - row.bar / 2 - 1;
    const y1 = row.cy + row.bar / 2 + 1;
    this.band(x0, x1, y0, y1);
    ctx.fillStyle = ink.strip;
    ctx.fill();
    ctx.fillStyle = ink.waitSoft;
    ctx.fill();
    ctx.save();
    ctx.clip();
    ctx.strokeStyle = ink.wait;
    ctx.lineWidth = row.h < 14 ? 1 : 2;
    ctx.beginPath();
    const from = Math.max(-20, x0);
    for (let x = from - row.bar - ((from + offset) % 7); x < Math.min(width, x1) + 4; x += 7) {
      ctx.moveTo(x, y1 + 2);
      ctx.lineTo(x + row.bar + 4, y0 - 2);
    }
    ctx.stroke();
    ctx.restore();
    ctx.strokeStyle = ink.wait;
    ctx.lineWidth = 1.5;
    this.band(x0, x1, y0, y1);
    ctx.stroke();
  }

  spot({ row, x: along, moments, mark }: Spot): void {
    const { ctx } = this;
    const { ink, offset } = this.view;
    const x = along - offset;
    if (moments.length > 1 && row.radius >= 4) {
      ctx.beginPath();
      ctx.arc(x + 3, row.cy, row.radius - 0.75, 0, 2 * Math.PI);
      ctx.fillStyle = ink.strip;
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = ink.still;
      ctx.stroke();
    }
    drawGlyph(ctx, mark.glyph, x, row.cy, row.radius, ink);
  }
}

function turnTone({ outcome, error }: Turn): "work" | "wait" | "fail" | "still" {
  if (outcome === "failed") return isLimit(error) ? "wait" : "fail";
  return outcome === "interrupted" || outcome === "cut" ? "still" : "work";
}

function softOf(ink: Ink, tone: "work" | "wait" | "fail" | "still"): string {
  switch (tone) {
    case "wait":
      return ink.waitSoft;
    case "fail":
      return ink.failSoft;
    case "still":
      return ink.stillSoft;
    case "work":
      return ink.workSoft;
  }
}

const PATHS = new Map<string, Path2D>();

function pathOf(data: string): Path2D {
  const known = PATHS.get(data);
  if (known !== undefined) return known;
  const path = new Path2D(data);
  PATHS.set(data, path);
  return path;
}

function drawGlyph(ctx: Context, glyph: Glyph, x: number, y: number, r: number, ink: Ink): void {
  const tone = ink[glyph.tone satisfies Tone];
  if (r < 4) {
    // Too small for its glyph. A failure is whole, a wait is cut in two, any other mark is thin.
    ctx.fillStyle = tone;
    if (glyph.tone === "wait") {
      ctx.fillRect(x - 1.5, y - r - 0.5, 3, r - 0.5);
      ctx.fillRect(x - 1.5, y + 1, 3, r - 0.5);
    } else {
      const wide = glyph.tone === "fail" ? 3 : 1.5;
      ctx.fillRect(x - wide / 2, y - r - 0.5, wide, r * 2 + 1);
    }
    return;
  }
  const body = (grow: number) => {
    ctx.beginPath();
    if (glyph.body === "square") {
      ctx.roundRect(x - r - grow, y - r - grow, (r + grow) * 2, (r + grow) * 2, 3);
    } else ctx.arc(x, y, r + grow, 0, 2 * Math.PI);
  };
  if (glyph.body === "dot") {
    ctx.beginPath();
    ctx.arc(x, y, 3, 0, 2 * Math.PI);
    ctx.fillStyle = tone;
    ctx.fill();
    return;
  }
  // A margin of bare strip keeps the mark apart from the bar it stands on.
  body(1.5);
  ctx.fillStyle = ink.strip;
  ctx.fill();
  const ring = glyph.body === "ring";
  body(ring ? -0.75 : 0);
  if (ring) {
    ctx.strokeStyle = tone;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  } else {
    ctx.fillStyle = tone;
    ctx.fill();
  }
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(r / 7, r / 7);
  ctx.strokeStyle = ring ? tone : ink.void;
  ctx.lineWidth = 1.6;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.stroke(pathOf(glyph.path));
  ctx.restore();
}

/** What is left of a row for words. */
class Room {
  readonly #taken: Span[] = [];
  readonly #width: number;
  readonly #pleats: readonly Pleat[];

  constructor(width: number, pleats: readonly Pleat[] = []) {
    this.#width = width;
    this.#pleats = pleats;
  }

  /** Whether words fit here, `gap` pixels from any others: closer, two labels read as one phrase. */
  free(a: number, b: number, gap = 12): boolean {
    return (
      a >= 2 &&
      b <= this.#width - 2 &&
      this.#pleats.every(({ x0, x1 }) => b < x0 - 1 || a > x1 + 1) &&
      this.#taken.every(([c, d]) => b < c - gap || a > d + gap)
    );
  }

  take(a: number, b: number): void {
    this.#taken.push([a, b]);
  }
}

/** Where words were written on the lanes: a mark's by its {@link keyOf}, a tool call's by its seq. */
export type Written = ReadonlyMap<string, Words>;

interface Words {
  readonly lane: string;
  readonly left: number;
  readonly width: number;
}

/** Paints the whole strip and its ruler, and says where it wrote. */
export function paintStrip(ctx: Context, view: StripView): Written {
  const { ink, rows, scale, width, height, spots } = view;
  const pen = new Pen(ctx, view);
  ctx.clearRect(0, 0, width, height);
  pen.outline();
  ctx.fillStyle = ink.strip;
  ctx.fill();
  ctx.save();
  ctx.clip();
  for (const row of rows) pen.ground(row);
  for (const row of rows) {
    const { turns, requests } = row.lane;
    pen.line(row);
    const first = search(turns.length, (i) => (turns[i]?.start ?? pen.from) < pen.from);
    for (const turn of turns.slice(Math.max(0, first - 1))) {
      if (turn.start > pen.to) break;
      pen.turn(row, turn);
    }
    for (const request of requests) pen.wait(row, request);
  }
  pen.folds();
  for (const spot of spots) pen.spot(spot);
  const written = paintWords(pen);
  // An opened fold keeps the marks of its creases.
  ctx.strokeStyle = ink.stripEdge;
  ctx.setLineDash([2, 4]);
  for (const { fold, crease, x0, x1 } of scale.segments) {
    if (fold === null || crease > 0.02 || (scale.tape.open.get(fold.key) ?? 0) === 0) continue;
    for (const edge of [x0, x1]) {
      const x = Math.round(edge - view.offset) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, pen.top);
      ctx.lineTo(x, pen.bottom);
      ctx.stroke();
    }
  }
  ctx.restore();
  // The top edge catches the light.
  ctx.strokeStyle = ink.stripEdge;
  ctx.lineWidth = 1;
  pen.rule(pen.start, pen.end, pen.top + 0.5);
  paintRuler(pen);
  return written;
}

const LANE_NOTES: Partial<Record<Lane["kind"], string>> = {
  chat: "Chat Turns Record No Ending",
  terminal: "Plain Terminal: Only Its Start, Commands Typed For It And Its Exit Are Recorded",
};

/** Words above the marks, the most serious first, wherever there is room. */
function paintWords(pen: Pen): Written {
  const written = new Map<string, Words>();
  const { ctx, pleats } = pen;
  const { ink, rows, spots, offset, sans, mono, width, scale, present, recording } = pen.view;
  const placed = spots.map((spot) => ({ ...spot, x: spot.x - offset }));
  const byRow = Map.groupBy(placed, ({ row }) => row);
  ctx.textBaseline = "alphabetic";
  for (const row of rows) {
    if (!row.roomy) continue;
    const y = row.cy - row.radius - 5;
    const room = new Room(
      // Nothing is written behind the playhead's usual place, the present.
      Math.min(width, pen.x(present.now)),
      pleats,
    );
    ctx.font = `500 11px ${sans}`;
    const here = byRow.get(row) ?? [];
    for (const { x, moments, top, mark } of here.toSorted(
      (a, b) => b.mark.weight - a.mark.weight,
    )) {
      // The line that begins there already says it.
      if (top.kind === "spawned") continue;
      const words = moments.length > 1 ? `${mark.label} +${moments.length - 1}` : mark.label;
      const w = ctx.measureText(words).width;
      const request = top.kind === "asked" ? recording.requests.get(top.seq) : undefined;
      const end = request && pen.x(waitEnd(request, row.lane, present));
      const places = [x - row.radius, x - w / 2, x + row.radius - w];
      if (end !== undefined && end - x > 20) places.push(end + 3, x - w - 4);
      const left = places.find((a) => room.free(a, a + w));
      if (left === undefined) continue;
      room.take(left, left + w);
      written.set(keyOf(top), { lane: row.lane.id, left, width: w });
      ctx.fillStyle = mark.weight >= NOTABLE ? ink.textStrong : ink.textSoft;
      ctx.fillText(words, left, y);
    }
    const note = LANE_NOTES[row.lane.kind];
    if (note !== undefined) {
      const w = ctx.measureText(note).width;
      const after = Math.max(8, ...here.map(({ x }) => x + 24));
      const left = [after, ...pleats.map(({ x1 }) => x1 + 14)].find(
        (a) => a >= after && room.free(a, a + w),
      );
      if (left !== undefined) {
        room.take(left, left + w);
        ctx.fillStyle = ink.textSoft;
        ctx.fillText(note, left, y);
      }
    }
    if (scale.ppm < NAMES_FROM_PPM) continue;
    ctx.font = `400 11px ${mono}`;
    ctx.fillStyle = ink.textSoft;
    const calls = row.lane.turns
      .filter(({ start, last }) => start <= pen.to && last >= pen.from)
      .flatMap((turn) => turn.calls);
    const advance = ctx.measureText("0").width;
    for (const [i, call] of calls.entries()) {
      if (call.at < pen.from || call.at > pen.to) continue;
      const x = pen.x(call.at);
      const next = calls[i + 1];
      const fit = Math.floor(
        (Math.min(width, next === undefined ? width : pen.x(next.at)) - x - 10) / advance,
      );
      const full = callName(call, row.lane.root);
      if (fit < Math.min(18, full.length)) continue;
      const shown = full.length > fit ? `${full.slice(0, fit - 1)}…` : full;
      const w = shown.length * advance;
      // Each name begins at its own call's bar, which tells it from the one before.
      if (!room.free(x, x + w, 5)) continue;
      room.take(x, x + w);
      written.set(`call:${call.seq}`, { lane: row.lane.id, left: x, width: w });
      ctx.fillText(shown, x, y);
    }
  }
  return written;
}

function paintRuler(pen: Pen): void {
  const { ctx, top } = pen;
  const { ink, scale, width, sans, edges, present, left: leftAt } = pen.view;
  const { major, minor } = ticksFor(scale.ppm);
  const line = new Room(width);
  const now = pen.x(present.now);
  const stem =
    leftAt === null || leftAt <= scale.tape.from ? Number.NEGATIVE_INFINITY : pen.x(leftAt);
  ctx.textBaseline = "alphabetic";
  /** Words on a ground of their own: the stem of "You Left" and the playhead's line pass behind the canvas. */
  const plate = (words: string, left: number, w: number, y: number, tone = ink.textStrong) => {
    ctx.fillStyle = ink.void;
    ctx.fillRect(left - 2, y - 10, w + 4, 13);
    ctx.fillStyle = tone;
    ctx.fillText(words, left, y);
  };
  ctx.font = `600 11px ${sans}`;
  for (const { words, left, width: w, lifted } of edges) {
    if (!lifted) line.take(left, left + w);
    plate(words, left, w, top - (lifted ? 23 : 9));
  }
  for (const { fold, crease, from: start, to: end } of scale.segments) {
    if (fold !== null && crease > 0.02) continue;
    const from = Math.max(start, scale.at(pen.view.offset - 80));
    const to = Math.min(end, scale.at(pen.view.offset + width + 80));
    for (let at = nextStep(from, minor); at <= to; at = nextStep(at + 1, minor)) {
      const x = Math.round(pen.x(at));
      const large = onStep(at, major);
      // A notch cut in the edge: the scale is part of the strip.
      ctx.fillStyle = ink.void;
      ctx.beginPath();
      ctx.roundRect(x - 1, top - 1, 2, large ? 9 : 5, [0, 0, 1, 1]);
      ctx.fill();
      if (!large) continue;
      const midnight = onStep(at, DAY_MS);
      const time = major < MINUTE ? clockSeconds(at) : clock(at);
      const words = midnight || major >= DAY_MS / 2 ? day(at) : time;
      ctx.font = `${midnight ? 600 : 500} 11px ${sans}`;
      const w = ctx.measureText(words).width;
      // The playhead rests at the present: the last label makes way for its line.
      const home = x + w / 2 > now - 4 && x - w / 2 < now + 4 ? now - 6 - w : x - w / 2;
      // It stands beside the stem of "You Left" too, on the side it is on already.
      const beside = home < stem + EDGE_GAP && home + w > stem - EDGE_GAP;
      const left = !beside ? home : x >= stem ? stem + EDGE_GAP : stem - EDGE_GAP - w;
      if (!line.free(left, left + w, 8)) continue;
      line.take(left, left + w);
      plate(words, left, w, top - 9, midnight ? ink.textStrong : ink.textSoft);
    }
  }
}

// ── The overlay ─────────────────────────────────────

/** What a selection lights: moments by {@link keyOf}, and turns by their id. */
export interface Lit {
  readonly moments: ReadonlySet<string>;
  readonly turns: ReadonlySet<string>;
}

export interface Selection {
  readonly lit: Lit;
  readonly chain: Chain | null;
  /** How much of the chain is drawn, from its root on: 0 to 1. */
  readonly drawn: number;
}

/** Dims the strip to about a third and draws the selection over it. */
export function paintSelection(
  ctx: Context,
  view: StripView,
  written: Written,
  selection: Selection | null,
): void {
  const { ink, rows, spots, width, height } = view;
  ctx.clearRect(0, 0, width, height);
  if (selection === null) return;
  const { lit, chain, drawn } = selection;
  const pen = new Pen(ctx, view);
  ctx.save();
  pen.outline();
  ctx.clip();
  ctx.fillStyle = ink.strip;
  ctx.globalAlpha = SCRIM;
  ctx.fill();
  ctx.globalAlpha = 0.5;
  pen.folds();
  ctx.globalAlpha = 1;
  for (const row of rows) {
    for (const turn of row.lane.turns) if (lit.turns.has(turn.id)) pen.turn(row, turn);
    for (const request of row.lane.requests) {
      if (lit.moments.has(`asked:${request.seq}`)) pen.wait(row, request);
    }
  }
  ctx.restore();
  const at = chain === null ? null : placeOf(pen, chain.moment);
  const name = chain !== null && at?.row.roomy ? nameFor(pen, at, chain.moment, written) : null;
  if (chain !== null) paintChain(pen, chain, drawn);
  for (const spot of spots) {
    if (spot.moments.some((moment) => lit.moments.has(keyOf(moment)))) pen.spot(spot);
  }
  if (chain === null || at === null) return;
  ctx.beginPath();
  ctx.arc(at.x, at.row.cy, at.row.radius + 4, 0, 2 * Math.PI);
  ctx.strokeStyle = ink.thread;
  ctx.lineWidth = 2;
  ctx.stroke();
  if (name !== null) {
    ctx.fillStyle = ink.textStrong;
    ctx.fillText(name.words, name.left, name.y);
  }
  // The seq is the only part of a cause that is not loaded that is known.
  if (chain.missing === null) return;
  const root = placeOf(pen, chain.before[0]?.moment ?? chain.moment) ?? at;
  ctx.setLineDash([2, 4]);
  ctx.beginPath();
  ctx.moveTo(Math.max(0, pen.start), root.row.cy);
  ctx.lineTo(root.x, root.row.cy);
  ctx.stroke();
  ctx.setLineDash([]);
}

interface Place {
  readonly x: number;
  readonly row: Row;
}

function placeOf(
  pen: Pen,
  { worker, at }: { readonly worker: string | null; readonly at: number },
): Place | null {
  const row = pen.view.rows.find(({ lane }) => lane.id === worker);
  return row === undefined ? null : { x: pen.x(at), row };
}

/** Makes room beside the playhead's line for the selected mark's words, which may stand under it. */
function nameFor(
  pen: Pen,
  { x, row }: Place,
  moment: Moment,
  written: Written,
): { readonly words: string; readonly left: number; readonly y: number } {
  const { ctx } = pen;
  const { ink, sans, recording, present } = pen.view;
  const words = markOf(recording, moment, present).label;
  ctx.font = `600 11px ${sans}`;
  ctx.textBaseline = "alphabetic";
  const w = ctx.measureText(words).width;
  const y = row.cy - row.radius - 5;
  const left = x + 8 + w > Math.min(pen.view.width, pen.end) - 2 ? x - 8 - w : x + 8;
  ctx.save();
  ctx.beginPath();
  for (const old of written.values()) {
    const own = old.left <= x + 12 && old.left + old.width >= x - 12;
    const under = old.left < left + w + 4 && old.left + old.width > left - 4;
    if (old.lane !== row.lane.id || !(own || under)) continue;
    const top = Math.max(row.y, y - 10);
    ctx.rect(old.left - 1, top, old.width + 2, y + 3 - top);
  }
  ctx.clip();
  // The bare lane again and the scrim over it: a plain patch would show on a lit lane.
  ctx.fillStyle = ink.strip;
  ctx.fillRect(0, row.y, pen.view.width, row.h);
  pen.ground(row);
  ctx.fillStyle = ink.strip;
  ctx.globalAlpha = SCRIM;
  ctx.fillRect(0, row.y, pen.view.width, row.h);
  ctx.restore();
  return { words, left, y };
}

/** Sewn from the root to the selected moment: solid where the log records the cause, dashed where both only share an id. */
function paintChain(pen: Pen, chain: Chain, drawn: number): void {
  const { ctx } = pen;
  const { ink, width, height } = pen.view;
  const way = [...chain.before.map(({ moment }) => moment), chain.moment];
  const root = Math.min(...way.map(({ at }) => pen.x(at)));
  ctx.save();
  if (drawn < 1) {
    const reach = Math.max(
      ...[...way, ...chain.after.map(({ moment }) => moment)].map(({ at }) => pen.x(at)),
    );
    ctx.beginPath();
    ctx.rect(root - 50, 0, (reach - root + 100) * drawn, height);
    ctx.rect(width, 0, 0, 0);
    ctx.clip();
  }
  ctx.strokeStyle = ink.thread;
  ctx.lineCap = "round";
  ctx.lineWidth = 2;
  for (const [i, step] of chain.before.entries()) {
    const next = way[i + 1];
    if (next !== undefined) sew(pen, step.moment, next, step.link);
  }
  for (const step of chain.after) sew(pen, chain.moment, step.moment, step.link);
  for (const moment of [...way, ...chain.after.map((step) => step.moment)]) {
    const at = placeOf(pen, moment);
    if (at === null || at.row.h < 9) continue;
    ctx.beginPath();
    ctx.arc(at.x, at.row.cy, 3.5, 0, 2 * Math.PI);
    ctx.fillStyle = ink.thread;
    ctx.fill();
  }
  ctx.restore();
}

function sew(pen: Pen, from: Step["moment"], to: Step["moment"], link: Step["link"]): void {
  const a = placeOf(pen, from);
  const b = placeOf(pen, to);
  if (a === null || b === null) return;
  const { ctx } = pen;
  const near = Math.abs(b.x - a.x);
  ctx.setLineDash(link === "recordedCause" ? [] : [3, 5]);
  ctx.beginPath();
  ctx.moveTo(a.x, a.row.cy);
  if (a.row === b.row) {
    const sag = a.row.cy + Math.min(20, 9 + near * 0.1);
    ctx.quadraticCurveTo((a.x + b.x) / 2, sag, b.x, b.row.cy);
  } else {
    const bow = near < 60 ? 34 : near * 0.35;
    ctx.bezierCurveTo(
      a.x + bow,
      a.row.cy,
      near < 60 ? b.x + bow : b.x - bow,
      b.row.cy,
      b.x,
      b.row.cy,
    );
  }
  ctx.stroke();
  ctx.setLineDash([]);
}

/** The whole recording, small: how busy the swarm was, where it was quiet, what failed or waited. */
export function paintReel(
  ctx: Context,
  {
    recording,
    scale,
    present,
    ink,
    spots,
    width,
    height,
  }: {
    recording: Recording;
    scale: Scale;
    present: Present;
    ink: Ink;
    /** The marks that deserve a notch. */
    spots: readonly { readonly at: number; readonly tone: "wait" | "fail" }[];
    width: number;
    height: number;
  },
): void {
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = ink.strip;
  ctx.fillRect(0, 0, width, height);
  const columns = new Uint16Array(Math.ceil(width / 2) + 1);
  for (const lane of recording.lanes.values()) {
    for (const turn of lane.turns) {
      for (const { at } of turn.calls) {
        const column = Math.floor(scale.x(Math.min(at, present.now)) / 2);
        columns[column] = (columns[column] ?? 0) + 1;
      }
    }
  }
  const most = Math.max(1, ...columns);
  ctx.fillStyle = ink.work;
  for (const [i, count] of columns.entries()) {
    if (count === 0) continue;
    const tall = Math.max(1, (count / most) * (height - 10));
    ctx.fillRect(i * 2, height - 2 - tall, 1.4, tall);
  }
  for (const { fold, x0, x1 } of scale.segments) {
    if (fold === null) continue;
    ctx.fillStyle = ink.shade;
    ctx.fillRect(x0, 0, (x1 - x0) / 2, height);
    ctx.fillStyle = ink.light;
    ctx.fillRect((x0 + x1) / 2, 0, 1, height);
  }
  for (const { at, tone } of spots) {
    // A failure is whole and a wait is cut in two, as on the strip.
    ctx.fillStyle = ink[tone];
    const x = scale.x(at) - 1;
    if (tone === "fail") ctx.fillRect(x, 1, 2, 6);
    else for (const y of [1, 5]) ctx.fillRect(x, y, 2, 2);
  }
}
