import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { HoverCard, type Pointed } from "#components/recorder/HoverCard";
import { useDeck, useSwarmAt } from "#hooks/useDeck";
import { useInk } from "#hooks/useInk";
import { pluralize } from "#lib/format";
import { momentOf } from "#lib/recorder/as-of";
import { clock, DAY_MS, day, elapsed } from "#lib/recorder/clock";
import { countWords, Deck, gripWords } from "#lib/recorder/deck";
import {
  CROWD_BELOW,
  clustersOf,
  GRIP_ROW,
  type Hit,
  hitAt,
  placeGrip,
  type Ruler,
  rulerOf,
  type Spot,
  type Stage as StageLayout,
  spotsOn,
  TAB_ROW,
  type Tab,
  tabWidth,
} from "#lib/recorder/layout";
import { keyOf } from "#lib/recorder/marks";
import { paintSelection, paintStrip, type StripView, type Written } from "#lib/recorder/paint";
import { type Moment, type Recording, tornIn } from "#lib/recorder/recording";
import type { Fold, Scale } from "#lib/recorder/scale";
import { dollars, spanWords, stamp } from "#lib/recorder/words";

/** A press that travels less than this is a click. */
const DRAG_FROM_PX = 4;
const CHAIN_MS = 180;

function foldWords({ kind, from, to }: Fold): string {
  return kind === "tear" ? "Not Loaded" : elapsed(to - from);
}

/** The ruler for the strip as it is pulled now; in a `slim` box a tab is as wide as a finger. */
export function useRuler(deck: Deck, slim: boolean): Ruler {
  const scale = useDeck(deck, (state) => state.scale);
  const offset = useDeck(deck, (state) => state.offset);
  const width = useDeck(deck, (state) => state.width);
  return rulerOf(scale, offset, width, foldWords, slim ? 44 : TAB_ROW);
}

/**
 * The mark a press selects: the one within 12 pixels, or a turn's end when the
 * press is on the end of its bar, which is all that marks a finished turn.
 * Pressing a gathered spot again goes to its next mark.
 */
function momentAtHit(
  recording: Recording,
  scale: Scale,
  x: number,
  hit: Hit,
  picked: Moment | null,
): Moment | null {
  if (hit.on === "spot") {
    const { moments, top } = hit.spot;
    const at = picked === null ? -1 : moments.findIndex((m) => keyOf(m) === keyOf(picked));
    return at === -1 ? top : (moments[(at + 1) % moments.length] ?? top);
  }
  if (hit.on !== "turn" || hit.turn.endSeq === null || hit.turn.end === null) return null;
  return scale.x(hit.turn.end) - x <= 12 ? momentOf(recording, hit.turn.endSeq) : null;
}

interface Pinch {
  readonly span: number;
  readonly middle: number;
}

/** Two fingers by their x; null with one or none. Closer than a fingertip they count as that far apart. */
function pinchOf(fingers: ReadonlyMap<number, number>): Pinch | null {
  const [a, b] = fingers.values();
  if (a === undefined || b === undefined) return null;
  return { span: Math.max(24, Math.abs(a - b)), middle: (a + b) / 2 };
}

/** The strip itself: two canvases, and over them everything that moves with the playhead. */
export function Stage({
  deck,
  layout,
  ruler: { tabs, edges },
  slim,
  torn,
  gripRef,
  keysId,
  onEnter,
  onReload,
}: {
  readonly deck: Deck;
  readonly layout: StageLayout;
  readonly ruler: Ruler;
  readonly slim: boolean;
  /** Whether history before the strip's start is not loaded. */
  readonly torn: boolean;
  readonly gripRef: React.RefObject<HTMLDivElement | null>;
  readonly keysId: string;
  /** Enter on the strip: into the details. */
  readonly onEnter: () => void;
  readonly onReload: () => void;
}): React.ReactElement {
  const stageRef = useRef<HTMLDivElement>(null);
  const baseRef = useRef<HTMLCanvasElement>(null);
  const overRef = useRef<HTMLCanvasElement>(null);
  const dragRef = useRef<{ x: number; grab: number; at: number; moved: boolean } | null>(null);
  const fingersRef = useRef(new Map<number, number>());
  const pinchRef = useRef<Pinch | null>(null);
  const frameRef = useRef(0);
  const writtenRef = useRef<Written>(new Map());
  const [pointed, setPointed] = useState<Pointed | null>(null);
  const ink = useInk(stageRef);
  const recording = useDeck(deck, (state) => state.recording);
  const marks = useDeck(deck, (state) => state.marks);
  const present = useDeck(deck, (state) => state.present);
  const scale = useDeck(deck, (state) => state.scale);
  const offset = useDeck(deck, (state) => state.offset);
  const width = useDeck(deck, (state) => state.width);
  const left = useDeck(deck, (state) => state.left);
  const lit = useDeck(deck, (state) => state.lit);
  const chain = useDeck(deck, (state) => state.chain);
  const { rows, ruler, height, crowded } = layout;

  const window = { from: scale.at(offset - 40), to: scale.at(offset + width + 40), present };
  const spots: readonly Spot[] = rows.flatMap((row) =>
    spotsOn(recording, row, marks.get(row.lane.id) ?? [], scale, window),
  );
  const view: StripView | null =
    ink === null
      ? null
      : {
          recording,
          present,
          scale,
          offset,
          width,
          height,
          ruler,
          rows,
          spots,
          edges,
          left,
          torn,
          ink,
          sans: '"Hanken Grotesk Variable", "IBM Plex Sans Arabic", "IBM Plex Sans Hebrew", ui-sans-serif, system-ui, sans-serif',
          mono: '"IBM Plex Mono", "IBM Plex Sans Arabic", "IBM Plex Sans Hebrew", ui-monospace, monospace',
        };

  useLayoutEffect(() => {
    const ctx = view && sized(baseRef.current, view.width, view.height);
    if (ctx) writtenRef.current = paintStrip(ctx, view);
  }, [view]);

  const sewn = useRef(chain);
  useLayoutEffect(() => {
    const ctx = view && sized(overRef.current, view.width, view.height);
    if (!ctx) return;
    const paint = (drawn: number) =>
      paintSelection(ctx, view, writtenRef.current, lit === null ? null : { lit, chain, drawn });
    const fresh = chain !== null && sewn.current !== chain;
    sewn.current = chain;
    if (!fresh || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      paint(1);
      return;
    }
    paint(0);
    let began: number | null = null;
    let frame = requestAnimationFrame(function draw(time) {
      began ??= time;
      const drawn = Math.min(1, (time - began) / CHAIN_MS);
      paint(drawn);
      if (drawn < 1) frame = requestAnimationFrame(draw);
    });
    return () => cancelAnimationFrame(frame);
  }, [view, lit, chain]);

  // React listens for `wheel` passively, and the page must not scroll or zoom under the strip.
  useEffect(() => {
    const stage = stageRef.current;
    if (stage === null) return;
    const onWheel = (event: WheelEvent) => {
      const { deltaX, deltaY } = event;
      setPointed(null);
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        deck.stretch(
          Math.exp(-deltaY * 0.0022),
          event.clientX - stage.getBoundingClientRect().left,
        );
        return;
      }
      const sideways = Math.abs(deltaX) > Math.abs(deltaY);
      // Where the page itself scrolls, a turn of the wheel belongs to it.
      if ((slim && !sideways) || !Deck.longer(deck.store.getState())) return;
      event.preventDefault();
      deck.pull(sideways ? deltaX : deltaY);
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [deck, slim]);

  useEffect(() => () => cancelAnimationFrame(frameRef.current), []);

  const place = (event: React.PointerEvent): readonly [number, number] => {
    const box = stageRef.current?.getBoundingClientRect();
    return [event.clientX - (box?.left ?? 0), event.clientY - (box?.top ?? 0)];
  };
  const hit = (x: number, y: number) => hitAt({ rows, spots, scale, present }, x + offset, y);

  /** One move a frame; at an end of the window it goes on for as long as the pointer is held there. */
  const dragFrame = () => {
    frameRef.current = 0;
    const drag = dragRef.current;
    if (drag === null || !drag.moved) return;
    deck.drag(drag.at);
    const held = drag.at < 24 || drag.at > width - 24;
    if (held && Deck.longer(deck.store.getState())) {
      frameRef.current = requestAnimationFrame(dragFrame);
    }
  };

  /** Two fingers stretch the strip by how far apart they are and pull it by where they are. */
  const pinchFrame = () => {
    frameRef.current = 0;
    const before = pinchRef.current;
    const now = pinchOf(fingersRef.current);
    if (before === null || now === null) return;
    pinchRef.current = now;
    deck.pull(before.middle - now.middle);
    deck.stretch(now.span / before.span, now.middle);
  };
  const liftFinger = (pointerId: number): boolean => {
    fingersRef.current.delete(pointerId);
    const pinched = pinchRef.current !== null;
    pinchRef.current = null;
    return pinched;
  };

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !(event.target instanceof Element)) return;
    if (event.target.closest("button") !== null) return;
    const [x] = place(event);
    const { head } = deck.store.getState();
    const onGrip = event.target.closest("[role=slider]") !== null;
    event.currentTarget.setPointerCapture(event.pointerId);
    if (event.pointerType === "touch") fingersRef.current.set(event.pointerId, x);
    pinchRef.current = pinchOf(fingersRef.current);
    if (pinchRef.current !== null) {
      dragRef.current = null;
      return;
    }
    gripRef.current?.focus({ preventScroll: true });
    setPointed(null);
    deck.pause();
    dragRef.current = {
      x,
      grab: onGrip ? x - (scale.x(head.at) - offset) : 0,
      at: x,
      moved: false,
    };
    event.preventDefault();
  };
  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const [x, y] = place(event);
    if (fingersRef.current.has(event.pointerId)) fingersRef.current.set(event.pointerId, x);
    if (pinchRef.current !== null) {
      if (frameRef.current === 0) frameRef.current = requestAnimationFrame(pinchFrame);
      return;
    }
    const drag = dragRef.current;
    if (drag === null) {
      // A tab and a cluster say themselves what they are.
      const onButton = event.target instanceof Element && event.target.closest("button") !== null;
      if (event.pointerType !== "touch") setPointed(onButton ? null : { x, y, hit: hit(x, y) });
      return;
    }
    if (!drag.moved && Math.abs(x - drag.x) < DRAG_FROM_PX) return;
    drag.moved = true;
    drag.at = x - drag.grab;
    if (frameRef.current === 0) frameRef.current = requestAnimationFrame(dragFrame);
  };
  const onPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (liftFinger(event.pointerId) || drag === null) return;
    if (drag.moved) {
      cancelAnimationFrame(frameRef.current);
      frameRef.current = 0;
      deck.drag(drag.at);
      return deck.drop();
    }
    if (event.target instanceof Element && event.target.closest("[role=slider]") !== null) return;
    const [x, y] = place(event);
    const under = hit(x, y);
    if (under?.on === "fold" && under.segment.fold !== null) {
      return deck.toggleFold(under.segment.fold.key, x);
    }
    const moment =
      under === null
        ? null
        : momentAtHit(recording, scale, x + offset, under, deck.store.getState().picked);
    if (moment === null) deck.moveTo(x);
    else deck.pick(moment);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    setPointed(null);
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    // A tab or a cluster is pressed with these; everything else is the strip's.
    const onButton = event.target instanceof HTMLButtonElement;
    if (onButton && (event.key === "Enter" || event.key === " ")) return;
    if (!pressKey(deck, event.key, event.shiftKey, onEnter)) return;
    event.preventDefault();
    if (event.key === "Escape") gripRef.current?.focus({ preventScroll: true });
  };

  return (
    // The keys belong to the strip as a whole: the grip inside is its one Tab stop, and the folds' tabs answer to the same ones.
    // biome-ignore lint/a11y/useSemanticElements: a group of drawings and buttons, not of form controls
    <div
      ref={stageRef}
      className="rec-stage"
      role="group"
      aria-label="Recording"
      style={{ height, "--ruler": `${ruler}px` }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={(event) => {
        liftFinger(event.pointerId);
        dragRef.current = null;
      }}
      onPointerLeave={() => setPointed(null)}
      onKeyDown={onKeyDown}
    >
      <LeftStem deck={deck} />
      <HeadStem deck={deck} />
      <canvas ref={baseRef} aria-hidden="true" tabIndex={-1} />
      <canvas
        ref={overRef}
        className="rec-over"
        data-on={lit === null ? undefined : ""}
        aria-hidden="true"
        tabIndex={-1}
      />
      <Playhead deck={deck} tabs={tabs} gripRef={gripRef} keysId={keysId} onReload={onReload} />
      {crowded && <Clusters deck={deck} layout={layout} least={slim ? 44 : 24} />}
      {pointed !== null && (
        <HoverCard
          deck={deck}
          pointed={pointed}
          named={(rows[0]?.h ?? CROWD_BELOW) >= CROWD_BELOW}
          height={height}
        />
      )}
    </div>
  );
}

/** Runs the strip's action for a key; false when it has none. */
function pressKey(deck: Deck, key: string, shift: boolean, onEnter: () => void): boolean {
  switch (key.length === 1 ? key.toLowerCase() : key) {
    case "ArrowLeft":
      if (shift) deck.hop(-60_000);
      else deck.step(-1);
      return true;
    case "ArrowRight":
      if (shift) deck.hop(60_000);
      else deck.step(1);
      return true;
    case "ArrowUp":
      deck.moveLane(-1);
      return true;
    case "ArrowDown":
      deck.moveLane(1);
      return true;
    case "Home":
      deck.home();
      return true;
    case "End":
      deck.end();
      return true;
    case " ":
      deck.togglePlay();
      return true;
    case "+":
    case "=":
      deck.stretchStep(1);
      return true;
    case "-":
      deck.stretchStep(-1);
      return true;
    case "0":
      deck.showAll();
      return true;
    case "f":
      deck.toggleAllFolds();
      return true;
    case "t":
      deck.zoomToChain();
      return true;
    case "w":
      deck.nextWaiting();
      return true;
    case "Enter":
      onEnter();
      return true;
    case "Escape":
      deck.clear();
      return true;
    default:
      return false;
  }
}

/** The canvas's context at the screen's own resolution; null where there is no canvas (jsdom). */
function sized(
  canvas: HTMLCanvasElement | null,
  width: number,
  height: number,
): CanvasRenderingContext2D | null {
  const ctx = canvas?.getContext("2d") ?? null;
  if (canvas === null || ctx === null) return null;
  const ratio = devicePixelRatio || 1;
  const [w, h] = [Math.round(width * ratio), Math.round(height * ratio)];
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
  }
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  return ctx;
}

/** Wide enough for any clock time, so that the grip keeps its width under a drag. */
const gripWidth = (words: string) => Math.max(70, tabWidth(words));

/** The line, its grip, the dark side, and the folds' tabs, of which the grip speaks for the one it is in. */
function Playhead({
  deck,
  tabs,
  gripRef,
  keysId,
  onReload,
}: {
  readonly deck: Deck;
  readonly tabs: readonly Tab[];
  readonly gripRef: React.RefObject<HTMLDivElement | null>;
  readonly keysId: string;
  readonly onReload: () => void;
}): React.ReactElement {
  const scale = useDeck(deck, (state) => state.scale);
  const offset = useDeck(deck, (state) => state.offset);
  const width = useDeck(deck, (state) => state.width);
  const head = useDeck(deck, (state) => state.head);
  const atNow = useDeck(deck, (state) => state.atNow);
  const dimmed = useDeck(deck, (state) => state.lit !== null);
  const { words, inside } = gripWords({ scale, offset, width, head, atNow });
  const x = scale.x(head.at) - offset;
  const w = gripWidth(words);
  const seen = x >= -1 && x <= width + 1;
  const left = placeGrip(x, w, width);
  return (
    <>
      <div
        className="rec-veil"
        hidden={dimmed}
        style={{ transform: `scaleX(${width > 0 ? Math.max(0, Math.min(1, 1 - x / width)) : 0})` }}
      />
      <div className="rec-line" hidden={!seen} style={{ transform: `translateX(${x}px)` }} />
      <Grip
        deck={deck}
        ref={gripRef}
        keysId={keysId}
        words={words}
        left={left}
        width={w}
        away={!seen}
      />
      {tabs.map((tab) => (
        <FoldTab
          key={tab.fold.key}
          deck={deck}
          tab={tab}
          open={(scale.tape.open.get(tab.fold.key) ?? 0) > 0.5}
          hidden={tab.fold.key === inside}
          onReload={onReload}
        />
      ))}
      <LeftFlag deck={deck} grip={{ left, width: w }} />
    </>
  );
}

function Grip({
  deck,
  ref,
  keysId,
  words,
  left,
  width,
  away,
}: {
  readonly deck: Deck;
  readonly ref: React.Ref<HTMLDivElement>;
  readonly keysId: string;
  readonly words: string;
  readonly left: number;
  readonly width: number;
  /** Whether the playhead is outside the window: the grip waits at that edge. */
  readonly away: boolean;
}): React.ReactElement {
  const swarm = useSwarmAt(deck, "desk");
  const recording = useDeck(deck, (state) => state.recording);
  const { now } = useDeck(deck, (state) => state.present);
  const missing = recording.earlier || tornIn(recording, recording.from, swarm.at);
  const said = `${clock(swarm.at)}, ${day(swarm.at)}, ${countWords(swarm)}${swarm.dollars > 0 ? `, ${dollars(swarm.dollars)}${missing ? " As Loaded" : ""}` : ""}`;
  return (
    <div
      ref={ref}
      className="rec-grip"
      role="slider"
      tabIndex={0}
      aria-label="Playhead"
      aria-describedby={keysId}
      aria-valuemin={0}
      aria-valuemax={Math.round((now - recording.from) / 1000)}
      aria-valuenow={Math.round((swarm.at - recording.from) / 1000)}
      aria-valuetext={said}
      data-away={away || undefined}
      style={{ transform: `translateX(${left}px)`, width }}
    >
      {words}
    </div>
  );
}

function FoldTab({
  deck,
  tab: { fold, words, left, width, row },
  open,
  hidden,
  onReload,
}: {
  readonly deck: Deck;
  readonly tab: Tab;
  readonly open: boolean;
  readonly hidden: boolean;
  readonly onReload: () => void;
}): React.ReactElement {
  const style = {
    "--row": row,
    transform: `translate(${left}px, ${GRIP_ROW + row * TAB_ROW}px)`,
    width,
  };
  const spread = useDeck(deck, ({ recording }) => recording.to - recording.from);
  const span = spanWords(fold.from, fold.to, spread);
  if (fold.kind === "tear") {
    return (
      <button
        type="button"
        className="rec-tab"
        data-kind="tear"
        data-covered={hidden || undefined}
        style={style}
        title={`History From ${span} Could Not Be Read. Press To Read The Log Again`}
        onClick={onReload}
      >
        {words}
      </button>
    );
  }
  return (
    <button
      type="button"
      className="rec-tab"
      data-covered={hidden || undefined}
      aria-pressed={!open}
      aria-label={`${words} Of Quiet, ${open ? "Open" : "Folded"}`}
      title={`Nothing Was Recorded From ${span}`}
      style={style}
      onClick={() => deck.toggleFold(fold.key)}
    >
      {words}
    </button>
  );
}

/** When the person left and where that is in the window; null while it is not in it. */
function useLeft(deck: Deck): { readonly at: number; readonly x: number } | null {
  const at = useDeck(deck, (state) => state.left);
  const x = useDeck(deck, ({ scale, offset }) => (at === null ? -1 : scale.x(at) - offset));
  const width = useDeck(deck, (state) => state.width);
  const from = useDeck(deck, ({ scale }) => scale.tape.from);
  return at === null || at <= from || x < 0 || x > width ? null : { at, x };
}

/** The line under the flag. It stands before the canvas, so the ruler's words lie over it. */
function LeftStem({ deck }: { readonly deck: Deck }): React.ReactElement | null {
  const left = useLeft(deck);
  return left && <i className="rec-stem" style={{ transform: `translateX(${left.x}px)` }} />;
}

/** The playhead's line across the ruler: behind its words, as {@link LeftStem} is. */
function HeadStem({ deck }: { readonly deck: Deck }): React.ReactElement {
  const width = useDeck(deck, (state) => state.width);
  const x = useDeck(deck, ({ scale, offset, head }) => scale.x(head.at) - offset);
  return (
    <i
      className="rec-line"
      data-ruler=""
      hidden={x < -1 || x > width + 1}
      style={{ transform: `translateX(${x}px)` }}
    />
  );
}

/** Where the person left, in words while the grip leaves them room. */
function LeftFlag({
  deck,
  grip,
}: {
  readonly deck: Deck;
  readonly grip: { readonly left: number; readonly width: number };
}): React.ReactElement | null {
  const left = useLeft(deck);
  const width = useDeck(deck, (state) => state.width);
  const spread = useDeck(deck, ({ scale, offset }) => scale.at(offset + width) - scale.at(offset));
  if (left === null) return null;
  const { at, x } = left;
  const words = `You Left ${stamp(at, spread)}`;
  const w = tabWidth(words);
  const room = x + w <= width && (x > grip.left + grip.width || x + w < grip.left);
  return (
    <button
      type="button"
      className="rec-left"
      style={{ transform: `translateX(${x}px)` }}
      aria-label={words}
      title={words}
      onClick={() => deck.goTo(at)}
    >
      {room && words}
    </button>
  );
}

/** With lanes too thin to press, each stretch of activity is one button, `least` pixels wide or more. */
function Clusters({
  deck,
  layout: { ruler, height },
  least,
}: {
  readonly deck: Deck;
  readonly layout: StageLayout;
  readonly least: number;
}): React.ReactElement {
  const recording = useDeck(deck, (state) => state.recording);
  const present = useDeck(deck, (state) => state.present);
  const scale = useDeck(deck, (state) => state.scale);
  const offset = useDeck(deck, (state) => state.offset);
  const width = useDeck(deck, (state) => state.width);
  const from = Math.max(recording.from, scale.at(offset));
  const to = Math.min(recording.to, scale.at(offset + width));
  const spread = to - from;
  return (
    <>
      {clustersOf(recording, from, to, present, { x: (at) => scale.x(at), least }).map(
        (cluster) => {
          const left = scale.x(cluster.from) - offset;
          const name = spread > DAY_MS ? day(cluster.from) : stamp(cluster.from, spread);
          const workers = pluralize("Thread", cluster.workers);
          const across = Math.max(least, scale.x(cluster.to) - offset - left);
          // Half a word says nothing: a narrow one keeps its words for its label.
          const broad = across >= 96;
          const waited = cluster.waited > 0 ? `${cluster.waited} Waited` : null;
          // What a label says beyond the words on the button is not found by its words.
          const [first, last] = [day(cluster.from), day(cluster.to)];
          const whole = [
            !broad && spread > DAY_MS && first !== last ? `${first} To ${last}` : name,
            workers,
            waited,
          ]
            .filter(Boolean)
            .join(", ");
          return (
            <button
              key={cluster.from}
              type="button"
              className="rec-cluster"
              style={{
                transform: `translate(${left}px, ${ruler}px)`,
                width: across,
                height: height - ruler - 9,
              }}
              aria-label={whole}
              title={broad ? undefined : whole}
              onClick={() => deck.openStretch(cluster.from, cluster.to)}
            >
              {broad && (
                <>
                  <b>{name}</b>
                  <span>{workers}</span>
                  {waited !== null && <span data-tone="wait">{waited}</span>}
                </>
              )}
            </button>
          );
        },
      )}
    </>
  );
}
