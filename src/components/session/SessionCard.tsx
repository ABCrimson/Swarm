import { useRef, useState } from "react";
import { Menu } from "#components/ui/Menu";
import { escapeForDisplay } from "#lib/display-escape";
import { pluralize } from "#lib/format";
import { clock } from "#lib/recorder/clock";
import { DESKTOP_ONLY_REASON, hasCapability } from "#lib/tauri";
import type { Session } from "#store/types";
import { useWorkerStore } from "#store/workers";

interface SessionCardProps {
  readonly session: Session;
  /** Whether new threads join it. */
  readonly isActive: boolean;
  readonly onActivate: (id: string) => void;
  readonly onSnapshot: (id: string) => void;
  readonly onExportMarkdown: (id: string) => void;
  readonly onExportJson: (id: string) => void;
  readonly onCreateTemplate: (id: string) => void;
  readonly onDelete: (id: string) => void;
}

/**
 * One session as a line of its day: a button that uses it, with the time it
 * was last changed, its name, how many of its threads are there and its tags,
 * and a button that opens its menu. A right-click on the line opens the same
 * menu, as do the menu key and Shift+F10 where the engine raises `contextmenu`
 * for them (Chromium does; Playwright's WebKit on Windows and Linux does not).
 *
 * What a build cannot do stays in the menu, with the reason.
 */
export function SessionCard({
  session,
  isActive,
  onActivate,
  onSnapshot,
  onExportMarkdown,
  onExportJson,
  onCreateTemplate,
  onDelete,
}: SessionCardProps): React.ReactElement {
  const moreRef = useRef<HTMLButtonElement>(null);
  /** The menu that is asked for: a second right-click asks for another, whose first entry has the focus. */
  const [menu, setMenu] = useState<{
    readonly nth: number;
    readonly source: HTMLElement;
    readonly held: boolean;
  } | null>(null);
  // `session.workerIds` can name threads that are gone: the pruning after a
  // `worker_killed` is a round trip, and best effort. The count is of those in
  // the live store; as a number, so output of a thread draws no line again.
  const threads = useWorkerStore((s) =>
    session.workerIds.reduce((count, id) => (s.workers.has(id) ? count + 1 : count), 0),
  );
  const openMenu = (held: boolean): void => {
    const source = moreRef.current;
    if (source !== null) setMenu((last) => ({ nth: (last?.nth ?? 0) + 1, source, held }));
  };

  const { id, updatedAt } = session;
  const tags = session.metadata?.tags ?? [];
  const label = `Actions For Session "${escapeForDisplay(session.name)}"`;
  const files = hasCapability("workspaceBrowsing") ? undefined : DESKTOP_ONLY_REASON;
  const stores = hasCapability("localStores") ? undefined : DESKTOP_ONLY_REASON;
  return (
    <>
      <button
        type="button"
        className="session-use"
        aria-current={isActive || undefined}
        onClick={() => onActivate(id)}
        onContextMenu={(event) => {
          event.preventDefault();
          openMenu(event.buttons !== 0);
        }}
      >
        <time dateTime={updatedAt}>{clock(Date.parse(updatedAt))}</time>
        <span className="session-words">
          <span className="line-title">
            <bdi>{escapeForDisplay(session.name)}</bdi>
          </span>
          <span className="line-note">{pluralize("Thread", threads)}</span>
          {tags.length > 0 && (
            <span className="line-note">
              <bdi>{tags.map((tag) => escapeForDisplay(tag)).join(", ")}</bdi>
            </span>
          )}
        </span>
        {isActive && <span className="line-end">In Use</span>}
      </button>
      <button
        ref={moreRef}
        type="button"
        className="line-more"
        aria-haspopup="menu"
        aria-expanded={menu !== null}
        aria-label={label}
        onClick={() => openMenu(false)}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M3.5 8h.01M8 8h.01M12.5 8h.01" />
        </svg>
      </button>
      {menu !== null && (
        <Menu
          key={menu.nth}
          label={label}
          source={menu.source}
          held={menu.held}
          onClose={() => setMenu((now) => (now?.nth === menu.nth ? null : now))}
          groups={[
            [
              {
                label: "Use This Session",
                why: isActive ? "New Threads Join It Already" : undefined,
                run: () => onActivate(id),
              },
              { label: "Take A Snapshot", why: stores, run: () => onSnapshot(id) },
            ],
            [
              { label: "Export As Markdown", why: files, run: () => onExportMarkdown(id) },
              { label: "Export As JSON", why: files, run: () => onExportJson(id) },
              { label: "Save As Template", why: stores, run: () => onCreateTemplate(id) },
            ],
            [{ label: "Delete This Session", danger: true, run: () => onDelete(id) }],
          ]}
        />
      )}
    </>
  );
}
