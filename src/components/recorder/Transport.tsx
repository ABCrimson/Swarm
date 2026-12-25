import { useResizeObserver } from "@crimson_dev/use-resize-observer";
import { useLayoutEffect, useRef } from "react";
import { useDeck } from "#hooks/useDeck";
import { useInk } from "#hooks/useInk";
import { clock, day } from "#lib/recorder/clock";
import { Deck } from "#lib/recorder/deck";
import { markOf } from "#lib/recorder/marks";
import { paintReel } from "#lib/recorder/paint";
import { fitScale, type Scale } from "#lib/recorder/scale";

const ICONS = {
  previous: <path d="M12 3.5 6 8l6 4.5zM4 3.5v9" />,
  play: <path d="M5 3l8 5-8 5z" />,
  pause: <path d="M5 3v10M11 3v10" strokeWidth="3" />,
  next: <path d="M4 3.5 10 8l-6 4.5zM12 3.5v9" />,
};

/** Previous, play and next: under the strip, and in the bar of a small window. */
export function PlayButtons({ deck }: { readonly deck: Deck }): React.ReactElement {
  const playing = useDeck(deck, (state) => state.playing);
  return (
    <div className="rec-play">
      <button
        type="button"
        className="rec-btn"
        data-round=""
        aria-label="Previous Mark"
        title="Previous Mark (Left)"
        onClick={() => deck.step(-1)}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true">
          {ICONS.previous}
        </svg>
      </button>
      <button
        type="button"
        className="rec-btn"
        data-round="main"
        aria-label={playing ? "Pause" : "Play"}
        title={playing ? "Pause (Space)" : "Play, 5 Minutes A Second (Space)"}
        onClick={() => deck.togglePlay()}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true">
          {playing ? ICONS.pause : ICONS.play}
        </svg>
      </button>
      <button
        type="button"
        className="rec-btn"
        data-round=""
        aria-label="Next Mark"
        title="Next Mark (Right)"
        onClick={() => deck.step(1)}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true">
          {ICONS.next}
        </svg>
      </button>
    </div>
  );
}

export function JumpToNow({
  deck,
  onDone,
}: {
  readonly deck: Deck;
  /** The button is about to go: the focus needs another place. */
  readonly onDone: () => void;
}): React.ReactElement | null {
  const atNow = useDeck(deck, (state) => state.atNow);
  if (atNow) return null;
  return (
    <button
      type="button"
      className="rec-btn"
      title="Jump To Now (End)"
      onClick={() => {
        deck.end();
        onDone();
      }}
    >
      Jump To Now
    </button>
  );
}

export function Transport({
  deck,
  slim,
  keysId,
  toStrip,
}: {
  readonly deck: Deck;
  readonly slim: boolean;
  readonly keysId: string;
  /** Gives the focus to the strip. */
  readonly toStrip: () => void;
}): React.ReactElement {
  const longer = useDeck(deck, Deck.longer);
  return (
    <div className="rec-transport">
      {!slim && <PlayButtons deck={deck} />}
      {longer ? (
        <Reel deck={deck} toStrip={toStrip} />
      ) : (
        <p className="rec-hint">
          Drag Anywhere To Move The Playhead. Ctrl And Scroll To Stretch The Strip, Scroll To Pull
          It.
        </p>
      )}
      {!slim && (
        <div className="rec-play">
          <JumpToNow deck={deck} onDone={toStrip} />
          <button type="button" className="rec-btn" data-quiet="" popoverTarget={keysId}>
            Keys
          </button>
        </div>
      )}
    </div>
  );
}

const REEL_HEIGHT = 32;

/** Where a stretch lies on the reel; it is never too narrow to hold. */
function windowOn(reel: Scale, from: number, to: number): readonly [x: number, width: number] {
  const x = reel.x(from);
  return [x, Math.max(10, reel.x(to) - x)];
}

/** The whole recording, small, with a window on what the strip shows. */
function Reel({
  deck,
  toStrip,
}: {
  readonly deck: Deck;
  readonly toStrip: () => void;
}): React.ReactElement {
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const grabRef = useRef<number | null>(null);
  const ink = useInk(hostRef);
  const recording = useDeck(deck, (state) => state.recording);
  const present = useDeck(deck, (state) => state.present);
  const across = useDeck(deck, (state) => state.width);
  const { width = 0 } = useResizeObserver({ ref: hostRef });
  const tape = useDeck(deck, (state) => state.scale.tape);
  const from = useDeck(deck, ({ scale, offset }) => scale.at(offset));
  const to = useDeck(deck, ({ scale, offset }) => scale.at(offset + across));
  const at = useDeck(deck, (state) => state.head.at);
  const small = fitScale(tape, tape.from, tape.to, Math.max(1, width));
  const [x0, span] = windowOn(small, from, to);

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d") ?? null;
    if (canvas === null || ctx === null || ink === null) return;
    const ratio = devicePixelRatio || 1;
    canvas.width = Math.round(width * ratio);
    canvas.height = REEL_HEIGHT * ratio;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    const spots = recording.moments.flatMap((moment) => {
      const { glyph } = markOf(recording, moment, present);
      const tone = glyph.tone;
      return glyph.body !== "ring" && (tone === "wait" || tone === "fail")
        ? [{ at: moment.at, tone }]
        : [];
    });
    paintReel(ctx, { recording, scale: small, present, ink, spots, width, height: REEL_HEIGHT });
  }, [recording, small, present, ink, width]);

  const place = (event: React.PointerEvent) =>
    event.clientX - (hostRef.current?.getBoundingClientRect().left ?? 0);
  return (
    <div
      ref={hostRef}
      className="rec-reel"
      title="Drag To Pull The Strip"
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        // The reel has no keys: they stay with the strip.
        event.preventDefault();
        toStrip();
        const x = place(event);
        // A press beside the window brings its middle there.
        grabRef.current = x >= x0 && x <= x0 + span ? x - x0 : span / 2;
        event.currentTarget.setPointerCapture(event.pointerId);
        deck.pullTo(small.at(x - grabRef.current));
      }}
      onPointerMove={(event) => {
        if (grabRef.current !== null) deck.pullTo(small.at(place(event) - grabRef.current));
      }}
      onPointerUp={() => {
        grabRef.current = null;
      }}
      onPointerCancel={() => {
        grabRef.current = null;
      }}
    >
      <canvas
        ref={canvasRef}
        aria-hidden="true"
        tabIndex={-1}
        style={{ width, height: REEL_HEIGHT }}
      />
      <i style={{ transform: `translateX(${small.x(at)}px)` }} />
      <div style={{ transform: `translateX(${x0}px)`, width: span }} />
      <span className="sr-only">
        In View: {day(from)}, {clock(from)} To {day(to)}, {clock(to)}
      </span>
    </div>
  );
}

const KEYS = [
  ["Left, Right", "Previous Or Next Mark From The Playhead"],
  ["Up, Down", "Keep To One Worker"],
  ["Shift Left, Shift Right", "One Minute"],
  ["Home, End", "Start Or End Of The Recording"],
  ["Space", "Play Or Pause"],
  ["Plus, Minus, 0", "Stretch, Squeeze, Show All"],
  ["F", "Fold Or Open All Quiet"],
  ["T", "Stretch To The Selected Thread"],
  ["W", "Next Request Waiting On You"],
  ["Enter", "Into The Details"],
  ["Escape", "Clear The Selection, Then The Kept Worker"],
] as const;

/** The strip's keys, as a popover and as the strip's description. */
export function Keys({ id }: { readonly id: string }): React.ReactElement {
  return (
    <div className="rec-keys" id={id} popover="auto">
      <h2>Keys On The Strip</h2>
      <dl>
        {KEYS.map(([key, does]) => (
          <div key={key}>
            <dt>{key}</dt>
            <dd>{does}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
