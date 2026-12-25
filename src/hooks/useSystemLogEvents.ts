import { useEffect } from "react";
import { toast } from "sonner";
import * as z from "zod";
import { escapeForDisplay } from "#lib/display-escape";
import { onEvent } from "#lib/event-bus";
import type { EventPayload } from "#lib/event-payloads";
import { startupNotices } from "#lib/tauri";
import { LOG_LEVELS, useLogStore } from "#store/logs";

/** An unknown backend level is shown as `info` rather than dropped. */
const LevelSchema = z.enum(LOG_LEVELS).catch("info");
const SOURCE = "backend";

/**
 * Adds one backend log to the store, unless it is there already: a startup
 * notice can arrive both as a live event and in the pull, in either order,
 * with the same timestamp and message.
 */
function record({ timestamp, level, message, target }: EventPayload<"system_log">): void {
  const { entries, addEntry } = useLogStore.getState();
  const seen = entries.some(
    (e) => e.source === SOURCE && e.timestamp === timestamp && e.message === message,
  );
  if (seen) return;
  addEntry({
    timestamp,
    level: LevelSchema.parse(level),
    source: SOURCE,
    message,
    metadata: { target },
  });
}

/**
 * Global `system_log` subscription: every backend log envelope becomes a
 * `backend` entry in the Logs page's store.
 *
 * `#lib/event-bus` has already validated the payload against the backend's
 * `SystemLogPayload`; this hook only maps the level.
 *
 * Must be called exactly once at the app root level, alongside
 * `useWorkerEvents`.
 */
export function useSystemLogEvents(): void {
  useEffect(() => onEvent("system_log", ({ payload }) => record(payload)), []);
}

/**
 * Pulls the backend's startup notices once (e.g. the worktree-isolation
 * probe's warning when git is missing or too old), because `system_log`
 * events are never replayed. App calls it after `connectEventBus()`
 * resolves: a notice is stored before its event is emitted, so with the
 * backend subscription in place none falls between the two. An error-level
 * notice (saved sessions that could not be read) is shown as a toast too.
 */
export function pullStartupNotices(): Promise<void> {
  return startupNotices().then(
    (notices) => {
      for (const notice of notices) {
        record(notice);
        // Work may be missing (sessions the backend could not read), so an
        // error also shows outside the Logs page; a repeat replaces it.
        if (notice.level === "error") {
          toast.error(escapeForDisplay(notice.message), {
            id: `startup-notice-${notice.target}`,
          });
        }
      }
    },
    (err: unknown) => {
      console.error("useSystemLogEvents: could not read the startup notices", err);
    },
  );
}
