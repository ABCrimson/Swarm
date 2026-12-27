import { useRef, useState } from "react";
import { TitleField } from "#components/shell/RailRow";
import { type MenuAct, type ThreadAct, ThreadMenu } from "#components/shell/ThreadMenu";
import { escapeForDisplay } from "#lib/display-escape";
import { titled } from "#lib/recorder/marks";
import { providerName } from "#lib/recorder/words";
import { rename } from "#lib/thread/actions";
import type { ThreadRow } from "#lib/thread/threads";
import { modelName } from "#lib/thread/words";

/** How a branch ends: the last eight of its thread's id and the dash before them. */
const BRANCH_END = 9;
/** A branch of so many letters is never cut. */
const BRANCH_LEAST = 12;
/** Letters that are all one `ch` wide: the cut then falls between two of them (shell.css). */
const EVEN = /^[ -~]*$/;

/**
 * What a tile is known by. How it fits is shell.css's: the branch gives its
 * letters first, then what stands beside the title leaves, and the title last.
 */
export function ThreadHeader({
  thread,
  rows,
  waiting = 0,
  panelOpen,
  onBack,
  onAct,
  onPanel,
}: {
  readonly thread: ThreadRow;
  /** All threads, for the menu (`ThreadMenu`). */
  readonly rows: ReadonlyMap<string, ThreadRow>;
  /** How many other threads need you: where one column hides the rail, the way back to it says so. */
  readonly waiting?: number;
  readonly panelOpen: boolean;
  readonly onBack: () => void;
  readonly onAct: (thread: ThreadRow, act: ThreadAct) => void;
  /** Opens the panel, or closes it. */
  readonly onPanel: () => void;
}): React.ReactElement {
  const menuRef = useRef<HTMLButtonElement>(null);
  /** The button that its menu hangs on, while that is open. */
  const [source, setSource] = useState<HTMLElement | null>(null);
  /** The thread whose title is being changed: another one that is opened meanwhile keeps its own. */
  const [renamed, setRenamed] = useState<string | null>(null);
  const isRenamed = renamed === thread.id;
  const title = escapeForDisplay(thread.title);
  const { provider, model, tier } = thread;
  const runs = [
    provider === null ? null : providerName(provider),
    model === null ? null : escapeForDisplay(modelName(model)),
  ].filter((one) => one !== null);
  const back = `Back To Threads${waiting === 0 ? "" : `, ${waiting} ${waiting === 1 ? "Needs" : "Need"} You`}`;
  const branch = thread.branch === null ? null : escapeForDisplay(thread.branch);
  const cut = branch === null || branch.length <= BRANCH_LEAST ? 0 : branch.length - BRANCH_END;
  const act = (row: ThreadRow, what: MenuAct): void => {
    if (what === "rename") setRenamed(row.id);
    else onAct(row, what);
  };
  return (
    <header className="tile-head">
      <button type="button" className="quiet back" aria-label={back} onClick={onBack}>
        <svg className="icon" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M10 3 5 8l5 5" />
        </svg>
        {waiting > 0 && <span className="back-count">{waiting}</span>}
      </button>
      <div className="tile-line">
        {/* Under the field it is still what the page is called. */}
        <h1 dir="auto" title={title} className={isRenamed ? "sr-only" : undefined}>
          {title}
        </h1>
        {isRenamed && (
          <TitleField
            title={thread.title}
            onDone={(typed, stay) => {
              // Before the field goes, and the focus with it.
              if (stay) menuRef.current?.focus({ preventScroll: true });
              setRenamed(null);
              if (typed !== null) rename(thread, typed);
            }}
          />
        )}
        {runs.length > 0 && (
          <span className="tile-runs" title={model === null ? undefined : escapeForDisplay(model)}>
            {runs.join(" ")}
          </span>
        )}
        {tier !== null && <span className="tile-tier">{titled(tier)}</span>}
        {branch !== null && (
          <span className="tile-branch">
            {/* Cut once, in its middle: the first part gives letters, the end stands. */}
            <code title={branch} dir="ltr">
              <span className={EVEN.test(branch) ? "even" : undefined}>{branch.slice(0, cut)}</span>
              <span>{branch.slice(cut)}</span>
            </code>
          </span>
        )}
      </div>
      <button
        ref={menuRef}
        type="button"
        className="quiet"
        aria-label="Thread Menu"
        aria-haspopup="menu"
        aria-expanded={source !== null}
        onClick={({ currentTarget }) => setSource(currentTarget)}
        onKeyDown={(event) => {
          // The Enter that ended a change of the title is still down, and would open the menu.
          if (event.repeat && event.key === "Enter") event.preventDefault();
        }}
      >
        <svg className="icon" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M3.5 8h.01M8 8h.01M12.5 8h.01" />
        </svg>
      </button>
      {source !== null && (
        <ThreadMenu
          key={thread.id}
          thread={thread}
          rows={rows}
          source={source}
          onRow={false}
          onAct={act}
          onClose={() => setSource(null)}
        />
      )}
      <button type="button" className="button" aria-expanded={panelOpen} onClick={onPanel}>
        Panel
      </button>
    </header>
  );
}
