// Draws a turn, or a page of its steps, before it comes into sight. Its height
// is a guess until it is drawn, and WebKit skips it up to the very edge of the
// transcript: there it stands first in the window itself, so its upper end is
// what the browser holds when it gets its real height, and the words under it
// are pushed away from under the eye. Above the window it pushes nothing.

/** How far from the window it is drawn: a height of the transcript, which is as far as one key goes. */
const AHEAD = "100% 0px";

/** The `ref` of such a box: it has `data-near` while it stands that near to what is seen (shell.css). */
export function drawnAhead(box: HTMLElement | null): (() => void) | undefined {
  // jsdom has none, and lays nothing out.
  if (box === null || typeof IntersectionObserver !== "function") return undefined;
  const observer = new IntersectionObserver(
    (told) => box.toggleAttribute("data-near", told.at(-1)?.isIntersecting === true),
    { root: box.closest('[role="log"]'), rootMargin: AHEAD },
  );
  observer.observe(box);
  return () => observer.disconnect();
}
