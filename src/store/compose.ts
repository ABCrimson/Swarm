// What was typed and did not go out yet: the draft of each message box, and the
// queue of each thread.
//
// A queue rests in this browser and not on the server. One window sends it, the
// one that `owner` names, one message at a time, each after the turn before it
// ended well. Nothing that was not certainly refused is ever sent again by itself.

import * as z from "zod";
import { create } from "zustand";
import { errorMessage, isError } from "#lib/is-error";
import { newId, PAGE_ID, pageLives, withPageLock } from "#lib/page-lock";
import { pageKeys, pageRead, pageStoreTakes, pageWrite } from "#lib/page-store";
import type { Recording } from "#lib/recorder/recording";
import { agentCancel, agentSendTurn } from "#lib/tauri";
import { isOutcomeUnknown } from "#lib/transport";
import { useAgentSessionStore } from "#store/agent-sessions";
import { useWorkerStore } from "#store/workers";

export type DraftKey = `thread:${string}` | `new:${string}` | `ship:${string}`;

const DRAFT = "swarm.draft.";
const QUEUE = "swarm.queue.";
/** What is typed is written this often, and when the window goes. */
const WRITE_AFTER_MS = 400;
/** A window that is gone tells nobody, so the others are asked again after this long. */
const ASK_AGAIN_MS = 5000;

const MessageSchema = z.object({
  id: z.string(),
  text: z.string(),
  /** When it was written. */
  at: z.number(),
  /** It was handed over, and nobody has said yet whether it arrived. */
  sending: z.boolean().catch(true),
  /** A person asked for this one, whatever holds the queue. */
  now: z.boolean().catch(false),
});
export type QueuedMessage = Readonly<z.output<typeof MessageSchema>>;

const StoredSchema = z.object({
  /** The window that sends it. */
  owner: z.string(),
  why: z.string().nullable().catch(null),
  /** What else holds it while `why` is a doubt that the log may end. */
  also: z.string().nullable().catch(null),
  messages: z.array(MessageSchema),
});
type Stored = Readonly<z.output<typeof StoredSchema>>;

export interface ThreadQueue {
  readonly messages: readonly QueuedMessage[];
  /**
   * Null while it goes on by itself. `restored`: the window that wrote it is
   * gone, or nobody can tell. `failed`: `why` says what stopped it. A held queue
   * waits for a word.
   */
  readonly held: "restored" | "failed" | null;
  readonly why: string | null;
}

interface Refusal {
  /** Why the newest refused message was not sent; null once the box was emptied. */
  readonly reason: string | null;
  /** The refused text that stands at the head of the draft, oldest message first. */
  readonly returned: string;
  /** The messages whose text came back to the draft. */
  readonly ids: ReadonlySet<string>;
}

interface Compose {
  readonly drafts: ReadonlyMap<DraftKey, string>;
  /** By thread. */
  readonly refusals: ReadonlyMap<string, Refusal>;
  readonly queues: ReadonlyMap<string, ThreadQueue>;
  /** False when this browser takes nothing: what is typed lasts as long as the window. */
  readonly keeps: boolean;
  readonly setDraft: (key: DraftKey, text: string) => void;
  /**
   * Gives a refused message back to the box of its thread, whatever is on screen
   * by then: above what was typed since, below one that was refused before it.
   */
  readonly giveBack: (thread: string, id: string, text: string, reason: string) => void;
  readonly enqueue: (thread: string, text: string) => void;
  /** False when the message has gone out meanwhile: the caller still has the text. */
  readonly edit: (thread: string, id: string, text: string) => boolean;
  /** Its undo puts the message back where it stood. */
  readonly remove: (thread: string, id: string) => () => void;
  /** The word that a held queue waits for: from here on this window sends it. A message that may have gone out must be decided on first. */
  readonly release: (thread: string) => void;
}

/** Whether the owner of a queue still runs, as far as it was asked; true for this window. */
const lives = new Map([[PAGE_ID, true]]);
/** The end of a turn that a queue was told of already, by thread. */
const accepted = new Map<string, string | null>();
/** The newest turn that this window saw run since, by thread. */
const ran = new Map<string, string>();
/** Why a queue waits when nobody can say whether a message arrived. */
const LOST = "No Answer Came. It May Have Gone Out Already";
/** Why it waits when the turn before is over, and its end has not come. It goes on by itself once that says "ok". */
const UNTOLD = "Nobody Has Said How The Turn Before It Ended";
/** Threads where this window sends, with the message that it has handed over; null before that. */
const going = new Map<string, string | null>();

function stored(thread: string): Stored | null {
  try {
    const parsed = StoredSchema.safeParse(JSON.parse(pageRead(QUEUE + thread) ?? "null"));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** A queue as it is shown and judged here. */
function viewOf({ owner, why, messages }: Stored): ThreadQueue {
  const held = why !== null ? "failed" : lives.get(owner) === true ? null : "restored";
  return { messages, held, why };
}

function showQueue(thread: string, queue: Stored | null): void {
  useCompose.setState(({ queues }) => {
    const next = new Map(queues);
    if (queue === null || queue.messages.length === 0) next.delete(thread);
    else next.set(thread, viewOf(queue));
    return { queues: next, keeps: pageStoreTakes() };
  });
}

/** What this window holds of a queue that its storage did not take, and the messages that the storage had then. */
const unkept = new Map<string, { readonly queue: Stored; readonly had: ReadonlySet<string> }>();

const idsOf = (queue: Stored | null): ReadonlySet<string> =>
  new Set(queue?.messages.map(({ id }) => id));

/**
 * The queue of `thread` as it stands now. What the storage did not take is laid
 * over what it holds. A message that has left the storage since went out or was
 * taken away there, and a window that lives and is named there still sends.
 */
function queueOf(thread: string): Stored | null {
  const now = stored(thread);
  const mine = unkept.get(thread);
  if (mine === undefined) return now;
  const { queue, had } = mine;
  const there = new Map(now?.messages.map((one) => [one.id, one]));
  const known = new Set([...had, ...idsOf(queue)]);
  const messages = queue.messages.flatMap((one) => {
    const theirs = there.get(one.id);
    if (theirs === undefined) return had.has(one.id) ? [] : [one];
    return [theirs.sending ? theirs : one];
  });
  return {
    owner: now === null ? PAGE_ID : lives.get(now.owner) === true ? now.owner : queue.owner,
    why: queue.why ?? now?.why ?? null,
    also: queue.also,
    messages: [...messages, ...[...there.values()].filter(({ id }) => !known.has(id))],
  };
}

/** What a queue waits for, in words, for when another window goes on with it; null when for nothing. */
const holdOf = ({ owner, why }: Stored): string | null =>
  why ?? (lives.get(owner) === true ? null : "It Was Written Before This Window Opened");

/** `queue` as this window goes on with it: what waited for a word before goes on waiting for it. */
const taken = (queue: Stored): Stored => ({
  ...queue,
  owner: PAGE_ID,
  why: holdOf(queue),
  also: queue.why === LOST ? holdOf({ ...queue, why: queue.also }) : null,
});

/** `queue` with a message that may have gone out. What held it before holds it also when the log ends the doubt. */
const doubted = (queue: Stored): Stored =>
  queue.why === LOST ? queue : { ...queue, why: LOST, also: holdOf(queue) };

/** Reads, changes and writes a queue in one go: what another window did a moment ago is in it. */
function change(thread: string, to: (queue: Stored) => Stored): void {
  const made = to(queueOf(thread) ?? { owner: PAGE_ID, why: null, also: null, messages: [] });
  // Handed over by this window, which waits for no answer any more: only a person can go on.
  const doubtful =
    made.owner === PAGE_ID && !going.has(thread) && made.messages.some(({ sending }) => sending);
  const next = doubtful && made.why === null ? { ...made, why: LOST } : made;
  const empty = next.messages.length === 0;
  pageWrite(QUEUE + thread, empty ? null : JSON.stringify(next));
  if (pageStoreTakes() || empty) unkept.delete(thread);
  else unkept.set(thread, { queue: next, had: idsOf(stored(thread)) });
  showQueue(thread, queueOf(thread));
}

const endsOf = (thread: string) =>
  useAgentSessionStore
    .getState()
    .transcripts.get(thread)
    ?.items.filter((item) => item.kind === "settled") ?? [];

/** What ended or ran in `thread` until now holds its queue no more. */
function accept(thread: string): void {
  accepted.set(thread, endsOf(thread).at(-1)?.id ?? null);
  ran.delete(thread);
}

/** Whether the end of the turn that ran here last has come. */
function isTold(thread: string): boolean {
  const turn = ran.get(thread);
  return turn === undefined || endsOf(thread).some(({ payload }) => payload.turnId === turn);
}

/** Whether `thread` runs nothing, asks nothing and can be sent a message. */
export function isIdle(thread: string): boolean {
  const { sessions, transcripts } = useAgentSessionStore.getState();
  if (!sessions.has(thread)) return false;
  if (useWorkerStore.getState().workers.get(thread)?.state === "paused") return false;
  const chat = transcripts.get(thread);
  if (chat === undefined) return true;
  return chat.pendingTurns === 0 && chat.currentTurnId === null && chat.waitingApprovals === 0;
}

/**
 * Whether a send that failed with `error` may have arrived all the same: its
 * reply was lost, or is one that nobody here can read.
 */
export const mayHaveArrived = (error: unknown): boolean =>
  isOutcomeUnknown(error) || (isError(error) && error.cause instanceof z.ZodError);

/**
 * Sends one message, the one way there is. `id` names its bubble in the chat, and
 * goes with it, so that the log names this window's own copy. Rejects with the
 * reason: the chat then marks the bubble as not sent, or, when it may have
 * arrived all the same (`mayHaveArrived`), as one of which nobody knows.
 */
export async function sendNow(thread: string, text: string, id: string): Promise<void> {
  const { addUserTurn, failUserTurn, recordSend } = useAgentSessionStore.getState();
  addUserTurn(thread, id, text);
  try {
    const reply = await agentSendTurn(thread, text, id);
    if (reply) recordSend(thread, id, reply);
  } catch (error) {
    const lost = mayHaveArrived(error);
    // Sent past the queue: what was written after it does not go out in its place.
    if (!going.has(thread) && queueOf(thread) !== null) {
      change(thread, (queue) =>
        lost
          ? doubted(queue)
          : { ...queue, why: holdOf(queue) ?? "The Message Before It Was Not Sent" },
      );
    }
    failUserTurn(thread, id, lost ? "unknown" : "unsent");
    throw error;
  }
}

/**
 * Takes the messages that the log names out of a queue: `sent` are their ids.
 * They went out, whatever became of the reply, and with the last of them goes
 * the doubt that held the queue, but nothing else that did.
 */
function wentOut(thread: string, sent: ReadonlySet<string>): void {
  const gone = ({ id, sending }: QueuedMessage): boolean => sending && sent.has(id);
  // While this window waits for the reply, the reply decides.
  if (going.has(thread) || queueOf(thread)?.messages.some(gone) !== true) return;
  change(thread, (queue) => {
    const messages = queue.messages.filter((message) => !gone(message));
    const doubt = messages.some(({ sending }) => sending);
    const over = queue.why === LOST && !doubt;
    return { ...queue, messages, ...(over && { why: queue.also, also: null }) };
  });
}

/** Whether a message of `thread`, as it is shown here, may have gone out. */
const inDoubt = (thread: string): boolean =>
  useCompose
    .getState()
    .queues.get(thread)
    ?.messages.some(({ sending }) => sending) === true;

/** Asks the chat of `thread` which messages in doubt the log has named since. */
function askChat(thread: string): void {
  if (!inDoubt(thread)) return;
  const { items = [] } = useAgentSessionStore.getState().transcripts.get(thread) ?? {};
  const named = items.filter((row) => row.kind === "user" && row.requestId !== undefined);
  wentOut(thread, new Set(named.map(({ id }) => id)));
}

/** Asks the log itself: after a reload no chat knows what an earlier page sent. */
export function askLog({ lanes }: Pick<Recording, "lanes">): void {
  for (const thread of useCompose.getState().queues.keys()) {
    if (!inDoubt(thread)) continue;
    const prompts = lanes.get(thread)?.prompts ?? [];
    wentOut(thread, new Set(prompts.flatMap(({ client }) => client ?? [])));
    void pump(thread);
  }
}

/** The message of the bubble `id` stands in the queue again: an ended thread does not list it a second time. */
function inQueue(thread: string, id: string): void {
  useCompose.setState(({ refusals }) => {
    const was = refusals.get(thread) ?? { reason: null, returned: "", ids: new Set<string>() };
    return { refusals: new Map(refusals).set(thread, { ...was, ids: new Set(was.ids).add(id) }) };
  });
}

/**
 * What becomes of a message that was sent past the queue and failed: refused, it
 * goes back to its box; when nobody can say, it stands in the queue as "Sent?".
 */
export function sendFailed(thread: string, id: string, text: string, error: unknown): void {
  if (!mayHaveArrived(error)) {
    useCompose.getState().giveBack(thread, id, text, errorMessage(error));
    return;
  }
  inQueue(thread, id);
  const message = { id, text, at: Date.now(), sending: true, now: false };
  change(thread, (queue) => ({
    ...doubted(taken(queue)),
    messages: [message, ...queue.messages],
  }));
  // The log may have named it before its reply was lost.
  askChat(thread);
}

const without = (queue: Stored, id: string): Stored => ({
  ...queue,
  messages: queue.messages.filter((message) => message.id !== id),
});

/** The message of each thread that is being changed here. */
const rewriting = new Map<string, string>();

/** Says which message of `thread` is being changed; null for none. It does not go out meanwhile. */
export function rewrite(thread: string, id: string | null): void {
  if (id !== null) rewriting.set(thread, id);
  else if (rewriting.delete(thread)) void pump(thread);
}

/** What goes out next from here, if anything does. */
function nextOf(thread: string): QueuedMessage | null {
  const queue = queueOf(thread);
  const first = queue?.messages[0];
  if (queue === null || first === undefined || first.sending || queue.owner !== PAGE_ID)
    return null;
  if (rewriting.get(thread) === first.id) return null;
  return queue.why === null || first.now ? first : null;
}

/** Holds the queue when the turn before it did not end well, and while nobody has said how it ended. */
function endedWell(thread: string): boolean {
  const wanted = queueOf(thread)?.messages[0]?.now === true;
  if (!wanted && !isTold(thread)) {
    change(thread, (queue) => ({ ...queue, why: UNTOLD }));
    return false;
  }
  const end = endsOf(thread).at(-1);
  const heard = end === undefined || end.id === accepted.get(thread);
  accept(thread);
  if (wanted || heard || end.payload.status === "ok") return true;
  change(thread, (queue) => ({ ...queue, why: "The Turn Before It Did Not Finish" }));
  return false;
}

/** Sends the next message of `thread` if it can go now, and looks again behind each one that was handed over. */
async function pump(thread: string): Promise<void> {
  const turn = useAgentSessionStore.getState().transcripts.get(thread)?.currentTurnId ?? null;
  if (turn !== null) ran.set(thread, turn);
  if (going.has(thread) || !isIdle(thread)) return;
  const queue = queueOf(thread);
  if (queue?.why === UNTOLD && queue.owner === PAGE_ID && isTold(thread)) {
    change(thread, (one) => ({ ...one, why: null }));
  }
  if (nextOf(thread) === null || !endedWell(thread)) return;
  going.set(thread, null);
  let handed = false;
  try {
    await withPageLock(`swarm-queue-${thread}`, async () => {
      const next = nextOf(thread);
      if (next === null || !isIdle(thread)) return;
      const { id, text } = next;
      going.set(thread, id);
      handed = true;
      change(thread, (queue) => ({
        ...queue,
        messages: queue.messages.map((one) => (one.id === id ? { ...one, sending: true } : one)),
      }));
      try {
        await sendNow(thread, text, id);
        change(thread, (queue) => without(queue, id));
      } catch (error) {
        const lost = mayHaveArrived(error);
        inQueue(thread, id);
        change(thread, (queue) => {
          const messages = queue.messages.map((one) =>
            one.id === id ? { ...one, id: lost ? id : newId(), sending: lost, now: false } : one,
          );
          if (!lost) return { ...queue, why: errorMessage(error), also: null, messages };
          // Another window may have heard from the log meanwhile that it went out, and taken it away.
          const stands = messages.some((one) => one.id === id);
          return { ...(stands ? doubted(queue) : queue), messages };
        });
      }
    });
  } catch {
    // The lock never came. Nothing was sent, and nothing will be without a word.
    change(thread, (queue) =>
      queue.owner === PAGE_ID
        ? { ...queue, why: queue.why ?? "Another Window Holds This Queue" }
        : queue,
    );
  } finally {
    going.delete(thread);
    askChat(thread);
  }
  // Its turn may be over already, and then no event comes that would ask for the next one.
  if (handed) void pump(thread);
}

/** One text above the other, with an empty line between; a blank one takes no room. */
export const stacked = (...texts: readonly string[]): string =>
  texts.filter((text) => text.trim() !== "").join("\n\n");

const unwritten = new Set<DraftKey>();
let timer: ReturnType<typeof setTimeout> | undefined;

/** Writes the drafts that changed. */
function flush(): void {
  clearTimeout(timer);
  timer = undefined;
  const { drafts } = useCompose.getState();
  for (const key of unwritten) {
    const text = drafts.get(key) ?? null;
    // Words that another window wrote since are not this one's to take away.
    const theirs = text === null && pageRead(DRAFT + key) !== (kept.get(key) ?? null);
    if (!theirs) pageWrite(DRAFT + key, text);
    if (text === null) kept.delete(key);
    else if (pageStoreTakes()) kept.set(key, text);
  }
  if (unwritten.size > 0) useCompose.setState({ keeps: pageStoreTakes() });
  unwritten.clear();
}

function isDraftKey(key: string): key is DraftKey {
  return key.startsWith("thread:") || key.startsWith("new:") || key.startsWith("ship:");
}

function storedDrafts(): ReadonlyMap<DraftKey, string> {
  const names = pageKeys(DRAFT).map((key) => key.slice(DRAFT.length));
  return new Map(names.filter(isDraftKey).map((key) => [key, pageRead(DRAFT + key) ?? ""]));
}

/** Each draft as this window last read or wrote it. */
const kept = new Map(storedDrafts());

/** Puts `text` in a box; the reason why a message came back goes with the words it speaks of. */
function put(key: DraftKey, text: string): void {
  useCompose.setState(({ drafts, refusals }) => {
    const next = new Map(drafts);
    if (text === "") next.delete(key);
    else next.set(key, text);
    const thread = key.startsWith("thread:") ? key.slice("thread:".length) : "";
    const refusal = refusals.get(thread);
    if (text !== "" || refusal === undefined) return { drafts: next };
    const none = { ...refusal, reason: null, returned: "" };
    return { drafts: next, refusals: new Map(refusals).set(thread, none) };
  });
}

/** Takes what another window did to a draft that nobody changed here since it was read. */
function follow(key: DraftKey): void {
  if (useCompose.getState().drafts.get(key) !== kept.get(key)) return;
  const text = pageRead(DRAFT + key) ?? "";
  if (text === "") kept.delete(key);
  else kept.set(key, text);
  put(key, text);
}

export const useCompose = create<Compose>()((set, get) => ({
  drafts: storedDrafts(),
  refusals: new Map(),
  queues: new Map(),
  keeps: true,
  setDraft(key, text) {
    put(key, text);
    unwritten.add(key);
    // What was sent must not come back after a reload.
    if (text === "") flush();
    else timer ??= setTimeout(flush, WRITE_AFTER_MS);
  },
  giveBack(thread, id, text, reason) {
    const draft = get().drafts.get(`thread:${thread}`) ?? "";
    const before = get().refusals.get(thread);
    const head = before !== undefined && draft.startsWith(before.returned) ? before.returned : "";
    const returned = stacked(head, text);
    get().setDraft(
      `thread:${thread}`,
      stacked(returned, draft.slice(head.length).replace(/^\n+/, "")),
    );
    const ids = new Set(before?.ids).add(id);
    set(({ refusals }) => ({ refusals: new Map(refusals).set(thread, { reason, returned, ids }) }));
  },
  enqueue(thread, text) {
    // The turn that ended before the queue began does not hold it.
    if (queueOf(thread) === null) accept(thread);
    const message = { id: newId(), text, at: Date.now(), sending: false, now: false };
    change(thread, (queue) => ({ ...queue, messages: [...queue.messages, message] }));
    void pump(thread);
  },
  edit(thread, id, text) {
    let found = false;
    change(thread, (queue) => ({
      ...queue,
      messages: queue.messages.map((one) => {
        if (one.id !== id || one.sending) return one;
        found = true;
        return { ...one, text };
      }),
    }));
    return found;
  },
  remove(thread, id) {
    const before = queueOf(thread);
    const index = before?.messages.findIndex((one) => one.id === id) ?? -1;
    const gone = before?.messages[index];
    change(thread, (queue) => without(queue, id));
    let undone = false;
    return () => {
      // A second press would bring back a message that went out after the first.
      if (undone || before === null || gone === undefined) return;
      undone = true;
      change(thread, (queue) => {
        // An emptied queue went with its owner and with what held it: both come back.
        if (queueOf(thread) === null) return { ...before, messages: [gone] };
        if (queue.messages.some((one) => one.id === id)) return queue;
        // Nor does a message that waited for a word go out with a queue that waits for none.
        const why = queue.why ?? (queue.owner === before.owner ? before.why : holdOf(before));
        const also = queue.why === null ? before.also : queue.also;
        return { ...queue, why, also, messages: queue.messages.toSpliced(index, 0, gone) };
      });
      askChat(thread);
      void pump(thread);
    };
  },
  release(thread) {
    if (queueOf(thread)?.messages[0]?.sending !== false) return;
    accept(thread);
    change(thread, ({ messages: [first, ...rest] }) => ({
      owner: PAGE_ID,
      why: null,
      also: null,
      // One behind it may have gone out: this one goes at the word, and the queue goes on waiting.
      messages:
        first === undefined
          ? []
          : [{ ...first, now: rest.some(({ sending }) => sending) }, ...rest],
    }));
    void pump(thread);
  },
}));

/** Whether a window that runs has handed the message over and waits for the answer, also out of a queue that is held. */
function isOnItsWay(thread: string, id: string): boolean {
  if (going.get(thread) === id) return true;
  const queue = queueOf(thread);
  if (queue === null || queue.owner === PAGE_ID || queue.why === LOST) return false;
  if (lives.get(queue.owner) !== true) return false;
  return queue.messages.some((one) => one.id === id && one.sending);
}

/**
 * Sends `text` as soon as the turn that runs has stopped, before everything that
 * waits. `queued`: the message of the queue that it is; one that is on its way or
 * has left the queue is not sent again. Rejects when the turn was not stopped:
 * the message then stands first in the queue.
 */
export async function stopAndSend(thread: string, text: string, queued?: string): Promise<void> {
  const waits = queueOf(thread)?.messages.find((one) => one.id === queued);
  if (queued !== undefined && (waits === undefined || isOnItsWay(thread, queued))) return;
  // Sent again, it is another message in the chat and in the log.
  const id = waits === undefined || waits.sending ? newId() : waits.id;
  const message = { id, text, at: Date.now(), sending: false, now: true };
  change(thread, (queue) => ({
    ...taken(queue),
    messages: [message, ...queue.messages.filter((one) => one.id !== queued)],
  }));
  if (isIdle(thread)) {
    await pump(thread);
    return;
  }
  const { transcripts, requestCancel } = useAgentSessionStore.getState();
  const turn = transcripts.get(thread)?.currentTurnId ?? null;
  // A turn without an id yet is stopped when its first event names it (useAgentSessionEvents).
  if (turn === null) requestCancel(thread);
  else await agentCancel(thread, turn);
}

let asked = Number.NEGATIVE_INFINITY;

/** Asks which windows still run, and shows again the queues whose owner is not what it was. */
async function judgeOwners(): Promise<void> {
  asked = performance.now();
  for (const thread of useCompose.getState().queues.keys()) {
    const queue = queueOf(thread);
    if (queue === null) continue;
    const alive = await pageLives(queue.owner);
    if (lives.get(queue.owner) === alive) continue;
    lives.set(queue.owner, alive);
    showQueue(thread, queueOf(thread));
  }
}

/** Sends what waits, for as long as the window lives. Started once, by the shell's chunk. */
export function runQueues(): () => void {
  const stop = new AbortController();
  const { signal } = stop;
  const look = (): void => {
    for (const thread of useCompose.getState().queues.keys()) {
      askChat(thread);
      void pump(thread);
      const waits = isIdle(thread) && queueOf(thread)?.owner !== PAGE_ID;
      if (waits && performance.now() - asked > ASK_AGAIN_MS) void judgeOwners();
    }
  };
  const read = (thread: string): void => showQueue(thread, queueOf(thread));
  for (const key of pageKeys(QUEUE)) read(key.slice(QUEUE.length));
  void judgeOwners();
  window.addEventListener(
    "storage",
    ({ key }) => {
      const draft = key?.startsWith(DRAFT) === true ? key.slice(DRAFT.length) : "";
      if (isDraftKey(draft)) follow(draft);
      if (key?.startsWith(QUEUE) !== true) return;
      read(key.slice(QUEUE.length));
      void judgeOwners();
      look();
    },
    { signal },
  );
  window.addEventListener("pagehide", flush, { signal });
  document.addEventListener(
    "visibilitychange",
    () => {
      flush();
      if (document.visibilityState === "visible") void judgeOwners();
    },
    { signal },
  );
  const leave = [useAgentSessionStore.subscribe(look), useWorkerStore.subscribe(look)];
  return () => {
    stop.abort();
    for (const off of leave) off();
  };
}
