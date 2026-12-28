// Which message a turn answers, whose words stand over it, and what became of a
// message that no turn answered. The log names the message of each turn. Order
// decides only for a turn that names none: one of a log from before messages
// were recorded. Pure.

import type { DomainEvent } from "#lib/event-bus";
import { fields, text } from "#lib/recorder/payload";
import { isReceipt, type Prompt, type Recording, type Turn } from "#lib/recorder/recording";
import type { HeardTurns, LiveTail } from "#lib/thread/turns";
import { type AgentTranscriptItem, bubbleOfTurn } from "#store/agent-sessions";

/** The words of a message, and where they are from. */
export interface Asked {
  readonly text: string;
  /** Null while only this window's own copy is known. */
  readonly seq: number | null;
  /** When it was recorded; null while only this window's own copy is known. The turn that answers it may begin much later. */
  readonly at: number | null;
  /** The bytes of all of it, where the log holds only its start and this window has no copy. */
  readonly cutFrom: number | null;
  /** The id of this window's own copy; null for a message of another window, or from before this one. */
  readonly own: string | null;
}

/** What became of a message that no turn answers. `lost`: nothing says whether it was sent. */
export type Unstarted = "waiting" | "unsent" | "lost";

/**
 * Why a turn stands under no words: its log kept none, their row is not loaded, or there are none,
 * because Codex began it by itself.
 */
export type Wordless = "unsaved" | "unloaded" | "nobody";

type UserRow = Extract<AgentTranscriptItem, { kind: "user" }>;

/** This window's own messages, by their ids. */
export const copiesIn = (items: LiveTail["items"]): ReadonlyMap<string, UserRow> =>
  new Map(items.flatMap((row) => (row.kind === "user" ? [[row.id, row]] : [])));

/**
 * Whether `row` tells of no turn that runs, or ran: a result whose call this window never heard, which
 * may follow the end of its turn, and the end of a message that never became one.
 */
export const isNoTurns = (row: AgentTranscriptItem): boolean =>
  (row.kind === "tool_call" && row.isResultOnly === true) ||
  (row.kind === "settled" && row.unsent === true);

/** What the log says of a turn: `copy` is this window's own message that it names, null where it is none; undefined where the turn names no message. */
interface Recorded {
  readonly seq: number;
  readonly copy?: string | null;
}

/** What the log says of each turn, by its id. */
export function recordedAnswers(
  { log, prompts }: Recording,
  turns: ReadonlyMap<string, Turn>,
  { items, prompts: known, turnBubbles }: LiveTail,
): ReadonlyMap<string, Recorded> {
  const copies = copiesIn(items);
  const copyOf = ({ id, prompt, seq }: Turn): string | null | undefined => {
    if (prompt === null) return isByItself(log.find(seq)) ? null : undefined;
    const message = prompts.get(prompt);
    if (message === undefined) return known?.get(id) ?? bubbleOfTurn(turnBubbles, id) ?? null;
    return copies.has(message.client ?? "") ? message.client : null;
  };
  return new Map(
    [...turns].map(([id, turn]) => {
      const copy = copyOf(turn);
      return [id, { seq: turn.seq, ...(copy !== undefined && { copy }) }];
    }),
  );
}

/** Whether `first`, the first event of a turn that names no message, says that Codex began it by itself. */
const isByItself = (first: DomainEvent | undefined): boolean =>
  first?.type === "agent_turn_dispatched" && text(fields(first.payload).requestId) === null;

/**
 * Which message of this window began each turn, and which wait. The log says it, or the chat, which
 * has it from the same events. A turn that names no message takes the oldest one that waited when it
 * was first heard of; `prompts` is what was known before, and stands, because a chat forgets it when
 * the turn settles. There the scheduler's receipt for a message takes the oldest one that was `left`
 * when the session went. `named` are the messages that the log holds, which are drawn from there.
 */
export function pairTurns(
  {
    items,
    streaming,
    turnBubbles = new Map(),
    prompts: known = new Map(),
    left = [],
    currentTurnId = null,
  }: LiveTail,
  recorded: ReadonlyMap<string, Recorded> = new Map(),
  named: ReadonlySet<string | null> = new Set(),
): { readonly prompts: HeardTurns["prompts"]; readonly waiting: readonly UserRow[] } {
  const rows = [...copiesIn(items).values()];
  const byRequest = new Map(rows.map(({ id, requestId }) => [requestId, id]));
  const acknowledged = new Set(rows.flatMap((row) => (row.requestId === undefined ? [] : row.id)));
  const prompts = new Map(known);
  // Of any other bubble the chat too goes by the order.
  for (const [turn, bubble] of turnBubbles) if (acknowledged.has(bubble)) prompts.set(turn, bubble);
  for (const row of items) {
    if (row.kind !== "settled" || row.unsent === true || row.payload.requestId == null) continue;
    const copy = byRequest.get(row.payload.requestId);
    if (copy !== undefined) prompts.set(row.payload.turnId, copy);
  }
  for (const [turn, { copy }] of recorded) if (copy !== undefined) prompts.set(turn, copy);

  const taken = new Set(prompts.values());
  const waiting: UserRow[] = [];
  const unsent = left.filter((id) => !taken.has(id) && !named.has(id));
  const meet = (turn: string, seq = Number.POSITIVE_INFINITY, receipt = false): void => {
    if (prompts.has(turn)) return;
    // One that the log named goes to the turn that names it.
    const oldest = waiting.find(({ requestId }) => requestId === undefined);
    // A turn that ran already when the message was sent is another's: the log, its event's seq or the chat says so.
    const began = Math.min(seq, recorded.get(turn)?.seq ?? seq);
    const before = began <= (oldest?.sentAfter ?? -1);
    const asked = before || bubbleOfTurn(turnBubbles, turn) === null ? undefined : oldest;
    if (asked !== undefined) waiting.splice(waiting.indexOf(asked), 1);
    prompts.set(turn, asked?.id ?? (receipt ? unsent.shift() : null) ?? null);
  };
  for (const row of items) {
    if (row.kind === "user") {
      const over = row.failure === "unsent" || row.failure === "unknown" || left.includes(row.id);
      if (!over && !taken.has(row.id) && !named.has(row.id)) waiting.push(row);
    } else if (!isNoTurns(row) && (row.kind !== "permission" || recorded.has(row.payload.turnId))) {
      // A sub-agent's question names a turn that is none of this thread's.
      const receipt = row.kind === "settled" && isReceipt(row.payload.error);
      meet(row.payload.turnId, Number(row.id), receipt);
    }
  }
  for (const { turnId } of streaming.values()) meet(turnId);
  if (currentTurnId !== null) meet(currentTurnId);
  return { prompts, waiting: waiting.filter(({ failure }) => failure === null) };
}

/**
 * After which event each message of this window was sent, by its id: the newest one that the chat had
 * heard by then, or that `began` gives for a message before it, as the start of its turn.
 */
export function sentAfter(
  items: LiveTail["items"],
  began: ReadonlyMap<string | null, number> = new Map(),
): ReadonlyMap<string, number> {
  const sent = new Map<string, number>();
  let after = -1;
  for (const row of items) {
    if (row.kind === "user") {
      sent.set(row.id, Math.max(after, row.sentAfter ?? -1));
      after = Math.max(after, began.get(row.id) ?? -1);
    } else {
      const seq = Number(row.id);
      if (Number.isFinite(seq)) after = Math.max(after, seq);
    }
  }
  return sent;
}

/** What this window's own copy says of a message that no turn answers; null where it stands in the box instead, or nowhere. */
export function fateOf({ failure, requestId }: UserRow): Unstarted | null {
  if (failure === "unknown") return "lost";
  // One that the backend refused went back to where it was typed.
  if (failure === "unsent") return requestId === undefined ? null : "unsent";
  return failure === null ? "waiting" : null;
}

/** The words of a message that the log holds. This window's own come first: the log's may be cut or redacted. */
export function wordsOfMessage(
  { client, seq, at, text: kept, truncated, bytes }: Prompt,
  copies: ReadonlyMap<string, UserRow>,
): Asked | null {
  const copy = copies.get(client ?? "");
  if (copy !== undefined) return { text: copy.text, seq, at, cutFrom: null, own: copy.id };
  return kept === null
    ? null
    : { text: kept, seq, at, cutFrom: truncated ? bytes : null, own: null };
}

/** Why `turn` has no words over it. */
export function wordlessOf({ log, prompts }: Recording, { prompt, seq }: Turn): Wordless {
  if (prompt !== null) return prompts.has(prompt) ? "unsaved" : "unloaded";
  const first = log.find(seq);
  if (isByItself(first)) return "nobody";
  // Its start names a message, or it is newer than the recording.
  return first === undefined || first.type === "agent_turn_dispatched" ? "unloaded" : "unsaved";
}

export const sameWords = (a: Asked | null, b: Asked | null): boolean =>
  a?.text === b?.text &&
  a?.seq === b?.seq &&
  a?.at === b?.at &&
  a?.cutFrom === b?.cutFrom &&
  a?.own === b?.own;
