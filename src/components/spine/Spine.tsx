import {
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Loupe } from "#components/spine/Loupe";
import { onReach } from "#hooks/useBeyond";
import { clockSeconds, day } from "#lib/recorder/clock";
import { providerName } from "#lib/recorder/words";
import { bringTo, letGo } from "#lib/thread/hold";
import { nearest, placesIn, rowIn, type Spread } from "#lib/thread/places";
import { lastedOf, marksOf, type SpineMark } from "#lib/thread/spine";
import { briefWords, eventWords, type Over } from "#lib/thread/step-words";
import type { ThreadRow } from "#lib/thread/threads";
import type { ThreadTurn } from "#lib/thread/turns";

/** A finger that stays this long reads; one that is gone before has tapped. */
const STAYS_MS = 250;
/** A press that goes further than this pulls the thread. */
const PULLS_PX = 4;

/** How far each key goes along the marks. */
const STEPS: ReadonlyMap<string, number> = new Map([
  ["ArrowUp", -1],
  ["ArrowDown", 1],
  ["PageUp", -10],
  ["PageDown", 10],
  ["Home", Number.NEGATIVE_INFINITY],
  ["End", Number.POSITIVE_INFINITY],
]);

/** What is meant: whatever is nearest to a pointer, so far below the tile's top, or the event that a key went to. */
type Aim = { readonly y: number } | { readonly seq: number };

/** What is meant, and where every mark stood in `tile` when that was last measured. */
interface Shown {
  readonly aim: Aim;
  readonly tile: HTMLElement;
  readonly spread: Spread;
}

/** A press that is not over. */
interface Pull {
  readonly pointer: number;
  /** Where it began, and then the place of the hand to which the thread has come. */
  y: number;
  moves: boolean;
}

const transcriptOf = (tile: HTMLElement | null): HTMLElement | null =>
  tile?.querySelector<HTMLElement>('[role="log"]') ?? null;

const cancel = (event: Event): void => event.preventDefault();
/** A pull over the words beside it selects none. WebKit begins a selection here for all that `user-select` says. */
function selectsNothing(slider: HTMLElement | null): () => void {
  slider?.addEventListener("selectstart", cancel);
  return () => slider?.removeEventListener("selectstart", cancel);
}

/** Rings `row` until it is called back. A prop would render a page of turns for every pixel of a pointer. */
function line(row: HTMLElement): () => void {
  row.setAttribute("data-lined", "");
  return () => row.removeAttribute("data-lined");
}

/**
 * The record of a thread as one slider with a place for each mark: it says what
 * happened when, leads to it, and takes the scrollbar's place. The marks
 * themselves are drawn by the rows (spine.css) and by `SpineEnds`. Key it by the
 * thread.
 */
export function Spine({
  thread,
  turns,
  root,
  selected,
  tileRef,
  onSelect,
  onWhy,
  onLeave,
  overOf,
}: {
  readonly thread: ThreadRow;
  readonly turns: readonly ThreadTurn[];
  /** The worktree that paths are shown from. */
  readonly root: string | null;
  /** The selected event of this thread. */
  readonly selected: number | null;
  readonly tileRef: RefObject<HTMLElement | null>;
  readonly onSelect: (seq: number) => void;
  /** Asks why an event happened. */
  readonly onWhy: (seq: number) => void;
  /** Escape. */
  readonly onLeave: () => void;
  /** What the events of a turn do not say of how it was over (`overIn`). */
  readonly overOf?: ((turn: ThreadTurn) => Over) | undefined;
}): React.ReactElement | null {
  const marks = marksOf(turns, overOf);
  const [shown, setShown] = useState<Shown | null>(null);
  /** Where the pointer was heard last: a move at the same place is the page under it, and no hand. */
  const handRef = useRef<{ readonly x: number; readonly y: number } | null>(null);
  const pullRef = useRef<Pull | null>(null);
  const staysRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const show = (aim: Aim): void => {
    const tile = tileRef.current;
    if (tile) setShown({ aim, tile, spread: placesIn(tile, marks) });
  };
  /** Measures anew. What is meant may be newer than what was drawn last, and stays. */
  const again = useEffectEvent((): void => {
    const tile = tileRef.current;
    if (tile === null) return;
    const spread = placesIn(tile, marks);
    setShown((was) => was && { ...was, tile, spread });
  });
  const isShown = shown !== null;
  useEffect(
    () => (isShown ? onReach(transcriptOf(tileRef.current), () => again())?.stop : undefined),
    [isShown, tileRef],
  );
  useEffect(() => () => clearTimeout(staysRef.current), []);

  const aim = shown?.aim;
  const near =
    shown === null || aim === undefined
      ? null
      : "y" in aim
        ? nearest(shown.spread.places, aim.y)
        : (shown.spread.places.find(({ mark }) => mark.seq === aim.seq) ?? null);
  const row = near?.row ?? null;
  useLayoutEffect(() => (row === null ? undefined : line(row)), [row]);

  const newest = marks.at(-1);
  if (newest === undefined) return null;
  const at = near?.mark.seq ?? selected;
  const found = marks.findIndex(({ seq }) => seq === at);
  const index = found < 0 ? marks.length - 1 : found;
  const here = marks[index] ?? newest;

  const turnOf = ({ turn }: SpineMark) => turns.find(({ id }) => id === turn);
  const words = (mark: SpineMark): string => {
    const turn = turnOf(mark);
    return (turn && eventWords(turn, mark.seq, root, overOf?.(turn))) ?? "";
  };
  const brief = (mark: SpineMark): string | null => {
    const turn = turnOf(mark);
    return turn === undefined ? null : briefWords(turn, mark.seq);
  };
  const said = [
    day(here.at) === day(newest.at) ? null : day(here.at),
    clockSeconds(here.at),
    here.kind === "you" || thread.provider === null ? null : providerName(thread.provider),
    words(here),
    lastedOf(here),
  ].filter(Boolean);

  const onKeyDown = (event: KeyboardEvent): void => {
    const { key, altKey, ctrlKey, metaKey, shiftKey, repeat, nativeEvent } = event;
    if (altKey || ctrlKey || metaKey || shiftKey || nativeEvent.isComposing) return;
    const by = STEPS.get(key);
    if (by !== undefined) {
      // After a press nothing is shown yet, and a step from there would be one into the dark.
      const from = near === null && Number.isFinite(by) ? 0 : by;
      const to = marks[Math.max(0, Math.min(marks.length - 1, index + from))] ?? here;
      const tile = tileRef.current;
      if (tile) bringTo(() => rowIn(tile, to));
      show({ seq: to.seq });
    } else if (key === "Enter" || key === " ") {
      if (!repeat) onSelect(here.seq);
    } else if (key.toLowerCase() === "w") {
      if (!repeat) onWhy(here.seq);
    } else if (key === "Escape") onLeave();
    else return;
    event.preventDefault();
  };

  /** Ends the press of this pointer; null where it has none. */
  const release = ({ pointerId }: PointerEvent): Pull | null => {
    const pull = pullRef.current;
    if (pull?.pointer !== pointerId) return null;
    pullRef.current = null;
    clearTimeout(staysRef.current);
    return pull;
  };
  const drop = (event: PointerEvent): void => {
    if (release(event) !== null) setShown(null);
  };
  const below = (y: number): number => y - (tileRef.current?.getBoundingClientRect().top ?? 0);

  return (
    <>
      <div
        ref={selectsNothing}
        className="spine"
        role="slider"
        tabIndex={0}
        aria-label="What Was Recorded"
        aria-orientation="vertical"
        aria-valuemin={1}
        aria-valuemax={marks.length}
        aria-valuenow={index + 1}
        aria-valuetext={said.join(", ")}
        onKeyDown={onKeyDown}
        onFocus={({ currentTarget }) => {
          // The focus of a press says nothing: whoever pressed knows where.
          if (currentTarget.matches(":focus-visible")) show({ seq: here.seq });
        }}
        onBlur={() => setShown(null)}
        onWheel={({ deltaY, ctrlKey }) => {
          const scroller = transcriptOf(tileRef.current);
          // With Ctrl it is the zoom of the page.
          if (scroller === null || ctrlKey) return;
          letGo(scroller);
          scroller.scrollTop += deltaY;
        }}
        onPointerDown={(event) => {
          const { currentTarget, pointerId, pointerType, clientX: x, clientY: y } = event;
          if (!event.isPrimary || event.button !== 0) return;
          try {
            currentTarget.setPointerCapture(pointerId);
          } catch {
            // It has lifted already, or no hand made it.
          }
          pullRef.current = { pointer: pointerId, y, moves: false };
          handRef.current = { x, y };
          clearTimeout(staysRef.current);
          if (pointerType !== "touch") show({ y: below(y) });
          else {
            // What a key has shown is not what a tap means.
            setShown(null);
            staysRef.current = setTimeout(
              () => show({ y: below(handRef.current?.y ?? y) }),
              STAYS_MS,
            );
          }
        }}
        onPointerMove={({ pointerId, pointerType, clientX: x, clientY: y, nativeEvent }) => {
          const pull = pullRef.current;
          if (pull !== null && pull.pointer !== pointerId) return;
          const hand = handRef.current;
          handRef.current = { x, y };
          if (pull === null) {
            const { movementX, movementY } = nativeEvent;
            const came = hand === null && Boolean(movementX || movementY);
            const moved = hand !== null && (hand.x !== x || hand.y !== y);
            if (came || moved) show({ y: below(y) });
            return;
          }
          const by = y - pull.y;
          if (pull.moves || Math.abs(by) >= PULLS_PX) {
            pull.moves = true;
            clearTimeout(staysRef.current);
            setShown(null);
            const scroller = transcriptOf(tileRef.current);
            if (scroller === null) return;
            letGo(scroller);
            // 0 at the newest and negative above it: down is up to 0, as of a thumb. By the last move
            // and from where it stands: that number is another one after whatever grew below.
            const was = scroller.scrollTop;
            const ratio = scroller.scrollHeight / scroller.clientHeight;
            scroller.scrollTop = was + by * ratio;
            // It holds whole pixels, so the pull has come only as far as the thread went, and what is
            // left counts with the next move.
            pull.y += (scroller.scrollTop - was) / ratio;
          } else if (pointerType !== "touch" || shown !== null) show({ y: below(y) });
        }}
        onPointerUp={(event) => {
          const pull = release(event);
          if (pull === null || pull.moves) return;
          const tile = tileRef.current;
          const to = near ?? (tile && nearest(placesIn(tile, marks).places, below(event.clientY)));
          setShown(null);
          if (to) onSelect(to.mark.seq);
        }}
        onPointerCancel={drop}
        // It comes after every release too, and finds no press then.
        onLostPointerCapture={drop}
        onPointerLeave={() => {
          if (pullRef.current !== null) return;
          handRef.current = null;
          setShown(null);
        }}
      />
      {shown !== null && near !== null && (
        <Loupe
          near={near}
          spread={shown.spread}
          tile={shown.tile}
          title={thread.title}
          words={words}
          brief={brief}
        />
      )}
    </>
  );
}
