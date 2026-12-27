import { type RefObject, useEffect, useEffectEvent, useLayoutEffect, useRef } from "react";
import { onReach } from "#hooks/useBeyond";
import { LINE, placesIn, type Spread } from "#lib/thread/places";
import { onLines, type SpineMark } from "#lib/thread/spine";

/** Where the line of the record stands, and every mark begins (spine.css). */
const EDGE = 4;
/** The width that the length of a mark is given for; a phone's spine is narrower. */
const WIDTH = 28;

/** What waits or failed keeps its colour until it was seen; the rest is texture. */
function toneOf({ kind, open, limited, seq }: SpineMark, seen: number | null): string {
  if (!open && seen !== null && seq <= seen) return "--color-spine-faint";
  if (kind === "wait" || limited) return "--color-amber";
  return kind === "failure" ? "--color-rose" : "--color-spine-faint";
}

/** The request and the event between which the way back is drawn, by seq. */
interface Way {
  readonly from: number;
  readonly to: number;
}

function paint(
  pen: CanvasRenderingContext2D,
  canvas: HTMLCanvasElement,
  { places, top, bottom, height }: Spread,
  seen: number | null,
  way: Way | null,
): void {
  const { clientWidth: width } = canvas;
  const scale = devicePixelRatio;
  // A new size also clears it and takes back the scale.
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  pen.scale(scale, scale);
  const styles = getComputedStyle(canvas);
  const bar = (name: string, x: number, y: number, across: number, down: number): void => {
    pen.fillStyle = styles.getPropertyValue(name);
    pen.fillRect(x, y, across, down);
  };
  const out = places.filter(({ row }) => row === null);
  const [first] = out.filter(({ y }) => y < top);
  const last = out.findLast(({ y }) => y > bottom);
  if (first !== undefined) bar("--color-spine-faint", EDGE, first.y, 1, top - first.y);
  if (last !== undefined) bar("--color-spine-faint", EDGE, bottom, 1, last.y - bottom);
  for (const [line, { mark }] of onLines(out, ({ y }) => Math.round(y / LINE))) {
    if (mark.kind === "answer") continue;
    bar(toneOf(mark, seen), EDGE, line * LINE, (mark.length * width) / WIDTH, 1);
  }
  if (way === null) return;
  const [from, to] = [way.from, way.to].map(
    (seq) => places.find(({ mark }) => mark.seq === seq)?.y,
  );
  if (from === undefined || to === undefined) return;
  // In sight the rows draw it (spine.css).
  for (const [start, end] of [
    [from, Math.min(to, top)],
    [Math.max(from, bottom), to],
  ] as const) {
    if (end > start) bar("--color-fg-bright", EDGE, start, 2, end - start);
  }
}

/**
 * What of the record is out of sight, pressed into the room over and under the
 * transcript. The rows on screen draw their own marks. It has no name: each
 * event in it is a place of the slider over it, which says it in words.
 */
export function SpineEnds({
  marks,
  seen,
  way,
  tileRef,
}: {
  readonly marks: readonly SpineMark[];
  /** The newest event that was there when the thread was last left; null in one that never was. */
  readonly seen: number | null;
  /** The way from the selected event back to its message, while it is drawn. */
  readonly way: Way | null;
  readonly tileRef: RefObject<HTMLElement | null>;
}): React.ReactElement {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const draw = useEffectEvent((): void => {
    const canvas = canvasRef.current;
    const pen = canvas?.getContext("2d");
    const tile = tileRef.current;
    if (canvas && pen && tile) paint(pen, canvas, placesIn(tile, marks), seen, way);
  });
  // With every render of the tile: an event that came, one that was selected.
  useLayoutEffect(() => draw());
  useEffect(() => {
    const tile = tileRef.current;
    if (tile === null || typeof ResizeObserver !== "function") return;
    let frame = 0;
    const soon = (): void => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => draw());
    };
    const leave = onReach(tile.querySelector<HTMLElement>('[role="log"]'), soon);
    const size = new ResizeObserver(soon);
    size.observe(tile);
    // Its colours are its own computed ones, so another theme is another picture.
    const theme = new MutationObserver(soon);
    theme.observe(document.documentElement, { attributeFilter: ["data-theme", "style"] });
    return () => {
      cancelAnimationFrame(frame);
      leave?.();
      size.disconnect();
      theme.disconnect();
    };
  }, [tileRef]);
  return <canvas ref={canvasRef} className="spine-ends" />;
}
