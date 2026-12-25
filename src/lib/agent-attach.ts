/**
 * What a client that attaches late reads for itself. The events it missed are
 * not replayed, so the server's list says which sessions run, what each one is
 * doing and what it is asking.
 *
 * @module agent-attach
 */

import { toast } from "sonner";
import { listAgentSessions } from "#lib/tauri";
import { useAgentSessionStore } from "#store/agent-sessions";

/** The waits before each try after the first; five, as the event bus's backfill has. */
export const RETRY_WAITS_MS: readonly number[] = [250, 500, 1000, 2000, 4000];

/** Resolves after `ms`, or at once when `signal` aborts. */
export function pause(ms: number, signal: AbortSignal): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const done = (): void => {
    clearTimeout(timer);
    signal.removeEventListener("abort", done);
    resolve();
  };
  const timer = setTimeout(done, ms);
  if (signal.aborted) done();
  else signal.addEventListener("abort", done);
  return promise;
}

let reading: Promise<boolean> | null = null;

/** The one toast that says the list could not be read; any answer takes it away. */
const UNREAD_TOAST = "agent-list-unread";

/**
 * Reads the server's session list into the store; `true` once it is there.
 * Calls that overlap share one read. A server without the command changes
 * nothing and gives `false`; a failed read rejects.
 */
export function readSessionList(): Promise<boolean> {
  reading ??= listAgentSessions()
    .then((list) => {
      toast.dismiss(UNREAD_TOAST);
      if (list !== null) useAgentSessionStore.getState().hydrate(list);
      return list !== null;
    })
    .finally(() => {
      reading = null;
    });
  return reading;
}

/**
 * Reads the list for a client that has just attached, trying again while it
 * fails. When no try succeeds a toast says so and offers another round: without
 * the list the page looks as if no agent ran and none were asking.
 */
export async function attachSessions(signal: AbortSignal): Promise<void> {
  for (const wait of [0, ...RETRY_WAITS_MS]) {
    if (wait > 0) await pause(wait, signal);
    if (signal.aborted) return;
    try {
      await readSessionList();
      return;
    } catch (err) {
      console.warn("agent-attach: the session list could not be read", err);
    }
  }
  toast.error("Running Agents Could Not Be Read", {
    id: UNREAD_TOAST,
    description: "An Agent May Be Waiting For An Answer That Is Not Shown Here.",
    duration: Number.POSITIVE_INFINITY,
    action: { label: "Retry", onClick: () => void attachSessions(signal) },
  });
}
