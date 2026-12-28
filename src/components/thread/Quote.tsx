import { type RefObject, useEffect, useState } from "react";
import { PassingButton } from "#components/thread/PassingButton";
import { onReach } from "#hooks/useBeyond";
import { focusTile } from "#hooks/useHandOff";
import { quoted } from "#lib/thread/quote";
import { stacked, useCompose } from "#store/compose";

/** What the agent said, in a turn's answer and between its steps. */
const SAID = ".answer, .says";

/** The room that the buttons take at the foot and at the end of a line, with their margin. */
const HIGH = 52;
const WIDE = 136;

interface Picked {
  readonly text: string;
  /** The event that all of it belongs to; null where it reaches over more than one. */
  readonly seq: number | null;
  readonly top: number;
  readonly left: number;
}

/** The transcript of `tile`: under its foot stands what is answered and typed, and the buttons must not lie over that. */
const viewOf = (tile: HTMLElement): HTMLElement => tile.querySelector('[role="log"]') ?? tile;

/** The words of the agent that are selected in `tile` and on screen, and where they end; null when there are none. */
function pickedIn(tile: HTMLElement): Picked | null {
  const selection = document.getSelection();
  if (selection === null || selection.isCollapsed || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  const ends = [range.startContainer, range.endContainer].map((node) =>
    node instanceof Element ? node : node.parentElement,
  );
  const inOne = ends.map((end) => end?.closest(SAID));
  if (inOne[0] == null || inOne[0] !== inOne[1] || !tile.contains(inOne[0])) return null;
  const [first, last] = ends.map((end) => end?.closest<HTMLElement>("[data-seq]"));
  const { seq } = (first === last && first?.dataset) || {};
  const text = selection.toString();
  const { top, bottom, left } = range.getBoundingClientRect();
  const view = viewOf(tile).getBoundingClientRect();
  if (text.trim() === "" || bottom <= view.top || top >= view.bottom) return null;
  const frame = tile.getBoundingClientRect();
  const most = Math.max(0, view.width - WIDE);
  return {
    text,
    seq: seq === undefined ? null : Number(seq),
    top: Math.min(bottom, view.bottom - HIGH) - frame.top,
    left: view.left - frame.left + Math.min(Math.max(0, left - view.left), most),
  };
}

/** Under what is selected of an answer: it goes to the message box as a quote, or the panel says why it was said. */
export function Quote({
  thread,
  tileRef,
  onWhy,
}: {
  readonly thread: string;
  readonly tileRef: RefObject<HTMLElement | null>;
  /** Asks why an event happened. */
  readonly onWhy: (seq: number) => void;
}): React.ReactElement | null {
  const [picked, setPicked] = useState<Picked | null>(null);
  useEffect(() => {
    const tile = tileRef.current;
    if (tile === null) return;
    const look = (): void => setPicked(pickedIn(tile));
    document.addEventListener("selectionchange", look);
    // What is selected moves with the transcript, which also grows while an answer is written.
    const reach = onReach(viewOf(tile), look);
    return () => {
      document.removeEventListener("selectionchange", look);
      reach?.stop();
      setPicked(null);
    };
  }, [tileRef]);
  if (picked === null) return null;
  const { seq } = picked;
  return (
    <div
      className="quote"
      style={{ top: picked.top, left: picked.left }}
      // The press would drop the selection, and the buttons with it.
      onPointerDown={(event) => event.preventDefault()}
    >
      <button
        type="button"
        className="button"
        onClick={() => {
          const { drafts, setDraft } = useCompose.getState();
          const key = `thread:${thread}` as const;
          setDraft(key, `${stacked(drafts.get(key) ?? "", quoted(picked.text))}\n\n`);
          document.getSelection()?.empty();
          focusTile(tileRef.current);
        }}
      >
        Quote
      </button>
      {seq !== null && (
        // It goes with the selection, and that may end while it has the focus.
        <PassingButton className="button" onClick={() => onWhy(seq)}>
          Why
        </PassingButton>
      )}
    </div>
  );
}
