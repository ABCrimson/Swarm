import { Button } from "#components/ui/Button";
import { SEGMENT_LIST_CLASS, SEGMENT_TAB_CLASS } from "#components/ui/Tabs";
import type { LogLevel } from "#store/logs";
import { LOG_LEVEL_LABEL, LOG_LEVELS } from "#store/logs";

/** Props for the log filter toolbar. */
interface LogFilterProps {
  /** Currently active log levels. */
  readonly activeLevels: ReadonlySet<LogLevel>;
  /** Toggle a log level on/off. */
  readonly onToggleLevel: (level: LogLevel) => void;
  /** All known log sources. */
  readonly sources: ReadonlySet<string>;
  /** Currently selected source filter, or null for all. */
  readonly selectedSource: string | null;
  /** Set the source filter. */
  readonly onSelectSource: (source: string | null) => void;
  /** Current search query text (controlled — LogViewer defers the filtering, not the input). */
  readonly searchQuery: string;
  /** Update the search query. */
  readonly onSearchChange: (query: string) => void;
  /** How many entries the log holds. */
  readonly count: number;
  /** Clear all of them. */
  readonly onClear: () => void;
}

const GROUPED = new Intl.NumberFormat("en-US");

/** "1 Entry", "1,204 Entries". */
export function countEntries(count: number): string {
  return `${GROUPED.format(count)} ${count === 1 ? "Entry" : "Entries"}`;
}

/** The filter of the log in one line: its levels, each on or off, a source, a search, and Clear. */
export function LogFilter({
  activeLevels,
  onToggleLevel,
  sources,
  selectedSource,
  onSelectSource,
  searchQuery,
  onSearchChange,
  count,
  onClear,
}: LogFilterProps): React.ReactElement {
  return (
    <search className="log-filter">
      <div className={SEGMENT_LIST_CLASS}>
        {LOG_LEVELS.map((level) => (
          <button
            key={level}
            type="button"
            className={SEGMENT_TAB_CLASS}
            data-label={LOG_LEVEL_LABEL[level]}
            aria-pressed={activeLevels.has(level)}
            onClick={() => onToggleLevel(level)}
          >
            {LOG_LEVEL_LABEL[level]}
          </button>
        ))}
      </div>

      <select
        className="swarm-input log-filter__source"
        value={selectedSource ?? ""}
        onChange={(e) => onSelectSource(e.target.value === "" ? null : e.target.value)}
        aria-label="Filter By Source"
      >
        <option value="">All Sources</option>
        {[...sources].sort().map((source) => (
          <option key={source} value={source}>
            {source}
          </option>
        ))}
      </select>

      <input
        type="search"
        className="swarm-input log-filter__search"
        placeholder="Search Logs…"
        value={searchQuery}
        onChange={(e) => onSearchChange(e.target.value)}
        aria-label="Search Log Messages"
      />

      <Button
        variant="secondary"
        size="sm"
        className="log-filter__clear"
        disabled={count === 0}
        onClick={onClear}
      >
        {count === 0 ? "Clear" : `Clear ${countEntries(count)}`}
      </Button>
    </search>
  );
}
