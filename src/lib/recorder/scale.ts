// Where each instant sits along the strip. One scale runs between folds; a
// fold keeps one width whatever it hides, unless it is opened to true scale.

import { FOLD_AFTER_MS, type Recording, search } from "#lib/recorder/recording";

const MINUTE = 60_000;
/** The most a minute is stretched to, in pixels. */
const MAX_PPM = 1500;
const MIN_PPM = 1e-4;

/** A stretch the strip does not draw at scale. */
export interface Fold {
  /** `quiet`: nobody recorded anything. `tear`: there is history that is not loaded. */
  readonly kind: "quiet" | "tear";
  readonly from: number;
  readonly to: number;
  /** The seq before it: the same fold in every later recording. */
  readonly key: number;
}

/**
 * The folds of a recording that is looked at `now`, in order. The time since
 * its last event is one of them once it is long enough: the strip ends at the
 * present, not at the last thing that happened. Where what followed that event
 * could not be read, the tear reaches to the present in its place.
 */
export function foldsOf(recording: Recording, now: number): Fold[] {
  const folds = [
    ...recording.quiet.map(
      ({ from, to, fromSeq: key }): Fold => ({ kind: "quiet", from, to, key }),
    ),
    ...recording.tears.map(({ from, to, fromSeq: key }): Fold => ({ kind: "tear", from, to, key })),
  ].sort((a, b) => a.from - b.from);
  const last = folds.at(-1);
  const tear = recording.tears.at(-1);
  if (last !== undefined && tear?.toSeq === Number.POSITIVE_INFINITY) {
    folds[folds.length - 1] = { ...last, to: Math.max(last.to, now) };
    return folds;
  }
  const behind = tear !== undefined && tear.to > recording.to;
  const from = behind ? tear.to : recording.to;
  if (now - from > FOLD_AFTER_MS) {
    const key = behind ? tear.toSeq : recording.log.seqAt(from);
    folds.push({ kind: "quiet", from, to: now, key });
  }
  return folds;
}

/** How wide a closed fold is when a minute is `ppm` pixels. */
function foldWidth(ppm: number): number {
  return Math.min(54, Math.max(9, 7 + 17 * ppm));
}

export interface Segment {
  readonly from: number;
  readonly to: number;
  readonly x0: number;
  readonly x1: number;
  readonly fold: Fold | null;
  /** How far the fold is creased: 1 closed, 0 open or not a fold. */
  readonly crease: number;
}

/** What the strip is made of; the pixels per minute make a {@link Scale} of it. */
export interface Tape {
  readonly from: number;
  readonly to: number;
  readonly folds: readonly Fold[];
  /** How far each fold is opened, by its key: 1 is true scale. */
  readonly open: ReadonlyMap<number, number>;
}

export class Scale {
  readonly tape: Tape;
  readonly ppm: number;
  readonly segments: readonly Segment[];
  readonly width: number;

  constructor(tape: Tape, ppm: number) {
    this.tape = tape;
    this.ppm = Math.min(MAX_PPM, Math.max(MIN_PPM, ppm));
    const segments: Segment[] = [];
    let x = 0;
    let from = tape.from;
    const lay = (to: number, width: number, fold: Fold | null, crease: number) => {
      segments.push({ from, to, x0: x, x1: x + width, fold, crease });
      x += width;
      from = to;
    };
    const long = (to: number) => (Math.max(0, to - from) / MINUTE) * this.ppm;
    for (const fold of tape.folds) {
      lay(fold.from, long(fold.from), null, 0);
      const full = long(fold.to);
      const shut = Math.min(foldWidth(this.ppm), full);
      const open = fold.kind === "tear" ? 0 : (tape.open.get(fold.key) ?? 0);
      // Squeezed so far in that it would not be narrower folded, it is not drawn as a fold.
      const crease = fold.kind === "tear" || full > shut * 1.15 ? 1 - open : 0;
      lay(fold.to, shut + (full - shut) * open, fold, crease);
    }
    lay(tape.to, long(tape.to), null, 0);
    this.segments = segments;
    this.width = x;
  }

  x(at: number): number {
    const segment = this.#last(({ from }) => from <= at);
    if (segment === undefined || at <= segment.from) return segment?.x0 ?? 0;
    if (at >= segment.to) return segment.x1;
    const share = (at - segment.from) / (segment.to - segment.from);
    return segment.x0 + share * (segment.x1 - segment.x0);
  }

  at(x: number): number {
    const segment = this.#last(({ x0 }) => x0 <= x);
    if (segment === undefined || x <= segment.x0) return segment?.from ?? this.tape.from;
    if (x >= segment.x1) return segment.to;
    const share = (x - segment.x0) / (segment.x1 - segment.x0);
    return segment.from + share * (segment.to - segment.from);
  }

  /** The fold `at` lies strictly inside of, while it is closed. */
  foldAt(at: number): Segment | null {
    const segment = this.#last(({ from }) => from <= at);
    const inside = segment !== undefined && at > segment.from && at < segment.to;
    return inside && segment.fold !== null && segment.crease > 0.5 ? segment : null;
  }

  #last(holds: (segment: Segment) => boolean): Segment | undefined {
    const { segments } = this;
    const count = search(segments.length, (i) => {
      const segment = segments[i];
      return segment !== undefined && holds(segment);
    });
    return segments[Math.max(0, count - 1)];
  }
}

/** The scale at which `from` to `to` is `width` pixels long: folds have no share in it, so it is searched for. */
export function fitScale(tape: Tape, from: number, to: number, width: number): Scale {
  let low = MIN_PPM;
  let high = MAX_PPM;
  for (let i = 0; i < 36; i++) {
    const middle = Math.sqrt(low * high);
    const scale = new Scale(tape, middle);
    if (scale.x(to) - scale.x(from) > width) high = middle;
    else low = middle;
  }
  return new Scale(tape, low);
}
