import { useEffect, useState } from "react";
import { pause, RETRY_WAITS_MS, readSessionList } from "#lib/agent-attach";
import { readWholeRequest } from "#lib/whole-request";
import { askSeq, type PermissionItem, useAgentSessionStore } from "#store/agent-sessions";

/** What a request still lacks, in the order it is fetched: each read needs the one before it. */
type Need = "seq" | "input";

/** Whether every part of a request is on this page, and what is being done about it. */
export type WholeRequest =
  | { readonly kind: "whole" }
  /** `retrying`: a read has failed before and Retry was pressed. */
  | { readonly kind: "loading"; readonly retrying: boolean }
  | { readonly kind: "failed"; readonly reason: string; readonly retry: () => void };

/** What a fetch came to. `absent`: it was looked for and is not there; `unread`: nobody could look. */
type Fetched = "found" | "absent" | "unread";

const REASONS: Readonly<Record<Need, Readonly<Record<Exclude<Fetched, "found">, string>>>> = {
  seq: {
    absent: "This Request Is Not In The Log Yet, So It Cannot Be Allowed.",
    unread: "The Session List Could Not Be Read, So This Request Cannot Be Allowed.",
  },
  input: {
    absent: "The Whole Request Could Not Be Read.",
    unread: "The Whole Request Could Not Be Read.",
  },
};

function needOf(item: PermissionItem): Need | null {
  if (item.state !== "pending" && item.state !== "answering") return null;
  if (askSeq(item) === null) return "seq";
  return item.inputTruncated === true ? "input" : null;
}

/**
 * Reads the list again until it names the request's seq, or no longer names
 * the request: a bounded number of tries, with growing waits. A read that
 * fails counts as one, and the last try says whether the list was read at all.
 */
async function findSeq(item: PermissionItem, signal: AbortSignal): Promise<Fetched> {
  const { workerId, requestId, turnId } = item.payload;
  let read = false;
  for (const wait of RETRY_WAITS_MS) {
    await pause(wait, signal);
    if (signal.aborted) return "unread";
    read = await readSessionList().catch((err: unknown) => {
      console.warn("useWholeRequest: the session list could not be read", err);
      return false;
    });
    const row = useAgentSessionStore
      .getState()
      .transcripts.get(workerId)
      ?.items.findLast(
        (candidate): candidate is PermissionItem =>
          candidate.kind === "permission" &&
          candidate.payload.requestId === requestId &&
          candidate.payload.turnId === turnId,
      );
    if (row === undefined || needOf(row) !== "seq") return "found";
  }
  return read ? "absent" : "unread";
}

/** Fetches what is missing into the store. Rejects when the log cannot be read. */
async function fetchNeed(need: Need, item: PermissionItem, signal: AbortSignal): Promise<Fetched> {
  if (need === "seq") return findSeq(item, signal);
  const seq = askSeq(item);
  if (seq === null) return "absent";
  const payload = await readWholeRequest(seq, item.payload);
  if (payload === null) return "absent";
  useAgentSessionStore.getState().completeRequest(seq, payload);
  return "found";
}

/**
 * Completes a waiting request that is not all here, and says whether it is:
 * the seq of a question the list named before the log had it, and an input the
 * server cut. Allow must stay off for anything but `whole`; Deny needs none of
 * it.
 */
export function useWholeRequest(item: PermissionItem): WholeRequest {
  const need = needOf(item);
  const [failed, setFailed] = useState<{ readonly need: Need; readonly reason: string } | null>(
    null,
  );
  const [tries, setTries] = useState(0);
  const { workerId, requestId, turnId } = item.payload;

  // biome-ignore lint/correctness/useExhaustiveDependencies: `tries` starts the read again; the row itself changes with every event and must not.
  useEffect(() => {
    if (need === null) return;
    const stop = new AbortController();
    void fetchNeed(need, item, stop.signal)
      .catch((err: unknown): Fetched => {
        console.warn(`useWholeRequest: reading the ${need} failed`, err);
        return "unread";
      })
      .then((fetched) => {
        if (fetched === "found" || stop.signal.aborted) return;
        setFailed({ need, reason: REASONS[need][fetched] });
      });
    return () => stop.abort();
  }, [workerId, requestId, turnId, need, tries]);

  if (need === null) return { kind: "whole" };
  if (failed?.need !== need) return { kind: "loading", retrying: tries > 0 };
  return {
    kind: "failed",
    reason: failed.reason,
    retry: () => {
      setFailed(null);
      setTries((count) => count + 1);
    },
  };
}
