import { StatusMark } from "#components/thread/StatusMark";
import { escapeForDisplay } from "#lib/display-escape";
import { clock, elapsed } from "#lib/recorder/clock";
import type { StatusKind } from "#lib/thread/status";
import type { ThreadRow } from "#lib/thread/threads";

/** How loud a row is: whose turn it is. The states that are not here rest. */
const TONES: Partial<Record<StatusKind, "bright" | "mid">> = {
  needs_you: "bright",
  failed: "bright",
  limited: "bright",
  finished: "bright",
  working: "mid",
  waiting: "mid",
  queued: "mid",
};

/**
 * How long a state has lasted; empty where nothing says since when. A silent thread says since when,
 * because a length would read as work.
 */
function age(status: ThreadRow["status"], now: number): string {
  const { kind, since } = status;
  if (kind === "silent") return `Since ${clock(since)}`;
  return kind === "working" && !status.sinceKnown ? "" : elapsed(now - since);
}

/** One thread on one line: its mark, its title and its age. A list with room for it says under them what it asks. */
export function RailRow({
  row,
  now,
  current,
  tabbable,
  unread,
  asks,
  onOpen,
}: {
  readonly row: ThreadRow;
  readonly now: number;
  readonly current: boolean;
  /** The rail is one Tab stop: true for one row. */
  readonly tabbable: boolean;
  /** The log is not read yet, and only it knows this thread's state. */
  readonly unread: boolean;
  readonly asks?: React.ReactNode;
  readonly onOpen: (id: string) => void;
}): React.ReactElement {
  const { id, family, status, unheard } = row;
  const title = escapeForDisplay(row.title);
  // What a child of it asks is known, whatever is not known of the thread itself.
  const known = !unread && (!unheard || family !== status.kind);
  return (
    <li>
      <button
        type="button"
        className="row"
        data-thread={id}
        data-tone={known ? TONES[family] : undefined}
        aria-current={current ? "page" : undefined}
        tabIndex={tabbable ? 0 : -1}
        onClick={() => onOpen(id)}
      >
        {known && <StatusMark kind={family} child={family !== status.kind} tip />}
        <span className="row-title" dir="auto" title={title}>
          {title}
        </span>
        <span className="row-age">
          {unread ? "Not Read Yet" : unheard ? "Not Read" : age(status, now)}
        </span>
        {asks}
      </button>
    </li>
  );
}
