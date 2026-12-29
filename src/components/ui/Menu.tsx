import "#styles/menu.css";
import { Fragment, useEffect, useEffectEvent, useId, useRef } from "react";
import { openContextMenu } from "#lib/context-menu";

export interface MenuEntry {
  readonly label: string;
  /** The key that does the same, as it is drawn on the right. */
  readonly hint?: string | undefined;
  /** For an entry that is on or off. */
  readonly checked?: boolean | undefined;
  /** Why it does nothing now. It is drawn, it takes the focus, and it says so. */
  readonly why?: string | undefined;
  readonly danger?: boolean | undefined;
  readonly run: () => void;
}

const ITEMS = '[role^="menuitem"]';

/** The entry that a menu key leads to from the one at `index`; null for any other key. */
function entryAfter(key: string, index: number, count: number): number | null {
  switch (key) {
    case "ArrowDown":
      return (index + 1) % count;
    case "ArrowUp":
      return (index - 1 + count) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

/**
 * A menu at `source`, open for as long as it is mounted: mount it to open it,
 * and take it away in `onClose`. A native `popover="auto"`, so the platform
 * gives the top layer, light dismiss and Escape. The focus goes back to `source`. `held`: it was
 * asked for by a press of the right button that is still down (`openContextMenu`).
 */
export function Menu({
  label,
  groups,
  source,
  anchor = source,
  held = false,
  onClose,
}: {
  readonly label: string;
  /** A line stands between two groups. */
  readonly groups: readonly (readonly MenuEntry[])[];
  readonly source: HTMLElement;
  /** What it stands beside, where that is not `source`. */
  readonly anchor?: HTMLElement | null;
  readonly held?: boolean;
  /** Once it has closed, for whatever reason, or was never opened. */
  readonly onClose: () => void;
}): React.ReactElement {
  const menuRef = useRef<HTMLDivElement>(null);
  const id = useId();
  const name = `--menu-${id.replaceAll(/[^\w-]/g, "")}`;
  const closed = useEffectEvent(onClose);

  useEffect(() => {
    const menu = menuRef.current;
    if (menu === null) return;
    anchor?.style.setProperty("anchor-name", name);
    const cancel = openContextMenu(
      held,
      () => {
        menu.showPopover({ source });
        menu.querySelector<HTMLElement>(ITEMS)?.focus();
      },
      { onCancel: () => closed() },
    );
    return () => {
      cancel();
      anchor?.style.removeProperty("anchor-name");
      if (menu.matches(":popover-open")) menu.hidePopover();
    };
  }, [source, held, anchor, name]);

  const hide = (): void => menuRef.current?.hidePopover();
  return (
    <div
      ref={menuRef}
      popover="auto"
      role="menu"
      aria-label={label}
      tabIndex={-1}
      className="menu"
      style={{ positionAnchor: name }}
      onToggle={(event) => {
        if (event.newState !== "closed") return;
        const { activeElement: at, body } = document;
        // Not from whatever an entry opened, or a press outside went to.
        if (at === body || event.currentTarget.contains(at)) source.focus({ preventScroll: true });
        onClose();
      }}
      onKeyDown={(event) => {
        // The Enter that opened it, or that ran an entry, is still down, and would click on.
        if (event.repeat && event.key === "Enter") {
          event.preventDefault();
          return;
        }
        if (event.key === "Tab") {
          hide();
          return;
        }
        const items = [...event.currentTarget.querySelectorAll<HTMLElement>(ITEMS)];
        const at = items.findIndex((item) => item.matches(":focus"));
        const next = entryAfter(event.key, at, items.length);
        if (next === null) return;
        event.preventDefault();
        items[next]?.focus();
      }}
    >
      {groups.map((group, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a group has no other name, and the groups of one menu do not move
        <Fragment key={index}>
          {index > 0 && <hr />}
          {group.map(({ label: entry, hint, checked, why, danger, run }) => (
            <button
              key={entry}
              type="button"
              {...(checked === undefined
                ? { role: "menuitem" }
                : { role: "menuitemcheckbox", "aria-checked": checked })}
              aria-disabled={why !== undefined}
              tabIndex={-1}
              className="menu-item"
              data-danger={danger === true ? "" : undefined}
              onClick={() => {
                if (why !== undefined) return;
                // Closed first: the focus is back before what is run may move it.
                hide();
                run();
              }}
            >
              <span>
                {entry}
                {why !== undefined && <span className="menu-why">{why}</span>}
              </span>
              {hint !== undefined && (
                <span className="menu-key" aria-hidden="true">
                  {hint}
                </span>
              )}
            </button>
          ))}
        </Fragment>
      ))}
    </div>
  );
}
