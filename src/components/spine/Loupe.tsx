import { escapeForDisplay } from "#lib/display-escape";
import { clockSeconds, day } from "#lib/recorder/clock";
import { freeBeside, type Place, type Spread } from "#lib/thread/places";
import { lastedOf, type SpineMark } from "#lib/thread/spine";

/** The most lines of the list, one of them for the event that is meant. */
const LINES = 7;
const LINE_HEIGHT = 24;
/** What the list has besides its lines: 6 px over them, its foot, and 8 px under that (spine.css). */
const AROUND = 38;
/** What stays free between the list and the tile's edge, or the question under it. */
const CLEAR = 8;
/** Fewer letters than this holds, and three dots, would say less than nothing. */
const ROOM_FOR_WORDS = 264;
/** Holds the time and the longest of the brief words. */
const ROOM_FOR_BRIEF = 152;

const seqs = new Intl.NumberFormat("en-US");

const toneOf = ({ kind, limited }: SpineMark): "wait" | "fail" | undefined =>
  kind === "wait" || limited ? "wait" : kind === "failure" ? "fail" : undefined;

/** The moment of an event that is on screen, and its words where its row does not say them. */
function Tip({
  near: { mark, y, row },
  floor,
  tile,
  words,
  brief,
}: {
  readonly near: Place & { readonly row: HTMLElement };
  readonly floor: number;
  readonly tile: HTMLElement;
  readonly words: string;
  readonly brief: string | null;
}): React.ReactElement {
  // A closed fold has its words at both ends of its line, and what it holds is in none of them.
  const free = row.matches(".fold") ? freeBeside(row, tile) : null;
  const said =
    free === null || free.width < ROOM_FOR_BRIEF
      ? null
      : free.width < ROOM_FOR_WORDS
        ? brief
        : words;
  const { top, right, height } = row.getBoundingClientRect();
  const frame = tile.getBoundingClientRect();
  const from = top - frame.top;
  // The marks of a fold stand over and under its line, and the words stand on it.
  const level = Math.min(said !== null ? from + height / 2 : y, floor - LINE_HEIGHT);
  const at = clockSeconds(mark.at);
  return free !== null && said !== null ? (
    <p
      className="spine-tip"
      aria-hidden="true"
      data-words=""
      style={{ "--y": `${level}px`, left: free.x + 12, maxWidth: free.width - 24 }}
    >
      <time>{at}</time> <span dir="auto">{said}</span>
    </p>
  ) : (
    <p
      className="spine-tip"
      aria-hidden="true"
      // The middle of the ring's upper line, and how far from the tile's right edge the row ends (spine.css).
      style={{
        "--y": `${level}px`,
        "--ring": `${from + (row.matches(".step") ? 0.5 : -2.5)}px`,
        "--end": `${frame.right - right}px`,
      }}
    >
      <time>{at}</time>
    </p>
  );
}

/**
 * What the slider points at, for the eye: a screen reader has it from the
 * slider's own value. Beside a row that is on screen it is one moment, for the
 * row says the rest. What is out of sight is read here, among the events around
 * it. It ends above an open question.
 */
export function Loupe({
  near,
  spread: { places, floor },
  tile,
  title,
  words,
  brief,
}: {
  readonly near: Place;
  readonly spread: Spread;
  readonly tile: HTMLElement;
  readonly title: string;
  /** What an event says in one line, safe to show. */
  readonly words: (mark: SpineMark) => string;
  /** The same in a word or two for what waited or failed; null for the rest. */
  readonly brief: (mark: SpineMark) => string | null;
}): React.ReactElement | null {
  const { mark, row, y } = near;
  if (row !== null) {
    return (
      <Tip
        near={{ ...near, row }}
        floor={floor}
        tile={tile}
        words={words(mark)}
        brief={brief(mark)}
      />
    );
  }
  const room = Math.floor((floor - 2 * CLEAR - AROUND) / LINE_HEIGHT);
  const count = Math.min(LINES, places.length, room);
  if (count < 1) return null;
  const index = places.findIndex((place) => place.mark.seq === mark.seq);
  const from = Math.max(0, Math.min(index - (count >> 1), places.length - count));
  // The line of the event stands level with its mark, as far as the list stays whole.
  const level = y - 6 - LINE_HEIGHT / 2 - (index - from) * LINE_HEIGHT;
  const lowest = floor - CLEAR - AROUND - count * LINE_HEIGHT;
  const lasted = lastedOf(mark);
  const facts = [day(mark.at), lasted && `Took ${lasted}`, `Event ${seqs.format(mark.seq)}`];
  return (
    <div
      className="loupe"
      aria-hidden="true"
      style={{ top: Math.floor(Math.max(CLEAR, Math.min(level, lowest))) }}
    >
      {places.slice(from, from + count).map(({ mark: one }) => (
        <p key={one.seq} data-here={one.seq === mark.seq ? "" : undefined} data-tone={toneOf(one)}>
          <time>{clockSeconds(one.at)}</time>
          <span dir="auto">{words(one)}</span>
        </p>
      ))}
      <p className="loupe-foot">
        <span dir="auto">{escapeForDisplay(title)}</span>
        {`, ${facts.filter((fact) => fact !== null).join(", ")}`}
      </p>
    </div>
  );
}
