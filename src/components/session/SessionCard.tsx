import { useEffect, useId, useRef } from "react";
import { Pill } from "#components/ui/Pill";
import { openContextMenu } from "#lib/context-menu";
import { escapeForDisplay } from "#lib/display-escape";
import { pluralizeWorkers } from "#lib/format";
import { DESKTOP_ONLY_REASON, hasCapability } from "#lib/tauri";
import { formatRelativeTime } from "#lib/time";
import type { Session } from "#store/types";
import { useWorkerStore } from "#store/workers";

interface SessionCardProps {
  readonly session: Session;
  readonly isActive: boolean;
  /** The current time (epoch ms) the card tells its last update against. */
  readonly now: number;
  readonly onActivate: (id: string) => void;
  readonly onExport: (id: string) => void;
  readonly onCreateTemplate: (id: string) => void;
  readonly onDelete: (id: string) => void;
}

/**
 * CSS anchor positioning, where the engine has it: the actions menu then
 * opens under its trigger and flips to stay on screen. Elsewhere the
 * popover keeps the UA default (centered in the viewport) — still usable,
 * never mispositioned.
 */
const SUPPORTS_ANCHOR_POSITIONING =
  globalThis.CSS?.supports?.("position-area", "block-end span-inline-start") ?? false;

/**
 * The menu's placement where `SUPPORTS_ANCHOR_POSITIONING`: anchored to its
 * trigger through `--anchor-name` (the trigger and the menu both carry the
 * per-card name inline, because it is computed at render), flipping to stay
 * on screen, with a 4 px gap below the trigger.
 */
const ANCHORED_MENU_CLASS =
  "inset-auto m-0 mt-1 [position-anchor:var(--anchor-name)] [position-area:block-end_span-inline-start] [position-try-fallbacks:flip-block,flip-inline]";

/**
 * The card's motion: colors fade as Tailwind's `transition-colors` does
 * (150 ms, the default curve), and the hover lift and press dip spring on
 * `scale` along `--ease-spring` (tokens.css: a stiffness-400, damping-25
 * spring, settled within 500 ms). The `hover:` variant applies only
 * where the pointer can hover, and the reduced-motion override in
 * animations.css collapses every duration.
 */
const CARD_MOTION_CLASS =
  "transition-[color,background-color,border-color,scale] duration-[150ms,150ms,150ms,500ms] ease-[cubic-bezier(0.4,0,0.2,1),cubic-bezier(0.4,0,0.2,1),cubic-bezier(0.4,0,0.2,1),var(--ease-spring)] hover:scale-[1.015] active:scale-[0.99]";

/**
 * One session in the list: a full-width button that makes it the active
 * session (marked with `aria-current`), plus an actions button that opens
 * the session's menu — Export As JSON, Save As Template, Delete Session.
 * Right-clicking the card opens the same menu, as do the menu key and
 * Shift+F10 where the engine raises `contextmenu` for them (Chromium does;
 * Playwright's WebKit on Windows and Linux does not), so the pointer
 * shortcut and the keyboard path through the actions button reach exactly
 * the same actions.
 */
export function SessionCard({
  session,
  isActive,
  now,
  onActivate,
  onExport,
  onCreateTemplate,
  onDelete,
}: SessionCardProps): React.ReactElement {
  const menuId = useId();
  const anchorName = `--session-menu${menuId.replaceAll(/[^\w-]/g, "")}`;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  /** Cancels the right-click open still waiting for its release, if any. */
  const cancelPendingOpen = useRef<() => void>(() => {});

  // A card unmounted while a right-click waits for its release drops the
  // window listeners that would open its menu.
  useEffect(() => () => cancelPendingOpen.current(), []);

  // `useWorkerEvents`'s `worker_killed` handler prunes `session.workerIds`
  // through `session_remove_worker`, but that round-trip is async and
  // best-effort — and sessions restored at startup still list the
  // previous run's workers. Intersecting with the live worker store keeps
  // the count true regardless. Selecting the derived number (not the
  // whole `workers` Map, which gets a new reference on every PTY output
  // chunk) lets Zustand's `Object.is` check skip re-renders.
  const liveWorkerCount = useWorkerStore((s) =>
    session.workerIds.reduce((count, id) => (s.workers.has(id) ? count + 1 : count), 0),
  );

  const relativeTime = formatRelativeTime(
    Temporal.Instant.from(session.updatedAt),
    Temporal.Instant.fromEpochMilliseconds(now),
  );
  const tags = session.metadata?.tags ?? [];

  const runMenuAction = (action: (id: string) => void) => {
    menuRef.current?.hidePopover();
    action(session.id);
  };

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => onActivate(session.id)}
        onContextMenu={(e) => {
          e.preventDefault();
          // A right-click's press would light-dismiss a menu opened from it
          // in WebKit, so with a button held this opens on the release. A
          // newer right-click replaces an open still pending.
          cancelPendingOpen.current();
          cancelPendingOpen.current = openContextMenu(e.buttons !== 0, () => {
            const menu = menuRef.current;
            if (menu === null) return;
            // Opening an open popover fires no `toggle`, so a right-click
            // with the menu already open (Chromium keeps it open through the
            // press, which focuses the card) moves focus back in here.
            if (menu.matches(":popover-open")) {
              menu.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
              return;
            }
            const source = triggerRef.current;
            menu.showPopover(source ? { source } : {});
          });
        }}
        aria-current={isActive || undefined}
        className={`block w-full cursor-pointer rounded-lg border p-4 pr-12 text-left backdrop-blur-[12px] backdrop-saturate-150 ${CARD_MOTION_CLASS} ${
          isActive
            ? "border-plasma/50 bg-plasma/8 shadow-[0_0_20px_oklch(from_var(--color-plasma)_l_c_h/0.15),inset_0_1px_0_oklch(1_0_0/0.05)]"
            : "border-[oklch(0.28_0.04_220/0.5)] bg-[oklch(0.14_0.02_220/0.5)] shadow-[inset_0_1px_0_oklch(1_0_0/0.03)]"
        }`}
      >
        <span className="flex items-center justify-between gap-3">
          <span
            className={`truncate text-sm font-semibold font-display ${
              isActive ? "text-fg-bright" : "text-[oklch(0.88_0.02_220)]"
            }`}
          >
            {escapeForDisplay(session.name)}
          </span>
          <Pill tone="info" size="sm" className="shrink-0">
            {pluralizeWorkers(liveWorkerCount)}
          </Pill>
        </span>

        <span className="mt-1.5 block text-xs text-fg-dim">{relativeTime}</span>

        {tags.length > 0 && (
          <span className="mt-2 flex flex-wrap gap-1">
            {tags.map((tag) => (
              <Pill key={tag} tone="neutral" size="sm" maxWidth={120}>
                {escapeForDisplay(tag)}
              </Pill>
            ))}
          </span>
        )}
      </button>

      <button
        ref={triggerRef}
        type="button"
        popoverTarget={menuId}
        aria-haspopup="menu"
        aria-label={`Actions For Session "${escapeForDisplay(session.name)}"`}
        className="absolute top-3 right-3 grid size-7 cursor-pointer place-items-center rounded-md text-[oklch(0.65_0.04_220)] transition-colors hover:bg-border/50 hover:text-[oklch(0.88_0.02_220)] [anchor-name:var(--anchor-name)]"
        style={{ "--anchor-name": anchorName }}
      >
        <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
          <circle cx="3" cy="8" r="1.5" />
          <circle cx="8" cy="8" r="1.5" />
          <circle cx="13" cy="8" r="1.5" />
        </svg>
      </button>

      <SessionMenu
        ref={menuRef}
        id={menuId}
        anchorName={anchorName}
        sessionName={escapeForDisplay(session.name)}
        onExport={() => runMenuAction(onExport)}
        onCreateTemplate={() => runMenuAction(onCreateTemplate)}
        onDelete={() => runMenuAction(onDelete)}
      />
    </div>
  );
}

interface SessionMenuProps {
  readonly ref: React.Ref<HTMLDivElement>;
  readonly id: string;
  readonly anchorName: string;
  readonly sessionName: string;
  readonly onExport: () => void;
  readonly onCreateTemplate: () => void;
  readonly onDelete: () => void;
}

/** The item a menu key moves focus to (arrows wrap, Home/End jump), or `null` for any other key. */
function nextMenuIndex(key: string, current: number, count: number): number | null {
  switch (key) {
    case "ArrowDown":
      return (current + 1) % count;
    case "ArrowUp":
      return current <= 0 ? count - 1 : current - 1;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

/** Moves focus between `menu`'s items for a navigation key; `false` when `key` is not one. */
function focusMenuItem(menu: HTMLElement, key: string): boolean {
  const items = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  const current = items.indexOf(document.activeElement as HTMLElement);
  const next = items.length > 0 ? nextMenuIndex(key, current, items.length) : null;
  if (next == null) return false;
  items[next]?.focus();
  return true;
}

/**
 * The per-session actions menu, built on the Popover API
 * (`popover="auto"`): the platform provides light dismiss, Escape and
 * returning focus to the trigger. On top of that it follows the ARIA menu
 * pattern — focus lands on the first item when it opens, arrow keys /
 * Home / End move between items, and Tab closes it.
 */
function SessionMenu({
  ref,
  id,
  anchorName,
  sessionName,
  onExport,
  onCreateTemplate,
  onDelete,
}: SessionMenuProps): React.ReactElement {
  return (
    <div
      ref={ref}
      id={id}
      popover="auto"
      role="menu"
      aria-label={`Actions For Session "${sessionName}"`}
      className={`min-w-40 rounded-lg border border-[oklch(0.30_0.05_220)] bg-[oklch(0.15_0.03_220/0.95)] py-1.5 text-[oklch(0.78_0.03_220)] shadow-xl backdrop-blur-lg ${SUPPORTS_ANCHOR_POSITIONING ? ANCHORED_MENU_CLASS : ""}`}
      style={{ "--anchor-name": anchorName }}
      onToggle={(e) => {
        if (e.newState === "open") {
          e.currentTarget.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
        }
      }}
      onKeyDown={(e) => {
        if (e.key === "Tab") {
          e.currentTarget.hidePopover();
        } else if (focusMenuItem(e.currentTarget, e.key)) {
          e.preventDefault();
        }
      }}
    >
      <SessionMenuItem
        label="Export As JSON"
        unavailableReason={hasCapability("workspaceBrowsing") ? undefined : DESKTOP_ONLY_REASON}
        onSelect={onExport}
      />
      <SessionMenuItem
        label="Save As Template"
        unavailableReason={hasCapability("localStores") ? undefined : DESKTOP_ONLY_REASON}
        onSelect={onCreateTemplate}
      />
      <hr className="my-1 h-px border-0 bg-[oklch(0.28_0.04_220)]" />
      <SessionMenuItem label="Delete Session" danger onSelect={onDelete} />
    </div>
  );
}

/**
 * One menu item. With `unavailableReason` it is `aria-disabled` and shows the
 * reason beneath the label: it stays focusable (arrow-key navigation and the
 * focus-first-item-on-open rule need that) but selecting it does nothing.
 */
function SessionMenuItem({
  label,
  danger = false,
  unavailableReason,
  onSelect,
}: {
  readonly label: string;
  readonly danger?: boolean;
  readonly unavailableReason?: string | undefined;
  readonly onSelect: () => void;
}): React.ReactElement {
  const labelId = useId();
  const reasonId = useId();
  return (
    <button
      type="button"
      role="menuitem"
      tabIndex={-1}
      aria-disabled={unavailableReason != null || undefined}
      aria-labelledby={unavailableReason != null ? labelId : undefined}
      aria-describedby={unavailableReason != null ? reasonId : undefined}
      onClick={unavailableReason != null ? undefined : onSelect}
      className={`block w-full cursor-pointer px-3 py-1.5 text-left text-sm transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 ${
        danger
          ? "text-rose hover:bg-[oklch(0.20_0.06_10/0.3)] focus:bg-[oklch(0.20_0.06_10/0.3)] focus-visible:outline-rose"
          : "hover:bg-border/50 focus:bg-border/50 focus-visible:outline-plasma"
      }`}
    >
      <span id={labelId}>{label}</span>
      {unavailableReason != null && (
        <span id={reasonId} className="block text-fg-dim text-xs">
          {unavailableReason}
        </span>
      )}
    </button>
  );
}
