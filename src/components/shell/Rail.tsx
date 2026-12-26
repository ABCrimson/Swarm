import { useState } from "react";
import { RailRow } from "#components/shell/RailRow";
import { useNow } from "#hooks/useNow";
import type { Threads } from "#hooks/useThreads";
import type { Section } from "#lib/thread/threads";

/** A settled thread's section has no name: nothing settles one. */
const NAMES: Partial<Record<Section, string>> = {
  needs_you: "Needs You",
  working: "Working",
  finished: "Finished",
  quiet: "Quiet",
};

/** Where a thread comes from, for whoever has none. */
export const FIRST_THREAD = "A Thread Started In The Classic View Appears Here";

/** An age under a minute is in seconds. */
const TICK_MS = 1000;

/**
 * Focuses a button of the rail and brings it into sight. WebKit scrolls to what
 * was focused a moment later, and to whatever has the focus by then: an Enter
 * right after an arrow would open a question that is scrolled away from its top.
 */
function focusInSight(target: HTMLElement | null | undefined): void {
  target?.focus({ preventScroll: true });
  target?.scrollIntoView({ block: "nearest" });
}

/** Puts the focus on the rail's one Tab stop, or on its first button while it has no rows; `still` scrolls nothing. */
export function focusRail(rail: Element | null | undefined, still = false): void {
  // Two lookups: one selector for both would find whichever stands first.
  const target =
    rail?.querySelector<HTMLElement>('[tabindex="0"]') ?? rail?.querySelector("button");
  if (still) target?.focus({ preventScroll: true });
  else focusInSight(target);
}

/** Which of `count` rows a key leads to from the one at `index`; null for a key that moves nothing. */
function rowAfter(key: string, index: number, count: number): number | null {
  switch (key) {
    case "ArrowUp":
      return Math.max(0, index - 1);
    case "ArrowDown":
      return Math.min(count - 1, index + 1);
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

/** The arrow keys, Home and End move over the rows of every section and stop at the ends. */
function onRowsKeyDown(event: React.KeyboardEvent<HTMLElement>): void {
  const { target } = event;
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (!(target instanceof HTMLElement)) return;
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-thread]")];
  const index = rows.indexOf(target);
  const next = index === -1 ? null : rowAfter(event.key, index, rows.length);
  if (next === null) return;
  event.preventDefault();
  focusInSight(rows[next]);
}

/** Every thread by what it needs, with the way home and the way back to the classic view. */
export function Rail({
  threads,
  focused,
  onOpen,
  onHome,
  onClassic,
}: {
  readonly threads: Threads;
  /** The open thread's id; null while none is open. */
  readonly focused: string | null;
  readonly onOpen: (id: string) => void;
  readonly onHome: () => void;
  readonly onClassic: () => void;
}): React.ReactElement {
  const { status, rows, order, retry } = threads;
  const now = useNow(TICK_MS);
  // The row that had the focus last is the Tab stop; opening a thread from elsewhere makes it that one.
  const [stop, setStop] = useState(focused);
  const [opened, setOpened] = useState(focused);
  if (focused !== opened) {
    setOpened(focused);
    if (focused !== null) setStop(focused);
  }
  const sections = [...order].flatMap(([section, ids]) => {
    const name = NAMES[section];
    const shown = ids.flatMap((id) => rows.get(id) ?? []);
    return name === undefined || shown.length === 0 ? [] : [{ section, name, shown }];
  });
  const ids = sections.flatMap(({ shown }) => shown.map(({ id }) => id));
  const tabbable = [stop, focused].find((id) => id !== null && ids.includes(id)) ?? ids[0];

  return (
    <nav className="rail" aria-label="Threads">
      <div className="rail-head">
        <button
          type="button"
          className="brand"
          aria-current={focused === null ? "page" : undefined}
          onClick={onHome}
        >
          <svg className="icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M5 2.5h8.5M2.5 5.25h5M4 8h8M8.5 10.75h5M2.5 13.5H11" />
          </svg>
          Swarm
        </button>
      </div>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: the keys and the focus are the rows' own, which bubble to here */}
      <div
        className="rail-list"
        onKeyDown={onRowsKeyDown}
        onFocus={({ target }) => {
          const { thread } = target.dataset;
          if (thread !== undefined) setStop(thread);
        }}
      >
        {status === "loading" && <p className="rail-note">Reading The Log</p>}
        {status === "ready" && ids.length === 0 && (
          <div className="rail-note">
            <p>No Threads Yet</p>
            <div className="rail-way">
              <p>{FIRST_THREAD}</p>
              <button type="button" className="button" onClick={onClassic}>
                Open Classic View
              </button>
            </div>
          </div>
        )}
        {status === "failed" && (
          <div className="rail-note" role="alert">
            <p>The Log Could Not Be Read. Your Threads Are Not Affected.</p>
            <button
              type="button"
              className="button"
              onClick={({ currentTarget }) => {
                // The button goes when the reading starts, and must not take the focus with it.
                focusRail(currentTarget.closest(".rail"));
                retry();
              }}
            >
              Read It Again
            </button>
          </div>
        )}
        {sections.map(({ section, name, shown }) => (
          <section key={section} aria-labelledby={`rail-${section}`}>
            <h2 id={`rail-${section}`}>{name}</h2>
            <ul>
              {shown.map((row) => (
                <RailRow
                  key={row.id}
                  row={row}
                  now={now}
                  current={row.id === focused}
                  tabbable={row.id === tabbable}
                  unread={status !== "ready" && row.lastSeq === 0}
                  onOpen={onOpen}
                />
              ))}
            </ul>
          </section>
        ))}
      </div>
      <div className="rail-foot">
        <button type="button" className="rail-link" onClick={onClassic}>
          Classic View
        </button>
      </div>
    </nav>
  );
}
