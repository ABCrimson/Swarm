import { useEffect, useId, useState } from "react";
import { Totals } from "#components/recorder/Desk";
import { Details } from "#components/recorder/Details";
import { LaneList } from "#components/recorder/LaneHeaders";
import { JumpToNow, PlayButtons } from "#components/recorder/Transport";
import { useDeck, useSwarmAt } from "#hooks/useDeck";
import { countWords, type Deck } from "#lib/recorder/deck";
import type { LogSource } from "#lib/recorder/feed";
import type { Stage } from "#lib/recorder/layout";
import { keyOf } from "#lib/recorder/marks";
import { stamp } from "#lib/recorder/words";

/**
 * A small window's bar at the bottom, with the clock and the buttons in reach
 * of a thumb, and above it the sheet: the details of what is selected, or the
 * workers at the playhead.
 */
export function Dock({
  deck,
  source,
  partial,
  layout,
  stageRef,
  detailsRef,
  onOpenWorker,
  onDone,
}: {
  readonly deck: Deck;
  readonly source: LogSource;
  /** Whether the log goes further back than what is loaded. */
  readonly partial: boolean;
  readonly layout: Stage;
  readonly stageRef: React.RefObject<HTMLElement | null>;
  readonly detailsRef: React.RefObject<HTMLElement | null>;
  readonly onOpenWorker: (id: string) => void;
  readonly onDone: () => void;
}): React.ReactElement {
  const swarm = useSwarmAt(deck, "desk");
  const recording = useDeck(deck, (state) => state.recording);
  const picked = useDeck(deck, (state) => state.picked);
  const [workers, setWorkers] = useState(false);
  const sheetId = useId();
  const open = picked !== null || workers;

  // The selected mark stays in view above the sheet.
  const row = layout.rows.find(({ lane }) => lane.id === picked?.worker);
  useEffect(() => {
    const page = stageRef.current?.closest(".rec-page");
    const stage = stageRef.current;
    if (picked === null || row === undefined || stage === null || page == null) return;
    const lane = stage.getBoundingClientRect().top - page.getBoundingClientRect().top + row.y;
    const room = page.clientHeight / 2 - row.h;
    if (lane >= 0 && lane <= room) return;
    const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
    page.scrollBy({ top: lane - room / 2, behavior: calm ? "instant" : "smooth" });
  }, [picked, row, stageRef]);

  return (
    <div className="rec-dock">
      <div className="rec-bar">
        <div>
          <time>{stamp(swarm.at, recording.to - recording.from, true)}</time>
          <span>{countWords(swarm.waiting, swarm.working, true)}</span>
        </div>
        <PlayButtons deck={deck} />
        <button
          type="button"
          className="rec-btn"
          aria-expanded={open && picked === null}
          aria-controls={sheetId}
          onClick={() => {
            if (picked !== null) deck.clear();
            setWorkers(picked !== null || !workers);
          }}
        >
          Workers
        </button>
      </div>
      <div className="rec-sheet" id={sheetId} hidden={!open}>
        {picked !== null ? (
          <Details
            key={keyOf(picked)}
            deck={deck}
            source={source}
            moment={picked}
            ref={detailsRef}
            inside
            onOpenWorker={onOpenWorker}
            onDone={() => {
              setWorkers(false);
              onDone();
            }}
          />
        ) : (
          workers && (
            <>
              <JumpToNow deck={deck} onDone={onDone} />
              <LaneList deck={deck} />
              <Totals deck={deck} partial={partial} />
            </>
          )
        )}
      </div>
    </div>
  );
}
