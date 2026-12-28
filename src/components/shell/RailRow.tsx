import { useEffect, useRef, useState } from "react";
import { StatusMark } from "#components/thread/StatusMark";
import { useRecorderFeed } from "#hooks/useRecorderFeed";
import { escapeForDisplay } from "#lib/display-escape";
import { pluralize } from "#lib/format";
import { clock, elapsed } from "#lib/recorder/clock";
import { appLog } from "#lib/recorder/feed";
import { spokenLabel } from "#lib/recorder/marks";
import type { ToolCall, Turn } from "#lib/recorder/recording";
import { callName, callRow, dollars } from "#lib/recorder/words";
import { heardKind, lastHeard, type StatusKind } from "#lib/thread/status";
import type { ThreadRow } from "#lib/thread/threads";
import { useLostAt } from "#store/link";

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

/** The states that end by what only the server can say. */
const GOES_ON: ReadonlySet<StatusKind> = new Set(["needs_you", "queued"]);

/**
 * How long a state has lasted, in the words of its row; empty where nothing says since when.
 * `heardAt`: when the server was heard last, while it is away (`useLostAt`).
 * `unread`: the log is not read yet, and only it knows this thread's state.
 */
export function ageOf(row: ThreadRow, now: number, heardAt: number | null, unread = false): string {
  if (unread) return "Not Read Yet";
  if (row.unheard) return "Not Read";
  const status = lastHeard(row.status, heardAt);
  const { kind, since } = status;
  // It ended before what is loaded.
  if (since === 0) return "";
  // A length would read as work.
  if (kind === "silent" || (heardAt !== null && GOES_ON.has(kind))) return `Since ${clock(since)}`;
  return status.kind === "working" && !status.sinceKnown ? "" : elapsed(now - since);
}

/** One function for every render: another one would select what is typed again. */
const takeOver = (input: HTMLInputElement | null): void => {
  input?.focus();
  input?.select();
};

/** The title of a thread, to be changed. What is typed is kept when the field is left. */
export function TitleField({
  title,
  onDone,
}: {
  readonly title: string;
  /** `typed` is null when nothing is to be changed. `stay`: a key ended it, and the focus goes back to the row. */
  readonly onDone: (typed: string | null, stay: boolean) => void;
}): React.ReactElement {
  // What the field began with: its thread may get another name while it is open. A field of one
  // line drops the breaks, and that alone changes no title.
  const [line] = useState(() => title.replaceAll(/[\r\n]+/g, " "));
  const done = useRef(false);
  const end = (typed: string, stay: boolean): void => {
    // The field leaves when it is done, and a field that leaves is blurred once more.
    if (done.current) return;
    done.current = true;
    onDone(typed === line ? null : typed, stay);
  };
  return (
    <input
      className="row-rename"
      aria-label="Title"
      dir="auto"
      defaultValue={line}
      ref={takeOver}
      onBlur={({ currentTarget }) => end(currentTarget.value, false)}
      onKeyDown={(event) => {
        const { key, currentTarget, nativeEvent } = event;
        if (nativeEvent.isComposing || nativeEvent.keyCode === 229) return;
        if (key !== "Enter" && key !== "Escape") return;
        // The rest of this press goes to whatever has the focus next, and would click it.
        event.preventDefault();
        end(key === "Enter" ? currentTarget.value : line, true);
      }}
    />
  );
}

/** What the server's own names for a branch begin with. */
const OWN_BRANCH = /^swarm\//;

/** What a call did, by itself: of a script the line that a step's row shows (`callRow`), and how many others there are. */
function Did({ call, root }: { readonly call: ToolCall; readonly root: string | null }) {
  const { words, quote, more } = callRow(call.name, call.input, root);
  const rest = pluralize("More Line", more);
  return (
    <span className="row-did">
      <span dir="auto">{words === "Running" && quote !== null ? quote : callName(call, root)}</span>
      {more > 0 && (
        <>
          <span aria-hidden="true" title={rest}>{`+${more}`}</span>
          <span className="sr-only">{rest}</span>
        </>
      )}
    </span>
  );
}

/**
 * What a thread did last, its branch and its cost: each only where the log says it. `asked`: its question
 * stands under the row, which is what it did last.
 */
function RowNote({
  row,
  asked,
}: {
  readonly row: ThreadRow;
  readonly asked: boolean;
}): React.ReactElement | null {
  const { recording } = useRecorderFeed(appLog).state;
  const lane = recording?.lanes.get(row.id);
  /** What a turn did last: its call, or the word for one that only spoke. */
  const didIn = ({ calls, said, ...turn }: Turn): ToolCall | string | null =>
    calls.at(-1) ?? (said.length > 0 ? spokenLabel(turn) : null);
  const last = lane?.turns.findLast((turn) => didIn(turn) !== null);
  const did = asked || last === undefined ? null : didIn(last);
  const spent = lane?.money.at(-1)?.dollars ?? 0;
  // What was spent before the part that is loaded is not in the sum.
  const more = lane?.spawn === null ? "+" : "";
  if (did === null && row.branch === null && spent === 0) return null;
  return (
    <span className="row-note">
      {typeof did === "string" ? (
        <span>{did}</span>
      ) : (
        did !== null && <Did call={did} root={lane?.root ?? null} />
      )}
      {row.branch !== null && (
        <span dir="auto">{escapeForDisplay(row.branch.replace(OWN_BRANCH, ""))}</span>
      )}
      {spent > 0 && <span className="row-cost">{`${dollars(spent)}${more}`}</span>}
    </span>
  );
}

/** Asks for the name of the thread `id` once its row `line` is in view, until the answer is called. */
function askForName(id: string, line: Element, lastSeq: number): () => void {
  const named = new AbortController();
  import("#lib/thread/names").then(
    ({ lookForName }) => lookForName(id, line, lastSeq, named.signal),
    (error: unknown) => console.error("RailRow: could not load what names a thread", error),
  );
  return () => named.abort();
}

/**
 * One thread on one line: its mark, its title and its age. A list with room for it says under them what it
 * asks (`asks`), and the rail puts the question itself there (`children`), beside the button and not in it.
 */
export function RailRow({
  row,
  age,
  current,
  tabbable,
  unread,
  asks,
  project = null,
  dense = false,
  asked = false,
  digit = null,
  hasMenu = false,
  away = null,
  onOpen,
  onMenu,
  onRenamed,
  children,
}: {
  readonly row: ThreadRow;
  /** In words (`ageOf`): a row whose words are the same is not drawn anew when a second passes. */
  readonly age: string;
  readonly current: boolean;
  /** The rail is one Tab stop: true for one row. */
  readonly tabbable: boolean;
  /** The log is not read yet, and only it knows this thread's state. */
  readonly unread: boolean;
  readonly asks?: React.ReactNode;
  /** The name of its folder, safe to draw; null where that tells no thread from another. */
  readonly project?: string | null;
  /** A second line, with what it did last. */
  readonly dense?: boolean;
  /** Its question stands under it. */
  readonly asked?: boolean;
  /** The key that opens it, while the keys are shown. */
  readonly digit?: number | null;
  /** Whether its menu is open. */
  readonly hasMenu?: boolean;
  /** What a person did to it, where no group says that: "Settled". It is as quiet then as one that rests. */
  readonly away?: string | null;
  readonly onOpen: (id: string) => void;
  /** Asks for its menu at `source`; `held` while the button that asks for it is still down. A row without it has none. */
  readonly onMenu?: ((source: HTMLElement, held: boolean) => void) | undefined;
  /** Its title is being changed: a field stands in the row's place. */
  readonly onRenamed?: ((typed: string | null, stay: boolean) => void) | undefined;
  readonly children?: React.ReactNode;
}): React.ReactElement {
  const { id, status, unheard } = row;
  const lineRef = useRef<HTMLLIElement>(null);
  // It began before the loaded log, which would have named it.
  const isInLog = row.titleFrom === "log";
  const { lastSeq } = row;
  useEffect(() => {
    if (isInLog && lineRef.current !== null) return askForName(id, lineRef.current, lastSeq);
    return undefined;
  }, [id, isInLog, lastSeq]);
  const isAway = useLostAt() !== null;
  const family = heardKind(row.family, isAway);
  const own = heardKind(status.kind, isAway);
  const title = escapeForDisplay(row.title);
  // What a child of it asks is known, whatever is not known of the thread itself.
  const known = !unread && (!unheard || row.family !== status.kind);
  const tab = tabbable ? 0 : -1;
  return (
    // The field of a title is no row, and the digits count it as one.
    <li ref={lineRef} data-row={id}>
      {onRenamed !== undefined ? (
        <TitleField title={row.title} onDone={onRenamed} />
      ) : (
        <div className="row-line">
          <button
            type="button"
            className="row"
            data-thread={id}
            data-tone={known && away === null ? TONES[family] : undefined}
            aria-current={current ? "page" : undefined}
            tabIndex={tab}
            onClick={() => onOpen(id)}
            onContextMenu={(event) => {
              if (onMenu === undefined) return;
              event.preventDefault();
              onMenu(event.currentTarget, event.buttons !== 0);
            }}
          >
            {known && <StatusMark kind={family} child={family !== own} tip />}
            <span className="row-title" dir="auto" title={title}>
              {title}
            </span>
            {row.facts.pinned && (
              <svg className="row-pin icon" viewBox="0 0 16 16" role="img" aria-label="Pinned">
                <path d="M6 2.5h4l-.5 4 2 2.5h-7l2-2.5zM8 9v4.5" />
              </svg>
            )}
            {project !== null && (
              <span className="row-project" dir="auto">
                {project}
              </span>
            )}
            {away !== null && <span className="row-away">{away}</span>}
            <span className="row-age">{age}</span>
            {/* Not heard: a digit on every row would drown the list. */}
            {digit !== null && (
              <span className="row-digit" aria-hidden="true">
                {digit}
              </span>
            )}
            {dense && <RowNote row={row} asked={asked} />}
            {asks}
          </button>
          {onMenu !== undefined && (
            <button
              type="button"
              className="row-menu"
              aria-label="Thread Menu"
              aria-haspopup="menu"
              aria-expanded={hasMenu}
              tabIndex={tab}
              onClick={({ currentTarget }) => onMenu(currentTarget, false)}
            >
              <svg className="icon" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M3.5 8h.01M8 8h.01M12.5 8h.01" />
              </svg>
            </button>
          )}
        </div>
      )}
      {children}
    </li>
  );
}
