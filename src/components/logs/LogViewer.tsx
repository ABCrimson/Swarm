import "./logs.css";

import { useResizeObserver } from "@crimson_dev/use-resize-observer";
import type { CSSProperties } from "react";
import { useDeferredValue, useLayoutEffect, useRef, useState } from "react";
import { LogFilter } from "#components/logs/LogFilter";
import { Button } from "#components/ui/Button";
import { EmptyState } from "#components/ui/EmptyState";
import type { PillTone } from "#components/ui/Pill";
import { Pill } from "#components/ui/Pill";
import { escapeForDisplay } from "#lib/display-escape";
import type { LogEntry, LogLevel } from "#store/logs";
import { LOG_LEVEL_LABEL, LOG_LEVELS, useLogStore } from "#store/logs";

const LEVEL_TONE: Record<LogLevel, PillTone> = {
  debug: "neutral",
  info: "info",
  warn: "warning",
  error: "danger",
};

/** Row height for the virtualized list, in px. */
export const LOG_ROW_HEIGHT = 28;
/** Overscan buffer rows rendered above and below the viewport. */
export const LOG_OVERSCAN = 10;

/** Formats an epoch-ms timestamp as local wall-clock `HH:MM:SS.mmm`. */
function formatTimestamp(ts: number): string {
  return Temporal.Instant.fromEpochMilliseconds(ts)
    .toZonedDateTimeISO(Temporal.Now.timeZoneId())
    .toPlainTime()
    .toString({ smallestUnit: "millisecond" });
}

/** A message as a row shows it (escaped) and its lower case, which the search matches. */
interface ShownMessage {
  readonly text: string;
  readonly lower: string;
}

/** Escaped once per entry: entries are immutable, and an entry trimmed from the log drops its copy. */
const shownMessages = new WeakMap<LogEntry, ShownMessage>();

function shownMessage(entry: LogEntry): ShownMessage {
  let shown = shownMessages.get(entry);
  if (shown === undefined) {
    const text = escapeForDisplay(entry.message);
    shown = { text, lower: text.toLowerCase() };
    shownMessages.set(entry, shown);
  }
  return shown;
}

/**
 * The lower-case forms a query matches the shown text in: as typed, so a
 * value copied from a row (a doubled backslash, an escape such as
 * backslash-n) finds it,
 * and escaped, so the real characters (a single backslash, a pasted control
 * character) find it too. Empty for an empty query.
 */
function queryForms(query: string): readonly string[] {
  if (query === "") return [];
  return [...new Set([query.toLowerCase(), escapeForDisplay(query).toLowerCase()])];
}

/** Wraps the earliest match of any of `forms` in the shown text in a `<mark>`. */
function highlightText(shown: ShownMessage, forms: readonly string[]): React.ReactNode {
  let idx = -1;
  let length = 0;
  for (const form of forms) {
    const at = shown.lower.indexOf(form);
    if (at !== -1 && (idx === -1 || at < idx)) {
      idx = at;
      length = form.length;
    }
  }
  const { text } = shown;
  if (idx === -1) return text;

  return (
    <>
      {text.slice(0, idx)}
      <mark className="log-row__match">{text.slice(idx, idx + length)}</mark>
      {text.slice(idx + length)}
    </>
  );
}

/**
 * Virtualized log list with level/source filters, text search with
 * highlighting, and auto-scroll that follows new entries while the view
 * is at the bottom and pauses as soon as the user scrolls up.
 *
 * Typing stays urgent: filtering and highlighting read a
 * `useDeferredValue` copy of the query, so a long log re-filters as an
 * interruptible background render instead of on every keystroke.
 */
export function LogViewer(): React.ReactElement {
  const entries = useLogStore((s) => s.entries);
  const sources = useLogStore((s) => s.sources);
  const clear = useLogStore((s) => s.clear);

  const [activeLevels, setActiveLevels] = useState<ReadonlySet<LogLevel>>(
    () => new Set(LOG_LEVELS),
  );
  const [selectedSource, setSelectedSource] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const deferredQuery = useDeferredValue(searchQuery);
  const [autoScroll, setAutoScroll] = useState(true);
  // The first row in view, not the raw offset: the window only moves when a
  // row boundary is crossed, and React skips the commit for an equal state.
  const [firstRow, setFirstRow] = useState(0);

  const containerRef = useRef<HTMLDivElement>(null);
  const { height: containerHeight = 0 } = useResizeObserver({
    ref: containerRef,
    box: "content-box",
  });

  // The search matches the text a row shows, so what is on screen is what is found and marked.
  const forms = queryForms(deferredQuery);
  const filteredEntries = entries.filter(
    (entry) =>
      activeLevels.has(entry.level) &&
      (selectedSource === null || entry.source === selectedSource) &&
      (forms.length === 0 || forms.some((form) => shownMessage(entry).lower.includes(form))),
  );
  // The newest visible entry — at the retention cap the list length stops
  // changing while its tail still advances, so this (not the length) is
  // what tells the follow effect that something new arrived.
  const newestId = filteredEntries.at(-1)?.id;

  // Follow the tail: a layout effect, so the jump lands before paint
  // instead of flashing the previous scroll position for a frame.
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (autoScroll && el && newestId !== undefined) el.scrollTop = el.scrollHeight;
  }, [autoScroll, newestId]);

  const handleScroll = (): void => {
    const el = containerRef.current;
    if (!el) return;
    setFirstRow(Math.floor(el.scrollTop / LOG_ROW_HEIGHT));
    // Anything more than two rows above the bottom counts as the user
    // having scrolled away; content growing below fires no scroll event.
    setAutoScroll(el.scrollHeight - el.scrollTop - el.clientHeight < LOG_ROW_HEIGHT * 2);
  };

  const startIndex = Math.max(0, firstRow - LOG_OVERSCAN);
  const endIndex = Math.min(
    filteredEntries.length,
    firstRow + Math.ceil(containerHeight / LOG_ROW_HEIGHT) + 1 + LOG_OVERSCAN,
  );
  const visibleEntries = filteredEntries.slice(startIndex, endIndex);

  return (
    <div className="log-viewer">
      <LogFilter
        activeLevels={activeLevels}
        // Set.prototype.symmetricDifference toggles membership in one step.
        onToggleLevel={(level) =>
          setActiveLevels((prev) => prev.symmetricDifference(new Set([level])))
        }
        sources={sources}
        selectedSource={selectedSource}
        onSelectSource={setSelectedSource}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        onClear={clear}
      />

      {!autoScroll && filteredEntries.length > 0 && (
        <Button
          variant="secondary"
          size="sm"
          className="log-viewer__resume"
          onClick={() => {
            setAutoScroll(true);
            // This button unmounts once following resumes; keep keyboard focus in the log.
            containerRef.current?.focus();
          }}
        >
          Resume Auto-Scroll
        </Button>
      )}

      <div
        ref={containerRef}
        role="log"
        aria-label="Log Entries"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be keyboard-focusable so it can be scrolled without a mouse (WCAG 2.1.1).
        tabIndex={0}
        className="log-viewer__scroll scroll-area"
        onScroll={handleScroll}
      >
        <div
          className="log-viewer__track h-(--log-track-height)"
          style={
            {
              "--log-track-height": `${filteredEntries.length * LOG_ROW_HEIGHT}px`,
              "--log-row-height": `${LOG_ROW_HEIGHT}px`,
            } as CSSProperties
          }
        >
          <div
            className="log-viewer__window top-(--log-window-top)"
            style={{ "--log-window-top": `${startIndex * LOG_ROW_HEIGHT}px` } as CSSProperties}
          >
            {visibleEntries.map((entry) => (
              <LogRow key={entry.id} entry={entry} forms={forms} />
            ))}
          </div>
        </div>

        {filteredEntries.length === 0 && (
          <div className="log-viewer__empty">
            <EmptyState
              title={
                entries.length === 0 ? "No Log Entries Yet" : "No Entries Match Current Filters"
              }
              body={
                entries.length === 0
                  ? "Workers And The App Write Here As They Run"
                  : "Clear A Level Or The Search To See More"
              }
            />
          </div>
        )}
      </div>
    </div>
  );
}

function LogRow({
  entry,
  forms,
}: {
  readonly entry: LogEntry;
  readonly forms: readonly string[];
}): React.ReactElement {
  const message = shownMessage(entry);
  return (
    <div className="log-row h-(--log-row-height)">
      <time
        className="log-row__time"
        dateTime={Temporal.Instant.fromEpochMilliseconds(entry.timestamp).toString()}
      >
        {formatTimestamp(entry.timestamp)}
      </time>
      <Pill
        tone={LEVEL_TONE[entry.level]}
        size="sm"
        className="log-row__level font-mono tracking-[0.04em]"
      >
        {LOG_LEVEL_LABEL[entry.level]}
      </Pill>
      <span className="log-row__source">{entry.source}</span>
      <span className="log-row__message" title={message.text}>
        {highlightText(message, forms)}
      </span>
    </div>
  );
}
