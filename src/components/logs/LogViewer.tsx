import "./logs.css";

import { useResizeObserver } from "@crimson_dev/use-resize-observer";
import { useAtomValue } from "jotai";
import { useDeferredValue, useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { countEntries, LogFilter } from "#components/logs/LogFilter";
import { Button } from "#components/ui/Button";
import { CodeText, MAX_MARKED_RUNS } from "#components/ui/CodeText";
import { EmptyState } from "#components/ui/EmptyState";
import { type SpelledText, spellInvisibleInRow } from "#lib/display-escape";
import type { LogEntry, LogLevel } from "#store/logs";
import { LOG_LEVEL_LABEL, LOG_LEVELS, useLogStore } from "#store/logs";
import { oneColumnAtom } from "#store/ui";

/** Row height for the virtualized list, in px. */
export const LOG_ROW_HEIGHT = 24;
/** The same in one column, where the message has a line of its own. */
const TALL_ROW_HEIGHT = 44;
/** Overscan buffer rows rendered above and below the viewport. */
export const LOG_OVERSCAN = 10;

/** Formats an epoch-ms timestamp as local wall-clock `HH:MM:SS.mmm`. */
function formatTimestamp(ts: number): string {
  return Temporal.Instant.fromEpochMilliseconds(ts)
    .toZonedDateTimeISO(Temporal.Now.timeZoneId())
    .toPlainTime()
    .toString({ smallestUnit: "millisecond" });
}

/** Spelled once per entry: entries are immutable, and an entry trimmed from the log drops its copy. */
const shownMessages = new WeakMap<LogEntry, SpelledText>();

/**
 * The message as a row shows it (`spellInvisibleInRow`: one line, every
 * invisible character spelled, backslashes single), whose text the search
 * matches and marks.
 */
function shownMessage(entry: LogEntry): SpelledText {
  let shown = shownMessages.get(entry);
  if (shown === undefined) {
    shown = spellInvisibleInRow(entry.message);
    shownMessages.set(entry, shown);
  }
  return shown;
}

/**
 * A case-insensitive pattern for the forms a query matches the shown text in:
 * as typed, so a value copied from a row (a path with its single backslashes,
 * an escape such as backslash-n) finds it, and spelled, so the real characters
 * (a pasted control character) find it too. It matches the shown text
 * itself, and Unicode case-insensitive matching folds each code point to
 * one, so a match's offsets are offsets into what the row shows even where a
 * lower-case form is longer (U+0130). `null` for an empty query.
 */
function queryPattern(query: string): RegExp | null {
  if (query === "") return null;
  const forms = [...new Set([query, spellInvisibleInRow(query).text])];
  return new RegExp(forms.map((form) => RegExp.escape(form)).join("|"), "iv");
}

/** The code units `[start, end)` of `shown`, with the parts of its runs that fall inside them, measured from `start`. */
function slice(shown: SpelledText, start: number, end: number): SpelledText {
  return {
    text: shown.text.slice(start, end),
    runs: shown.runs
      .filter((run) => run.start < end && run.end > start)
      .map((run) => ({
        start: Math.max(run.start, start) - start,
        end: Math.min(run.end, end) - start,
        codePoint: run.codePoint,
      })),
  };
}

/**
 * The shown text with each spelled run marked (`CodeText`) and the earliest
 * match of `pattern` wrapped in a `<mark>`. The text is cut at the match's
 * bounds and at every run's, so a run the match cuts becomes marked pieces
 * inside and outside the `<mark>`, each titled with the run's character.
 * A row is one line, so its pieces share one budget: only the row's first
 * `MAX_MARKED_RUNS` runs are marked, wherever the match falls (a run the
 * match cuts is still one run, drawn as two or three marked pieces), and
 * every later run stays spelled, unmarked.
 */
function highlightText(shown: SpelledText, pattern: RegExp | null): React.ReactNode {
  const marked: SpelledText =
    shown.runs.length > MAX_MARKED_RUNS
      ? { text: shown.text, runs: shown.runs.slice(0, MAX_MARKED_RUNS) }
      : shown;
  const match = pattern?.exec(marked.text);
  if (!match) return <CodeText text={marked} />;
  const end = match.index + match[0].length;
  return (
    <>
      <CodeText text={slice(marked, 0, match.index)} />
      <mark className="log-row__match">
        <CodeText text={slice(marked, match.index, end)} />
      </mark>
      <CodeText text={slice(marked, end, marked.text.length)} />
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
  const rowHeight = useAtomValue(oneColumnAtom) ? TALL_ROW_HEIGHT : LOG_ROW_HEIGHT;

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
  const pattern = queryPattern(deferredQuery);
  const filteredEntries = entries.filter(
    (entry) =>
      activeLevels.has(entry.level) &&
      (selectedSource === null || entry.source === selectedSource) &&
      (pattern === null || pattern.test(shownMessage(entry).text)),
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

  // Rows of another height: the same one stays at the top, or the newest at the foot.
  const lastRowHeight = useRef(rowHeight);
  useLayoutEffect(() => {
    if (lastRowHeight.current === rowHeight) return;
    lastRowHeight.current = rowHeight;
    const el = containerRef.current;
    if (el) el.scrollTop = autoScroll ? el.scrollHeight : firstRow * rowHeight;
  }, [autoScroll, firstRow, rowHeight]);

  const handleScroll = (): void => {
    const el = containerRef.current;
    if (!el) return;
    setFirstRow(Math.floor(el.scrollTop / rowHeight));
    // Anything more than two rows above the bottom counts as the user
    // having scrolled away; content growing below fires no scroll event.
    setAutoScroll(el.scrollHeight - el.scrollTop - el.clientHeight < rowHeight * 2);
  };

  const startIndex = Math.max(0, firstRow - LOG_OVERSCAN);
  const endIndex = Math.min(
    filteredEntries.length,
    firstRow + Math.ceil(containerHeight / rowHeight) + 1 + LOG_OVERSCAN,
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
        count={entries.length}
        onClear={() => {
          const undo = clear();
          // The cleared store lists no sources, so a kept selection would filter invisibly.
          setSelectedSource(null);
          // The button has nothing left to clear and is at rest: the focus goes to the log.
          containerRef.current?.focus({ preventScroll: true });
          toast(`${countEntries(entries.length)} Cleared`, {
            action: {
              label: "Undo",
              onClick: () => {
                undo();
                // The toast goes, and its button with it.
                containerRef.current?.focus({ preventScroll: true });
              },
            },
          });
        }}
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
          style={{
            "--log-track-height": `${filteredEntries.length * rowHeight}px`,
            "--log-row-height": `${rowHeight}px`,
          }}
        >
          <div
            className="log-viewer__window top-(--log-window-top)"
            style={{ "--log-window-top": `${startIndex * rowHeight}px` }}
          >
            {visibleEntries.map((entry) => (
              <LogRow key={entry.id} entry={entry} pattern={pattern} />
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
                  ? "Threads And The App Write Here As They Run"
                  : "Turn On More Levels, Choose All Sources Or Clear The Search To See More"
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
  pattern,
}: {
  readonly entry: LogEntry;
  readonly pattern: RegExp | null;
}): React.ReactElement {
  const message = shownMessage(entry);
  return (
    <div className="log-row h-(--log-row-height)" data-level={entry.level}>
      <time
        className="log-row__time"
        dateTime={Temporal.Instant.fromEpochMilliseconds(entry.timestamp).toString()}
      >
        {formatTimestamp(entry.timestamp)}
      </time>
      <span className="log-row__level">{LOG_LEVEL_LABEL[entry.level]}</span>
      <span className="log-row__source">{entry.source}</span>
      <span className="log-row__message" title={message.text}>
        {highlightText(message, pattern)}
      </span>
    </div>
  );
}
