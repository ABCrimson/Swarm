import { type RefObject, useEffect, useState } from "react";
import { PassingButton } from "#components/thread/PassingButton";
import { onReach } from "#hooks/useBeyond";
import { toLatest } from "#lib/thread/hold";

/** Nearer to the end than this the last lines are still in sight, and no way back to them is needed. */
const AWAY_PX = 80;

/**
 * The way back to the end of a transcript, for a reader who is away from it. It
 * stands in the row of the cost, under the button that sends, and over the foot
 * of the transcript where that row is not there: never on what is asked or on
 * the last line (shell.css). Key it by the thread: its scroller is another
 * element.
 */
export function ToLatest({
  scrollerRef,
}: {
  readonly scrollerRef: RefObject<HTMLElement | null>;
}): React.ReactElement {
  const [away, setAway] = useState(false);
  useEffect(
    () => onReach(scrollerRef.current, ({ scrollTop }) => setAway(scrollTop <= -AWAY_PX))?.stop,
    [scrollerRef],
  );
  return (
    <div className="latest-room">
      {away && (
        <PassingButton
          className="latest"
          aria-label="To The Latest"
          title="To The Latest"
          onClick={() => toLatest(scrollerRef.current)}
        >
          <svg className="icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 3v9.5M4 8.7l4 4 4-4" />
          </svg>
        </PassingButton>
      )}
    </div>
  );
}
