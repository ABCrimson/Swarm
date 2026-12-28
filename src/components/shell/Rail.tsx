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
            {/* The mark, cut for 100, 125, 150, 175 and 200% (shell.css shows one): `pnpm mark` writes the paths from src/assets/mark.svg. */}
            <path
              className="cut-16"
              d="M4 1H2V7.03L2.03 7.19L2.12 7.32L2.28 7.47L2.42 7.53H2.58L2.78 7.42L3.88 6.32L3.99 6.11ZM9 1H7V5L3.67 8.36L3.01 9.7L3 10.37L3.03 10.53L3.13 10.67L3.73 11.04L4.02 11.09L4.22 10.98L8.97 6.19ZM14 1H12V5L3.75 13.25L3 14.7V15H5.2L12.43 7.76L12.99 6.82L13.9 5.81L13.99 5.62ZM12.2 10.13L11.98 10.11L11.78 10.22L7 15H10.2L12.3 12.9L12.96 11.58L13 11.41L12.97 10.67L12.81 10.48Z"
            />
            <path
              className="cut-20"
              transform="scale(0.8)"
              d="M3.5 12.73C4.99 11.61 10.7 8.72 11.13 7.22C11.28 6.68 11 6.1 11 5.6V1H8V5.66C8 5.87 7.8 6.37 7.63 6.54C7.28 6.91 6.68 7.12 6.24 7.37C4.88 8.16 3.5 9.27 3.24 10.9C3.15 11.54 3.21 12.21 3.5 12.73ZM3 7.95L5.71 5.89L5 4.74V1H2V5.17C2 5.79 2.65 7.39 3 7.95ZM4.93 19H11.41C11.47 19 12.36 18.43 12.5 18.35C13.22 17.93 14.06 17.52 14.65 16.92C15.68 15.88 16.1 14.21 15.54 12.86C14.55 13.49 13.58 14.16 12.54 14.72C11.59 15.24 5.2 18.41 4.97 18.85C4.94 18.89 4.97 18.96 4.93 19ZM3.43 18.04C4.29 17.61 5.2 16.9 6.09 16.4C8.16 15.24 13.43 12.94 14.82 11.42C15.2 11 15.52 10.49 15.73 9.97C16.02 9.27 16.03 8.54 16.22 7.82C16.37 7.26 16.61 6.74 16.76 6.18C16.83 5.92 16.82 5.57 16.93 5.33C16.94 5.3 17 5.28 17 5.24V1H14V4.77C14 5.06 13.04 6.33 12.84 6.67C12.33 7.57 12.8 7.78 11.73 8.95C10.17 10.66 7.92 11.68 5.96 12.88C5.4 13.22 4.78 13.56 4.32 14.04C3.29 15.12 2.98 16.64 3.43 18.04Z"
            />
            <path
              className="cut-24"
              transform="scale(0.666667)"
              d="M5.53 15.15C6.23 14.71 6.94 14.17 7.67 13.73C9.14 12.84 13.85 10.38 14.31 8.81C14.48 8.24 14.24 6.55 14.08 5.95C14.06 5.89 14 5.83 14 5.76V1H11V5.72C11 6.01 10.71 7.34 10.53 7.57C10.09 8.14 8.97 8.57 8.35 8.96C6.21 10.29 4.39 12.52 5.53 15.15ZM5.23 9.34C5.64 9.05 6.05 8.65 6.47 8.32C7.06 7.87 7.69 7.49 8.32 7.11C8.3 7.09 8.34 7.05 8.33 7.02C8.29 6.87 7 5.64 7 4.92V1H4V5.42C4 5.46 4.07 5.65 4.08 5.71C4.35 6.97 4.56 8.22 5.23 9.34ZM6.35 23H13.51C13.59 23 13.62 22.9 13.68 22.85C14.07 22.59 14.54 22.4 14.95 22.17C16.11 21.54 17.49 20.9 18.43 19.96C19.67 18.72 20.17 16.69 19.47 15.09C18.32 15.79 17.19 16.61 15.98 17.27C14.65 18.01 6.67 21.92 6.37 22.84C6.35 22.89 6.38 22.95 6.35 23ZM5.51 21.3C6.62 20.7 7.74 19.83 8.91 19.19C11.21 17.92 16.86 15.37 18.49 13.75C18.77 13.47 19.02 13.1 19.23 12.76C20.19 11.16 19.76 10.34 20.14 8.79C20.29 8.2 20.52 7.63 20.67 7.04C20.78 6.61 20.82 6.16 20.92 5.73C20.93 5.67 21 5.48 21 5.44V1H18V4.96C18 4.99 17.94 5.01 17.93 5.05C17.81 5.27 17.78 5.54 17.66 5.77C17.29 6.44 16.73 6.99 16.33 7.64C15.57 8.84 16.22 9.3 14.93 10.71C13.15 12.66 10.6 13.81 8.38 15.18C7.77 15.55 7.08 15.93 6.57 16.43C5.32 17.68 4.86 19.68 5.51 21.3Z"
            />
            <path
              className="cut-28"
              transform="scale(0.571429)"
              d="M6.29 17.39C6.93 16.94 7.56 16.44 8.23 16C9.85 14.92 14.86 12.12 15.7 10.65C15.8 10.48 16 9.72 16 9.54V1H12V7.19C12 7.25 11.91 7.49 11.89 7.57C11.79 8.02 11.74 8.44 11.5 8.85C11.16 9.44 10.6 9.84 10.11 10.3C9.64 10.73 9.2 11.2 8.74 11.64C7.49 12.83 6.39 13.82 6.13 15.64C6.04 16.24 6.05 16.87 6.29 17.39ZM17.96 27H22.17C22.42 26.14 22.28 25.11 21.89 24.31C20.96 24.89 20.06 25.59 19.1 26.16C18.89 26.28 18.12 26.62 18.01 26.78C17.97 26.84 18.01 26.94 17.96 27ZM6.06 11.83L9.38 8.66C8.53 7.38 8.41 7.33 8.08 5.76C8.07 5.7 8 5.51 8 5.47V1H4V5.66C4 5.77 4.09 6 4.1 6.14C4.25 8.09 4.7 10.36 6.06 11.83ZM6.55 27H14.07C14.09 27 14.37 26.79 14.41 26.77C15.01 26.41 15.66 26.12 16.28 25.79C17.75 25 19.43 24.2 20.66 23.05C22.22 21.59 22.7 19.16 21.88 17.22C21.38 17.44 20.87 17.86 20.38 18.19C19.48 18.79 18.57 19.39 17.63 19.94C14.43 21.82 10.85 23.19 7.86 25.42C7.27 25.86 6.82 26.34 6.55 27ZM6.14 24.58C7.37 23.71 8.61 22.88 9.93 22.14C13.03 20.4 16.24 18.91 19.21 16.93C19.81 16.53 20.48 16.15 20.97 15.61C22.48 13.97 22.96 11.75 23.38 9.63C23.55 8.79 23.71 7.94 23.82 7.08C23.86 6.68 23.84 6.23 23.92 5.84C23.94 5.77 24 5.72 24 5.65V1H20V5.5C20 5.54 19.93 5.73 19.91 5.79C19.72 6.76 19.51 7.62 19.09 8.53C18.38 10.06 17.46 11.41 16.23 12.58C14.38 14.33 12.06 15.58 9.92 16.93C9.05 17.48 8.08 18.03 7.36 18.78C6.48 19.68 5.85 20.93 5.73 22.18C5.66 22.99 5.73 23.9 6.14 24.58Z"
            />
            <path
              className="cut-32"
              transform="scale(0.5)"
              d="M7.62 19.19C8.42 18.83 9.49 17.94 10.34 17.44C12.2 16.32 17.77 13.31 18.69 11.56C18.77 11.41 19 10.49 19 10.34V1H14V7.5C14 7.54 13.95 7.56 13.93 7.59C13.71 8.2 13.96 8.81 13.41 9.72C13.09 10.24 12.61 10.63 12.17 11.05C11.29 11.91 9.13 13.84 8.51 14.72C7.66 15.96 7.22 17.74 7.62 19.19ZM18.71 31H25.66C26.27 29.77 26.25 28.07 25.66 26.83C24.8 27.27 23.96 27.96 23.09 28.47C22.66 28.72 18.79 30.72 18.77 30.75C18.72 30.82 18.76 30.93 18.71 31ZM7.35 13.16C8.25 12.59 10.48 10.17 11.42 9.27C10.7 7.97 10.25 7.56 10.09 5.95C10.08 5.8 10 5.59 10 5.47V1H5V5.76C5 5.89 5.12 6.5 5.14 6.71C5.35 8.99 5.91 11.33 7.35 13.16ZM7.25 31H14.21C14.31 31 17.13 29.54 17.49 29.36C19.25 28.52 23.3 26.62 24.54 25.29C25.41 24.35 25.96 23.01 26.07 21.74C26.15 20.83 26.05 19.72 25.51 19.01C23.35 20.43 21.15 21.8 18.85 23C16.28 24.34 10.59 26.8 8.66 28.55C7.98 29.18 7.45 30.12 7.25 31ZM7.34 27.2C8.06 26.86 8.77 26.25 9.49 25.82C10.95 24.95 12.45 24.16 13.97 23.41C16.94 21.95 19.85 20.46 22.66 18.71C23.32 18.3 24.09 17.91 24.62 17.34C26.25 15.6 26.73 13.17 27.19 10.92C27.52 9.35 27.79 7.78 27.9 6.18C27.92 6.01 28 5.76 28 5.61V1H23V5.63C23 5.67 22.94 5.69 22.93 5.73C22.79 6.06 22.83 6.59 22.76 6.96C22.57 7.81 22.25 8.61 21.9 9.4C21.16 11.14 20.26 12.71 18.87 14.01C16.8 15.95 14.16 17.25 11.75 18.69C10.8 19.26 9.78 19.81 8.95 20.55C7.17 22.16 6.32 24.97 7.34 27.2Z"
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
