import { Fragment, useDeferredValue, useId, useRef, useState } from "react";
import { Button } from "#components/ui/Button";
import { Input } from "#components/ui/Input";
import { useNow } from "#hooks/useNow";
import { escapeForDisplay } from "#lib/display-escape";
import { pluralize } from "#lib/format";
import { clock } from "#lib/recorder/clock";
import { useSessionStore } from "#store/sessions";
import type { Session } from "#store/types";
import { dateName, dayOf } from "./day.ts";

interface HistorySearchProps {
  readonly onResultSelect: (sessionId: string) => void;
}

interface DateRange {
  /** Inclusive start day, `yyyy-mm-dd` (a native date input's value), or `""`. */
  readonly from: string;
  /** Inclusive end day, `yyyy-mm-dd`, or `""`. */
  readonly to: string;
}

const changedAt = ({ updatedAt }: Session): number => Date.parse(updatedAt);

/** The orders the hits can have. */
const ORDERS = new Map<string, (a: Session, b: Session) => number>([
  ["Newest First", (a, b) => changedAt(b) - changedAt(a)],
  ["Oldest First", (a, b) => changedAt(a) - changedAt(b)],
  ["Name", (a, b) => a.name.localeCompare(b.name)],
]);

/** Whether `session` matches a lowercased, trimmed `query` by name, tag or description. */
function matchesQuery(session: Session, query: string): boolean {
  if (query === "") return true;
  return (
    session.name.toLowerCase().includes(query) ||
    (session.metadata?.tags?.some((tag) => tag.toLowerCase().includes(query)) ?? false) ||
    (session.metadata?.description?.toLowerCase().includes(query) ?? false)
  );
}

/**
 * A date input's value as a day, or `undefined` when it is empty or not a
 * day Temporal can read. A native date input accepts a 5+-digit year such as
 * `20261-01-01`, which Temporal rejects (it wants `+020261-01-01`).
 */
function toDay(value: string): Temporal.PlainDate | undefined {
  if (value === "") return undefined;
  try {
    return Temporal.PlainDate.from(value);
  } catch {
    return undefined;
  }
}

/**
 * Whether `session` was last updated within the inclusive `range` (whole
 * days, local time). An empty or unreadable bound is ignored.
 */
function withinRange(session: Session, range: DateRange): boolean {
  const from = toDay(range.from);
  const to = toDay(range.to);
  if (from === undefined && to === undefined) return true;
  const day = dayOf(session.updatedAt);
  if (from !== undefined && Temporal.PlainDate.compare(day, from) < 0) return false;
  if (to !== undefined && Temporal.PlainDate.compare(day, to) > 0) return false;
  return true;
}

/** `text`, in its own direction, with every case-insensitive occurrence of `query` wrapped in `<mark>`. */
function Highlighted({ text: raw, query }: { readonly text: string; readonly query: string }) {
  // Matching runs on the escaped text, so the highlighted spans are exactly what is shown.
  const text = escapeForDisplay(raw);
  if (query === "") return <bdi>{text}</bdi>;
  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  for (const { 0: match, index } of text.matchAll(
    new RegExp(RegExp.escape(escapeForDisplay(query)), "gi"),
  )) {
    nodes.push(text.slice(cursor, index), <mark key={index}>{match}</mark>);
    cursor = index + match.length;
  }
  nodes.push(text.slice(cursor));
  return <bdi>{nodes}</bdi>;
}

/**
 * Session history search: a case-insensitive substring match over each
 * session's name, tags and description, plus an inclusive date range on
 * its last update. Every occurrence of the query is marked in a hit, and the
 * tags that matched are shown, so a hit always shows why it is one.
 *
 * The query filters through `useDeferredValue`: typing stays responsive
 * and the (synchronous, in-memory) filter re-runs at lower priority — no
 * debounce timer to manage.
 */
export function HistorySearch({ onResultSelect }: HistorySearchProps): React.ReactElement {
  const sessions = useSessionStore((s) => s.sessions);
  const [query, setQuery] = useState("");
  const [dateRange, setDateRange] = useState<DateRange>({ from: "", to: "" });
  const deferredQuery = useDeferredValue(query.trim().toLowerCase());
  const [order, setOrder] = useState("Newest First");
  const id = useId();
  // For the year, which a date of this one leaves out.
  const now = useNow(60_000);
  // Clear Dates unmounts once both dates are empty; focus moves to From first so it never drops to <body>.
  const fromInputRef = useRef<HTMLInputElement>(null);

  const filtering = deferredQuery !== "" || dateRange.from !== "" || dateRange.to !== "";
  const results = sessions
    .values()
    .filter((session) => matchesQuery(session, deferredQuery) && withinRange(session, dateRange))
    .toArray()
    .sort(ORDERS.get(order));

  return (
    <>
      <search className="search-fields">
        <Input
          type="search"
          aria-label="Search Sessions"
          placeholder="Name, Tag Or Description"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <div>
          <label htmlFor={`${id}-from`}>From</label>
          <Input
            ref={fromInputRef}
            id={`${id}-from`}
            type="date"
            value={dateRange.from}
            max={dateRange.to || "9999-12-31"}
            onChange={(e) => setDateRange((prev) => ({ ...prev, from: e.target.value }))}
          />
        </div>
        <div>
          <label htmlFor={`${id}-to`}>To</label>
          <Input
            id={`${id}-to`}
            type="date"
            value={dateRange.to}
            min={dateRange.from || undefined}
            max="9999-12-31"
            onChange={(e) => setDateRange((prev) => ({ ...prev, to: e.target.value }))}
          />
        </div>
        <div>
          <label htmlFor={`${id}-order`}>Sort By</label>
          <select
            id={`${id}-order`}
            className="swarm-input"
            value={order}
            onChange={(e) => setOrder(e.target.value)}
          >
            {[...ORDERS.keys()].map((name) => (
              <option key={name}>{name}</option>
            ))}
          </select>
        </div>
      </search>

      {filtering && (
        <section aria-label="Search Results">
          <div className="hits-head">
            <p role="status">{pluralize("Result", results.length)}</p>
            {(dateRange.from !== "" || dateRange.to !== "") && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setDateRange({ from: "", to: "" });
                  fromInputRef.current?.focus();
                }}
              >
                Clear Dates
              </Button>
            )}
          </div>
          {results.length === 0 ? (
            <p className="hits-none">No Matching Sessions Found.</p>
          ) : (
            <ul className="lines">
              {results.map((session) => (
                <li key={session.id} className="session">
                  <Hit
                    session={session}
                    query={deferredQuery}
                    now={now}
                    onSelect={onResultSelect}
                  />
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </>
  );
}

function Hit({
  session,
  query,
  now,
  onSelect,
}: {
  readonly session: Session;
  readonly query: string;
  readonly now: number;
  readonly onSelect: (id: string) => void;
}): React.ReactElement {
  const description = session.metadata?.description ?? "";
  const tags =
    query === ""
      ? []
      : (session.metadata?.tags ?? []).filter((tag) => tag.toLowerCase().includes(query));
  const at = changedAt(session);
  return (
    <button type="button" className="session-use" onClick={() => onSelect(session.id)}>
      <span className="hit-words">
        <span className="line-title">
          <Highlighted text={session.name} query={query} />
        </span>
        {description !== "" && (
          <span className="line-note">
            <Highlighted text={description} query={query} />
          </span>
        )}
        {tags.length > 0 && (
          <span className="line-note">
            {"Tagged "}
            {tags.map((tag, index) => (
              <Fragment key={tag}>
                {index > 0 && ", "}
                <Highlighted text={tag} query={query} />
              </Fragment>
            ))}
          </span>
        )}
      </span>
      <time className="line-end" dateTime={session.updatedAt}>
        {`${dateName(at, now)}, ${clock(at)}`}
      </time>
    </button>
  );
}
