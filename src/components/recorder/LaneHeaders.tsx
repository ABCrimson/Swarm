import { useDeck, useSwarmAt } from "#hooks/useDeck";
import { pluralize } from "#lib/format";
import type { LaneAt } from "#lib/recorder/as-of";
import { countWords, type Deck } from "#lib/recorder/deck";
import type { Row, Stage } from "#lib/recorder/layout";
import { costOf, spoken, stamp, stateLine, workerName } from "#lib/recorder/words";

/** The height of a name and its state under each other. */
const TWO_LINES = 36;

/** The swarm at the playhead, beside its lanes: every state is a button to the moment that explains it. */
export function LaneHeaders({
  deck,
  layout: { rows, ruler, height, crowded },
  slim,
  single: narrow,
}: {
  readonly deck: Deck;
  readonly layout: Stage;
  /** Name and state share a line at the lane's top left, over the strip. */
  readonly slim: boolean;
  /** Whether the gutter is too narrow for a second line; low lanes have none either. */
  readonly single: boolean;
}): React.ReactElement {
  const swarm = useSwarmAt(deck, "head");
  const spread = useDeck(deck, ({ recording }) => recording.to - recording.from);
  const recording = useDeck(deck, (state) => state.recording);
  const kept = useDeck(deck, (state) => state.lane);
  const picked = useDeck(deck, (state) => state.picked?.worker ?? null);
  const states = new Map(swarm.lanes.map((lane) => [lane.lane.id, lane]));
  const single = !slim && (narrow || (rows[0]?.h ?? 0) < TWO_LINES);
  return (
    <section className="rec-gutter" aria-label="Threads At The Playhead" style={{ height }}>
      <div className="rec-asof" style={{ height: ruler }}>
        <h2>
          Swarm At <time>{stamp(swarm.at, spread, true)}</time>
        </h2>
        <p>{countWords(swarm)}</p>
      </div>
      {crowded ? (
        <p className="rec-crowd" style={{ "--ruler": `${ruler}px` }}>
          <b>{pluralize("Thread", rows.length)}</b>
          Press A Stretch To Open It
        </p>
      ) : (
        <ul>
          {rows.map((row) => {
            const lane = states.get(row.lane.id);
            if (lane === undefined) return null;
            return (
              <li key={row.lane.id} style={{ transform: `translateY(${row.y}px)`, height: row.h }}>
                <LaneButton
                  deck={deck}
                  lane={lane}
                  name={workerName(recording, row.lane.id)}
                  words={spoken(stateLine(recording, lane, swarm.at, { short: single || slim }))}
                  whole={spoken(stateLine(recording, lane, swarm.at))}
                  single={single}
                  bar={row}
                  on={picked === row.lane.id}
                  kept={kept === row.lane.id}
                />
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function LaneButton({
  deck,
  lane,
  name,
  words,
  whole,
  single,
  bar: { h },
  on,
  kept,
}: {
  readonly deck: Deck;
  readonly lane: LaneAt;
  readonly name: string;
  readonly words: string;
  /** The same with everything the lane has no room for. */
  readonly whole: string;
  readonly single: boolean;
  readonly bar: Row;
  readonly on: boolean;
  readonly kept: boolean;
}): React.ReactElement {
  const { explains } = lane;
  const cost = costOf(lane);
  return (
    <button
      type="button"
      className="rec-lane"
      data-state={lane.state}
      data-single={single || undefined}
      data-tight={h < 24 || undefined}
      data-on={on || undefined}
      data-kept={kept || undefined}
      aria-disabled={explains === null || undefined}
      title={`${name}: ${whole}`}
      onClick={() => explains !== null && deck.pick(explains)}
    >
      <span className="rec-lane-name">{name}</span>
      {cost !== null && <span className="rec-lane-cost">{cost}</span>}
      <span className="rec-lane-state">{words}</span>
    </button>
  );
}

/** The same rows as a plain list, for the sheet of a small window. */
export function LaneList({ deck }: { readonly deck: Deck }): React.ReactElement {
  const swarm = useSwarmAt(deck, "desk");
  const recording = useDeck(deck, (state) => state.recording);
  return (
    <ul className="rec-lane-list">
      {swarm.lanes.map((lane) => (
        <li key={lane.lane.id}>
          <button
            type="button"
            className="rec-lane"
            data-state={lane.state}
            aria-disabled={lane.explains === null || undefined}
            onClick={() => lane.explains !== null && deck.pick(lane.explains)}
          >
            <span className="rec-lane-name">{workerName(recording, lane.lane.id)}</span>
            {costOf(lane) !== null && <span className="rec-lane-cost">{costOf(lane)}</span>}
            <span className="rec-lane-state">{spoken(stateLine(recording, lane, swarm.at))}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}
