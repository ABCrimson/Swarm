import {
  Activity,
  type ComponentType,
  type KeyboardEvent,
  lazy,
  Suspense,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Family } from "#components/panel/Family";
import { Lack, type Swarm } from "#components/panel/Lack";
import { PanelHead } from "#components/panel/PanelHead";
import { Why } from "#components/panel/Why";
import { ErrorBoundary } from "#components/ui/ErrorBoundary";
import type { Changes as ThreadChanges } from "#hooks/useChanges";
import type { ThreadTurns } from "#hooks/useThreadTurns";
import { day } from "#lib/recorder/clock";
import type { LogLack, ShipStand } from "#lib/thread/ship";
import { rowAt } from "#lib/thread/spine";
import type { ThreadRow } from "#lib/thread/threads";
import type { ThreadTurn } from "#lib/thread/turns";
import { PANEL_TABS, type PanelTab } from "#store/places";

/** How the log of the thread is read. */
type ReadingLog = Omit<ThreadTurns, "recording" | "turns">;

const NAMES: Readonly<Record<PanelTab, string>> = {
  why: "Why",
  changes: "Changes",
  files: "Files",
  commands: "Commands",
  family: "Family",
};

/** What stands in a tab whose chunk did not come. */
function NotLoaded(): React.ReactElement {
  return (
    <p className="hollow" role="alert">
      This Tab Could Not Be Loaded. Reload The Page To Try Again.
    </p>
  );
}

/** The body of a tab, or why it is not here: a chunk that fails takes nothing else away. */
const bodyOf = <T,>(read: Promise<ComponentType<T>>): Promise<{ default: ComponentType<T> }> =>
  read.then(
    (body) => ({ default: body }),
    () => ({ default: NotLoaded }),
  );

const Changes = lazy(() => bodyOf(import("#components/panel/Changes").then((m) => m.Changes)));

const Files = lazy(() => bodyOf(import("#components/panel/Files").then((m) => m.Files)));
const Commands = lazy(() => bodyOf(import("#components/panel/Commands").then((m) => m.Commands)));

/** The body of a tab that is a chunk of its own, and until it is here what it does. */
function Late({
  words,
  children,
}: {
  readonly words: string;
  readonly children: React.ReactNode;
}): React.ReactElement {
  return (
    <ErrorBoundary>
      <Suspense fallback={<p className="hollow">{words}</p>}>{children}</Suspense>
    </ErrorBoundary>
  );
}

/** Of a tab that tells what the log holds, while nothing of it is here. */
function NoLog({ log: { error, retry } }: { readonly log: ReadingLog }): React.ReactElement {
  return error === null ? (
    <Lack words="Reading The Log" reading />
  ) : (
    <Lack
      words="The Log Could Not Be Read."
      failed
      press={{ label: "Read It Again", onPress: retry }}
    />
  );
}

/** The turn in which the event `seq` stands; null when it is in none that is here. */
function turnAt(turns: ThreadTurns["turns"], seq: number | null): ThreadTurn | null {
  const at = seq === null ? null : rowAt(turns, seq);
  return turns.find(({ id }) => id === at?.turn) ?? null;
}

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
  changes,
  stand,
  lack,
  onReadLog,
  busy,
  selected,
  wide,
  onTab,
  onWide,
  onGo,
  onDraft,
  toShip,
  onShip,
  toFile,
  onFile,
  onOpenFile,
  onClose,
}: {
  readonly thread: ThreadRow;
  readonly tab: PanelTab;
  /** All threads. */
  readonly rows: ReadonlyMap<string, ThreadRow>;
  /** What the turns are made of (`useThreadTurns`), and how that is read. */
  readonly recording: ThreadTurns["recording"];
  readonly turns: ThreadTurns["turns"];
  readonly log: ReadingLog;
  /** The log of all threads, which alone says who started whom. */
  readonly swarm: Swarm;
  /** What the thread changed (`useChanges`). The tile reads it: it outlives the panel. */
  readonly changes: ThreadChanges;
  /** How its newest ship stands, and what the thread is at: a ship waits for both. */
  readonly stand: ShipStand;
  readonly busy: "turn" | "question" | null;
  /** Why the log cannot say that no ship runs, null when it can; and the way to read what is missing. */
  readonly lack: LogLack | null;
  readonly onReadLog: () => void;
  /** The selected event of this thread. */
  readonly selected: number | null;
  readonly wide: boolean;
  readonly onTab: (tab: PanelTab) => void;
  readonly onWide: (wide: boolean) => void;
  /** To an event of this thread or of another one; without an event to the thread. */
  readonly onGo: (thread: string, seq: number | null) => void;
  /** To the message box, where words now wait. */
  readonly onDraft: () => void;
  /** Somebody asked for the foot of Changes; `onShip` once it is there. */
  readonly toShip: boolean;
  readonly onShip: () => void;
  /** The file of Changes that somebody asked for, by its path in git; `onFile` once it is in sight. */
  readonly toFile: string | null;
  readonly onFile: () => void;
  /** To the lines of a file in Changes, by its path in git. */
  readonly onOpenFile: (path: string) => void;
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

  // The row of tabs may be wider than the panel.
  useLayoutEffect(() => {
    document
      .getElementById(`${id}-${tab}-tab`)
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [id, tab]);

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

  const { earlier, torn, loadingEarlier, loadEarlier } = log;
  const ofLog = {
    turns,
    isPart: earlier || torn,
    earlier: earlier ? { busy: loadingEarlier, onPress: loadEarlier } : null,
    onStep: (seq: number) => onGo(thread.id, seq),
  };
  const bodyIn = (one: PanelTab): React.ReactElement => {
    switch (one) {
      case "why":
        return <Why {...{ thread, recording, turns, log, rows, swarm }} seq={selected} onGo={go} />;
      case "changes":
        return (
          <Late words="Reading The Changes">
            <Changes
              {...{ thread, changes, recording, wide, stand, lack, onReadLog, busy, selected }}
              {...{ onDraft, toShip, onShip, toFile, onFile }}
              turn={turnAt(turns, selected)}
              isPart={ofLog.isPart}
              onStep={ofLog.onStep}
            />
          </Late>
        );
      case "files":
        if (recording === null) return <NoLog log={log} />;
        return (
          <Late words="Reading The Files">
            <Files
              {...ofLog}
              {...{ recording, onFile: onOpenFile }}
              thread={thread.id}
              list={thread.worktreePath === null ? null : changes.list}
            />
          </Late>
        );
      case "commands":
        if (recording === null) return <NoLog log={log} />;
        return (
          <Late words="Reading The Commands">
            <Commands
              {...ofLog}
              provider={thread.provider}
              isEnded={thread.open === false}
              today={day(recording.to)}
            />
          </Late>
        );
      case "family":
        return <Family {...{ thread, rows, swarm }} onOpen={(to) => onGo(to, null)} />;
    }
  };

  return (
    <aside ref={panelRef} className="panel" aria-label="Panel" data-wide={wide}>
      <PanelHead {...{ onClose, wide, onWide }}>
        <div
          role="tablist"
          aria-label="Panel Tabs"
          onKeyDown={onKeyDown}
          // A wheel turns one way, and nothing else moves by it here.
          onWheel={({ currentTarget, deltaX, deltaY }) => {
            if (deltaX === 0) currentTarget.scrollLeft += deltaY;
          }}
        >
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
            {bodyIn(one)}
          </div>
        </Activity>
      ))}
    </aside>
  );
}
