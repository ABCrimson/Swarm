// ── Centralized Log Store ────────────────────────────
// Bounded, immutable in-memory log (newest last), which `LogViewer` shows on Diagnostics and on the classic Logs page.

import { create } from "zustand";
import { DEFAULT_APP_SETTINGS } from "#store/ui";

/** Severity level for a log entry. */
export type LogLevel = "debug" | "info" | "warn" | "error";

/** Every level, in severity order — the filter's toggles stand in this order. */
export const LOG_LEVELS: readonly LogLevel[] = ["debug", "info", "warn", "error"];

/** The word for each level, in the log and in its filter. */
export const LOG_LEVEL_LABEL: Readonly<Record<LogLevel, string>> = {
  debug: "Debug",
  info: "Info",
  warn: "Warn",
  error: "Error",
};

/** A single structured log entry. */
export interface LogEntry {
  readonly id: string;
  readonly timestamp: number;
  readonly level: LogLevel;
  /** Who logged it: "backend" (`system_log` events), "react" (render errors) or "particles" (why the particle background is off). */
  readonly source: string;
  readonly message: string;
  readonly metadata?: Record<string, unknown>;
}

/** State slice for the log store. */
interface LogStoreState {
  readonly entries: readonly LogEntry[];
  /** Every source seen since the last {@link LogStoreActions.clear}, for the source filter. */
  readonly sources: ReadonlySet<string>;
  /** Live retention cap — driven by the Log Retention setting via useSettingsBridge. */
  readonly maxEntries: number;
}

/** Mutation actions for the log store. */
interface LogStoreActions {
  /** Append an entry, dropping the oldest ones beyond {@link LogStoreState.maxEntries}. */
  readonly addEntry: (entry: Omit<LogEntry, "id">) => void;
  /** Remove all log entries and reset sources. What it returns puts them back, before those that came since; a second call of that does nothing. */
  readonly clear: () => () => void;
  /** Update the retention cap, trimming existing entries if it shrank. */
  readonly setMaxEntries: (max: number) => void;
}

/** The number of the newest entry: `crypto.randomUUID` is missing in a page that came over plain http. */
let last = 0;

/** The trailing `max` entries of `entries` (none when `max <= 0`). */
function keepLast(entries: readonly LogEntry[], max: number): readonly LogEntry[] {
  if (max <= 0) return [];
  return entries.length > max ? entries.slice(entries.length - max) : entries;
}

/**
 * Zustand store for centralized log aggregation.
 *
 * Entries are an immutable array (newest last) capped at `maxEntries`, so
 * every append is one O(n) copy — cheap at the Settings maximum and what
 * lets `LogViewer` (and the React Compiler) key derived work on the
 * array's identity. The `sources` set is copied only when a new source
 * appears.
 */
export const useLogStore = create<LogStoreState & LogStoreActions>()((set, get) => ({
  entries: [],
  sources: new Set<string>(),
  maxEntries: DEFAULT_APP_SETTINGS.logMaxEntries,

  addEntry(entry) {
    set((state) => ({
      entries:
        state.maxEntries > 0
          ? [...keepLast(state.entries, state.maxEntries - 1), { ...entry, id: `${++last}` }]
          : [],
      sources: state.sources.has(entry.source)
        ? state.sources
        : new Set(state.sources).add(entry.source),
    }));
  },

  clear() {
    const { entries, sources } = get();
    set({ entries: [], sources: new Set<string>() });
    let undone = false;
    return () => {
      if (undone) return;
      undone = true;
      set((state) => ({
        // By number: what an earlier Clear took may come back after what a later one did.
        entries: keepLast(
          [...entries, ...state.entries].sort((a, b) => Number(a.id) - Number(b.id)),
          state.maxEntries,
        ),
        sources: sources.union(state.sources),
      }));
    };
  },

  setMaxEntries(max) {
    set((state) => ({ maxEntries: max, entries: keepLast(state.entries, max) }));
  },
}));
