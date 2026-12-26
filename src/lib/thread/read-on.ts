// How a text is read on by presses at one place: the lines that were not on
// screen whole come to the top of its view. The text stands in a well that
// scrolls, or grows whole in a body that scrolls (shell.css), and in a window
// that is very low in both.

/** The edges of a box from the top of the window, in pixels. */
export interface Edges {
  readonly top: number;
  readonly bottom: number;
}

/** What an engine rounds. */
const SLACK_PX = 0.5;
/** With more lines than this in view, the last one that was read stays on top of the next. */
const FEW_LINES = 3;

/**
 * How far to scroll so that the first line of `text` that is not whole in
 * `view` comes to its top: by a line at least, and 0 once the last line stands
 * whole in it. Where the text is past, its last line comes back to the top.
 * `line` is the height of each of its lines.
 */
export function stepOn(text: Edges, view: Edges, line: number): number {
  // Counted from the end, whose place is exact: far lines may stand at a height that is a guess.
  const below = Math.ceil((text.bottom - view.bottom - SLACK_PX) / line);
  if (below <= 0) return Math.min(0, text.bottom - line - view.top);
  const next = Math.max(text.top, text.bottom - below * line);
  const read = Math.floor((next - Math.max(view.top, text.top) + SLACK_PX) / line);
  const step = next - view.top - (read > FEW_LINES ? line : 0);
  // A view of less than a line would stand still.
  return step > SLACK_PX ? step : line;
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
export function isInView(well: Element, body: Element, row: Element): boolean {
  const view = viewOf(well, body);
  const { top, bottom } = row.getBoundingClientRect();
  return top >= view.top - SLACK_PX && bottom <= view.bottom + SLACK_PX;
}

/** One press: brings the lines that follow what is read into sight. `end` lies over the last line of `text`. */
export function readOn(well: Element, body: Element, text: Element, end: Element): void {
  showWell(well, body);
  const scroller = scrolls(well) ? well : body;
  const [view, outer] = [scroller.getBoundingClientRect(), body.getBoundingClientRect()];
  const { top } = text.getBoundingClientRect();
  const { bottom, height } = end.getBoundingClientRect();
  const seen = { top: view.top, bottom: Math.min(view.bottom, outer.bottom) };
  by(scroller, stepOn({ top, bottom }, seen, height));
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
  if (isInView(well, body, start)) return;
  by(body, start.getBoundingClientRect().top - body.getBoundingClientRect().top);
}
