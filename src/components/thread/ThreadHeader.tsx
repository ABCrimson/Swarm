import { type ComponentProps, type RefObject, useLayoutEffect, useRef, useState } from "react";
import { NUMBER } from "#components/panel/Counts";
import { TitleField } from "#components/shell/RailRow";
import { type MenuAct, type ThreadAct, ThreadMenu } from "#components/shell/ThreadMenu";
import type { MenuEntry } from "#components/ui/Menu";
import { coverOf } from "#hooks/useHandOff";
import { escapeForDisplay } from "#lib/display-escape";
import { titled } from "#lib/recorder/marks";
import { providerName } from "#lib/recorder/words";
import { rename } from "#lib/thread/actions";
import type { shipWord } from "#lib/thread/ship";
import type { ThreadRow } from "#lib/thread/threads";
import { modelName } from "#lib/thread/words";

/** How a branch ends: the last eight of its thread's id and the dash before them. */
const BRANCH_END = 9;
/** A branch of so many letters is never cut. */
const BRANCH_LEAST = 12;
/** Letters that are all one `ch` wide: the cut then falls between two of them (shell.css). */
const EVEN = /^[ -~]*$/;

/** What the thread changed, and how it stands on its way out. */
export interface HeaderChanges {
  /** Lines; null where none of its files was counted. */
  readonly added: number | null;
  readonly removed: number | null;
  readonly files: number;
  /** There are more files or lines than were counted. */
  readonly partly: boolean;
  readonly ship: ReturnType<typeof shipWord>;
}

/** `leads`: a button to the foot. What nobody can do anything about is a word. */
const SHIP: Readonly<
  Record<NonNullable<HeaderChanges["ship"]>, { readonly words: string; readonly leads: boolean }>
> = {
  offer: { words: "Ship", leads: true },
  shipped: { words: "Shipped", leads: false },
  rejected: { words: "Push Rejected", leads: true },
  failed: { words: "Not Shipped", leads: true },
  shipping: { words: "Shipping", leads: false },
  awaiting: { words: "Awaiting Confirmation", leads: false },
  committed: { words: "Committed, Not Pushed", leads: true },
};

/** The lines as they are drawn, and as they are said; without any the files. */
function figuresOf({ added, removed, files, partly }: HeaderChanges): {
  readonly plus: string | null;
  readonly minus: string | null;
  readonly shown: string;
  readonly said: string;
} {
  const count = `${NUMBER.format(files)} ${files === 1 ? "File" : "Files"}`;
  const plus = added ? NUMBER.format(added) : null;
  const minus = removed ? NUMBER.format(removed) : null;
  const drawn = [plus && `+${plus}`, minus && `\u2212${minus}`].filter((one) => one !== null);
  const lines = [plus && `${plus} Added`, minus && `${minus} Removed`].filter(Boolean).join(", ");
  const counted = lines === "" ? "" : `, ${partly ? "At Least " : ""}${lines}`;
  return {
    plus,
    minus,
    shown: drawn.length === 0 ? count : drawn.join(" "),
    said: `Changes: ${count}${added === null ? ", Lines Not Counted" : counted}`,
  };
}

/** A button that what happens can take away. It gives the focus that it had to the one of the panel, which stays, or to the panel where that covers it. */
function MayGo({
  panelRef,
  ...props
}: Omit<ComponentProps<"button">, "ref" | "type"> & {
  readonly panelRef: RefObject<HTMLButtonElement | null>;
}): React.ReactElement {
  const ref = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const button = ref.current;
    // Before it leaves the page: the rail takes a focus that is nowhere.
    return () => {
      const to = panelRef.current;
      if (document.activeElement === button) (coverOf(to) ?? to)?.focus({ preventScroll: true });
    };
  }, [panelRef]);
  return <button {...props} ref={ref} type="button" />;
}

/** The lines that came and went, which open Changes and close them, and the last word on the ship. */
function OnItsWay({
  changes,
  isOpen,
  panelRef,
  onChanges,
  onClose,
}: {
  readonly changes: HeaderChanges;
  readonly isOpen: boolean;
  readonly panelRef: RefObject<HTMLButtonElement | null>;
  readonly onChanges: (ship: boolean) => void;
  readonly onClose: () => void;
}): React.ReactElement {
  const { plus, minus, shown, said } = figuresOf(changes);
  const ship = changes.ship === null ? null : SHIP[changes.ship];
  return (
    <>
      {changes.files > 0 && (
        <MayGo
          panelRef={panelRef}
          className="button plain tile-counts"
          aria-label={said}
          aria-expanded={isOpen}
          onClick={() => (isOpen ? onClose() : onChanges(false))}
        >
          {plus === null && minus === null ? (
            shown
          ) : (
            <>
              {plus !== null && <span data-kind="add">{`+${plus}`}</span>}
              {plus !== null && minus !== null && " "}
              {minus !== null && <span data-kind="del">{`\u2212${minus}`}</span>}
            </>
          )}
        </MayGo>
      )}
      {ship?.leads === false && <span className="tile-ship">{ship.words}</span>}
      {ship?.leads === true && (
        <MayGo
          panelRef={panelRef}
          className={changes.ship === "offer" ? "button tile-ship" : "button plain tile-ship"}
          data-ship={changes.ship}
          onClick={() => onChanges(true)}
        >
          {ship.words}
        </MayGo>
      )}
    </>
  );
}

/**
 * What a tile is known by. How it fits is shell.css's: the branch gives its
 * letters first, then what stands beside the title leaves, and the title last.
 */
export function ThreadHeader({
  thread,
  rows,
  waiting = 0,
  panelOpen,
  changes,
  changesOpen = false,
  onBack,
  onAct,
  onPanel,
  onChanges,
}: {
  readonly thread: ThreadRow;
  /** All threads, for the menu (`ThreadMenu`). */
  readonly rows: ReadonlyMap<string, ThreadRow>;
  /** How many other threads need you: where one column hides the rail, the way back to it says so. */
  readonly waiting?: number;
  readonly panelOpen: boolean;
  /** Absent until they were read. */
  readonly changes?: HeaderChanges | undefined;
  /** Whether they are what the panel shows. */
  readonly changesOpen?: boolean;
  readonly onBack: () => void;
  readonly onAct: (thread: ThreadRow, act: ThreadAct) => void;
  /** Opens the panel, or closes it. */
  readonly onPanel: () => void;
  /** Opens Changes; `ship`: at the foot, where they are sent. */
  readonly onChanges: (ship: boolean) => void;
}): React.ReactElement {
  const menuRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLButtonElement>(null);
  /** The button that its menu hangs on, while that is open. */
  const [source, setSource] = useState<HTMLElement | null>(null);
  /** Whether the header had no room for its way to the ship when that menu was opened (spine.css). */
  const [isShipOut, setShipOut] = useState(false);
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
  const ship = changes?.ship ? SHIP[changes.ship] : null;
  const ways: MenuEntry[] = [];
  if (isShipOut && ship?.leads) ways.push({ label: ship.words, run: () => onChanges(true) });
  if (thread.worktreePath !== null) {
    ways.push({
      label: changes?.files ? `Changes, ${figuresOf(changes).shown}` : "Changes",
      run: () => onChanges(false),
    });
  }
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
      {changes && (
        <OnItsWay {...{ changes, onChanges, panelRef }} isOpen={changesOpen} onClose={onPanel} />
      )}
      <button
        ref={menuRef}
        type="button"
        className="quiet"
        aria-label="Thread Menu"
        aria-haspopup="menu"
        aria-expanded={source !== null}
        onClick={({ currentTarget }) => {
          const drawn = currentTarget.parentElement?.querySelector("[data-ship]");
          setShipOut(drawn?.checkVisibility?.() === false);
          setSource(currentTarget);
        }}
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
          ways={ways}
          onAct={act}
          onClose={() => setSource(null)}
        />
      )}
      <button
        ref={panelRef}
        type="button"
        className="button"
        aria-expanded={panelOpen}
        onClick={onPanel}
      >
        Panel
      </button>
    </header>
  );
}
