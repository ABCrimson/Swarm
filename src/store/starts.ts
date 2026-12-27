// The threads that are being started, by the box they were typed in. It
// outlives the page that starts them, so leaving it and coming back starts
// nothing twice.

import { create } from "zustand";
import { errorMessage } from "#lib/is-error";
import { AgentSpawnCommandError } from "#lib/tauri";
import { type NewThread, StartUnknownError, startThread } from "#lib/thread/actions";
import { type DraftKey, useCompose } from "#store/compose";

export interface Start {
  /** `unknown`: no answer came, and the thread may run or not. */
  readonly state: "starting" | "failed" | "unknown";
  /** As the server said it. */
  readonly why: string;
  /** Whether a terminal without an agent was left behind. */
  readonly left: boolean;
}

export const useStarts = create<{ readonly starts: ReadonlyMap<DraftKey, Start> }>()(() => ({
  starts: new Map(),
}));

function put(key: DraftKey, start: Start | null): void {
  useStarts.setState(({ starts }) => {
    const next = new Map(starts);
    if (start === null) next.delete(key);
    else next.set(key, start);
    return { starts: next };
  });
}

/**
 * Takes what the new thread was told as it was written out of what was never sent
 * to the thread that it goes on from: going on from that one again must not send it again.
 */
function isSentNow(key: DraftKey, prompt: string): void {
  const from = key.slice("new:".length);
  const { drafts, queues, setDraft, remove } = useCompose.getState();
  const told = (text: string): boolean => `\n\n${prompt}\n\n`.includes(`\n\n${text}\n\n`);
  for (const { id, text, sending } of queues.get(from)?.messages ?? []) {
    if (!sending && told(text)) remove(from, id);
  }
  const typed = drafts.get(`thread:${from}`)?.trim();
  if (typed !== undefined && told(typed)) setDraft(`thread:${from}`, "");
}

/**
 * Starts what stands in the box `key`, and empties the box once the thread runs.
 * Resolves with its id; with null when nothing was started, nobody can say, or
 * the box starts one already.
 */
export async function beginThread(key: DraftKey, request: NewThread): Promise<string | null> {
  if (useStarts.getState().starts.get(key)?.state === "starting") return null;
  put(key, { state: "starting", why: "", left: false });
  try {
    const id = await startThread(request);
    const { drafts, setDraft } = useCompose.getState();
    // Words that came in from another window since are not what was sent.
    if (drafts.get(key)?.trim() === request.prompt) setDraft(key, "");
    isSentNow(key, request.prompt);
    put(key, null);
    return id;
  } catch (error) {
    put(key, {
      state: error instanceof StartUnknownError ? "unknown" : "failed",
      why: errorMessage(error),
      left: error instanceof AgentSpawnCommandError && error.workerId !== null,
    });
    return null;
  }
}
