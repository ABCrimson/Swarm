// What a person does to a thread from anywhere in the shell, each with its way
// back. None of them touches the agent: putting a thread away changes where its
// row stands and nothing else.

import type { TrustTier } from "#lib/agent-events";
import { nameInSentence } from "#lib/display-escape";
import { errorMessage } from "#lib/is-error";
import { mayHaveArrived } from "#lib/lost-reply";
import { newId } from "#lib/new-id";
import { agentSpawn } from "#lib/tauri";
import { nameOf } from "#lib/thread/name";
import type { AgentProvider } from "#lib/thread/providers";
import { asksUnder, isAsleep, isPutAway, newestOf } from "#lib/thread/rail";
import type { StatusKind } from "#lib/thread/status";
import type { ThreadRow } from "#lib/thread/threads";
import { sendFailed, sendNow, stacked, useCompose } from "#store/compose";
import { useNotices } from "#store/notices";
import { useThreadFacts } from "#store/thread-facts";

/** Why a thread cannot be put away, by what it does. */
const BUSY: Partial<Record<StatusKind, string>> = {
  needs_you: "It Waits For Your Answer",
  working: "It Is Working",
  waiting: "It Waits For Its Sub-Agents",
  queued: "A Message Is Queued",
};

type Rows = ReadonlyMap<string, ThreadRow>;

const named = ({ title }: ThreadRow): string => nameInSentence(title);
const say = (text: string, undo?: () => void): void => useNotices.getState().say(text, undo);

/** Who asks: the thread itself, or one that stands under it. */
const whoAsks = (row: ThreadRow, rows: Rows): string | undefined => {
  if (row.status.kind !== "needs_you" && asksUnder(row, rows)) {
    return "A Sub-Agent Waits For Your Answer";
  }
  return row.family === "needs_you" ? BUSY.needs_you : undefined;
};

/** Changes the thread's facts and says so. `back` runs after an undo, for what else the caller changed. */
function put(
  row: ThreadRow,
  change: Parameters<ReturnType<typeof useThreadFacts.getState>["update"]>[1],
  words: string,
  back?: () => void,
): void {
  const undo = useThreadFacts.getState().update(row.id, change);
  say(`${words}: ${named(row)}`, () => {
    undo();
    back?.();
  });
}

/**
 * Puts a thread away, or brings it back. A thread that works, asks or has a
 * message to send stays, and the notice says why. One that was put away and stands
 * in the list again for a sub-agent is put away anew. `rows` are all threads, as
 * they are now. Returns whether it did it.
 */
export function settle(row: ThreadRow, rows: Rows, back?: () => void): boolean {
  if (isPutAway(row, rows)) {
    put(row, { settledAt: null }, "Brought Back", back);
    return true;
  }
  const why =
    whoAsks(row, rows) ??
    BUSY[row.family] ??
    (useCompose.getState().queues.has(row.id) ? BUSY.queued : undefined);
  if (why !== undefined) {
    say(`${named(row)} Cannot Be Settled. ${why}`);
    return false;
  }
  const settledAt = Math.max(Date.now(), newestOf(row, rows).at);
  put(row, { settledAt, pinned: false, snoozedUntil: null }, "Settled", back);
  return true;
}

/** Tomorrow at nine, on the clock of the wall. */
export function tomorrow(now: number): number {
  const at = new Date(now);
  return new Date(at.getFullYear(), at.getMonth(), at.getDate() + 1, 9).getTime();
}

/** Puts a thread to sleep until tomorrow, or wakes it. A thread that asks stays. `rows` as in `settle`. Returns whether it did it. */
export function snooze(row: ThreadRow, rows: Rows, back?: () => void): boolean {
  const now = Date.now();
  if (isAsleep(row, rows, now)) {
    put(row, { snoozedUntil: null }, "Woken", back);
    return true;
  }
  const why = whoAsks(row, rows);
  if (why !== undefined) {
    say(`${named(row)} Cannot Be Snoozed. ${why}`);
    return false;
  }
  // Only what fails from here on wakes it.
  const { seq } = newestOf(row, rows);
  const change = { snoozedUntil: tomorrow(now), settledAt: null, seenSeq: seq, seenAt: now };
  put(row, change, "Snoozed Until Tomorrow, 09:00", back);
  return true;
}

/** Keeps a thread at the head of its group, or lets it go. */
export function pin(row: ThreadRow): void {
  if (row.facts.pinned) put(row, { pinned: false }, "Unpinned");
  else put(row, { pinned: true, settledAt: null }, "Pinned");
}

/** Gives a thread a title of its own; an empty one gives it back its worker's name. */
export function rename(row: ThreadRow, typed: string): void {
  const title = typed.trim() === "" ? null : typed.trim();
  if (title === row.facts.title || title === row.title) return;
  put(row, { title }, "Renamed");
}

/**
 * Says once of which threads somebody did more in another browser, so that what was done here was not kept.
 * A window that nobody sees waits with it, and so does one whose notice can still be undone: what that one
 * did was kept.
 */
export function sayWhatGaveWay(rows: Rows): void {
  const { gaveWay } = useThreadFacts.getState();
  const told = [...gaveWay].flatMap(([id, what]) => {
    const row = rows.get(id);
    return row === undefined ? [] : [{ id, what, name: named(row) }];
  });
  const [first] = told;
  if (first === undefined || document.visibilityState !== "visible") return;
  if (useNotices.getState().notice?.undo != null) return;
  const ids = new Set(told.map(({ id }) => id));
  useThreadFacts.setState({ gaveWay: new Map([...gaveWay].filter(([id]) => !ids.has(id))) });
  const names = told.map(({ name }) => name);
  if (names.length > 3) names.splice(2, Infinity, `${names.length - 2} More`);
  const which =
    names.length === 1
      ? `${first.name} Was ${first.what}`
      : `${names.slice(0, -1).join(", ")} And ${names.at(-1)} Were Changed`;
  say(`${which} Elsewhere Meanwhile, So What You Did Was Not Kept`);
}

export interface NewThread {
  /** The folder it works in: a repository's top level, or any folder; null for the home folder. */
  readonly project: string | null;
  readonly place: "worktree" | "checkout";
  readonly provider: AgentProvider;
  /** Null runs the provider's own default. */
  readonly model: string | null;
  readonly tier: TrustTier;
  readonly prompt: string;
}

/** What an ended thread leaves for the one that goes on from it. */
export interface LeftOver {
  /** What it was asked last; null when that was not recorded. */
  readonly request: string | null;
  /** Whether only the beginning of that was. */
  readonly isCut: boolean;
  /** What was written to it and never went out. */
  readonly unsent: readonly string[];
}

/** What the box of a new thread begins with when it goes on from another: all of it is there to be read and changed. */
export function goOnText({
  request,
  isCut,
  unsent,
  branch,
}: LeftOver & { readonly branch: string | null }): string {
  const where = branch === null ? "" : `The work so far is on the branch ${branch}.`;
  const cut = isCut ? "The message above is only the beginning of what was written." : "";
  // A message that was refused after it was recorded stands in both.
  const more = unsent.filter((text) => text !== request);
  return stacked(request ?? "", cut, ...more, where);
}

/** Nobody can say whether the thread was started, so nothing may start it again by itself. */
export class StartUnknownError extends Error {}

/**
 * Starts an agent and gives it its first message. Resolves with the thread's id
 * once it runs; a first message that is then refused stands in its box, with the
 * reason. Rejects when no thread was started, or when nobody can say.
 */
export async function startThread(request: NewThread): Promise<string> {
  const { project, place, provider, model, tier, prompt } = request;
  const where =
    project === null
      ? {}
      : place === "worktree"
        ? { repoRoot: project }
        : { cwd: project, isolation: "none" as const };
  let id: string | null;
  try {
    id = await agentSpawn({ name: nameOf(prompt), ...where }, provider, model ?? undefined, tier);
  } catch (error) {
    if (mayHaveArrived(error)) {
      throw new StartUnknownError(errorMessage(error), { cause: error });
    }
    throw error;
  }
  if (id === null) throw new Error("No Backend Transport Available");
  const message = newId();
  sendNow(id, prompt, message).catch((error: unknown) => {
    sendFailed(id, message, prompt, error);
  });
  return id;
}
