import { useEffect, useRef, useState } from "react";
import { Glyph } from "#components/recorder/Glyph";
import { useDeck } from "#hooks/useDeck";
import { pluralize } from "#lib/format";
import { elapsed } from "#lib/recorder/clock";
import type { Deck } from "#lib/recorder/deck";
import { keyOf, markOf } from "#lib/recorder/marks";
import { type Moment, type Recording, waitedUntil } from "#lib/recorder/recording";
import type { Fold } from "#lib/recorder/scale";
import { dollars, spanWords, spoken, stamp, tell, tokens, workerName } from "#lib/recorder/words";

/** Rows drawn at once; the older ones follow on request, so ten nights do not lay out ten thousand rows. */
const PAGE = 400;

/** The recording as a table: the strip's whole content for a reader who does not see it. */
export function ListView({
  deck,
  ref,
  only,
  shown,
  onMore,
  onAll,
  history,
}: {
  readonly deck: Deck;
  readonly ref: React.Ref<HTMLElement>;
  /** When not null, just these marks. */
  readonly only: readonly Moment[] | null;
  /** How many pages of rows are drawn. */
  readonly shown: number;
  readonly onMore: () => void;
  readonly onAll: () => void;
  /** The line about history that is not loaded. */
  readonly history: React.ReactNode;
}): React.ReactElement {
  const recording = useDeck(deck, (state) => state.recording);
  const present = useDeck(deck, (state) => state.present);
  const folds = useDeck(deck, (state) => state.scale.tape.folds);
  const picked = useDeck(deck, (state) => state.picked);
  const currentRef = useRef<HTMLTableRowElement>(null);
  const nearRef = useRef<HTMLTableRowElement>(null);
  const [opened] = useState(() => deck.store.getState().head.at);
  const spread = recording.to - recording.from;
  const whole = !recording.earlier && recording.tears.length === 0;
  const all = (only ?? recording.moments).toSorted((a, b) => a.at - b.at || a.seq - b.seq);
  const first = Math.max(0, all.length - shown * PAGE);
  const moments = all.slice(first);
  const near = moments.findLast(({ at }) => at <= opened);
  const from = moments[0]?.at ?? recording.from;
  const rows: (Moment | Fold)[] =
    only === null
      ? [...moments, ...folds.filter((fold) => fold.to >= from)].sort(
          (a, b) => ("seq" in a ? a.at : a.from) - ("seq" in b ? b.at : b.from),
        )
      : [...moments];

  // The list opens where the playhead is, as the strip does.
  useEffect(() => {
    nearRef.current?.scrollIntoView({ block: "center" });
  }, []);

  // Steps taken with the strip's buttons and the brief's numbers stay in sight.
  useEffect(() => {
    if (picked !== null) currentRef.current?.scrollIntoView({ block: "nearest" });
  }, [picked]);

  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: a table that scrolls has to be reachable from the keyboard
    <section ref={ref} className="rec-list" aria-label="Recording, As A List" tabIndex={0}>
      <table>
        <caption className="sr-only">
          Every {whole ? "" : "Loaded "}Mark Of The Recording With Its Time, Worker, Length And Cost
        </caption>
        <thead>
          <tr>
            <th scope="col">Time</th>
            <th scope="col">Worker</th>
            <th scope="col">Mark</th>
            <th scope="col">What Happened</th>
            <th scope="col">Lasted</th>
            <th scope="col">Cost</th>
          </tr>
          {/* In the head, which stays in view: rows alone do not say that others are left out. */}
          {only !== null && (
            <tr className="rec-list-gap">
              <td colSpan={6}>
                {pluralize("Mark", only.length)} That Need You.{" "}
                <button type="button" className="rec-btn" onClick={onAll}>
                  Show Every {whole ? "" : "Loaded "}Mark
                </button>
              </td>
            </tr>
          )}
        </thead>
        <tbody>
          {only === null && first === 0 && history !== null && (
            <tr className="rec-list-gap">
              <td colSpan={6}>{history}</td>
            </tr>
          )}
          {first > 0 && (
            <tr className="rec-list-gap">
              <td colSpan={6}>
                {pluralize("Earlier Mark", first)}
                {!whole && " Loaded"}{" "}
                <button type="button" className="rec-btn" onClick={onMore}>
                  Show {Math.min(PAGE, first)} More
                </button>
              </td>
            </tr>
          )}
          {rows.map((row) =>
            "seq" in row ? (
              <MarkRow
                key={keyOf(row)}
                deck={deck}
                recording={recording}
                moment={row}
                time={stamp(row.at, spread, true)}
                mark={markOf(recording, row, present)}
                current={picked !== null && keyOf(picked) === keyOf(row)}
                ref={(element) => {
                  if (row === near) nearRef.current = element;
                  if (picked !== null && keyOf(picked) === keyOf(row)) currentRef.current = element;
                }}
              />
            ) : (
              <tr key={`fold:${row.key}`} className="rec-list-gap">
                <td colSpan={6}>
                  {row.kind === "quiet" ? `${elapsed(row.to - row.from)} Of Quiet` : "Not Loaded"},{" "}
                  {spanWords(row.from, row.to, spread)}
                </td>
              </tr>
            ),
          )}
        </tbody>
      </table>
    </section>
  );
}

function MarkRow({
  deck,
  recording,
  moment,
  time,
  mark,
  current,
  ref,
}: {
  readonly deck: Deck;
  readonly recording: Recording;
  readonly moment: Moment;
  readonly time: string;
  readonly mark: ReturnType<typeof markOf>;
  readonly current: boolean;
  readonly ref: React.Ref<HTMLTableRowElement>;
}): React.ReactElement {
  const line = tell(recording, moment);
  const { lasted, cost } = lengthOf(recording, moment);
  return (
    <tr ref={ref} aria-current={current ? "true" : undefined}>
      <td>
        <time>{time}</time>
      </td>
      <td>{workerName(recording, moment.worker)}</td>
      <td>
        <button type="button" onClick={() => deck.pick(moment)}>
          <Glyph of={mark.glyph} />
          {mark.label}
        </button>
      </td>
      <td title={spoken(line)}>
        {line.words} {line.quote !== null && <q data-code={line.code || undefined}>{line.quote}</q>}
      </td>
      <td>{lasted}</td>
      <td>{cost}</td>
    </tr>
  );
}

const SETTLED = new Set<Moment["kind"]>(["finished", "failed", "interrupted", "cut", "silent"]);

/** How long the thing a mark ends or begins took, and what it cost. */
function lengthOf(
  recording: Recording,
  moment: Moment,
): { readonly lasted: string; readonly cost: string } {
  if (moment.kind === "asked") {
    const request = recording.requests.get(moment.seq);
    const end = request === undefined ? null : waitedUntil(request);
    return { lasted: end === null ? "" : elapsed(end - moment.at), cost: "" };
  }
  if (!(SETTLED.has(moment.kind) && "turn" in moment) || moment.turn === null) {
    return { lasted: "", cost: "" };
  }
  const turn = recording.turns.get(moment.turn);
  if (turn === undefined) return { lasted: "", cost: "" };
  return {
    lasted: turn.end !== null && turn.startKnown ? elapsed(turn.end - turn.start) : "",
    cost:
      turn.dollars !== null
        ? dollars(turn.dollars)
        : turn.tokens !== null
          ? tokens(turn.tokens)
          : "",
  };
}
