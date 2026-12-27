// The turns of a transcript in pages. React runs every row of a list that
// changed, and an event changes the list; a page that is the same array as
// before is one component that has nothing to do. So an event costs the page
// it belongs to, and a long thread is dear only once.

import { partlyLoaded, type Recording } from "#lib/recorder/recording";
import type { ThreadTurn } from "#lib/thread/turns";

/** One turn, with what the turns and the log around it say of it. */
interface PageTurn {
  readonly turn: ThreadTurn;
  /** The turn before it, also when that is on another page. */
  readonly previous: ThreadTurn | null;
  /** Whether some of what it did may not be loaded. */
  readonly partial: boolean;
}

/** Never empty. */
export type TurnPage = readonly PageTurn[];

/** A page that grows is done at so many turns. */
export const PAGE_TURNS = 16;

const same = (page: TurnPage, before: TurnPage | undefined): boolean =>
  page.length === before?.length &&
  page.every(({ turn, previous, partial }, index) => {
    const was = before[index];
    return was?.turn === turn && was.previous === previous && was.partial === partial;
  });

/**
 * `turns` in pages, and of `before` every page of which nothing changed. A turn
 * stays on its page, whatever is added or loaded before the first one: on
 * another it would be drawn anew, and what was opened in it would close.
 */
export function pagesOf(
  turns: readonly ThreadTurn[],
  recording: Recording | null,
  before: readonly TurnPage[] = [],
): readonly TurnPage[] {
  const known = new Map(before.map((page) => [page[0]?.turn.id, page]));
  const pages: PageTurn[][] = [];
  const torn = recording !== null && recording.tears.length > 0;
  for (const [index, turn] of turns.entries()) {
    const previous = turns[index - 1] ?? null;
    // With nothing torn, only the first can go on before what is loaded. Without the log nobody knows.
    const partial =
      recording === null || ((torn || index === 0) && partlyLoaded(recording, turn.turn));
    const page = pages.at(-1);
    if (page === undefined || page.length >= PAGE_TURNS || known.has(turn.id)) {
      pages.push([{ turn, previous, partial }]);
    } else page.push({ turn, previous, partial });
  }
  return pages.map((page) => {
    const was = known.get(page[0]?.turn.id);
    return was !== undefined && same(page, was) ? was : page;
  });
}
