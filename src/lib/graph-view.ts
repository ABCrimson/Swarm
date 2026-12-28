// Where the graph of the threads looks, and which node an arrow key leads to.
// Lengths are in the units of the graph for a box, in pixels for the pane.

import type { Viewport, XYPosition } from "@xyflow/react";

/** Under this the words of a node, 12 px at full size, are smaller than 11 px. */
export const SMALLEST_FIT = 0.92;

export interface Box extends XYPosition {
  readonly width: number;
  readonly height: number;
}

interface Room {
  readonly width: number;
  readonly height: number;
  /** What the overlays take on each side. */
  readonly pad: Readonly<Record<"top" | "right" | "bottom" | "left", number>>;
}

/** The one box round all of `boxes`. */
function around(boxes: readonly Box[]): Box {
  const x = Math.min(...boxes.map((box) => box.x));
  const y = Math.min(...boxes.map((box) => box.y));
  return {
    x,
    y,
    width: Math.max(...boxes.map((box) => box.x + box.width)) - x,
    height: Math.max(...boxes.map((box) => box.y + box.height)) - y,
  };
}

/** Whether all of `boxes` have room at a size at which their words can be read. */
export function fits(boxes: readonly Box[], { width, height, pad }: Room): boolean {
  const all = around(boxes);
  return (
    all.width * SMALLEST_FIT <= width - pad.left - pad.right &&
    all.height * SMALLEST_FIT <= height - pad.top - pad.bottom
  );
}

/** Whether the pane shows all of `box`. */
export function isInside(
  { x, y, width, height }: Box,
  pane: {
    readonly transform: readonly [x: number, y: number, zoom: number];
    readonly width: number;
    readonly height: number;
  },
): boolean {
  const [byX, byY, zoom] = pane.transform;
  return (
    x * zoom + byX >= 0 &&
    y * zoom + byY >= 0 &&
    (x + width) * zoom + byX <= pane.width &&
    (y + height) * zoom + byY <= pane.height
  );
}

/**
 * The view that shows all of `boxes`, in the middle and never over their full
 * size. Where that would make their words too small, it looks at `first`, and
 * leaves no empty edge while there is something beyond the other.
 */
export function viewOf(boxes: readonly Box[], first: Box, { width, height, pad }: Room): Viewport {
  const all = around(boxes);
  const across = width - pad.left - pad.right;
  const down = height - pad.top - pad.bottom;
  const zoom = Math.max(SMALLEST_FIT, Math.min(1, across / all.width, down / all.height));
  const along = (from: number, room: number, start: number, size: number, at: number): number => {
    if (size * zoom <= room) return from + (room - size * zoom) / 2 - start * zoom;
    const middle = from + room / 2 - at * zoom;
    return Math.min(from - start * zoom, Math.max(from + room - (start + size) * zoom, middle));
  };
  return {
    x: along(pad.left, across, all.x, all.width, first.x + first.width / 2),
    y: along(pad.top, down, all.y, all.height, first.y + first.height / 2),
    zoom,
  };
}

const WAYS: Readonly<Record<string, readonly [number, number]>> = {
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
};

/** The node that the arrow `key` leads to from `id`: the nearest that way. Null where none is, undefined for another key. */
export function nodeBeside(
  nodes: readonly { readonly id: string; readonly position: XYPosition }[],
  id: string,
  key: string,
): string | null | undefined {
  const way = WAYS[key];
  const from = nodes.find((node) => node.id === id)?.position;
  if (way === undefined || from === undefined) return undefined;
  let best: string | null = null;
  let least = Number.POSITIVE_INFINITY;
  for (const { id: other, position } of nodes) {
    const [x, y] = [position.x - from.x, position.y - from.y];
    const ahead = x * way[0] + y * way[1];
    if (ahead <= 0) continue;
    // What lies to the side is further than what lies ahead.
    const far = ahead + 2 * Math.abs(x * way[1] + y * way[0]);
    if (far < least) [best, least] = [other, far];
  }
  return best;
}
