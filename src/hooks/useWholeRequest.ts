import { useEffect, useState } from "react";
import { pause, RETRY_WAITS_MS, readSessionList } from "#lib/agent-attach";
import { SEVERAL_PATCHES } from "#lib/recorder/payload";
import { readPatchCall, readWholeRequest } from "#lib/whole-request";
import { askSeq, type PermissionItem, useAgentSessionStore } from "#store/agent-sessions";

/** What a request still lacks, in the order it is fetched: each read needs the one before it. */
type Need = "seq" | "input" | "patch";

/** Whether every part of a request is on this page, and what is being done about it. */
export type WholeRequest =
  | { readonly kind: "whole" }
  /** `retrying`: a read has failed before and Retry was pressed. */
  | { readonly kind: "loading"; readonly retrying: boolean }
  | { readonly kind: "failed"; readonly reason: string; readonly retry: () => void };

/** What a fetch came to. `absent`: it was looked for and is not there; `unread`: nobody could look; `several`: nothing tells which it is. */
type Fetched = "found" | "absent" | "unread" | "several";

const REASONS: Readonly<
  Record<Need, Readonly<Record<Exclude<Fetched, "found" | "several">, string>>>
> = {
  seq: {
    absent: "This Request Is Not In The Log Yet, So It Cannot Be Allowed.",
    unread: "The Session List Could Not Be Read, So This Request Cannot Be Allowed.",
  },
  input: {
    absent: "The Whole Request Could Not Be Read.",
    unread: "The Whole Request Could Not Be Read.",
  },
  patch: {
    absent: "The File Changes Could Not Be Found In The Log.",
    unread: "The File Changes Could Not Be Read.",
  },
};

function needOf(item: PermissionItem, patchMissing: boolean): Need | null {
  if (item.state !== "pending" && item.state !== "answering") return null;
  if (askSeq(item) === null) return "seq";
  if (item.inputTruncated === true) return "input";
  return patchMissing ? "patch" : null;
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
    if (row === undefined || needOf(row, false) !== "seq") return "found";
  }
  return read ? "absent" : "unread";
}

/** Fetches what is missing into the store. Rejects when the log cannot be read. */
async function fetchNeed(need: Need, item: PermissionItem, signal: AbortSignal): Promise<Fetched> {
  if (need === "seq") return findSeq(item, signal);
  const seq = askSeq(item);
  if (seq === null) return "absent";
  const { completeRequest, addPatchCall } = useAgentSessionStore.getState();
  if (need === "input") {
    const payload = await readWholeRequest(seq, item.payload);
    if (payload === null) return "absent";
    completeRequest(seq, payload);
    return "found";
  }
  const { input } = item.payload;
  const itemId =
    typeof input === "object" && input !== null && "itemId" in input ? input.itemId : undefined;
  const call = typeof itemId === "string" ? await readPatchCall(seq, item.payload, itemId) : null;
  if (call === null) return "absent";
  if (call === "several") return call;
  addPatchCall(call.seq, call.payload);
  return "found";
}

/**
 * Completes a waiting request that is not all here, and says whether it is:
 * the seq of a question the list named before the log had it, an input the
 * server cut, and the patch of a file change (`patchMissing`). Allow must stay
 * off for anything but `whole`; Deny needs none of it.
 */
export function useWholeRequest(item: PermissionItem, patchMissing: boolean): WholeRequest {
  const need = needOf(item, patchMissing);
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
        const reason = fetched === "several" ? `${SEVERAL_PATCHES}.` : REASONS[need][fetched];
        setFailed({ need, reason });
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
