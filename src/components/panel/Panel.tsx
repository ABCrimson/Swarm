import { Activity, type KeyboardEvent, useId, useLayoutEffect, useRef, useState } from "react";
import { Family } from "#components/panel/Family";
import { PanelHead } from "#components/panel/PanelHead";
import { Why } from "#components/panel/Why";
import type { useRecorderFeed } from "#hooks/useRecorderFeed";
import type { ThreadTurns } from "#hooks/useThreadTurns";
import type { ThreadRow } from "#lib/thread/threads";
import { PANEL_TABS, type PanelTab } from "#store/places";

const NAMES: Readonly<Record<PanelTab, string>> = { why: "Why", family: "Family" };

/** Where a key leads from the tab at `index`: round, or to an end; null for a key that goes nowhere. */
function tabAfter(key: string, index: number): PanelTab | undefined {
  switch (key) {
    case "ArrowRight":
      return PANEL_TABS[(index + 1) % PANEL_TABS.length];
    case "ArrowLeft":
      return PANEL_TABS.at(index - 1);
    case "Home":
      return PANEL_TABS[0];
    case "End":
      return PANEL_TABS.at(-1);
    default:
      return undefined;
  }
}

/**
 * What stands beside a thread, in tabs. A tab costs nothing before its first
 * visit, and keeps where it was read after it. Key it by the thread.
 */
export function Panel({
  thread,
  tab,
  rows,
  recording,
  turns,
  log,
  swarm,
  selected,
  onTab,
  onGo,
  onClose,
}: {
  readonly thread: ThreadRow;
  readonly tab: PanelTab;
  /** All threads. */
  readonly rows: ReadonlyMap<string, ThreadRow>;
  /** What the turns are made of (`useThreadTurns`), and how that is read. */
  readonly recording: ThreadTurns["recording"];
  readonly turns: ThreadTurns["turns"];
  readonly log: Omit<ThreadTurns, "recording" | "turns">;
  /** The log of all threads, which alone says who started whom. */
  readonly swarm: ReturnType<typeof useRecorderFeed>;
  /** The selected event of this thread. */
  readonly selected: number | null;
  readonly onTab: (tab: PanelTab) => void;
  /** To an event of this thread or of another one; without an event to the thread. */
  readonly onGo: (thread: string, seq: number | null) => void;
  readonly onClose: () => void;
}): React.ReactElement {
  const id = useId();
  const panelRef = useRef<HTMLElement>(null);
  const [visited, setVisited] = useState<ReadonlySet<PanelTab>>(new Set([tab]));
  if (!visited.has(tab)) setVisited(new Set([...visited, tab]));

  // Another event is told from its beginning.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs again whenever another event is selected
  useLayoutEffect(() => {
    const why = panelRef.current?.querySelector('[data-tab="why"]');
    if (why) why.scrollTop = 0;
  }, [selected]);

  const go = (to: string, seq: number | null): void => {
    onGo(to, seq);
    if (to !== thread.id) return;
    // What was pressed is now the event itself, and stands elsewhere in the list.
    panelRef.current?.querySelector<HTMLElement>('.chain[aria-current="true"]')?.focus();
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const to = tabAfter(event.key, PANEL_TABS.indexOf(tab));
    if (event.key === "ArrowDown") document.getElementById(`${id}-${tab}`)?.focus();
    else if (to !== undefined) {
      onTab(to);
      document.getElementById(`${id}-${to}-tab`)?.focus();
    } else return;
    event.preventDefault();
  };

  return (
    <aside ref={panelRef} className="panel" aria-label="Panel">
      <PanelHead onClose={onClose}>
        <div role="tablist" aria-label="Panel Tabs" onKeyDown={onKeyDown}>
          {PANEL_TABS.map((one) => (
            <button
              key={one}
              type="button"
              id={`${id}-${one}-tab`}
              className="tab"
              role="tab"
              aria-selected={one === tab}
              aria-controls={one === tab || visited.has(one) ? `${id}-${one}` : undefined}
              tabIndex={one === tab ? 0 : -1}
              onClick={() => onTab(one)}
            >
              {NAMES[one]}
            </button>
          ))}
        </div>
      </PanelHead>
      {PANEL_TABS.filter((one) => one === tab || visited.has(one)).map((one) => (
        <Activity key={one} mode={one === tab ? "visible" : "hidden"}>
          <div
            id={`${id}-${one}`}
            className="panel-body"
            role="tabpanel"
            aria-labelledby={`${id}-${one}-tab`}
            data-tab={one}
            // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroller must take the focus so that it scrolls without a mouse (WCAG 2.1.1)
            tabIndex={0}
          >
            {one === "why" ? (
              <Why {...{ thread, recording, turns, log }} seq={selected} onGo={go} />
            ) : (
              <Family {...{ thread, rows, swarm }} onOpen={(to) => onGo(to, null)} />
            )}
          </div>
        </Activity>
      ))}
    </aside>
  );
}
