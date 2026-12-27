import { useAtomValue, useSetAtom } from "jotai";
import {
  createContext,
  type RefObject,
  use,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { RailFoot } from "#components/shell/RailFoot";
import { RailRequest } from "#components/shell/RailRequest";
import { ageOf, RailRow } from "#components/shell/RailRow";
import { type MenuAct, type ThreadAct, ThreadMenu } from "#components/shell/ThreadMenu";
import { ARMING_DELAY_MS } from "#hooks/useArmed";
import { useNow } from "#hooks/useNow";
import { useSteadyList } from "#hooks/useSteadyList";
import type { Threads } from "#hooks/useThreads";
import { escapeForDisplay } from "#lib/display-escape";
import { formatBinding } from "#lib/keybindings";
import type { PermissionRequest } from "#lib/recorder/recording";
import { rename } from "#lib/thread/actions";
import { isBound, rowKey } from "#lib/thread/keys";
import {
  isOpen,
  projectNames,
  projectOf,
  type RailFamily,
  type RailGroup,
  railGroups,
  shownIds,
} from "#lib/thread/rail";
import type { ThreadRow } from "#lib/thread/threads";
import { useLostAt } from "#store/link";
import { frameAtom } from "#store/places";
import { useThreadFacts } from "#store/thread-facts";
import { commandPaletteOpenAtom, keybindingsAtom } from "#store/ui";

/** An age under a minute is in seconds. */
const TICK_MS = 1000;
/** So many rows have a digit that opens them. */
const DIGITS = 9;

const Now = createContext(0);

/** The time for the rows under it: when a second passes, only what reads it is rendered. */
function Clock({ children }: { readonly children: React.ReactNode }): React.ReactElement {
  return <Now value={useNow(TICK_MS)}>{children}</Now>;
}

/** When a row got the focus that no person put there. */
const cameAt = new WeakMap<HTMLElement, number>();

/** Whether a press on `row` may have been meant for what had the focus before it. One that comes too early begins the wait again. */
function isTooEarly(row: HTMLElement): boolean {
  const at = cameAt.get(row);
  if (at === undefined || performance.now() - at >= ARMING_DELAY_MS) return false;
  cameAt.set(row, performance.now());
  return true;
}

/** Brings `block` whole into the list. Whether it had to move: then nobody has read it where it is. */
function bringsIntoSight(block: Element): boolean {
  const { top } = block.getBoundingClientRect();
  block.scrollIntoView({ block: "nearest" });
  return Math.abs(block.getBoundingClientRect().top - top) > 1;
}

/** A key that is still down types nothing into what has the focus next, until any other press. */
function muteWhileDown({ code }: KeyboardEvent): void {
  const down = new AbortController();
  window.addEventListener(
    "keydown",
    (event) => {
      if (event.repeat && event.code === code) event.preventDefault();
      else down.abort();
    },
    { signal: down.signal, capture: true },
  );
}

/**
 * Focuses a button of the rail and brings it into sight. WebKit scrolls to what
 * was focused a moment later, and to whatever has the focus by then: an Enter
 * right after an arrow would open a question that is scrolled away from its top.
 */
function focusInSight(target: HTMLElement | null | undefined): void {
  target?.focus({ preventScroll: true });
  target?.scrollIntoView({ block: "nearest" });
}

/**
 * Puts the focus on the rail's one Tab stop, or on its first button while it has no rows; `still` scrolls
 * nothing. Nobody chose that row, so A and D answer nothing there for a while (`isTooEarly`). The text of a question takes the focus too, and stands before the rows under it.
 */
export function focusRail(rail: Element | null | undefined, still = false): void {
  // Two lookups: one selector for both would find whichever stands first.
  const target =
    rail?.querySelector<HTMLElement>('[data-thread][tabindex="0"]') ??
    rail?.querySelector("button");
  if (target && target !== document.activeElement) cameAt.set(target, performance.now());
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

/** The thread whose row `target` is; undefined for anything else. */
function threadOf(target: EventTarget | null | undefined): string | undefined {
  if (!(target instanceof HTMLElement)) return undefined;
  const { thread } = target.dataset;
  return thread;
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

/** A group of threads under its name. One that is put away is that line alone until it is opened. */
function Group({
  group,
  open,
  onFold,
  children,
}: {
  readonly group: RailGroup;
  readonly open: boolean;
  readonly onFold: (key: string) => void;
  readonly children: React.ReactNode;
}): React.ReactElement {
  const id = useId();
  // The threads keep their places while the server is away, and nobody knows whether they work.
  const wasWorking = useLostAt() !== null && group.key === "working";
  const name = wasWorking ? "Was Working" : escapeForDisplay(group.name);
  return (
    <section aria-labelledby={id}>
      <h2 id={id}>
        {group.folds ? (
          <button
            type="button"
            className="rail-fold"
            aria-expanded={open}
            onClick={() => onFold(group.key)}
          >
            {name}
          </button>
        ) : (
          name
        )}
      </h2>
      {open && <ul>{children}</ul>}
    </section>
  );
}

/** What a row of the list draws and does, beside what its thread says. */
interface RowView {
  readonly current: boolean;
  readonly tabbable: boolean;
  readonly unread: boolean;
  readonly project: string | null;
  readonly dense: boolean;
  readonly digit: number | null;
  readonly hasMenu: boolean;
  readonly isRenamed: boolean;
  /** Of a sub-agent that a person put away, in an open family: "Settled" or "Snoozed". */
  readonly away: string | null;
}

/** One thread of the list, with its question under it: here, so that only its age hangs on the clock. */
function Thread({
  row,
  view: { isRenamed, ...view },
  ask,
  still,
  onOpen,
  onMenu,
  onRenamed,
  children,
}: {
  readonly row: ThreadRow;
  readonly view: RowView;
  readonly ask: PermissionRequest | undefined;
  /** A menu hangs on a row of the list. */
  readonly still: boolean;
  readonly onOpen: (id: string) => void;
  readonly onMenu: (id: string, source: HTMLElement, held: boolean) => void;
  readonly onRenamed: (row: ThreadRow, typed: string | null, stay: boolean) => void;
  /** The threads that it started. */
  readonly children?: React.ReactNode;
}): React.ReactElement {
  const age = ageOf(row, use(Now), useLostAt(), view.unread);
  return (
    <RailRow
      {...view}
      row={row}
      asked={ask !== undefined}
      age={age}
      onOpen={onOpen}
      onMenu={(source, held) => onMenu(row.id, source, held)}
      onRenamed={isRenamed ? (typed, stay) => onRenamed(row, typed, stay) : undefined}
    >
      {ask !== undefined && (
        <RailRequest
          key={ask.seq}
          thread={row}
          request={ask}
          over={row.status.kind !== "needs_you" || row.status.request.seq !== ask.seq}
          still={still}
        />
      )}
      {children}
    </RailRow>
  );
}

/**
 * Every thread by what it needs or by its project, with its question under it. The list stands still
 * under a pointer that is at work in it (`useSteadyList`).
 */
export function Rail({
  threads,
  focused,
  isNew = false,
  numbered,
  heldRef,
  onOpen,
  onAsk,
  onAct,
  onNew,
  onHome,
  onClassic,
}: {
  readonly threads: Threads;
  /** The open thread's id; null while none is open. */
  readonly focused: string | null;
  /** Whether the page that starts a thread is open. */
  readonly isNew?: boolean;
  /** Whether the first rows show the digits that open them. */
  readonly numbered: boolean;
  /** Whether a control of the frame has the focus (`ThreadShell`). */
  readonly heldRef: RefObject<boolean>;
  readonly onOpen: (id: string) => void;
  /** Leads to a question that is not in the list, because it is asked in its thread. */
  readonly onAsk: (id: string) => void;
  readonly onAct: (row: ThreadRow, act: ThreadAct) => void;
  readonly onNew: () => void;
  readonly onHome: () => void;
  readonly onClassic: () => void;
}): React.ReactElement {
  const { status, rows, order, retry } = threads;
  const { dense, byProject } = useAtomValue(frameAtom);
  const setPalette = useSetAtom(commandPaletteOpenAtom);
  const bindings = useAtomValue(keybindingsAtom);
  const saved = useThreadFacts((s) => s.status);
  const keeps = useThreadFacts((s) => s.keeps);
  const isAway = useLostAt() !== null;
  const listRef = useRef<HTMLDivElement>(null);
  // The row that had the focus last is the Tab stop; opening a thread from elsewhere makes it that one.
  const [stop, setStop] = useState(focused);
  const [was, setWas] = useState(focused);
  if (focused !== was) {
    setWas(focused);
    if (focused !== null) setStop(focused);
  }
  /** The groups and the families that a person opened. */
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const [menu, setMenu] = useState<{
    readonly id: string;
    readonly source: HTMLElement;
    readonly held: boolean;
  } | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  /** A key ended the change of a title: its row takes the focus back once it is there. */
  const backRef = useRef(false);
  // Both are drawn from the row, and leave with it.
  if (menu !== null && !rows.has(menu.id)) setMenu(null);
  if (renaming !== null && !rows.has(renaming)) setRenaming(null);

  const { groups, letGo } = useSteadyList(
    railGroups(rows, order, {
      now: threads.now,
      byProject,
      onScreen: new Set(focused === null ? [] : [focused]),
      opened,
    }),
    rows,
    listRef,
    // A digit names what stands beside it, a menu hangs on its row, and a title is changed in it.
    numbered || menu !== null || renaming !== null,
  );
  const ids = shownIds(groups, opened);
  const [stood, setStood] = useState(ids);
  if (stood.join() !== ids.join()) {
    setStood(ids);
    const at = stop === null ? -1 : stood.indexOf(stop);
    if (at !== -1 && !ids.includes(stood[at] ?? "")) {
      // The row with the Tab stop left: the next one down that is still there has it, else the next one up.
      const near = [...stood.slice(at + 1), ...stood.slice(0, at).reverse()];
      setStop(near.find((id) => ids.includes(id)) ?? null);
    }
  }
  const tabbable = [stop, focused].find((id) => id !== null && ids.includes(id)) ?? ids[0];

  // A thread whose state changes gets a new row in another section, or leaves
  // the list of who needs you: the focus that its old row had goes to the Tab stop.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs again whenever a row may have left, here or on the first page
  useLayoutEffect(() => {
    const isBack = backRef.current;
    backRef.current = false;
    if (isBack || (heldRef.current && document.activeElement === document.body)) {
      focusRail(listRef.current?.closest(".rail"), true);
    }
  }, [groups, order, renaming]);

  const answer = (row: ThreadRow, which: "allow" | "deny"): void => {
    const block = listRef.current?.querySelector(`[data-rail-ask="${row.id}"]`);
    if (!block) {
      if (row.status.kind === "needs_you") onAsk(row.id);
    } else if (!bringsIntoSight(block)) {
      // One gate for the key and for the button: a click that no pointer began.
      block.querySelector<HTMLElement>(`[data-answer="${which}"]`)?.click();
    }
  };
  const act = (row: ThreadRow, key: MenuAct): void => {
    letGo();
    if (key === "rename") setRenaming(row.id);
    else onAct(row, key);
  };
  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>): void => {
    // The Enter that did something is still down, and would go on with whatever has the focus next.
    if (event.repeat && event.key === "Enter") {
      event.preventDefault();
      return;
    }
    const { target, nativeEvent } = event;
    if (isBound(nativeEvent, bindings)) return;
    const row = rows.get(threadOf(target) ?? "");
    const key = row === undefined ? null : rowKey(nativeEvent);
    if (row === undefined || key === null) {
      onRowsKeyDown(event);
      return;
    }
    event.preventDefault();
    muteWhileDown(nativeEvent);
    if (key !== "allow" && key !== "deny") act(row, key);
    else if (target instanceof HTMLElement && !isTooEarly(target)) answer(row, key);
  };
  const unfold = (key: string): void => {
    letGo();
    setOpened((now) => (now.has(key) ? now.difference(new Set([key])) : new Set([...now, key])));
  };
  const openMenu = (id: string, source: HTMLElement, held: boolean): void => {
    setMenu({ id, source, held });
  };
  const renamed = (row: ThreadRow, typed: string | null, stay: boolean): void => {
    letGo();
    setRenaming(null);
    if (stay) {
      setStop(row.id);
      backRef.current = true;
    }
    if (typed !== null) rename(row, typed);
  };

  const folders = [...rows.values()].map(projectOf).filter((path) => path !== null);
  const names = projectNames(folders);
  const projectName = (row: ThreadRow | undefined): string | null => {
    const path = row === undefined || byProject || names.size < 2 ? null : projectOf(row);
    return path === null ? null : escapeForDisplay(names.get(path) ?? path);
  };
  const thread = (
    id: string,
    { asks, away }: RailFamily,
    project: string | null,
    under?: React.ReactNode,
  ): React.ReactNode => {
    const row = rows.get(id);
    if (row === undefined) return null;
    const at = ids.indexOf(id);
    return (
      <Thread
        key={id}
        row={row}
        view={{
          current: id === focused,
          tabbable: id === tabbable,
          unread: status !== "ready" && row.lastSeq === 0,
          project,
          dense,
          digit: numbered && at < DIGITS ? at + 1 : null,
          hasMenu: menu?.id === id,
          isRenamed: renaming === id,
          away: away?.[id] ?? null,
        }}
        ask={asks.find(({ worker }) => worker === id)}
        still={menu !== null}
        onOpen={onOpen}
        onMenu={openMenu}
        onRenamed={renamed}
      >
        {under}
      </Thread>
    );
  };
  const family = (one: RailFamily): React.ReactNode => {
    const { id, under, more, fewer } = one;
    const project = projectName(rows.get(id));
    const count = more.length;
    return thread(
      id,
      one,
      project,
      (under.length > 0 || count > 0) && (
        <ul className="rail-under">
          {under.map((child) => {
            // It is where its parent is, unless its own name says something else.
            const own = projectName(rows.get(child));
            return thread(child, one, own === project ? null : own);
          })}
          {(count > 0 || fewer) && (
            <li key="more">
              <button
                type="button"
                className="rail-more"
                aria-expanded={count === 0}
                onClick={() => unfold(id)}
              >
                {count > 0 ? `${count} More` : "Fewer"}
              </button>
            </li>
          )}
        </ul>
      ),
    );
  };
  const hanging = menu === null ? undefined : rows.get(menu.id);
  const shortcut = formatBinding(bindings.commandPalette);

  return (
    <nav className="rail" aria-label="Threads">
      <div className="rail-head">
        <button
          type="button"
          className="brand"
          aria-current={focused === null && !isNew ? "page" : undefined}
          onClick={onHome}
        >
          <svg className="icon" viewBox="0 0 16 16" aria-hidden="true">
            {/* The mark, drawn for 100, 125, 150 and 175% (shell.css shows one): `pnpm mark` writes the paths from src/assets/mark.svg. */}
            <path
              className="cut-16"
              d="M2 1h9v2h-9zM5 4h9v2h-9zM2 7h5v2h-5zM4 10h8v2h-8zM9 13h5v2h-5z"
            />
            <path
              className="cut-20"
              transform="scale(0.8)"
              d="M2 1h12v2h-12zM6 5h12v2h-12zM2 9h7v2h-7zM4 13h12v2h-12zM11 17h7v2h-7z"
            />
            <path
              className="cut-24"
              transform="scale(0.666667)"
              d="M3 3h14v2h-14zM7 7h14v2h-14zM3 11h8v2h-8zM5 15h14v2h-14zM13 19h8v2h-8z"
            />
            <path
              className="cut-28"
              transform="scale(0.571429)"
              d="M3 2h17v3h-17zM8 7h17v3h-17zM3 12h10v3h-10zM6 17h16v3h-16zM15 22h10v3h-10z"
            />
          </svg>
          Swarm
        </button>
        <button
          type="button"
          className="rail-link"
          aria-haspopup="dialog"
          // The shortcut's "Ctrl" is either of the two.
          aria-keyshortcuts={["Control", "Meta"]
            .map((name) => shortcut.replace(/^Ctrl\b/, name))
            .filter((keys, at, all) => all.indexOf(keys) === at)
            .join(" ")}
          onClick={() => setPalette(true)}
        >
          Search
        </button>
        <button
          type="button"
          className="rail-link"
          aria-current={isNew ? "page" : undefined}
          onClick={onNew}
        >
          New Thread
        </button>
      </div>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: the keys and the focus are the rows' own, which bubble to here */}
      <div
        ref={listRef}
        className="rail-list"
        data-dense={dense ? "" : undefined}
        onKeyDown={onKeyDown}
        onFocus={({ target }) => {
          // Also from a row's menu button, or from its question.
          const id = threadOf(target.closest("li")?.querySelector("[data-thread]"));
          if (id !== undefined) setStop(id);
        }}
      >
        {saved === "unknown" && (
          <p className="rail-note" role="alert">
            No Answer Came. What You Named, Pinned Or Settled Last May Be Saved Already.
          </p>
        )}
        {/* What this browser keeps is saved once the server is back. */}
        {saved === "failed" && !(isAway && keeps) && (
          <p className="rail-note" role="alert">
            {`Titles, Pins And What You Settled Could Not Be Read Or Saved. What You Change ${keeps ? "Is Kept Here Until It Can Be Saved" : "Lasts As Long As This Window"}.`}
          </p>
        )}
        {status === "loading" && <p className="rail-note">Reading The Log</p>}
        {status === "ready" && groups.length === 0 && <p className="rail-note">No Threads Yet</p>}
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
        <Clock>
          {groups.map((group) => (
            <Group key={group.key} group={group} open={isOpen(group, opened)} onFold={unfold}>
              {group.families.map(family)}
            </Group>
          ))}
        </Clock>
      </div>
      <RailFoot threads={threads} onClassic={onClassic} />
      {menu !== null && hanging !== undefined && (
        <ThreadMenu
          key={menu.id}
          thread={hanging}
          rows={rows}
          source={menu.source}
          held={menu.held}
          onAct={act}
          onClose={() => setMenu(null)}
        />
      )}
    </nav>
  );
}
