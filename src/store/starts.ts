// The threads that are being started, by the box they were typed in. It
// outlives the page that starts them, so leaving it and coming back starts
// nothing twice.

import * as z from "zod";
import { create } from "zustand";
import { errorMessage } from "#lib/is-error";
import { PAGE_ID, pageLives } from "#lib/page-lock";
import { pageKeys, pageRead, pageWrite } from "#lib/page-store";
import { AgentSpawnCommandError } from "#lib/tauri";
import { type NewThread, StartUnknownError, startThread } from "#lib/thread/actions";
import { type DraftKey, holds, isDraftKey, useCompose } from "#store/compose";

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

/** What a page starts from the box `<draft>`, until it knows how that ended: a page that is reloaded meanwhile never hears it. */
const START = "swarm.start.";
const NoteSchema = z.object({ owner: z.string(), prompt: z.string() });

function noteOf(key: DraftKey): z.output<typeof NoteSchema> | null {
  try {
    return NoteSchema.parse(JSON.parse(pageRead(START + key) ?? "null"));
  } catch {
    return null;
  }
}

/** Says of each start whose page is gone that nobody knows how it ended, for as long as its text stands in the box. */
export async function recallStarts(): Promise<void> {
  for (const name of pageKeys(START)) {
    const key = name.slice(START.length);
    if (!isDraftKey(key)) continue;
    const note = noteOf(key);
    if (note !== null && (await pageLives(note.owner))) continue;
    // It may have been started anew while the windows were asked.
    if (useStarts.getState().starts.has(key)) continue;
    const stands = useCompose.getState().drafts.get(key)?.trim() === note?.prompt;
    if (note !== null && stands) put(key, { state: "unknown", why: "", left: false });
    else pageWrite(START + key, null);
  }
}

/**
 * Takes what the new thread was told as it was written out of what was never sent
 * to the thread that it goes on from: going on from that one again must not send it again.
 */
function isSentNow(key: DraftKey, prompt: string): void {
  const from = key.slice("new:".length);
  const { drafts, queues, setDraft, remove } = useCompose.getState();
  for (const { id, text, sending } of queues.get(from)?.messages ?? []) {
    if (!sending && holds(prompt, text)) remove(from, id);
  }
  const typed = drafts.get(`thread:${from}`)?.trim();
  if (typed !== undefined && holds(prompt, typed)) setDraft(`thread:${from}`, "");
}

/**
 * Starts what stands in the box `key`, and empties the box once the thread runs.
 * Resolves with its id; with null when nothing was started, nobody can say, or
 * the box starts one already.
 */
export async function beginThread(key: DraftKey, request: NewThread): Promise<string | null> {
  if (useStarts.getState().starts.get(key)?.state === "starting") return null;
  put(key, { state: "starting", why: "", left: false });
  pageWrite(START + key, JSON.stringify({ owner: PAGE_ID, prompt: request.prompt }));
  try {
    const id = await startThread(request);
    const { drafts, setDraft } = useCompose.getState();
    // Words that came in from another window since are not what was sent.
    if (drafts.get(key)?.trim() === request.prompt) setDraft(key, "");
    isSentNow(key, request.prompt);
    put(key, null);
    pageWrite(START + key, null);
    return id;
  } catch (error) {
    const unknown = error instanceof StartUnknownError;
    if (!unknown) pageWrite(START + key, null);
    put(key, {
      state: unknown ? "unknown" : "failed",
      why: errorMessage(error),
      left: error instanceof AgentSpawnCommandError && error.workerId !== null,
    });
    return null;
  }
}
