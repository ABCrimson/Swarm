import { lazy, Suspense, useRef } from "react";
import { Counts, countWords } from "#components/panel/Counts";
import type { DiffLines as Lines } from "#components/panel/FileDiff";
import { nameOf, Path, spokenPath } from "#components/panel/Path";
import { useHandOff } from "#hooks/useHandOff";
import { escapePathForDisplay } from "#lib/display-escape";
import { pluralize } from "#lib/format";
import { clock } from "#lib/recorder/clock";
import type { CallEdit, TurnFile } from "#lib/thread/edits";

/** The most files that are named, and the most lines of the last edit. The heights are spine.css's. */
const FILES = 8;
const LINES = 5;

/** Drawn with the first figure. Without its code the caption still leads to the lines. */
const DiffLines = lazy<(props: React.ComponentProps<typeof Lines>) => React.ReactNode>(() =>
  import("#components/panel/FileDiff").then(
    (module) => ({ default: module.DiffLines }),
    () => ({ default: () => null }),
  ),
);

/** What a turn changed last, from the first line that is another. */
function LastEdit({ path, seq, at, lines }: CallEdit): React.ReactElement | null {
  if (lines === null) return null;
  const first = lines.findIndex(({ kind }) => kind !== "same");
  const all = first === -1 ? [] : lines.slice(first);
  // Its numbers, the gaps between them and what is said of its end have no room, and stand in Changes.
  const shown = all
    .slice(0, LINES)
    .map((line) => ({ ...line, old: null, new: null, end: "lf" as const }));
  if (shown.length === 0) return null;
  const rest = all.length - shown.length;
  return (
    <figure>
      <figcaption>
        <button type="button" className="turn-step" data-opens="step" data-event={seq}>
          <span>Last Edit</span>{" "}
          <span className="turn-name">{nameOf(escapePathForDisplay(path))}</span>{" "}
          <time dateTime={new Date(at).toISOString()}>{clock(at)}</time>
        </button>
      </figcaption>
      <Suspense fallback={null}>
        <DiffLines hunks={[{ lines: shown, place: "" }]} wide={false} cut={null} />
      </Suspense>
      {rest > 0 && (
        <button
          type="button"
          className="turn-more"
          data-opens="changes"
          data-path={path}
          data-event={seq}
        >
          {pluralize("More Line", rest)}
        </button>
      )}
    </figure>
  );
}

/** What a turn changed. How much of it has room beside the turn is spine.css's. */
function TurnEdits({
  edits,
  last,
}: {
  readonly edits: readonly TurnFile[];
  readonly last: CallEdit | null;
}): React.ReactElement {
  const editsRef = useRef<HTMLDivElement>(null);
  // A press on a button in it opens the panel, for which it leaves.
  useHandOff(editsRef);
  const rest = edits.slice(FILES);
  return (
    <div ref={editsRef} className="turn-edits">
      {edits.slice(0, FILES).map(({ path, added, removed, calls }) => {
        const shown = escapePathForDisplay(path);
        const counts = { insertions: added, deletions: removed };
        return (
          <button
            key={path}
            type="button"
            className="turn-file"
            aria-label={`${spokenPath(shown)}, ${countWords(counts)}`}
            title={shown}
            data-opens="changes"
            data-path={path}
            data-event={calls.at(-1)?.seq}
          >
            <Path shown={shown} />
            <Counts {...counts} />
          </button>
        );
      })}
      {rest.length > 0 && (
        <button
          type="button"
          className="turn-file"
          data-opens="changes"
          data-event={rest.at(-1)?.calls.at(-1)?.seq}
        >
          {pluralize("More File", rest.length)}
        </button>
      )}
      {last !== null && (
        <div className="turn-last">
          <LastEdit {...last} />
        </div>
      )}
    </div>
  );
}

/**
 * What stands beside a turn: the day, where it changes, and the files that the
 * turn changed. `beside` says that the tile may use the room there; whether it
 * has any is shell.css's and spine.css's to say. Where a panel has taken it the
 * day stands under the time, and where the tile is too narrow for either it is a
 * line under the request. The files are only there where there is room for them.
 *
 * Its buttons say in their attributes where they lead, and the transcript hears
 * them (`Scroller`, ThreadTile.tsx): a function among the props of a turn would
 * draw every turn again with each event.
 */
export function TurnMargin({
  day,
  beside,
  edits,
  last,
}: {
  readonly day: string | null;
  readonly beside: boolean;
  /** The files the turn changed (`editsIn`). */
  readonly edits: readonly TurnFile[];
  /** Its last edit; null where the log does not hold its lines. */
  readonly last: CallEdit | null;
}): React.ReactElement | null {
  const hasEdits = beside && edits.length > 0;
  if (day === null && !hasEdits) return null;
  return (
    <aside className="turn-margin" aria-label="About This Turn" data-beside={beside}>
      {day !== null && <p>{day}</p>}
      {hasEdits && <TurnEdits edits={edits} last={last} />}
    </aside>
  );
}
