import { PageHeader } from "#components/layout/PageHeader";
import { useDeck } from "#hooks/useDeck";
import { Deck } from "#lib/recorder/deck";

/** The one head of a page, with the time that the strip covers in the line of its title. */
export function RecorderTitle({
  title,
  range,
  note,
  shownRef,
  children,
}: {
  readonly title: string;
  readonly range: string;
  /** What the strip does not hold. */
  readonly note: React.ReactNode;
  readonly shownRef: React.RefObject<boolean>;
  readonly children: React.ReactNode;
}): React.ReactElement {
  return (
    <PageHeader title={title} actions={children} shownRef={shownRef}>
      <p>
        {range}
        {note !== null && <>. {note}</>}
      </p>
    </PageHeader>
  );
}

/** How the strip is looked at: folded or open, how far stretched, as a strip or as a list. */
export function RecorderTools({
  deck,
  slim,
  list,
  onList,
}: {
  readonly deck: Deck;
  /** In a small window the list is the easier to read, and stands first. */
  readonly slim: boolean;
  readonly list: boolean;
  readonly onList: (list: boolean) => void;
}): React.ReactElement {
  const folded = useDeck(deck, Deck.folded);
  const view = (
    <fieldset className="rec-group">
      <legend className="sr-only">View</legend>
      {(slim ? [true, false] : [false, true]).map((on) => (
        <button
          key={String(on)}
          type="button"
          className="rec-btn"
          aria-pressed={list === on}
          onClick={() => onList(on)}
        >
          {on ? "List" : "Strip"}
        </button>
      ))}
    </fieldset>
  );
  return (
    <div className="rec-tools">
      {slim && view}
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
      {!slim && view}
    </div>
  );
}
