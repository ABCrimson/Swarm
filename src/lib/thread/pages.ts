// A long list in pages. React runs every row of a list that changed, and an
// event changes the list; a page that is the same array as before is one
// component that has nothing to do. So an event costs the page it belongs to,
// and a long thread, or a long turn, is dear only once.

import { partlyLoaded, type Recording } from "#lib/recorder/recording";
import { alike } from "#lib/thread/alike";
import type { ThreadTurn } from "#lib/thread/turns";

/** Never empty. */
export type PageOf<T> = readonly T[];

/**
 * `rows` in pages, and of `before` every page of which nothing changed, or the
 * list when none did. A row stays on its page, whatever is added or loaded
 * before the first one: on another it would be drawn anew, and what was opened
 * in it would close. A page that grows is done at `size`.
 */
export function paged<T extends object>(
  rows: readonly T[],
  size: number,
  nameOf: (row: T) => string,
  before: readonly PageOf<T>[] = [],
): readonly PageOf<T>[] {
  const known = new Map(before.map((page) => [page[0] && nameOf(page[0]), page]));
  const pages: T[][] = [];
  for (const row of rows) {
    const page = pages.at(-1);
    if (page === undefined || page.length >= size || known.has(nameOf(row))) pages.push([row]);
    else page.push(row);
  }
  const kept = pages.map((page) => {
    const was = known.get(page[0] && nameOf(page[0]));
    const isSame =
      was?.length === page.length &&
      page.every((row, index) => {
        const old = was[index];
        return old !== undefined && alike(row, old);
      });
    return isSame ? was : page;
  });
  const isSame = kept.length === before.length && kept.every((page, i) => page === before[i]);
  return isSame ? before : kept;
}

/** One turn, with what the turns and the log around it say of it. */
interface PageTurn {
  readonly turn: ThreadTurn;
  /** The turn before it, also when that is on another page. */
  readonly previous: ThreadTurn | null;
  /** Whether some of what it did may not be loaded. */
  readonly partial: boolean;
}

export type TurnPage = PageOf<PageTurn>;

export const PAGE_TURNS = 16;

/** The turns of a transcript in pages (`paged`). */
export function pagesOf(
  turns: readonly ThreadTurn[],
  recording: Recording | null,
  before: readonly TurnPage[] = [],
): readonly TurnPage[] {
  const torn = recording !== null && recording.tears.length > 0;
  const rows = turns.map((turn, index): PageTurn => {
    // With nothing torn, only the first can go on before what is loaded. Without the log nobody knows.
    const partial =
      recording === null || ((torn || index === 0) && partlyLoaded(recording, turn.turn));
    return { turn, previous: turns[index - 1] ?? null, partial };
  });
  return paged(rows, PAGE_TURNS, ({ turn }) => turn.id, before);
}
