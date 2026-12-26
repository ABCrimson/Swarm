// How a text is read on by presses at one place: the first row that was not
// shown yet comes to the top of its view. The text stands in a well that
// scrolls, or grows whole in a body that scrolls (shell.css), and in a window
// that is very low in both.

/** The edges of a box from the top of the window, in pixels. */
export interface Edges {
  readonly top: number;
  readonly bottom: number;
}

/** What an engine rounds. */
const SLACK_PX = 0.5;
/** With more rows than this in view over the next one, the last of them stays on top of it. */
const FEW_ROWS = 3;

/**
 * How far to scroll so that `next`, a row of the text that begins at `start`,
 * comes to the top of the view, which begins at `view`: back, too, where it was
 * passed.
 */
export function stepTo(next: Edges, start: number, view: number): number {
  const height = next.bottom - next.top;
  const read = Math.floor((next.top - Math.max(view, start) + SLACK_PX) / height);
  return next.top - view - (read > FEW_ROWS ? height : 0);
}

const by = (element: Element, top: number): void => {
  element.scrollTop += top;
};

const scrolls = (element: Element): boolean =>
  element.scrollHeight > element.clientHeight && getComputedStyle(element).overflowY !== "visible";

/** The well as far into the view of `body` as it goes, when it is what scrolls. */
function showWell(well: Element, body: Element): void {
  if (!scrolls(well)) return;
  const [inner, outer] = [well.getBoundingClientRect(), body.getBoundingClientRect()];
  if (inner.top < outer.top) by(body, inner.top - outer.top);
  else if (inner.bottom > outer.bottom) {
    by(body, Math.min(inner.bottom - outer.bottom, inner.top - outer.top));
  }
}

/** What of the text can be seen: the well, as far as it stands in the view of `body`. */
function viewOf(well: Element, body: Element): Edges {
  const [inner, outer] = [well, body].map((element) => element.getBoundingClientRect());
  return {
    top: Math.max(inner?.top ?? 0, outer?.top ?? 0),
    bottom: Math.min(inner?.bottom ?? 0, outer?.bottom ?? 0),
  };
}

/** Whether all of `row` stands in the view. */
export function isInView(well: Element, body: Element, { top, bottom }: Edges): boolean {
  const view = viewOf(well, body);
  return top >= view.top - SLACK_PX && bottom <= view.bottom + SLACK_PX;
}

/** One press: brings `next`, a row of `text`, to the top of the view. */
export function readOn(well: Element, body: Element, text: Element, next: Edges): void {
  const before = text.getBoundingClientRect().top;
  showWell(well, body);
  const scroller = scrolls(well) ? well : body;
  const start = text.getBoundingClientRect().top;
  const moved = start - before;
  const row = { top: next.top + moved, bottom: next.bottom + moved };
  by(scroller, stepTo(row, start, scroller.getBoundingClientRect().top));
}

/** To the end of all there is, or as near to it as leaves the last line on screen. */
export function readToEnd(well: Element, body: Element, end: Element): void {
  showWell(well, body);
  by(well, well.scrollHeight);
  if (scrolls(well)) return;
  by(body, body.scrollHeight);
  by(body, Math.min(0, end.getBoundingClientRect().top - body.getBoundingClientRect().top));
}

/** Back to the first line, and to all that stands above it. */
export function readFromStart(well: Element, body: Element): void {
  for (const scroller of [well, body]) by(scroller, -scroller.scrollHeight);
}

/** Back to the first rows of the text, which `start` lies over. What stands above them goes where it leaves no room for all of them. */
export function readStart(well: Element, body: Element, start: Element): void {
  readFromStart(well, body);
  if (isInView(well, body, start.getBoundingClientRect())) return;
  by(body, start.getBoundingClientRect().top - body.getBoundingClientRect().top);
}
