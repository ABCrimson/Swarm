import { useDeck } from "#hooks/useDeck";
import { clock, day } from "#lib/recorder/clock";
import { Deck } from "#lib/recorder/deck";

/** The heading every state of the recorder has. */
export function RecorderTitle({
  title,
  range,
  note = null,
  children,
}: {
  readonly title: string;
  readonly range: string;
  /** What the strip does not hold. */
  readonly note?: React.ReactNode;
  readonly children?: React.ReactNode;
}): React.ReactElement {
  return (
    <header className="rec-head">
      <div>
        <h1>{title}</h1>
        <p>{range}</p>
        {note !== null && <p className="rec-note">{note}</p>}
      </div>
      {children}
    </header>
  );
}

/** From when to when, naming the date once when it is one day. */
export function rangeWords(session: string | null, from: number, to: number): string {
  const one = day(from) === day(to);
  const range = `${day(from)}${one ? "," : ""} ${clock(from)} To ${one ? "" : `${day(to)} `}${clock(to)}`;
  return session === null ? range : `${session}, ${range}`;
}

/** How the strip is looked at: folded or open, how far stretched, as a strip or as a list. */
export function RecorderTools({
  deck,
  list,
  onList,
}: {
  readonly deck: Deck;
  readonly list: boolean;
  readonly onList: (list: boolean) => void;
}): React.ReactElement {
  const folded = useDeck(deck, Deck.folded);
  return (
    <div className="rec-tools">
      {!list && (
        <>
          <button
            type="button"
            className="rec-btn"
            aria-pressed={folded}
            onClick={() => deck.toggleAllFolds()}
          >
            Fold Quiet
          </button>
          <fieldset className="rec-group">
            <legend className="sr-only">Stretch</legend>
            <button
              type="button"
              className="rec-btn"
              aria-label="Squeeze The Strip"
              title="Squeeze (−)"
              onClick={() => deck.stretchStep(-1)}
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M3 8h10" />
              </svg>
            </button>
            <button
              type="button"
              className="rec-btn"
              title="Show All (0)"
              onClick={() => deck.showAll()}
            >
              Show All
            </button>
            <button
              type="button"
              className="rec-btn"
              aria-label="Stretch The Strip"
              title="Stretch (+)"
              onClick={() => deck.stretchStep(1)}
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M3 8h10M8 3v10" />
              </svg>
            </button>
          </fieldset>
        </>
      )}
      <fieldset className="rec-group">
        <legend className="sr-only">View</legend>
        <button
          type="button"
          className="rec-btn"
          aria-pressed={!list}
          onClick={() => onList(false)}
        >
          Strip
        </button>
        <button type="button" className="rec-btn" aria-pressed={list} onClick={() => onList(true)}>
          List
        </button>
      </fieldset>
    </div>
  );
}
