// What was typed and did not go out yet: the draft of each message box, and the
// queue of each thread.
//
// A queue rests in this browser and not on the server. One window sends it, the
// one that `owner` names, one message at a time, each after the turn before it
// ended well. Nothing that was not certainly refused is ever sent again by itself.

import * as z from "zod";
import { create } from "zustand";
import { escapeForDisplay } from "#lib/display-escape";
import { errorMessage } from "#lib/is-error";
import { LOST, mayHaveArrived } from "#lib/lost-reply";
import { newId } from "#lib/new-id";
import { PAGE_ID, pageLives, tellsWindows, withPageLock } from "#lib/page-lock";
import { pageKeys, pageRead, pageStoreTakes, pageWrite } from "#lib/page-store";
import type { Recording } from "#lib/recorder/recording";
import { agentCancel, agentSendTurn } from "#lib/tauri";
import { useAgentSessionStore } from "#store/agent-sessions";
import { useLink } from "#store/link";
import { useWorkerStore } from "#store/workers";

export type DraftKey = `thread:${string}` | `new:${string}` | `ship:${string}`;

const DRAFT = "swarm.draft.";
const QUEUE = "swarm.queue.";
/** Messages that a window has handed over past its queue, each until the answer comes: `<thread>.<id>`. */
const PAST = "swarm.past.";
/** Where a stored queue that this version cannot read whole is put before it is written over. */
const UNREAD = "swarm.unread.";
/** What one window typed and another, which had not read it, wrote over: `<draft>.<id>`. */
const ASIDE = "swarm.aside.";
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
  /** The window that sends it; "" when that cannot be read, which no window is called. */
  owner: z.string().catch(""),
  why: z.string().nullable().catch(null),
  /** What else holds it while `why` is a doubt that the log may end. */
  also: z.string().nullable().catch(null),
  /** One that cannot be read costs none of the others. */
  messages: z.array(z.unknown()).transform((all) =>
    all.flatMap((one) => {
      const parsed = MessageSchema.safeParse(one);
      return parsed.success ? [parsed.data] : [];
    }),
  ),
});
type Stored = Readonly<z.output<typeof StoredSchema>>;

/** A message under `PAST`, as the window wrote it that sent it. */
const PastSchema = z.object({ owner: z.string(), text: z.string(), at: z.number() });

export interface ThreadQueue {
  readonly messages: readonly QueuedMessage[];
  /**
   * Null while it goes on by itself. `restored`: the window that wrote it is
   * gone, or nobody can tell. `failed`: `why` says what stopped it. A held queue
   * waits for a word.
   */
  readonly held: "restored" | "failed" | null;
  readonly why: string | null;
  /** What else holds it, beside a doubt whether a message arrived. */
  readonly also?: string | null;
  /** The window that sends it: this one, another that runs, or one that is gone. */
  readonly sender: "here" | "elsewhere" | "gone";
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
  /** False when this browser does not take all of it: what is typed lasts as long as the window. */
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
/** Why it waits when the turn before is over, and its end has not come. It goes on by itself once that says "ok". */
const UNTOLD = "Nobody Has Said How The Turn Before It Ended";
/** Whether nobody can say if `message` arrived: a person decides. One that is on its way out of a held queue is in no doubt. */
export const isInDoubt = (
  { sender, why }: Pick<ThreadQueue, "sender" | "why">,
  { sending }: QueuedMessage,
): boolean => sending && (sender === "gone" || why === LOST);
/** Threads where this window sends, with the message that it has handed over; null before that. */
const going = new Map<string, string | null>();

/**
 * What became of each message that this window handed over, by id. A window that
 * was busy may write back a queue that it read before, and the storage then says
 * that a message waits which went out.
 */
const out = new Map<string, "unknown" | "arrived" | "refused">();

/** What the storage holds of a queue, as it was written. */
function raw(thread: string): unknown {
  try {
    return JSON.parse(pageRead(QUEUE + thread) ?? "null");
  } catch {
    return null;
  }
}

function stored(thread: string): Stored | null {
  const parsed = StoredSchema.safeParse(raw(thread));
  return parsed.success ? parsed.data : null;
}

/** A queue as it is shown and judged here. */
function viewOf({ owner, why, also, messages }: Stored): ThreadQueue {
  const sender = owner === PAGE_ID ? "here" : lives.get(owner) === true ? "elsewhere" : "gone";
  const held = why !== null ? "failed" : sender === "gone" ? "restored" : null;
  return { messages, held, why, also, sender };
}

function showQueue(thread: string, queue: Stored | null): void {
  useCompose.setState(({ queues }) => {
    const next = new Map(queues);
    if (queue === null || queue.messages.length === 0) next.delete(thread);
    else next.set(thread, viewOf(queue));
    return { queues: next, keeps: keepsAll() };
  });
}

/** A queue that the storage did not take, as this window holds it, with what the storage had then: its messages, and why it was held. */
interface Unkept {
  readonly queue: Stored;
  readonly had: ReadonlySet<string>;
  readonly why: string | null;
}
const unkept = new Map<string, Unkept>();

const keepsAll = (): boolean => pageStoreTakes() && unkept.size === 0;

const idsOf = (queue: Stored | null): ReadonlySet<string> =>
  new Set(queue?.messages.map(({ id }) => id));

/**
 * `queue` without the messages that `leaves` names. With the last one in doubt
 * goes the doubt that held the queue, but nothing else that did.
 */
function without(queue: Stored, leaves: (message: QueuedMessage) => boolean): Stored {
  const messages = queue.messages.filter((message) => !leaves(message));
  const inDoubt = (all: readonly QueuedMessage[]): boolean => all.some(({ sending }) => sending);
  const over = queue.why === LOST && inDoubt(queue.messages) && !inDoubt(messages);
  return { ...queue, messages, ...(over && { why: queue.also, also: null }) };
}

/**
 * What the storage holds of a queue, with what it did not take laid over it. A
 * message that has left the storage since went out or was taken away there, and a
 * window that lives and is named there still sends. Only a reason that came there
 * since holds the queue again: over the one that it had before, a person's word stands.
 */
function laidOver(thread: string): Stored | null {
  const now = stored(thread);
  const mine = unkept.get(thread);
  if (mine === undefined) return now;
  const there = new Map(now?.messages.map((one) => [one.id, one]));
  const { had } = mine;
  const released = mine.queue.why === null && mine.why !== null && now?.why === mine.why;
  const known = new Set([...had, ...idsOf(mine.queue)]);
  const queue = without(mine.queue, ({ id }) => had.has(id) && !there.has(id));
  const messages = queue.messages.map((one) => {
    const theirs = there.get(one.id);
    return theirs?.sending === true ? theirs : one;
  });
  const theirs = !released && now !== null && lives.get(now.owner) === true;
  return {
    owner: now === null ? PAGE_ID : theirs ? now.owner : queue.owner,
    why: queue.why ?? (released ? null : (now?.why ?? null)),
    also: queue.also,
    messages: [...messages, ...[...there.values()].filter(({ id }) => !known.has(id))],
  };
}

/** Handed over by this window, which waits for no answer any more: only a person can go on. */
function judged(thread: string, queue: Stored): Stored {
  const { owner, why, messages } = queue;
  const doubtful =
    owner === PAGE_ID && !going.has(thread) && messages.some(({ sending }) => sending);
  return doubtful && why === null ? { ...queue, why: LOST } : queue;
}

/** The queue of `thread` as it stands now; null when nothing waits. What went out from here waits no more, whatever the storage says. */
function queueOf(thread: string): Stored | null {
  const all = laidOver(thread);
  const queue = all && without(all, ({ id }) => out.get(id) === "arrived");
  if (queue === null || queue.messages.length === 0) return null;
  const messages = queue.messages.map((one) =>
    one.sending || out.get(one.id) !== "unknown" ? one : { ...one, sending: true },
  );
  // Whoever wrote it back wrote why it was held before.
  const isOlder = messages.some((one, at) => one !== queue.messages[at]) && !going.has(thread);
  return judged(thread, { ...(isOlder ? doubted(queue) : queue), messages });
}

/** Why a queue waits that another window would send, and nobody knows of one that will. */
export const senderAway = (): string =>
  tellsWindows() ? "The Window That Would Send It Is Gone" : "Another Window May Still Send It";

/** What a queue waits for, in words, for when another window goes on with it; null when for nothing. */
const holdOf = ({ owner, why }: Stored): string | null =>
  why ?? (lives.get(owner) === true ? null : senderAway());

/**
 * `queue` as this window goes on with it: what waited for a word before goes on
 * waiting for it. That one of them was to go at once was said in a window that is gone.
 */
const taken = (queue: Stored): Stored => ({
  owner: PAGE_ID,
  why: holdOf(queue),
  also: queue.why === LOST ? holdOf({ ...queue, why: queue.also }) : null,
  messages:
    lives.get(queue.owner) === true
      ? queue.messages
      : queue.messages.map((one) => ({ ...one, now: false })),
});

/** `queue` with a message that may have gone out. What held it before holds it also when the log ends the doubt. */
const doubted = (queue: Stored): Stored =>
  queue.why === LOST ? queue : { ...queue, why: LOST, also: holdOf(queue) };

/** What this version cannot read of a queue that is stored as `text`: its messages of that kind, or all of it; null when there is nothing. */
function unreadIn(text: string): string | null {
  try {
    const { messages } = z.object({ messages: z.array(z.unknown()) }).parse(JSON.parse(text));
    const odd = messages.filter((one) => !MessageSchema.safeParse(one).success);
    return odd.length === 0 ? null : JSON.stringify(odd);
  } catch {
    return text;
  }
}

/**
 * Whether the queue of `thread` may be written over: false when part of it cannot
 * be read and there is no room to put it aside. A queue that is not taken stays
 * as it was, and is asked for again at each change: one copy is enough.
 */
function putAside(thread: string): boolean {
  const text = pageRead(QUEUE + thread);
  const unread = text === null ? null : unreadIn(text);
  if (text === null || unread === null) return true;
  const copies = pageKeys(`${UNREAD}${thread}.`).map((key) => pageRead(key) ?? "");
  if (copies.some((copy) => unreadIn(copy) === unread)) return true;
  pageWrite(`${UNREAD}${thread}.${newId()}`, text);
  return pageStoreTakes();
}

const RawSchema = z.looseObject({ messages: z.array(z.looseObject({ id: z.unknown() })) });

/**
 * The storage has no room for `queue`, and holds what it held before. That must
 * not say that a message waits which was handed over or has left: a window that
 * opens next would send it. With nothing but that changed it is never longer
 * than it was; where even that is refused, it goes.
 */
function amend(thread: string, queue: Stored): void {
  const disk = RawSchema.safeParse(raw(thread));
  if (!disk.success) return;
  const known = idsOf(stored(thread));
  const now = new Map<unknown, boolean>(queue.messages.map(({ id, sending }) => [id, sending]));
  const goes = ({ id }: { readonly id: unknown }): boolean => now.get(id) === true;
  const { messages } = disk.data;
  const left = messages.filter(({ id }) => now.has(id) || typeof id !== "string" || !known.has(id));
  const marked = left.map((one) => (goes(one) ? { ...one, sending: true } : one));
  const text = JSON.stringify({ ...disk.data, messages: marked });
  if (text === JSON.stringify(disk.data)) return;
  pageWrite(QUEUE + thread, marked.length === 0 ? null : text);
  if (!pageStoreTakes() && left.some(goes)) pageWrite(QUEUE + thread, null);
}

/**
 * Reads, changes and writes a queue in one go. What another window did a moment
 * ago is in it, unless this one was too busy to hear of it: its change is lost then.
 */
function change(thread: string, to: (queue: Stored) => Stored): void {
  const none = { owner: PAGE_ID, why: null, also: null, messages: [] };
  const next = judged(thread, to(queueOf(thread) ?? none));
  const empty = next.messages.length === 0;
  if (putAside(thread)) pageWrite(QUEUE + thread, empty ? null : JSON.stringify(next));
  const took = pageStoreTakes();
  if (!took) amend(thread, next);
  const left = stored(thread);
  if (took || (empty && left === null)) unkept.delete(thread);
  else unkept.set(thread, { queue: next, had: idsOf(left), why: left?.why ?? null });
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
 * Sends one message, the one way there is. `id` names its bubble in the chat, and
 * goes with it, so that the log names this window's own copy. Rejects with the
 * reason: the chat then marks the bubble as not sent, or, when it may have
 * arrived all the same (`mayHaveArrived`), as one of which nobody knows.
 */
export async function sendNow(thread: string, text: string, id: string): Promise<void> {
  const { addUserTurn, failUserTurn, recordSend } = useAgentSessionStore.getState();
  // The queue keeps its own messages. Of any other only this window knows, and it can go before the answer comes.
  const past = going.get(thread) === id ? null : `${PAST}${thread}.${id}`;
  if (past !== null) {
    pageWrite(past, JSON.stringify({ owner: PAGE_ID, text, at: Date.now() }));
  }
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
  } finally {
    if (past !== null) pageWrite(past, null);
  }
}

/**
 * Takes the messages that the log names out of a queue: `sent` are their ids.
 * They went out, whatever became of the reply.
 */
function wentOut(thread: string, sent: ReadonlySet<string>): void {
  const gone = ({ id }: QueuedMessage): boolean => sent.has(id);
  const shown = useCompose.getState().queues.get(thread);
  // While this window waits for the reply, the reply decides.
  if (going.has(thread) || shown?.messages.some(gone) !== true) return;
  change(thread, (queue) => without(queue, gone));
}

/** Asks the chat of `thread` which messages the log has named, whether the storage says that they went out or not. */
function askChat(thread: string): void {
  if (!useCompose.getState().queues.has(thread)) return;
  const { items = [] } = useAgentSessionStore.getState().transcripts.get(thread) ?? {};
  const named = items.filter((row) => row.kind === "user" && row.requestId !== undefined);
  wentOut(thread, new Set(named.map(({ id }) => id)));
}

/** The log as it was asked last. */
let asked: Pick<Recording, "lanes"> | null = null;

/** Asks the log itself: after a reload no chat knows what an earlier page sent. */
export function askLog(log: Pick<Recording, "lanes">): void {
  asked = log;
  const { lanes } = log;
  for (const thread of useCompose.getState().queues.keys()) {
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

/** Puts a message that may have gone out past the queue of `thread` at its head, as "Sent?". */
function doubt(thread: string, message: Pick<QueuedMessage, "id" | "text" | "at">): void {
  out.set(message.id, "unknown");
  change(thread, (queue) => {
    const mine = doubted(taken(queue));
    const others = mine.messages.filter(({ id }) => id !== message.id);
    return { ...mine, messages: [{ ...message, sending: true, now: false }, ...others] };
  });
}

/** Takes in what a window handed over past a queue, and was gone before the answer came. */
async function takeOver(): Promise<void> {
  let took = false;
  for (const key of pageKeys(PAST)) {
    const read = (): z.output<typeof PastSchema> | null => {
      try {
        return PastSchema.parse(JSON.parse(pageRead(key) ?? "null"));
      } catch {
        return null;
      }
    };
    const name = key.slice(PAST.length);
    const end = name.lastIndexOf(".");
    const [thread, id] = [name.slice(0, end), name.slice(end + 1)];
    const owner = read()?.owner;
    if (owner === undefined || (await pageLives(owner))) continue;
    // Another window may have taken it in meanwhile, or this one, and a person has decided on it.
    const past = read();
    if (past === null || out.has(id)) continue;
    doubt(thread, { id, text: past.text, at: past.at });
    // Where the queue found no room, the next window has only this to go by.
    if (!unkept.has(thread)) pageWrite(key, null);
    took = true;
  }
  if (took && asked !== null) askLog(asked);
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
  doubt(thread, { id, text, at: Date.now() });
  // The log may have named it before its reply was lost.
  askChat(thread);
}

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
  // Asked for whatever ended: what is behind it is judged by its own turn, or by this end if it never goes.
  if (queueOf(thread)?.messages[0]?.now === true) return true;
  if (!isTold(thread)) {
    change(thread, (queue) => ({ ...queue, why: UNTOLD }));
    return false;
  }
  const end = endsOf(thread).at(-1);
  const heard = end === undefined || end.id === accepted.get(thread);
  accept(thread);
  if (heard || end.payload.status === "ok") return true;
  change(thread, (queue) => ({ ...queue, why: "The Turn Before It Did Not Finish" }));
  return false;
}

/** Sends the next message of `thread` if it can go now, and looks again behind each one that was handed over. */
async function pump(thread: string): Promise<void> {
  const turn = useAgentSessionStore.getState().transcripts.get(thread)?.currentTurnId ?? null;
  if (turn !== null) ran.set(thread, turn);
  // What waits is not tried while the server is away. The lists that are read once it is back ask again.
  if (going.has(thread) || !isIdle(thread) || !useLink.getState().up) return;
  const queue = queueOf(thread);
  if (queue?.why === UNTOLD && queue.owner === PAGE_ID && isTold(thread)) {
    change(thread, (one) => ({ ...one, why: null }));
  }
  if (nextOf(thread) === null || !endedWell(thread)) return;
  going.set(thread, null);
  let sent = false;
  try {
    await withPageLock(`swarm-queue-${thread}`, async () => {
      const next = nextOf(thread);
      // A turn may have run, and failed, while this window waited for the lock.
      if (next === null || !isIdle(thread) || !endedWell(thread)) return;
      const { id, text } = next;
      going.set(thread, id);
      out.set(id, "unknown");
      sent = true;
      change(thread, (queue) => ({
        ...queue,
        messages: queue.messages.map((one) => (one.id === id ? { ...one, sending: true } : one)),
      }));
      try {
        await sendNow(thread, text, id);
        change(thread, (queue) => without(queue, (one) => one.id === id));
        out.set(id, "arrived");
      } catch (error) {
        const lost = mayHaveArrived(error);
        if (!lost) out.set(id, "refused");
        // Without a connection it never left, and nobody refused it.
        const untried = !lost && !useLink.getState().up;
        inQueue(thread, id);
        change(thread, (queue) => {
          const messages = queue.messages.map((one) =>
            one.id === id
              ? { ...one, id: lost ? id : newId(), sending: lost, now: untried && one.now }
              : one,
          );
          if (untried) return { ...queue, messages };
          if (!lost) {
            const why = errorMessage(error);
            // The doubt about another message is not over: a person still has to decide on that one.
            const stays = queue.why === LOST && messages.some(({ sending }) => sending);
            return { ...queue, ...(stays ? { also: why } : { why, also: null }), messages };
          }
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
  if (sent) void pump(thread);
}

/** One text above the other, with an empty line between; a blank one takes no room. */
export const stacked = (...texts: readonly string[]): string =>
  texts.filter((text) => text.trim() !== "").join("\n\n");

/** Whether `part` stands in `text` as it was written: alone, or between empty lines. */
export const holds = (text: string, part: string): boolean =>
  `\n\n${text}\n\n`.includes(`\n\n${part}\n\n`);

/** The words of the box `key` that were put aside, each under its name in the storage. */
const asideOf = (key: DraftKey): readonly { readonly name: string; readonly text: string }[] =>
  pageKeys(`${ASIDE}${key}.`)
    .filter((name) => name.lastIndexOf(".") === ASIDE.length + key.length)
    .map((name) => ({ name, text: pageRead(name) ?? "" }));

const unwritten = new Set<DraftKey>();
let timer: ReturnType<typeof setTimeout> | undefined;

/**
 * Whether the draft that is stored may be written over by `text`. Words that this window never took in stand in
 * another one's box: they are put aside first, and that window knows by it that its box was not read (`follow`).
 */
function mayWriteOver(key: DraftKey, text: string): boolean {
  const theirs = pageRead(DRAFT + key);
  if (theirs === null || theirs === kept.get(key) || holds(text, theirs)) return true;
  if (asideOf(key).some((one) => one.text === theirs)) return true;
  pageWrite(`${ASIDE}${key}.${newId()}`, theirs);
  return pageStoreTakes();
}

/** Writes the drafts that changed. */
function flush(): void {
  clearTimeout(timer);
  timer = undefined;
  const { drafts } = useCompose.getState();
  for (const key of unwritten) {
    const text = drafts.get(key) ?? null;
    // Words that another window wrote since are not this one's to take away.
    const theirs = text === null && pageRead(DRAFT + key) !== (kept.get(key) ?? null);
    if (text !== null && !mayWriteOver(key, text)) continue;
    if (!theirs) pageWrite(DRAFT + key, text);
    if (text === null || pageStoreTakes()) {
      // What this box held when it was put aside is stored again now, or was sent.
      const was = kept.get(key);
      for (const { name, text: words } of asideOf(key)) {
        if (words === was || gathered.has(name)) pageWrite(name, null);
      }
    }
    if (text === null) {
      kept.delete(key);
      given.delete(key);
    } else if (pageStoreTakes()) {
      kept.set(key, text);
      given.set(key, text);
    }
  }
  if (unwritten.size > 0) useCompose.setState({ keeps: keepsAll() });
  unwritten.clear();
}

export function isDraftKey(key: string): key is DraftKey {
  return key.startsWith("thread:") || key.startsWith("new:") || key.startsWith("ship:");
}

function storedDrafts(): ReadonlyMap<DraftKey, string> {
  const names = pageKeys(DRAFT).map((key) => key.slice(DRAFT.length));
  return new Map(names.filter(isDraftKey).map((key) => [key, pageRead(DRAFT + key) ?? ""]));
}

/** Each draft as this window last read or wrote it. */
const kept = new Map(storedDrafts());
/** The words put aside that the boxes of this window began with, by their names in the storage. */
const gathered = new Set<string>();

/** The box that words were put aside for as `name`; null for what is none of this version's. */
function boxOf(name: string): DraftKey | null {
  const key = name.slice(ASIDE.length, name.lastIndexOf("."));
  return name.startsWith(ASIDE) && isDraftKey(key) ? key : null;
}

/** The box `key` when nobody has touched it: `draft`, under the words that it began with and that are still put aside. */
const untouched = (key: DraftKey, draft: string): string =>
  asideOf(key)
    .filter(({ name }) => gathered.has(name))
    .reduce((text, { text: words }) => (holds(text, words) ? text : stacked(words, text)), draft);

/** What the boxes begin with: the stored drafts, each under the words that were put aside for it. */
function firstDrafts(): ReadonlyMap<DraftKey, string> {
  const keys = new Set(kept.keys());
  for (const name of pageKeys(ASIDE)) {
    const key = boxOf(name);
    if (key === null) continue;
    keys.add(key);
    gathered.add(name);
  }
  return new Map([...keys].map((key) => [key, untouched(key, kept.get(key) ?? "")]));
}

/** Each box as this window last took it from the storage or wrote it there: one that says something else was touched. */
const given = new Map(firstDrafts());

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

/**
 * Takes what another window did to a box that nobody touched here since it was read. A window that had not read the
 * draft that stands here put it aside before it wrote: then each box keeps its own. What this one began with besides
 * goes from it once it is put aside no more: it was sent, or stands in the draft.
 */
function follow(key: DraftKey): void {
  const mine = useCompose.getState().drafts.get(key);
  if (mine !== given.get(key)) return;
  const own = kept.get(key);
  const isOwn = asideOf(key).some(({ name, text }) => !gathered.has(name) && text === own);
  const draft = (isOwn ? own : pageRead(DRAFT + key)) ?? "";
  if (draft === "") kept.delete(key);
  else kept.set(key, draft);
  const text = untouched(key, draft);
  if (text === "") given.delete(key);
  else given.set(key, text);
  if (text !== (mine ?? "")) put(key, text);
}

export const useCompose = create<Compose>()((set, get) => ({
  drafts: new Map(given),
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
    const was = queueOf(thread);
    const index = was?.messages.findIndex((one) => one.id === id) ?? -1;
    const gone = was?.messages[index];
    // The doubt about another message is not this one's to bring back: it may be over by then.
    const before =
      was?.why === LOST && gone?.sending !== true ? { ...was, why: was.also, also: null } : was;
    change(thread, (queue) => without(queue, (one) => one.id === id));
    void pump(thread);
    let undone = false;
    return () => {
      // A second press would bring back a message that went out after the first.
      if (undone || before === null || gone === undefined) return;
      undone = true;
      const became = out.get(id);
      if (became === "arrived") return;
      const message =
        became === "refused" ? { ...gone, id: newId(), sending: false, now: false } : gone;
      change(thread, (queue) => {
        // An emptied queue went with its owner and with what held it: both come back.
        if (queueOf(thread) === null) return { ...before, messages: [message] };
        if (queue.messages.some((one) => one.id === id)) return queue;
        // Nor does a message that waited for a word go out with a queue that waits for none.
        const why = queue.why ?? (queue.owner === before.owner ? before.why : holdOf(before));
        const also = queue.why === null ? before.also : queue.also;
        const back = { ...queue, why, also, messages: queue.messages.toSpliced(index, 0, message) };
        return message.sending ? doubted(back) : back;
      });
      askChat(thread);
      void pump(thread);
    };
  },
  release(thread) {
    if (queueOf(thread)?.messages[0]?.sending !== false) return;
    accept(thread);
    change(thread, (queue) => {
      const [first, ...rest] = taken(queue).messages;
      // One behind it may have gone out: this one goes at the word, and the queue goes on waiting.
      const now = rest.some(({ sending }) => sending);
      const messages = first === undefined ? [] : [{ ...first, now }, ...rest];
      return { owner: PAGE_ID, why: null, also: null, messages };
    });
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
 * has left the queue is not sent again. Rejects when the turn was not stopped, or
 * when nobody can say (`mayHaveArrived`): the message then stands first in the queue.
 */
export async function stopAndSend(thread: string, text: string, queued?: string): Promise<void> {
  const waits = queueOf(thread)?.messages.find((one) => one.id === queued);
  if (queued !== undefined && (waits === undefined || isOnItsWay(thread, queued))) return;
  const shown = useCompose
    .getState()
    .queues.get(thread)
    ?.messages.find((one) => one.id === queued);
  if (waits?.sending === true && shown?.sending === false) {
    // It was not in doubt where the button was pressed: nobody has said to send it a second time.
    showQueue(thread, queueOf(thread));
    return;
  }
  // Sent again, it is another message in the chat and in the log.
  const id = waits === undefined || waits.sending ? newId() : waits.id;
  const message = { id, text, at: Date.now(), sending: false, now: true };
  change(thread, (queue) => {
    const mine = without(taken(queue), (one) => one.id === queued);
    return { ...mine, messages: [message, ...mine.messages] };
  });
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

/** What is said of a Stop that failed with `error`, safe to draw. */
export const unstopped = (error: unknown): string =>
  mayHaveArrived(error)
    ? "No Answer Came. The Stop May Have Gone Out Already"
    : `The Turn Was Not Stopped. ${escapeForDisplay(errorMessage(error))}`;

/** The queues on screen that another window has to send, and whose thread could take a message now. */
const elsewhere = (): ThreadQueue[] =>
  [...useCompose.getState().queues].flatMap(([thread, shown]) =>
    isIdle(thread) && queueOf(thread)?.owner !== PAGE_ID ? [shown] : [],
  );

/** Asks which windows still run, and shows each queue again that does not stand as it is shown. */
async function judgeOwners(): Promise<void> {
  await takeOver();
  const threads = () => [...useCompose.getState().queues.keys()];
  const owners = new Set(threads().flatMap((thread) => queueOf(thread)?.owner ?? []));
  for (const owner of owners) lives.set(owner, await pageLives(owner));
  for (const thread of threads()) {
    const queue = queueOf(thread);
    const shown = useCompose.getState().queues.get(thread);
    const now = queue === null ? undefined : viewOf(queue);
    if (JSON.stringify(now) !== JSON.stringify(shown)) showQueue(thread, queue);
  }
}

/** Sends what waits, for as long as the window lives. Started once, by the shell's chunk. */
export function runQueues(): () => void {
  const stop = new AbortController();
  const { signal } = stop;
  let judgedAt = Number.NEGATIVE_INFINITY;
  let again: ReturnType<typeof setTimeout> | undefined;
  const judge = async (): Promise<void> => {
    judgedAt = performance.now();
    clearTimeout(again);
    again = undefined;
    await judgeOwners();
    // One that goes on in a window that lives should be gone soon, or that window is.
    if (elsewhere().some(({ held }) => held === null)) askLater();
  };
  const askLater = (): void => {
    const rest = judgedAt + ASK_AGAIN_MS - performance.now();
    if (signal.aborted) return;
    if (rest <= 0) void judge();
    else again ??= setTimeout(() => void judge(), rest);
  };
  const look = (): void => {
    for (const thread of useCompose.getState().queues.keys()) {
      askChat(thread);
      void pump(thread);
    }
    if (elsewhere().length > 0) askLater();
  };
  const read = (thread: string): void => showQueue(thread, queueOf(thread));
  for (const key of pageKeys(QUEUE)) read(key.slice(QUEUE.length));
  void judge();
  window.addEventListener(
    "storage",
    ({ key }) => {
      if (key === null) {
        // Emptied elsewhere. A draft stays on screen; of a queue nothing goes out that the storage does not hold.
        for (const thread of useCompose.getState().queues.keys()) read(thread);
        return;
      }
      const box = key.startsWith(DRAFT) ? key.slice(DRAFT.length) : boxOf(key);
      if (box !== null && isDraftKey(box)) follow(box);
      if (!key.startsWith(QUEUE)) return;
      read(key.slice(QUEUE.length));
      void judge();
      look();
    },
    { signal },
  );
  window.addEventListener("pagehide", flush, { signal });
  document.addEventListener(
    "visibilitychange",
    () => {
      flush();
      if (document.visibilityState === "visible") void judge();
    },
    { signal },
  );
  const leave = [useAgentSessionStore.subscribe(look), useWorkerStore.subscribe(look)];
  return () => {
    stop.abort();
    clearTimeout(again);
    for (const off of leave) off();
  };
}
