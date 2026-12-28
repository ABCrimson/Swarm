// The deck the strip lies on: where the playhead is, how far the strip is
// stretched and pulled, which folds are open, what is selected and what plays.
// One store per mounted recorder, without React or the DOM beyond its clock
// and animation frames: every key, button and drag is one action here, so all
// of them say the same thing to the live region and can be tested without a
// page.

import { createStore, type StoreApi } from "zustand/vanilla";
import { asOf, type LiveWorkers, type SwarmAt } from "#lib/recorder/as-of";
import { type Chain, chain } from "#lib/recorder/chain";
import { DAY_MS, day, elapsed } from "#lib/recorder/clock";
import { type Needs, needs } from "#lib/recorder/digest";
import {
  lanesIn,
  type MarksByLane,
  marksByLane,
  PAD_LEFT,
  PAD_RIGHT,
  type Present,
} from "#lib/recorder/layout";
import { keyOf } from "#lib/recorder/marks";
import type { Lit } from "#lib/recorder/paint";
import { type Moment, type Recording, search, tornAfter } from "#lib/recorder/recording";
import { fitScale, foldsOf, Scale, type Tape } from "#lib/recorder/scale";
import { spoken, stamp, stateLine, tell, workerName } from "#lib/recorder/words";

/** Playing covers this much recorded time a second, and a fold in this long. */
const PLAY_MS_PER_S = 5 * 60_000;
const FOLD_PLAY_S = 0.6;
/** Between marks when motion is reduced. */
const STEP_PLAY_MS = 600;
const FOLD_TWEEN_MS = 320;
/** What stands under the strip follows a moving playhead at most this often. */
const DESK_EVERY_MS = 60;
/** The lanes in view are chosen again once the strip has come to rest. */
const SETTLE_MS = 160;
const STRETCH = 1.6;

/** A count of the brief being walked: which one, where in it, out of how many. */
export interface Walk {
  readonly key: string;
  readonly index: number;
  readonly list: readonly Moment[];
}

/** Where the playhead stands. A mark's seq tells apart events that share a time. */
export interface Head {
  readonly at: number;
  readonly seq: number | null;
}

export interface DeckState {
  readonly recording: Recording;
  readonly marks: MarksByLane;
  readonly needs: Needs;
  readonly present: Present;
  readonly live: LiveWorkers;
  /** The workers that ask in their chat for what the log does not count as waiting. */
  readonly asking: readonly string[];
  readonly scale: Scale;
  /** Pixels of the strip left of the window; negative where the strip starts inside it. */
  readonly offset: number;
  readonly width: number;
  /** The ids of the lanes in view. */
  readonly rows: readonly string[];
  readonly head: Head;
  /** Whether the playhead rides the growing end of the strip. */
  readonly atNow: boolean;
  /** The playhead as the parts under the strip see it. */
  readonly desk: Head;
  readonly playing: boolean;
  readonly picked: Moment | null;
  readonly chain: Chain | null;
  /** The time the playhead had when an unfinished turn was selected: it says "still running" as of then. */
  readonly pickedFrom: number | null;
  readonly walk: Walk | null;
  readonly lit: Lit | null;
  /** The worker that Left and Right keep to. */
  readonly lane: string | null;
  /** When the person was last away from here: the flag on the ruler, and what counts as an older need. */
  readonly left: number | null;
  /** The last sentence for the live region. */
  readonly said: string;
}

export interface DeckInput {
  readonly recording: Recording;
  readonly now: number;
  readonly live: LiveWorkers;
  /** The workers whose chat asks for an approval, whether or not the log holds the request. */
  readonly asking?: readonly string[];
  /** When the person last left; null when that is not known. */
  readonly left: number | null;
}

/** A width to stand in until the strip has been laid out. */
const UNMEASURED = 1000;

/** Where the deck opens: on this stretch, or on everything loaded when that is most of the strip. */
interface Opening {
  readonly from: number | null;
}

const calm = (): boolean =>
  globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

function presentOf({ recording, live, now, left, asking = [] }: DeckInput) {
  const needed = needs(recording, { at: now, live, ...(left !== null && { since: left }) });
  const waiting = new Set(needed.waiting.map(({ request }) => request.seq));
  const counted = new Set(needed.waiting.map(({ request }) => request.worker));
  return {
    needs: needed,
    present: { now, waiting },
    asking: asking.filter((id) => !counted.has(id) && !ranOut(recording, id)),
  };
}

/**
 * Whether a worker's chat still shows a Claude Code request that its adapter is
 * recorded to have denied, because nobody answered in time: the chat lets go of
 * it with the turn. The clock alone does not prove a denial: the adapter's
 * timer can stand still while the machine sleeps.
 */
function ranOut(recording: Recording, worker: string): boolean {
  const requests = recording.lanes.get(worker)?.requests ?? [];
  return requests.some(
    ({ seq, turn, outcome }) =>
      outcome === "timedOut" &&
      recording.turns.get(turn ?? "")?.outcome === "open" &&
      !tornAfter(recording, seq),
  );
}

function tapeOf(recording: Recording, now: number, open: Tape["open"]): Tape {
  return { from: recording.from, to: now, folds: foldsOf(recording, now), open };
}

/** What a selected moment lights besides its chain: the turn it happened in. */
function litBy(recording: Recording, found: Chain): Lit {
  const moments = [
    ...found.before.map(({ moment }) => moment),
    found.moment,
    ...found.after.map(({ moment }) => moment),
  ];
  return litAll(recording, moments);
}

function litAll(recording: Recording, moments: readonly Moment[]): Lit {
  const turns = moments.flatMap((moment) => ("turn" in moment && moment.turn ? [moment.turn] : []));
  return {
    moments: new Set(moments.map(keyOf)),
    turns: new Set(turns.filter((id) => recording.turns.has(id))),
  };
}

export class Deck {
  readonly store: StoreApi<DeckState>;
  /** The stretch factor at which the whole strip is in view follows the window and the log. */
  #fitted = true;
  /** What to open on at every width that the strip gets before the reader moves it. */
  #opening: Opening | null;
  /** Ends a fold's tween at once. */
  #finish: (() => void) | null = null;
  #settling: ReturnType<typeof setTimeout> | undefined;
  #desk: ReturnType<typeof setTimeout> | undefined;
  #stepping: ReturnType<typeof setTimeout> | undefined;
  #tween = 0;
  #playing = 0;
  #pulled = 0;
  #pulling = 0;

  constructor(input: DeckInput, opening: Opening) {
    const { recording, now, live, left } = input;
    this.#opening = opening;
    const width = UNMEASURED;
    const scale = new Scale(tapeOf(recording, now, new Map()), 1);
    this.store = createStore<DeckState>(() => ({
      recording,
      marks: marksByLane(recording),
      live,
      ...presentOf(input),
      scale,
      offset: -PAD_LEFT,
      width,
      rows: [],
      head: { at: now, seq: null },
      atNow: true,
      desk: { at: now, seq: null },
      playing: false,
      picked: null,
      chain: null,
      pickedFrom: null,
      walk: null,
      lit: null,
      lane: null,
      left,
      said: "",
    }));
    this.#open(opening);
    this.#opening = opening;
  }

  get #state(): DeckState {
    return this.store.getState();
  }

  /** Stops every timer; the state stays, so a page that is only hidden comes back as it was. */
  rest(): void {
    this.pause();
    clearTimeout(this.#settling);
    clearTimeout(this.#desk);
    this.#desk = undefined;
    this.#finish?.();
    cancelAnimationFrame(this.#pulling);
    this.#pulling = 0;
    this.#chooseRows();
  }

  /** Shows the stretch since `from`, or all of the strip when that is more than half of it. */
  #open({ from }: Opening): void {
    const { scale, present } = this.#state;
    const { tape } = scale;
    if (from === null || from <= tape.from) {
      this.showAll(false);
      return;
    }
    const whole = this.#whole();
    if (whole.x(tape.to) - whole.x(from) > whole.width * 0.6) {
      this.showAll(false);
      return;
    }
    this.show(Math.max(tape.from, from - 10 * 60_000), present.now);
  }

  /** Takes a newer recording or a later present, keeping what the reader was looking at. */
  load(input: DeckInput): void {
    const { recording, now, live, left } = input;
    const before = this.#state;
    const changed = recording !== before.recording;
    const { scale, offset, width, atNow } = before;
    const window = [scale.at(offset), scale.at(offset + width)] as const;
    const tape = tapeOf(recording, now, scale.tape.open);
    const picked =
      changed && before.picked !== null
        ? (recording.moments.find((moment) => keyOf(moment) === keyOf(before.picked ?? moment)) ??
          before.picked)
        : before.picked;
    const found = picked === null ? null : changed ? chain(recording, picked) : before.chain;
    this.store.setState({
      recording,
      live,
      left,
      ...presentOf(input),
      ...(changed && { marks: marksByLane(recording) }),
      scale: new Scale(tape, scale.ppm),
      picked,
      chain: found,
      ...(changed && before.walk === null && { lit: found && litBy(recording, found) }),
      ...(atNow && { head: { at: now, seq: null }, desk: { at: now, seq: null } }),
    });
    const opening = this.#opening;
    const grewInFront = recording.from < before.recording.from;
    if (grewInFront) this.show(window[0], window[1]);
    else if (this.#fitted) this.showAll(false);
    else {
      // At the end of the strip the window follows it; anywhere else it stays on its time.
      const following = window[1] >= scale.tape.to;
      const next = this.#state.scale;
      this.#place(next, following ? next.width : next.x(window[0]) + Math.min(0, offset));
      this.#chooseRows();
    }
    this.#opening = opening;
  }

  resize(width: number): void {
    const { scale, offset, width: before } = this.#state;
    // A page that is hidden has no width.
    if (width <= 0 || width === before) return;
    const middle = scale.at(offset + before / 2);
    this.store.setState({ width });
    const opening = this.#opening;
    if (opening !== null) {
      this.#open(opening);
      this.#opening = opening;
    } else if (this.#fitted) this.showAll(false);
    else {
      this.#place(scale, scale.x(middle) - width / 2);
      this.#chooseRows();
    }
  }

  // ── The window on the strip ──

  #whole(): Scale {
    const { scale, width } = this.#state;
    return fitScale(scale.tape, scale.tape.from, scale.tape.to, width - PAD_LEFT - PAD_RIGHT);
  }

  /** Sets scale and offset, never past the strip's ends. */
  #place(scale: Scale, offset: number): void {
    this.#opening = null;
    const { width } = this.#state;
    const all = scale.width + PAD_LEFT + PAD_RIGHT <= width + 1;
    const held = all
      ? -PAD_LEFT
      : Math.max(-PAD_LEFT, Math.min(scale.width - width + PAD_RIGHT, offset));
    this.store.setState({ scale, offset: held });
  }

  #chooseRows(): void {
    const { recording, scale, offset, width, present, rows } = this.#state;
    const next = lanesIn(recording, scale.at(offset), scale.at(offset + width), present.waiting);
    if (next.length === rows.length && next.every((id, i) => rows[i] === id)) return;
    this.store.setState({ rows: next });
  }

  #settle(): void {
    clearTimeout(this.#settling);
    this.#settling = setTimeout(() => this.#chooseRows(), SETTLE_MS);
  }

  /** Whether the strip is longer than its window. */
  static longer({ scale, width }: DeckState): boolean {
    return scale.width + PAD_LEFT + PAD_RIGHT > width + 1;
  }

  /** Pulls the strip sideways, once a frame however many wheel events arrive in it. */
  pull(by: number): void {
    this.#pulled += by;
    if (this.#pulling !== 0) return;
    this.#pulling = requestAnimationFrame(() => {
      this.#pulling = 0;
      const { scale, offset } = this.#state;
      this.#place(scale, offset + this.#pulled);
      this.#pulled = 0;
      this.#settle();
    });
  }

  /** Puts the time `at` at the window's left edge. */
  pullTo(at: number): void {
    const { scale } = this.#state;
    this.#place(scale, scale.x(at));
    this.#settle();
  }

  /** Stretches by `factor` and keeps what is at `anchor` pixels where it is. */
  stretch(factor: number, anchor?: number): void {
    const { scale, offset, width, head } = this.#state;
    const headX = scale.x(head.at) - offset;
    const x = anchor ?? (headX >= 0 && headX <= width ? headX : width / 2);
    const at = scale.at(offset + x);
    const whole = this.#whole();
    // Steps in and the same steps out multiply to 1 only nearly.
    this.#fitted = scale.ppm * factor <= whole.ppm * 1.001;
    const next = this.#fitted ? whole : new Scale(scale.tape, scale.ppm * factor);
    this.#place(next, next.x(at) - x);
    this.#settle();
  }

  stretchStep(direction: 1 | -1): void {
    this.stretch(direction === 1 ? STRETCH : 1 / STRETCH);
    this.#say(
      this.#fitted
        ? this.#allWords()
        : `${elapsed(this.#inView())} In View${direction === 1 ? ", Stretched" : ", Squeezed"}`,
    );
  }

  #inView(): number {
    const { scale, offset, width } = this.#state;
    return scale.at(offset + width) - scale.at(offset);
  }

  showAll(announce = true): void {
    this.#fitted = true;
    this.#place(this.#whole(), 0);
    this.#chooseRows();
    if (announce) this.#say(this.#allWords());
  }

  #allWords(): string {
    const { earlier } = this.#state.recording;
    return earlier ? "All That Is Loaded Is In View" : "All Of The Recording Is In View";
  }

  /** Fits a stretch into the window with `margin` of its width bare at each side. */
  show(from: number, to: number, margin = 0): void {
    const { scale, width } = this.#state;
    const whole = this.#whole();
    const room = (width - PAD_LEFT - PAD_RIGHT) * (1 - 2 * margin);
    const fitted = fitScale(scale.tape, from, Math.max(to, from + 20_000), room);
    this.#fitted = fitted.ppm <= whole.ppm;
    const next = this.#fitted ? whole : fitted;
    // In the middle of the room between the strip's ends: the grip hangs over the right one.
    this.#place(next, (next.x(from) + next.x(to) - width - PAD_LEFT + PAD_RIGHT) / 2);
    this.#chooseRows();
  }

  /** Fits one stretch of activity and says which it is. */
  openStretch(from: number, to: number): void {
    this.show(from, to);
    this.#say(`${day(from)}, ${elapsed(to - from)} In View`);
  }

  zoomToChain(): void {
    const { chain: found } = this.#state;
    if (found === null) {
      this.#say("Select A Mark First");
      return;
    }
    const times = [...found.before, found, ...found.after].map(({ moment }) => moment.at);
    this.show(Math.min(...times), Math.max(...times), 0.14);
    this.#say(`${elapsed(Math.max(...times) - Math.min(...times))} In View, The Whole Chain`);
  }

  // ── Folds ──

  /** Opens or closes folds over a few frames; `hold` keeps that time under its pixel. */
  #crease(keys: readonly number[], to: 0 | 1, hold: number): void {
    this.#finish?.();
    const { scale, offset } = this.#state;
    const from = new Map(keys.map((key) => [key, scale.tape.open.get(key) ?? 0]));
    const x = scale.x(hold) - offset;
    const wasFitted = this.#fitted;
    this.#fitted = false;
    const step = (share: number) => {
      const { scale: now } = this.#state;
      const open = new Map(now.tape.open);
      for (const [key, start] of from) open.set(key, start + (to - start) * share);
      const next = new Scale({ ...now.tape, open }, now.ppm);
      this.#place(next, next.x(hold) - x);
    };
    const done = () => {
      this.#finish = null;
      // Folding again from a fitted strip leaves room; it stays fitted when it was.
      if (wasFitted && !Deck.longer(this.#state)) this.showAll(false);
      else this.#chooseRows();
    };
    if (calm()) {
      step(1);
      done();
      return;
    }
    this.#finish = () => {
      cancelAnimationFrame(this.#tween);
      step(1);
      done();
    };
    let began: number | null = null;
    const tick = (time: number) => {
      began ??= time;
      const share = Math.min(1, (time - began) / FOLD_TWEEN_MS);
      // --ease-out-cubic, for a value CSS cannot tween.
      step(1 - (1 - share) ** 3);
      if (share < 1) this.#tween = requestAnimationFrame(tick);
      else done();
    };
    this.#tween = requestAnimationFrame(tick);
  }

  toggleFold(key: number, pointer?: number): void {
    const { scale, offset } = this.#state;
    const segment = scale.segments.find(({ fold }) => fold?.key === key);
    if (segment?.fold?.kind !== "quiet") return;
    const opening = (scale.tape.open.get(key) ?? 0) < 0.5;
    const hold = pointer === undefined ? segment.from : scale.at(offset + pointer);
    this.#crease([key], opening ? 1 : 0, hold);
    const length = elapsed(segment.to - segment.from);
    this.#say(`${length} Of Quiet, ${opening ? "Opened" : "Folded"}`);
  }

  static folded({ scale }: DeckState): boolean {
    return scale.tape.open.values().every((open) => open < 0.5);
  }

  toggleAllFolds(): void {
    const { scale, offset, width } = this.#state;
    const opening = Deck.folded(this.#state);
    const keys = scale.tape.folds.filter(({ kind }) => kind === "quiet").map(({ key }) => key);
    this.#crease(keys, opening ? 1 : 0, scale.at(offset + width / 2));
    this.#say(opening ? "All Quiet Is Open At True Scale" : "All Quiet Is Folded");
  }

  // ── The playhead ──

  #setHead(head: Head, { follow = false, moving = false } = {}): void {
    const { present, recording } = this.#state;
    const at = Math.max(recording.from, Math.min(present.now, head.at));
    const next = { at, seq: head.seq };
    this.store.setState({ head: next, atNow: head.seq === null && at >= present.now });
    if (follow) this.#follow();
    if (!moving) {
      clearTimeout(this.#desk);
      this.#desk = undefined;
      this.store.setState({ desk: next });
    } else {
      this.#desk ??= setTimeout(() => {
        this.#desk = undefined;
        this.store.setState(({ head: latest }) => ({ desk: latest }));
      }, DESK_EVERY_MS);
    }
  }

  /** Pulls the strip when the playhead leaves the window. */
  #follow(): void {
    const state = this.#state;
    const { scale, offset, width, head, playing } = state;
    const x = scale.x(head.at) - offset;
    if (!Deck.longer(state) || (x >= 40 && x <= width - PAD_RIGHT)) return;
    this.#place(scale, scale.x(head.at) - width * (playing ? 0.2 : 0.5));
    this.#settle();
  }

  /** The playhead under a pointer at `x`; held against an end of the window it pulls the strip along. */
  drag(x: number): void {
    this.pause();
    this.#release();
    const { scale, offset, width } = this.#state;
    const edge = x < 24 ? x - 24 : x > width - 24 ? x - (width - 24) : 0;
    if (edge !== 0 && Deck.longer(this.#state)) this.#place(scale, offset + edge * 0.5);
    if (this.#state.offset !== offset) this.#settle();
    const at = scale.at(this.#state.offset + Math.max(0, Math.min(width, x)));
    this.#setHead({ at, seq: null }, { moving: true });
  }

  /** The drag is over: what stands under the strip catches up. */
  drop(): void {
    this.#setHead(this.#state.head);
    this.#sayHead();
  }

  moveTo(x: number): void {
    this.pause();
    this.#release();
    const { scale, offset } = this.#state;
    this.#setHead({ at: scale.at(offset + x), seq: null });
    this.#sayHead();
  }

  goTo(at: number): void {
    this.pause();
    this.#release();
    this.#setHead({ at, seq: null }, { follow: true });
    this.#sayHead();
  }

  hop(by: number): void {
    this.goTo(this.#state.head.at + by);
  }

  home(): void {
    this.goTo(this.#state.recording.from);
  }

  end(): void {
    this.goTo(this.#state.present.now);
  }

  // ── Selection ──

  pick(moment: Moment): void {
    this.#select(moment, null);
  }

  #select(moment: Moment, walk: Walk | null): void {
    this.pause();
    const { recording, head, picked, pickedFrom } = this.#state;
    const found = chain(recording, moment);
    // A turn's inferred start and a silence are not at the time of the event they name.
    const seq = recording.log.timeOf(moment.seq) === moment.at ? moment.seq : null;
    this.store.setState({
      picked: moment,
      chain: found,
      pickedFrom: picked !== null && keyOf(picked) === keyOf(moment) ? pickedFrom : head.at,
      walk,
      lit: walk === null ? litBy(recording, found) : litAll(recording, walk.list),
    });
    this.#setHead({ at: moment.at, seq }, { follow: true });
    const place =
      walk === null || walk.list.length < 2 ? "" : `${walk.index + 1} Of ${walk.list.length}. `;
    const time = stamp(moment.at, recording.to - recording.from, true);
    const what = spoken(tell(recording, moment));
    this.#say(`${place}${workerName(recording, moment.worker)}. ${what}. ${time}`);
  }

  #release(): void {
    if (this.#state.picked === null && this.#state.lit === null) return;
    this.store.setState({ picked: null, chain: null, pickedFrom: null, walk: null, lit: null });
  }

  /** Escape: the selection goes first, then the kept lane. */
  clear(): void {
    const { picked, lit, lane } = this.#state;
    if (picked !== null || lit !== null) {
      this.#release();
      this.#say("Selection Cleared");
      return;
    }
    if (lane === null) return;
    this.store.setState({ lane: null });
    this.#say("All Threads");
  }

  /** The first press on a count selects its first mark, each later one the next. */
  walk(key: string, list: readonly Moment[]): void {
    const { walk } = this.#state;
    const index = walk?.key === key ? (walk.index + 1) % list.length : 0;
    const moment = list[index];
    if (moment !== undefined) this.#select(moment, { key, index, list });
  }

  /** The next request that waits on a person, the longest wait first. */
  nextWaiting(): void {
    const list = this.#state.needs.waiting.map(({ moment }) => moment);
    if (list.length === 0) {
      this.#say("No Loaded Request Is Waiting On You");
      return;
    }
    this.walk("waiting", list);
  }

  /** To the mark before or after the playhead, within the count or the lane that is kept to. */
  step(direction: 1 | -1): void {
    const { recording, marks, lane, walk, picked, head } = this.#state;
    const list = lane !== null ? (marks.get(lane) ?? []) : (walk?.list ?? recording.moments);
    const chosen = picked === null ? -1 : list.findIndex((m) => keyOf(m) === keyOf(picked));
    const after = ({ at, seq }: Moment) => (head.seq === null ? at > head.at : seq > head.seq);
    // What happened at the playhead's own time lies behind it: at the present that is the newest mark.
    const before = ({ at, seq }: Moment) => (head.seq === null ? at <= head.at : seq < head.seq);
    const from =
      direction === 1
        ? search(list.length, (i) => {
            const moment = list[i];
            return moment !== undefined && !after(moment);
          })
        : search(list.length, (i) => {
            const moment = list[i];
            return moment !== undefined && before(moment);
          }) - 1;
    const index = chosen === -1 ? from : chosen + direction;
    const moment = list[index];
    if (moment === undefined) {
      const more =
        direction === 1
          ? tornAfter(recording, recording.log.seqAt(recording.to))
          : recording.earlier;
      this.#say(`No ${direction === 1 ? "Later" : "Earlier"} Mark${more ? " Is Loaded" : ""}`);
      return;
    }
    this.#select(moment, lane === null && walk !== null ? { ...walk, index } : null);
  }

  /** Keeps Left and Right to the next lane down or up; past the last one, to all of them again. */
  moveLane(direction: 1 | -1): void {
    const { rows, lane, recording, live, head } = this.#state;
    const at = lane === null ? (direction === 1 ? -1 : rows.length) : rows.indexOf(lane);
    const next = rows[at + direction] ?? null;
    this.store.setState({ lane: next });
    const state = asOf(recording, pointOf(head), live).lanes.find(
      ({ lane: { id } }) => id === next,
    );
    if (next === null || state === undefined) {
      this.#say("All Threads");
      return;
    }
    const words = spoken(stateLine(recording, state, head.at));
    this.#say(`Keeping To ${workerName(recording, next)}. ${words}`);
  }

  // ── Playing ──

  togglePlay(): void {
    if (this.#state.playing) {
      this.pause();
      this.#sayHead();
      return;
    }
    this.#release();
    if (this.#state.atNow)
      this.#setHead({ at: this.#state.recording.from, seq: null }, { follow: true });
    this.store.setState({ playing: true });
    this.#say("Playing");
    if (calm()) this.#playSteps();
    else this.#playFrames();
  }

  pause(): void {
    cancelAnimationFrame(this.#playing);
    clearTimeout(this.#stepping);
    if (!this.#state.playing) return;
    this.store.setState(({ head }) => ({ playing: false, desk: head }));
  }

  #playFrames(): void {
    let last: number | null = null;
    const tick = (time: number) => {
      // A tab that slept must not leap.
      const seconds = Math.min(100, time - (last ?? time)) / 1000;
      last = time;
      const { scale, head, present } = this.#state;
      const fold = scale.foldAt(head.at + 1);
      const pace = fold === null ? PLAY_MS_PER_S : (fold.to - fold.from) / FOLD_PLAY_S;
      const at = head.at + pace * seconds;
      // Never past the end of the fold at the fold's own pace.
      const next = fold === null ? at : Math.min(at, fold.to);
      this.#setHead({ at: next, seq: null }, { follow: true, moving: true });
      if (next >= present.now) {
        this.pause();
        this.#sayHead();
        return;
      }
      this.#playing = requestAnimationFrame(tick);
    };
    this.#playing = requestAnimationFrame(tick);
  }

  /** Reduced motion: from mark to mark, never a sliding line. */
  #playSteps(): void {
    this.#stepping = setTimeout(() => {
      const { recording, head, present } = this.#state;
      const next = recording.moments.find(({ at }) => at > head.at);
      this.#setHead({ at: next?.at ?? present.now, seq: null }, { follow: true });
      if (next !== undefined) {
        this.#playSteps();
        return;
      }
      this.pause();
      this.#sayHead();
    }, STEP_PLAY_MS);
  }

  // ── The live region ──

  #say(said: string): void {
    this.store.setState({ said });
  }

  #sayHead(): void {
    const { head, atNow, scale } = this.#state;
    this.#say(headWords(swarmAt(this.#state, head), scale, atNow));
  }
}

function pointOf({ at, seq }: Head): { readonly at: number } | { readonly seq: number } {
  return seq === null ? { at } : { seq };
}

/** The swarm with the playhead at `head`: at the present, those who ask in a chat count as waiting too. */
export function swarmAt(
  {
    recording,
    live,
    asking,
    present,
  }: Pick<DeckState, "recording" | "live" | "asking" | "present">,
  head: Head,
): SwarmAt {
  const swarm = asOf(recording, pointOf(head), live);
  return head.seq === null && head.at >= present.now
    ? { ...swarm, waiting: swarm.waiting + asking.length }
    : swarm;
}

/** What the grip shows, and the fold it says it is in. */
export function gripWords({
  scale,
  offset,
  width,
  head,
  atNow,
}: Pick<DeckState, "scale" | "offset" | "width" | "head" | "atNow">): {
  readonly words: string;
  readonly inside: number | null;
} {
  if (atNow) return { words: "Now", inside: null };
  const spread = scale.at(offset + width) - scale.at(offset);
  const inside = scale.foldAt(head.at);
  if (inside === null || inside.fold === null) {
    return { words: stamp(head.at, spread, true), inside: null };
  }
  const what = inside.fold.kind === "quiet" ? "Quiet" : "Not Loaded,";
  return {
    words: `${stamp(head.at, spread)}, ${what} ${elapsed(inside.to - inside.from)}`,
    inside: inside.fold.key,
  };
}

/** The playhead's place and the swarm's state there in one sentence. */
function headWords(swarm: SwarmAt, scale: Scale, atNow: boolean): string {
  const { from, to } = scale.tape;
  const time = stamp(swarm.at, Math.max(to - from, atNow ? 0 : DAY_MS + 1), true);
  return `${atNow ? `Now, ${time}` : time}. ${countWords(swarm)}`;
}

/**
 * Who waits and who works; only as far as is loaded where that leaves a worker's
 * state open. The short form is one line in the bar of a phone's window, where
 * "None" beside "As Loaded" is a word too long.
 */
export function countWords(
  {
    waiting,
    working,
    unread,
    unanswered,
  }: Pick<SwarmAt, "waiting" | "working" | "unread" | "unanswered">,
  short = false,
): string {
  const nobody = unread ? (short ? "0" : "None") : unanswered ? "None Known" : "Nobody";
  const words =
    waiting > 0
      ? `${waiting} Waiting${short ? "" : " On You"}, ${working} Working`
      : `${nobody} Waiting, ${working} Working`;
  return unread ? `As Loaded: ${words}` : words;
}
