import { useDeck } from "#hooks/useDeck";
import { asOf } from "#lib/recorder/as-of";
import { day, elapsed } from "#lib/recorder/clock";
import type { Deck } from "#lib/recorder/deck";
import { recordedStates } from "#lib/recorder/evidence";
import type { Hit, Present } from "#lib/recorder/layout";
import { type Recording, waitedUntil } from "#lib/recorder/recording";
import {
  askLine,
  callTold,
  costOf,
  rangeWords,
  runsOn,
  spoken,
  stamp,
  stateLine,
  tell,
  workerName,
} from "#lib/recorder/words";

export interface Pointed {
  readonly x: number;
  readonly y: number;
  readonly hit: Hit | null;
}

const WIDTH = 300;

/** What is under the pointer, in words. Everything it says the details and the list say too, so it is hidden from assistive technology. */
export function HoverCard({
  deck,
  pointed: { x, y, hit },
  named,
  height,
}: {
  readonly deck: Deck;
  readonly pointed: Pointed;
  /** Whether the lanes have headers; where they do not, a bare lane still names its worker. */
  readonly named: boolean;
  readonly height: number;
}): React.ReactElement | null {
  const recording = useDeck(deck, (state) => state.recording);
  const present = useDeck(deck, (state) => state.present);
  const width = useDeck(deck, (state) => state.width);
  const at = useDeck(deck, ({ scale, offset }) => scale.at(offset + x));
  const spread = useDeck(deck, ({ scale, offset }) => scale.at(offset + width) - scale.at(offset));
  if (hit === null) return null;
  const card = cardFor(recording, present, hit, at, spread, named);
  if (card === null) return null;
  return (
    <div
      className="rec-tip"
      aria-hidden="true"
      style={{
        left: Math.max(0, Math.min(width - WIDTH, x + 14)),
        ...(y < height / 2 ? { top: y + 20 } : { bottom: height - y + 14 }),
      }}
    >
      <b>{card.title}</b>
      {card.lines.map((words) => (
        <span key={words}>{words}</span>
      ))}
    </div>
  );
}

interface Card {
  readonly title: string;
  readonly lines: readonly string[];
}

function cardFor(
  recording: Recording,
  present: Present,
  hit: Hit,
  at: number,
  spread: number,
  named: boolean,
): Card | null {
  const when = (time: number, seconds = false) => stamp(time, spread, seconds);
  switch (hit.on) {
    case "spot": {
      const { moments, top, row } = hit.spot;
      const more = moments.length - 1;
      return {
        title: spoken(tell(recording, top)),
        lines: [
          `${workerName(recording, row.lane.id)}, ${day(top.at)}, ${when(top.at, true)}`,
          ...(more === 0 ? [] : [`${more} More Here. Press Again For The Next`]),
        ],
      };
    }
    case "wait": {
      const { request, row } = hit;
      const waiting = present.waiting.has(request.seq);
      const end = waiting ? present.now : waitedUntil(request);
      const length = end === null ? "" : `, ${elapsed(end - request.at)}`;
      return {
        title: `Asked You ${spoken(askLine(recording, request))}`,
        lines: [
          `${workerName(recording, row.lane.id)}, From ${when(request.at)}${end === null ? "" : ` To ${waiting ? "Now" : when(end)}`}${length}`,
        ],
      };
    }
    case "turn": {
      const { turn, row } = hit;
      const index = turn.calls.findLastIndex((candidate) => candidate.at <= at);
      const call = turn.calls[index];
      const state = call && recordedStates(recording, turn)[index];
      const span =
        turn.end === null
          ? `From ${when(turn.start)}, No End Recorded`
          : `From ${when(turn.start)} To ${when(turn.end)}, ${elapsed(turn.end - turn.start)}`;
      return {
        title:
          call === undefined
            ? `${workerName(recording, row.lane.id)}, A Turn`
            : spoken(callTold(call, state ?? "requested", row.lane.root)),
        lines: [`${workerName(recording, row.lane.id)}, ${when(call?.at ?? at, true)}`, span],
      };
    }
    case "fold": {
      const { fold } = hit.segment;
      if (fold === null) return null;
      const span = rangeWords(fold.from, fold.to);
      return fold.kind === "tear"
        ? { title: "Not Loaded", lines: [`${span}. The Log Could Not Be Read Here`] }
        : {
            title: `${elapsed(fold.to - fold.from)} Of Quiet`,
            lines: [span, "Nobody Recorded Anything. Press To Open Or Fold It"],
          };
    }
    case "lane": {
      if (named) return null;
      const { lane } = hit.row;
      const state = asOf(recording, { at }).lanes.find((candidate) => candidate.lane === lane);
      const cost = state && costOf(state);
      return {
        title: workerName(recording, lane.id),
        lines: [
          [runsOn(lane), cost].filter(Boolean).join(", "),
          ...(state ? [`${spoken(stateLine(recording, state, at))}, ${when(at)}`] : []),
        ],
      };
    }
  }
}
