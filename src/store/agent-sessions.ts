/**
 * Live provider-adapter agent sessions (Claude Code, Codex) and their
 * chat transcripts, fed by the `agent_*` event family through
 * `#hooks/useAgentSessionEvents` (mounted once at the app root) and by the
 * server's session list (`hydrate`). A list is newer than every event at or
 * below its `asOfSeq`, and an event past it is newer than the list, whichever
 * of the two arrives first.
 *
 * - `sessions`: one entry per worker with a live session, from
 *   `agent_session_started` / `agent_session_exited` and from the list, which
 *   also names the sessions that started before this client attached. An
 *   entry here, or one in `transcripts`, is what makes `WorkerAIPanel` render
 *   `AgentChat` (turns go to the session via `agent_send_turn`) instead of
 *   the webview `AIChat`; a worker's PTY and its agent session are
 *   independent resources.
 * - `ended`: the workers whose session is over while its transcript is kept,
 *   with the seq of the exit and the provider that ran it.
 * - `killed`: the seq at which each worker was killed, so a list read before
 *   that brings nothing of it back.
 * - `turnModels`: the model of a turn the provider moved to another one,
 *   until that turn settles. `useSessionModel` reads it before the session's.
 * - `transcripts`: each session's chat, reduced from its events here
 *   rather than inside `AgentChat`, so it survives the chat unmounting
 *   (tab switches) and is rebuilt from the backfilled event log.
 *
 * Every transcript item is an `agent_*` event, a question the server's list
 * names, or the person's own optimistic message; nothing is fabricated.
 *
 * @module agent-sessions
 */

import { type Draft, enableArrayMethods, enableMapSet } from "immer";
import { create } from "zustand";
import { immer } from "zustand/middleware/immer";
import type {
  AgentBlockPayload,
  AgentModelChangedPayload,
  AgentPermissionRequestPayload,
  AgentPermissionResolvedPayload,
  AgentSessionList,
  AgentSessionSnapshot,
  AgentSessionStartedPayload,
  AgentToolCallPayload,
  AgentToolResultPayload,
  AgentTurnDeltaPayload,
  AgentTurnDispatchedPayload,
  AgentTurnRequestedPayload,
  AgentTurnSettledPayload,
  OpenPermission,
  OpenTurn,
  PermissionDecision,
  ProviderId,
  ResolvedBy,
  TrustTier,
  TurnSlots,
} from "#lib/agent-events";
import { mayBeUnsent, newestOf } from "#lib/agent-events";

// Required for immer producers that mutate native Map instances (below).
enableMapSet();
// Makes `find`, `filter` and the other searching array methods read the base
// array and draft only the rows they return, so a settle or a tool result does
// not build a proxy per transcript row. `map` is not covered: the reducers
// below locate rows and mutate them instead of rebuilding the array.
enableArrayMethods();

/**
 * Where a permission request stands. `report`: the provider already
 * decided (the request carries a `suggestedDecision`, e.g. a denial
 * Claude Code reports after the fact); `pending`: the provider is
 * blocked waiting for an answer (`interactivePermissions`, no
 * `suggestedDecision`);
 * `answering`: an answer is in flight; `unknown`: its reply was lost, and nobody
 * can say whether it arrived, until the log or a newer list does;
 * `allow`/`deny`: answered;
 * `expired`: nobody answered it before its time, its turn or its session ended;
 * `gone`: the provider withdrew it, or it is no longer open and nothing here
 * says why (the server's list no longer names it, or an answer came too late).
 * The log's `agent_permission_resolved` has the last word, and `by` on the row
 * is what it said.
 */
export type PermissionState =
  "report" | "pending" | "answering" | "unknown" | PermissionDecision | "expired" | "gone";

/** One row of an agent chat transcript. */
export type AgentTranscriptItem =
  | {
      readonly id: string;
      readonly kind: "user";
      readonly text: string;
      /**
       * `unsent`: no turn ran, because the backend refused the send, the
       * message was ended while it waited, or the session ended before the log
       * had it; `turn`: the send was admitted and its turn settled as an error
       * (a cancel included); `unknown`: nobody can say what became of it,
       * because the reply to the send was lost, or the log has no ending and the
       * session is gone or has begun a later turn; `null`: none of these. What
       * the log says later of the message replaces `unsent` and `unknown`.
       */
      readonly failure: "unsent" | "turn" | "unknown" | null;
      /**
       * The head of the newest list when the message was sent: no event at or
       * below it is this message's. Absent when no list had been read.
       */
      readonly sentAfter?: number;
      /**
       * The id the log gave the message, which its ending names. Absent until
       * the log has it, and for good when the backend refused it.
       */
      readonly requestId?: string;
    }
  | { readonly id: string; readonly kind: "block"; readonly payload: AgentBlockPayload }
  | {
      readonly id: string;
      readonly kind: "tool_call";
      readonly payload: AgentToolCallPayload;
      /** `null` until the matching `agent_tool_result` arrives (`callOfResult`). */
      readonly result: AgentToolResultPayload | null;
      /** The seq of that result, where its event was heard. */
      readonly resultSeq?: number;
      /** The row was made from `result`: its call is not here, and `id` is the result's seq. */
      readonly isResultOnly?: true;
    }
  | {
      /** The React key. It never changes, so a listed question's buttons stay mounted when its event arrives. */
      readonly id: string;
      readonly kind: "permission";
      readonly payload: AgentPermissionRequestPayload;
      readonly state: PermissionState;
      /** The seq of its event, `null` while the log has not acknowledged it; absent when `id` is that seq (`askSeq`). */
      readonly seq?: number | null;
      /** Whether `payload.input` or its `message` is only a part of what the provider sent, cut for the list. */
      readonly inputTruncated?: boolean;
      /** When the server denies it unanswered, Unix ms, as the list said; `null` when it never does. */
      readonly expiresAtMs?: number | null;
      /** What ended it, as the log says; absent while it is open, and where no event said. */
      readonly by?: ResolvedBy;
      /** Why Swarm declined it by itself; absent where it did not. */
      readonly why?: string;
    }
  | {
      readonly id: string;
      /** The provider moved to another model in the middle of a turn. */
      readonly kind: "model";
      readonly payload: AgentModelChangedPayload & { readonly turnId: string };
    }
  | {
      readonly id: string;
      readonly kind: "settled";
      readonly payload: AgentTurnSettledPayload;
      /**
       * Whether it ended a message that never became a turn. `false`: it reads
       * so, but nothing here tells whether the turn ran before this window could
       * hear of it. Absent when a turn ran.
       */
      readonly unsent?: boolean;
    };

/** A message that this window sent. */
type UserItem = Extract<AgentTranscriptItem, { kind: "user" }>;

/** A permission request in a transcript. */
export type PermissionItem = Extract<AgentTranscriptItem, { kind: "permission" }>;

/** The seq of a request's event; `null` while the log has not acknowledged it. */
export function askSeq(item: Pick<PermissionItem, "id" | "seq">): number | null {
  if (item.seq !== undefined) return item.seq;
  const seq = Number(item.id);
  return Number.isInteger(seq) ? seq : null;
}

/** Live, not-yet-finalized text of one `(turnId, blockIndex)` block, from `agent_turn_delta`. */
interface StreamingBlock {
  readonly turnId: string;
  readonly kind: string;
  readonly text: string;
  /** Where in `text` words may be missing, that streamed while this window did not hear them. */
  readonly breaks?: readonly number[];
  /** The stream was lost since the last piece of it, so that the next one may not follow on. */
  readonly broken?: true;
}

/** One worker's agent chat. */
export interface AgentTranscript {
  readonly items: readonly AgentTranscriptItem[];
  /** In-progress blocks keyed `turnId:blockIndex`, replaced by their `agent_block` when finalized. */
  readonly streaming: ReadonlyMap<string, StreamingBlock>;
  /**
   * The turn of which something the log keeps was heard since the stream attached: a block that begins
   * to stream in it now began in sight. The first one of another turn may have begun before.
   */
  readonly turnInSight: string | null;
  /**
   * Turns admitted but not yet settled — a count, not a flag: queued
   * sends each await their own `agent_turn_settled`. The length of `openBubbles`.
   */
  readonly pendingTurns: number;
  /** The user bubbles whose message still waits for its ending, so that each gives its place back once. */
  readonly openBubbles: readonly string[];
  /**
   * Permission requests still open in the chat (`pending`, `answering` or `unknown`).
   * One stops counting when its `agent_permission_resolved` arrives, it is
   * answered here, a list no longer names it, its turn settles or the session
   * exits; a daemon that never sends that event leaves the other four. Kept as
   * a count, so the shell's Needs Approval marks never scan the rows.
   */
  readonly waitingApprovals: number;
  /**
   * What became here of each permission request that waited, by the seq of its
   * event: when it was answered (the log's time where the log says it), or null
   * while it is open. The Recorder asks this for what its log does not say: a
   * daemon may record no answer.
   */
  readonly asks: ReadonlyMap<number, number | null>;
  /**
   * The seq of the newest ending of a question, by turn and request id, until
   * that turn settles. A provider can ask again under the same id in the same
   * turn, and an event or a list may arrive late: a question is open only when
   * it is newer than this.
   */
  readonly endedAsks: ReadonlyMap<string, ReadonlyMap<string, number>>;
  /**
   * The turn currently producing events — what Cancel targets.
   * A turn has no id before it starts; from then on the latest event's
   * `turnId` is the running one, because a session runs its turns strictly in
   * order, unless a newer list says otherwise. A permission request that may be
   * a sub-agent's never sets it (`mayBeSubAgents`), which can be the session's
   * own while the session is unknown.
   */
  readonly currentTurnId: string | null;
  /**
   * The user bubble whose turn a Cancel is waiting for, pressed before that
   * turn's first event gave it an id; `null` when none waits. It names the
   * bubble, so it is dropped when that bubble's turn settles or its send is
   * refused, and never carries over to this window's next message.
   */
  readonly cancelRequestedFor: string | null;
  /**
   * Optimistic user bubbles still waiting for their turn's first event,
   * oldest first. The log joins a turn to its bubble by the message it names
   * (`requestBubbles`). Where it names none, order does: turns run in
   * submission order, so the first event with an unmapped `turnId` belongs to
   * the oldest bubble here that no request names, unless a list newer than that
   * event had been read when the bubble was sent. The bubble's own row, when it
   * comes after that, takes it back.
   */
  readonly unmappedBubbles: readonly string[];
  /**
   * The `requestId` of a message that the log holds, by its row or by the
   * reply to its send → the seq of its row, which every
   * event of its turn has as its `causeSeq`, and the user bubble that is it:
   * `NO_BUBBLE` when another window sent it, or `null` when its client gave no
   * id to tell. An entry goes when its message ends.
   */
  readonly requestBubbles: ReadonlyMap<
    string,
    { readonly seq: number; readonly bubbleId: string | null }
  >;
  /**
   * `turnId` → the user bubble that started it (to mark it failed on an error
   * settle), or `NO_BUBBLE`, also for a turn that Codex runs by itself, or
   * `LISTED_TURN`.
   */
  readonly turnBubbles: ReadonlyMap<string, string>;
}

/** The empty transcript every session starts from. */
const EMPTY_TRANSCRIPT: AgentTranscript = {
  items: [],
  streaming: new Map(),
  turnInSight: null,
  pendingTurns: 0,
  openBubbles: [],
  waitingApprovals: 0,
  asks: new Map(),
  endedAsks: new Map(),
  currentTurnId: null,
  cancelRequestedFor: null,
  unmappedBubbles: [],
  requestBubbles: new Map(),
  turnBubbles: new Map(),
};

/**
 * An `agent_*` transcript event, as the bus delivers it (`seq` is its stable row
 * id, `ts` its time in Unix ms, `causeSeq` the row of the message its turn answers).
 */
export type AgentTranscriptEvent = { readonly causeSeq?: number | undefined } & (
  | {
      readonly type: "agent_turn_requested";
      readonly seq: number;
      readonly ts?: number;
      readonly payload: AgentTurnRequestedPayload;
    }
  | {
      readonly type: "agent_turn_dispatched";
      readonly seq: number;
      readonly ts?: number;
      readonly payload: AgentTurnDispatchedPayload;
    }
  | {
      readonly type: "agent_turn_delta";
      readonly seq: number;
      readonly ts?: number;
      readonly payload: AgentTurnDeltaPayload;
    }
  | {
      readonly type: "agent_block";
      readonly seq: number;
      readonly ts?: number;
      readonly payload: AgentBlockPayload;
    }
  | {
      readonly type: "agent_tool_call";
      readonly seq: number;
      readonly ts?: number;
      readonly payload: AgentToolCallPayload;
    }
  | {
      readonly type: "agent_tool_result";
      readonly seq: number;
      readonly ts?: number;
      readonly payload: AgentToolResultPayload;
    }
  | {
      readonly type: "agent_permission_request";
      readonly seq: number;
      readonly ts?: number;
      readonly payload: AgentPermissionRequestPayload;
    }
  | {
      readonly type: "agent_permission_resolved";
      readonly seq: number;
      readonly ts?: number;
      readonly payload: AgentPermissionResolvedPayload;
    }
  | {
      readonly type: "agent_turn_settled";
      readonly seq: number;
      readonly ts?: number;
      readonly payload: AgentTurnSettledPayload;
    }
);

/** A live session: what its start announced, and what the server's list adds. */
interface StoredSession extends AgentSessionStartedPayload {
  readonly trustTier?: TrustTier | null | undefined;
  readonly startedAtMs?: number | undefined;
  /** `undefined`: nobody has said; `null`: no turn runs. */
  readonly turn?: OpenTurn | null | undefined;
  /** The questions open now, kept current from the events; `undefined`: nobody has said. */
  readonly openPermissions?: readonly OpenPermission[] | undefined;
  /** The log head the list was read at; absent when only events made this entry. */
  readonly asOfSeq?: number | undefined;
  /** The seq of the start event that made this entry; absent when a list made it. */
  readonly startedSeq?: number | undefined;
}

interface AgentSessionStoreState {
  readonly sessions: Map<string, StoredSession>;
  /** Sessions that are over: the seq of the exit, and the provider when it was known. */
  readonly ended: Map<string, { readonly seq: number; readonly provider: ProviderId | null }>;
  readonly killed: Map<string, number>;
  readonly turnModels: Map<string, { readonly turnId: string; readonly model: string }>;
  readonly transcripts: Map<string, AgentTranscript>;
  /** Whether the server's session list has been read. */
  readonly listed: boolean;
  /** How many lists were read: what was in doubt before one is judged by the next. */
  readonly lists: number;
  /** The `asOfSeq` of the newest list; -1 before the first. */
  readonly listSeq: number;
  /** The turns running and waiting under the concurrency limit, as the newest list counted them. */
  readonly slots: TurnSlots | null;
  /** The newest seq reduced here, per worker. */
  readonly heard: Map<string, number>;
}

/** The actions that take a `seq` default it to "newer than any list", for a caller without one. */
interface AgentSessionStoreActions {
  readonly setSession: (workerId: string, info: AgentSessionStartedPayload, seq?: number) => void;
  /**
   * Merges the server's session list. It wins over every event at or below its
   * `asOfSeq` and loses to every event past it; one older than the last list
   * read changes nothing.
   */
  readonly hydrate: (list: AgentSessionList) => void;
  /**
   * Ends a worker's session and keeps its transcript: open questions expire,
   * nobody can say what became of a message that the log holds without an
   * ending, and one that it does not hold is unsent.
   */
  readonly endSession: (workerId: string, seq: number) => void;
  /** Puts the event of a listed question, read back from the log, into its row. */
  readonly completeRequest: (seq: number, payload: AgentPermissionRequestPayload) => void;
  /**
   * Drops all that is kept of a worker: its session, its transcript and its
   * end. With the `seq` of its kill, no list read before that restores them.
   */
  readonly removeSession: (workerId: string, seq?: number) => void;
  /**
   * Puts a change within a turn into the transcript, and shows the model that really answers: for the rest of the session (scope
   * `session`) or until the named turn settles (scope `turn`).
   */
  readonly changeModel: (change: AgentModelChangedPayload, seq?: number) => void;
  /**
   * Reduces one `agent_*` event into its worker's transcript. One of a killed
   * worker changes nothing: the ending of a message that waited may follow the
   * kill, and must not bring the transcript back.
   */
  readonly applyEvent: (event: AgentTranscriptEvent) => void;
  /**
   * The stream has attached, for the first time or again. Pieces of text that were sent before are in no
   * log, so whatever goes on streaming may lack some.
   */
  readonly breakStreams: () => void;
  /** Appends the caller's own message as an optimistic bubble and counts its turn as pending. */
  readonly addUserTurn: (workerId: string, bubbleId: string, text: string) => void;
  /**
   * Takes the reply to a send: the message is in the log as `requestId`, at
   * `seq`. That row need not come: the event bus can fail to read a gap back.
   * Changes nothing when that row did come. A message whose settle came first
   * ends as it says.
   */
  readonly recordSend: (
    workerId: string,
    bubbleId: string,
    reply: { readonly requestId: string; readonly seq: number },
  ) => void;
  /**
   * Reconciles a send that did not succeed: refused (`unsent`), or without a
   * reply (`unknown`). A message that the log already told of is left alone:
   * its ending comes from there.
   */
  readonly failUserTurn: (
    workerId: string,
    bubbleId: string,
    failure?: "unsent" | "unknown",
  ) => void;
  /**
   * Remembers a Cancel pressed while no turn has an id yet, for the oldest
   * message still waiting for its turn's first event.
   */
  readonly requestCancel: (workerId: string) => void;
  /**
   * The id of the running turn when a remembered Cancel was meant for it, and
   * forgets that Cancel; `null` otherwise. The caller sends the cancel.
   */
  readonly takeCancelRequest: (workerId: string) => string | null;
  /**
   * Moves the newest permission request with `requestId` to `state`. With `from`,
   * only a request still in that state moves — so an answer resolving
   * after the turn settled cannot overwrite `expired`. Returns whether
   * the request moved.
   */
  readonly setPermissionState: (
    workerId: string,
    requestId: string,
    state: PermissionState,
    from?: PermissionState,
  ) => boolean;
}

type TranscriptDraft = Draft<AgentTranscript>;
type SessionDraft = Draft<StoredSession>;

/** The bubble in `turnBubbles` and `requestBubbles` of a message this window did not send and never counted as pending. */
const NO_BUBBLE = "";

/** In `turnBubbles`, `NO_BUBBLE` for the running turn as a list named it, until its first event comes. */
const LISTED_TURN = "listed";

/** The bubble of the message that `turnId` answers; null where it is known to be none of this window's, undefined where nothing is known. */
export function bubbleOfTurn(
  bubbles: AgentTranscript["turnBubbles"] | undefined,
  turnId: string,
): string | null | undefined {
  const bubble = bubbles?.get(turnId);
  return bubble === NO_BUBBLE || bubble === LISTED_TURN ? null : bubble;
}

function streamKey(turnId: string, blockIndex: number): string {
  return `${turnId}:${blockIndex}`;
}

/** The bubbles of the messages in the log that have not ended there. */
function namedBubbles(t: TranscriptDraft): Set<string | null> {
  return new Set([...t.requestBubbles.values()].map(({ bubbleId }) => bubbleId));
}

/**
 * Maps `turnId` by order to the oldest unmapped bubble that no recorded message
 * names, once. A turn heard only from events older than the list is `NO_BUBBLE`
 * when that bubble was sent after the list was read, or when there is none.
 */
function mapTurn(t: TranscriptDraft, turnId: string, seq: number, late: boolean): void {
  if (t.turnBubbles.has(turnId)) return;
  const named = namedBubbles(t);
  const oldest = t.unmappedBubbles.find((id) => !named.has(id));
  if (late) {
    const bubble = t.items.find((item) => item.id === oldest);
    if (bubble?.kind !== "user" || seq <= (bubble.sentAfter ?? -1)) {
      t.turnBubbles.set(turnId, NO_BUBBLE);
      return;
    }
  }
  // Nothing sent here waits for a turn, so none sent later can be this one's.
  give(t, turnId, oldest ?? NO_BUBBLE);
}

/** Maps `turnId` to `bubbleId`, which waits for its turn no longer. */
function give(t: TranscriptDraft, turnId: string, bubbleId: string): void {
  t.unmappedBubbles = t.unmappedBubbles.filter((id) => id !== bubbleId);
  t.turnBubbles.set(turnId, bubbleId);
}

/**
 * Whether `turnId` has its settle. A line about it that comes later adds its row
 * at most: the turn does not run again and is no waiting message's. A turn that
 * runs is in `turnBubbles`, so its rows are not searched on every delta.
 */
function isOver(t: TranscriptDraft, turnId: string): boolean {
  return (
    !t.turnBubbles.has(turnId) &&
    t.items.some((item) => item.kind === "settled" && item.payload.turnId === turnId)
  );
}

/**
 * Counts `bubbleId` as waiting for its ending, or no longer: then it waits for
 * no turn, and a Cancel pressed for it has nothing to stop.
 */
function setOpen(t: TranscriptDraft, bubbleId: string, open: boolean): void {
  t.openBubbles = t.openBubbles.filter((id) => id !== bubbleId);
  if (open) t.openBubbles.push(bubbleId);
  else {
    t.unmappedBubbles = t.unmappedBubbles.filter((id) => id !== bubbleId);
    if (t.cancelRequestedFor === bubbleId) t.cancelRequestedFor = null;
  }
  t.pendingTurns = t.openBubbles.length;
}

function bubbleOf(t: TranscriptDraft, bubbleId: string | null | undefined) {
  const item = t.items.find(({ id, kind }) => kind === "user" && id === bubbleId);
  return item?.kind === "user" ? item : undefined;
}

/**
 * The log has this window's message, so it waits for its ending, whatever became
 * of the send's reply. With `gone`, nothing is left that could end it: then
 * nobody can say what became of it, unless its ending is still to be read.
 */
function recorded(t: TranscriptDraft, bubbleId: string | null | undefined, gone: boolean): void {
  const bubble = bubbleOf(t, bubbleId);
  if (!bubble) return;
  bubble.failure = gone ? "unknown" : null;
  setOpen(t, bubble.id, !gone);
}

/** The log has the ending of `bubble`'s message, whose turn `ran` or never began. */
function endMessage(
  t: TranscriptDraft,
  bubble: Draft<UserItem>,
  status: AgentTurnSettledPayload["status"],
  ran: boolean,
): void {
  setOpen(t, bubble.id, false);
  bubble.failure = status !== "error" ? null : ran ? "turn" : "unsent";
}

/**
 * Maps `turnId` to the bubble of the message it answers, which `event` names by
 * its id or by its row: the log can lack a turn's start, and then the first
 * event that names the message says whose the turn is, whatever order had said.
 * A message without an id of its client's is found by order; one this window
 * never saw recorded is not its own, because its own would have been. Returns
 * the seq of the message's row, where it is known.
 */
function mapMessage(
  t: TranscriptDraft,
  turnId: string,
  event: Pick<AgentTranscriptEvent, "seq" | "causeSeq">,
  late: boolean,
  requestId?: string | null,
): number | undefined {
  const message =
    requestId == null
      ? [...t.requestBubbles.values()].find(({ seq }) => seq === event.causeSeq)
      : t.requestBubbles.get(requestId);
  const isNamed = requestId != null || event.causeSeq !== undefined;
  const bubbleId = message === undefined && isNamed ? NO_BUBBLE : (message?.bubbleId ?? null);
  if (bubbleId !== null && bubbleId !== NO_BUBBLE) give(t, turnId, bubbleId);
  else if (!t.turnBubbles.has(turnId)) {
    if (bubbleId === null) mapTurn(t, turnId, event.seq, late);
    else give(t, turnId, NO_BUBBLE);
  }
  return message?.seq ?? event.causeSeq;
}

/**
 * An event of the turn `turnId` came. A session runs one turn at a time, one that
 * Codex runs by itself included, so the first event of a turn says that every
 * turn before it is over, though the log holds no ending of it: nobody can say
 * what became of its message, and its questions take no answer. With `listed` the
 * running turn is known from the list alone, and may be a later one than this.
 */
function endOthers(t: TranscriptDraft, turnId: string, seq: number, listed: boolean): void {
  const bubbleId = t.turnBubbles.get(turnId);
  if (bubbleId === LISTED_TURN) t.turnBubbles.set(turnId, NO_BUBBLE);
  // One that a list named begins here with its first event, unless a later one has begun.
  if (bubbleId !== undefined && (bubbleId !== LISTED_TURN || t.currentTurnId !== turnId)) return;
  const over = new Set(t.turnBubbles.keys());
  // One that only the list named is not among them while a message sent here waits for its turn.
  if (t.currentTurnId !== null) {
    if (listed) over.delete(t.currentTurnId);
    else over.add(t.currentTurnId);
  }
  over.delete(turnId);
  if (over.size === 0) return;
  for (const other of over) {
    recorded(t, t.turnBubbles.get(other), true);
    dropStream(t, other);
    if (t.currentTurnId === other) t.currentTurnId = null;
  }
  endWaiting(t, "gone", (item) => {
    const asked = askSeq(item);
    return over.has(item.payload.turnId) && asked !== null && asked < seq;
  });
}

/**
 * A turn of the message recorded at `at` has begun, and a session answers its
 * messages one after another, in the order the log recorded them. So one recorded
 * before that and still open has an ending that the log does not hold. The
 * message keeps its entry in `requestBubbles`: a row that still comes for it says
 * more.
 */
function endEarlier(t: TranscriptDraft, at: number | undefined): void {
  if (at === undefined) return;
  for (const { seq, bubbleId } of t.requestBubbles.values()) {
    if (seq < at && t.openBubbles.includes(bubbleId ?? NO_BUBBLE)) recorded(t, bubbleId, true);
  }
}

/**
 * Whether Codex forwarded this request for a sub-agent, whose thread shares the
 * session's connection, as far as is known here. Its turn is not one of this
 * session's: no output or settle arrives for it, and Cancel cannot stop it. While
 * the session is unknown, so is its thread, and only a request that has a message
 * as its cause is known to be the session's own.
 */
function mayBeSubAgents(
  { input }: AgentPermissionRequestPayload,
  causeSeq: number | undefined,
  session: AgentSessionStartedPayload | undefined,
): boolean {
  if (typeof input !== "object" || input === null || !("threadId" in input)) return false;
  if (session === undefined) return causeSeq === undefined;
  return session.provider === "codex" && input.threadId !== session.sessionKey;
}

/** Whether a question is open as far as this window knows: nobody has answered it, or what became of the answer is not known. */
export const isWaiting = ({ state }: Pick<PermissionItem, "state">): boolean =>
  state === "pending" || state === "answering" || state === "unknown";

/** Recounts `waitingApprovals`; for the only changes that can move it: a request, its answer, an end, a list. */
function recountWaiting(t: TranscriptDraft): void {
  t.waitingApprovals = t.items.filter(
    (item) => item.kind === "permission" && isWaiting(item),
  ).length;
}

/** The newest row of a request that `fits`: a provider may use a request id again, also in the same turn. */
function requestRow(
  t: TranscriptDraft,
  requestId: string,
  turnId?: string,
  fits: (row: Draft<PermissionItem>, seq: number | null) => boolean = () => true,
): Draft<PermissionItem> | undefined {
  const row = t.items.findLast(
    (item) =>
      item.kind === "permission" &&
      item.payload.requestId === requestId &&
      (turnId === undefined || item.payload.turnId === turnId) &&
      fits(item, askSeq(item)),
  );
  return row?.kind === "permission" ? row : undefined;
}

/**
 * The row of the question asked at `seq`, which is null while the log has not
 * acknowledged it. A row without a seq is this question's too, unless it ended
 * before this one was asked (`asked`, the seq it is at least as new as).
 */
function questionRow(
  t: TranscriptDraft,
  { requestId, turnId }: Pick<AgentPermissionRequestPayload, "requestId" | "turnId">,
  seq: number | null,
  asked: number,
): Draft<PermissionItem> | undefined {
  const endedAt = t.endedAsks.get(turnId)?.get(requestId);
  return requestRow(t, requestId, turnId, (row, rowSeq) =>
    seq !== null && rowSeq !== null
      ? rowSeq === seq
      : isWaiting(row) || endedAt === undefined || endedAt > asked,
  );
}

/** Records in `asks` where a request stands: open, or when it was answered. `at` is the log's time of the answer, and replaces this window's. */
function recordAsk(t: TranscriptDraft, row: Draft<PermissionItem>, at?: number): void {
  const seq = askSeq(row);
  if (seq === null) return;
  if (isWaiting(row)) t.asks.set(seq, null);
  else if (row.state === "allow" || row.state === "deny") {
    t.asks.set(seq, at ?? t.asks.get(seq) ?? Date.now());
  } else t.asks.delete(seq);
}

/** Ends the waiting of the rows `which` picks: nothing here can answer them any more. */
function endWaiting(
  t: TranscriptDraft,
  state: "expired" | "gone",
  which: (item: Draft<PermissionItem>) => boolean,
): void {
  const waiting = t.items.filter((item) => item.kind === "permission" && isWaiting(item));
  for (const item of waiting) {
    if (item.kind !== "permission" || !which(item)) continue;
    item.state = state;
    recordAsk(t, item);
  }
  recountWaiting(t);
}

/**
 * The call that a result read at `seq` belongs to. A model service can give one
 * id to several calls, also in one turn: it is one of the result's own turn that
 * came before it and has none yet, and of those {@link newestOf} them.
 */
function callOfResult(
  t: TranscriptDraft,
  { toolUseId, turnId, content }: AgentToolResultPayload,
  seq: number,
) {
  // One search, because each row that a search gives back becomes a draft.
  const open = t.items.filter(
    (item): item is Extract<typeof item, { kind: "tool_call" }> =>
      item.kind === "tool_call" &&
      item.payload.toolUseId === toolUseId &&
      item.payload.turnId === turnId &&
      item.result === null &&
      Number(item.id) < seq,
  );
  return newestOf(open, ({ payload }) => payload.input, content);
}

/** Adds a row. One that came late takes its place by seq, among the rows a seq orders. */
function place(t: TranscriptDraft, row: Draft<AgentTranscriptItem>, late: boolean): void {
  const at = Number(row.id);
  const later = late
    ? t.items.findIndex((item) => {
        if (item.kind === "user") return at <= (item.sentAfter ?? -1);
        const seq = item.kind === "permission" ? askSeq(item) : Number(item.id);
        return seq !== null && seq > at;
      })
    : -1;
  if (later === -1) t.items.push(row);
  else t.items.splice(later, 0, row);
}

/** Puts the event of a listed question into its row; its buttons stay mounted, because its id stays. */
function complete(
  t: TranscriptDraft,
  row: Draft<PermissionItem>,
  seq: number,
  payload: AgentPermissionRequestPayload,
): void {
  row.payload = payload;
  row.seq = seq;
  row.inputTruncated = false;
  recordAsk(t, row);
}

/** The state of a question that ended, by what the log says ended it. */
function endedState({ by, decision }: AgentPermissionResolvedPayload): PermissionState {
  if (by === "user") return decision ?? "gone";
  return by === "provider" ? "gone" : "expired";
}

/**
 * Closes the questions a list read at `asOfSeq` does not name. An answer in
 * flight leaves the list before its reply arrives, so only a row at rest is gone.
 */
function closeUnlisted(
  t: TranscriptDraft,
  asOfSeq: number,
  named: ReadonlySet<Draft<PermissionItem>>,
): void {
  endWaiting(t, "gone", (item) => {
    const seq = askSeq(item);
    return item.state !== "answering" && !named.has(item) && (seq === null || seq <= asOfSeq);
  });
}

/** Forgets what `turnId` has streamed and no `agent_block` holds. */
function dropStream(t: TranscriptDraft, turnId: string): void {
  for (const [key, block] of t.streaming) {
    if (block.turnId === turnId) t.streaming.delete(key);
  }
}

/**
 * Reduces one event into its transcript. A `late` one is older than the
 * server's newest list, read at `listSeq`: it brings its row, in its place, and
 * moves nothing the list already said more of. `heard` is the newest event before
 * this one; `over`: the session has exited.
 */
function reduce(
  t: TranscriptDraft,
  event: AgentTranscriptEvent,
  session: StoredSession | undefined,
  listSeq: number,
  heard: number,
  over: boolean,
): void {
  const late = event.seq <= listSeq;
  // That list leaves the worker out: its session is gone, or closing and takes nothing more.
  const gone = late && session?.asOfSeq !== listSeq;
  const id = `${event.seq}`;
  const runs = (turnId: string): void => {
    if (isOver(t, turnId)) return;
    endOthers(t, turnId, event.seq, late);
    if (!late) t.currentTurnId = turnId;
    // One that has its bubble keeps it, so a delta costs no search.
    if (!t.turnBubbles.get(turnId)) endEarlier(t, mapMessage(t, turnId, event, late));
  };
  switch (event.type) {
    case "agent_turn_requested": {
      const { requestId, clientRequestId } = event.payload;
      const mine = bubbleOf(t, clientRequestId);
      const end = t.items.find(
        (item) => item.kind === "settled" && item.payload.requestId === requestId,
      );
      if (end?.kind === "settled") {
        if (!mine) return;
        mine.requestId = requestId;
        // This window was here since before the send, so it would have heard of a turn.
        if (end.unsent === false) end.unsent = true;
        endMessage(t, mine, end.payload.status, end.unsent !== true);
        return;
      }
      t.requestBubbles.set(requestId, {
        seq: event.seq,
        bubbleId: clientRequestId == null ? null : mine ? clientRequestId : NO_BUBBLE,
      });
      if (mine && clientRequestId != null) {
        // A turn that order gave it before its row began before it, so it is not its own.
        if (mine.requestId === undefined) {
          for (const [turnId, bubbleId] of t.turnBubbles) {
            if (bubbleId === clientRequestId) t.turnBubbles.set(turnId, NO_BUBBLE);
          }
        }
        mine.requestId = requestId;
        recorded(t, clientRequestId, gone || over);
        if (!t.openBubbles.includes(clientRequestId)) return;
        // A failed send took it out of those that wait for a turn.
        const waits = new Set([...t.unmappedBubbles, clientRequestId]);
        t.unmappedBubbles = t.items.filter(({ id }) => waits.has(id)).map(({ id }) => id);
      }
      return;
    }
    case "agent_turn_dispatched": {
      const { turnId, requestId } = event.payload;
      if (isOver(t, turnId)) return;
      t.turnInSight = turnId;
      endOthers(t, turnId, event.seq, late);
      if (!late) t.currentTurnId = turnId;
      // A turn that Codex runs by itself answers no message, until one joins it.
      if (requestId == null) t.turnBubbles.set(turnId, NO_BUBBLE);
      else {
        if (t.turnBubbles.get(turnId) === NO_BUBBLE) t.turnBubbles.delete(turnId);
        endEarlier(t, mapMessage(t, turnId, event, late, requestId));
        recorded(t, t.turnBubbles.get(turnId), gone);
      }
      return;
    }
    case "agent_turn_delta": {
      const { turnId, blockIndex, kind, text, restart } = event.payload;
      // Nothing would end the stream of a turn that is over.
      if (isOver(t, turnId)) return;
      runs(turnId);
      if (restart === true) {
        t.turnInSight = turnId;
        dropStream(t, turnId);
      }
      if (text === "") return;
      const key = streamKey(turnId, blockIndex);
      const before = t.streaming.get(key);
      const broken = before === undefined ? t.turnInSight !== turnId : before.broken === true;
      const breaks = [...(before?.breaks ?? []), ...(broken ? [before?.text.length ?? 0] : [])];
      const block = { turnId, kind, text: (before?.text ?? "") + text };
      t.streaming.set(key, breaks.length === 0 ? block : { ...block, breaks });
      return;
    }
    case "agent_block": {
      const { turnId, blockIndex } = event.payload;
      runs(turnId);
      t.turnInSight = turnId;
      t.streaming.delete(streamKey(turnId, blockIndex));
      place(t, { id, kind: "block", payload: event.payload }, late);
      return;
    }
    case "agent_tool_call":
      runs(event.payload.turnId);
      t.turnInSight = event.payload.turnId;
      place(t, { id, kind: "tool_call", payload: event.payload, result: null }, late);
      return;
    case "agent_tool_result": {
      const result = event.payload;
      t.turnInSight = result.turnId;
      const target = callOfResult(t, result, event.seq);
      if (target) {
        target.result = result;
        target.resultSeq = event.seq;
      } else {
        // No such call of its turn in this transcript (e.g. it predates
        // the backfill window): show the result honestly under an unknown
        // tool rather than dropping it or guessing a name.
        const payload = {
          workerId: result.workerId,
          turnId: result.turnId,
          toolUseId: result.toolUseId,
          name: "Unknown Tool",
          input: {},
        };
        place(t, { id, kind: "tool_call", payload, result, isResultOnly: true }, late);
      }
      return;
    }
    case "agent_permission_request": {
      const request = event.payload;
      // A turn's first event can be a request, and that turn must be cancellable.
      if (!mayBeSubAgents(request, event.causeSeq, session)) runs(request.turnId);
      const { requestId, turnId } = request;
      const row = questionRow(t, request, event.seq, event.seq);
      if (row) {
        complete(t, row, event.seq, request);
        recountWaiting(t);
        return;
      }
      // An older one under the same id can no longer be answered: the id names this one now.
      endWaiting(t, "gone", (item) => {
        const { payload } = item;
        const seq = askSeq(item);
        return (
          payload.requestId === requestId &&
          payload.turnId === turnId &&
          seq !== null &&
          seq < event.seq
        );
      });
      // A request that carries a suggested decision reports one the
      // provider already made (a Claude Code denial, classified or not), and
      // so does any from a session known to take no answers. Every other one
      // is a question the provider is blocked on, also while the session is
      // unknown here, unless a newer list does not name it or its ending came first.
      const reported =
        request.suggestedDecision != null || session?.capabilities.interactivePermissions === false;
      const over = late || (t.endedAsks.get(turnId)?.get(requestId) ?? -1) > event.seq;
      const state: PermissionState = reported ? "report" : over ? "gone" : "pending";
      place(t, { id, kind: "permission", payload: request, state }, late);
      if (state === "pending") t.asks.set(event.seq, null);
      recountWaiting(t);
      return;
    }
    case "agent_permission_resolved": {
      const { requestId, turnId, by, note } = event.payload;
      // The log can lack every other row that joins its turn to the message.
      if (event.causeSeq !== undefined) runs(turnId);
      // One with a `by` has its ending. One the list opened without a seq is
      // newer than every ending the list covers.
      const row = requestRow(t, requestId, turnId, (item, seq) =>
        seq === null ? !(late && isWaiting(item)) : item.by === undefined && seq < event.seq,
      );
      const ended = t.endedAsks.get(turnId) ?? new Map<string, number>();
      ended.set(requestId, Math.max(event.seq, ended.get(requestId) ?? -1));
      t.endedAsks.set(turnId, ended);
      if (!row) return;
      row.state = endedState(event.payload);
      row.by = by;
      if (by === "provider" && note != null) row.why = note;
      recordAsk(t, row, event.ts);
      recountWaiting(t);
      return;
    }
    case "agent_turn_settled": {
      const { turnId, requestId, status } = event.payload;
      const ran =
        t.turnBubbles.has(turnId) || t.currentTurnId === turnId || !mayBeUnsent(event.payload);
      // Of a message whose row is not here, the turn can have run before this window did. Only
      // a list that names the session tells: one that is closing is in none, and its turn is open yet.
      const told = t.requestBubbles.has(requestId ?? "") || (!late && session?.asOfSeq === listSeq);
      // One that never became a turn may have been cancelled while an earlier one runs on.
      // And the first event after a list may be the end of the turn before the one it names.
      if (ran) endOthers(t, turnId, event.seq, late || heard <= listSeq);
      const at = mapMessage(t, turnId, event, late, requestId);
      if (ran) endEarlier(t, at);
      const row = { id, kind: "settled", payload: event.payload } as const;
      place(t, ran ? row : { ...row, unsent: told }, late);
      // A settled (or cancelled) turn's unfinalized blocks are dead.
      dropStream(t, turnId);
      // Its unanswered permission questions can no longer be answered.
      endWaiting(t, "expired", (item) => item.payload.turnId === turnId);
      const bubble = bubbleOf(t, t.turnBubbles.get(turnId));
      // The list may already name the turn after this one.
      if (t.currentTurnId === turnId) t.currentTurnId = null;
      if (bubble) endMessage(t, bubble, status, ran);
      if (requestId != null) t.requestBubbles.delete(requestId);
      t.endedAsks.delete(turnId);
      t.turnBubbles.delete(turnId);
      return;
    }
  }
}

function transcriptOf(
  transcripts: Map<string, TranscriptDraft>,
  workerId: string,
): TranscriptDraft {
  let t = transcripts.get(workerId);
  if (!t) {
    t = structuredClone(EMPTY_TRANSCRIPT) as TranscriptDraft;
    transcripts.set(workerId, t);
  }
  return t;
}

/** Brings a session's `turn` and `openPermissions` up to its transcript, for the readers of the session. */
function follow(session: SessionDraft | undefined, t: TranscriptDraft, at: number): void {
  if (!session) return;
  if (t.currentTurnId === null) session.turn = null;
  else if (session.turn?.turnId !== t.currentTurnId) {
    session.turn = { turnId: t.currentTurnId, startedAtMs: at, cancelling: false };
  }
  const known = session.openPermissions ?? [];
  session.openPermissions = t.items
    .filter((item) => item.kind === "permission" && isWaiting(item))
    .flatMap((item) => {
      if (item.kind !== "permission") return [];
      const { requestId, turnId, toolUseId, tool, input, message } = item.payload;
      const before = known.find((ask) => ask.requestId === requestId && ask.turnId === turnId);
      return [
        {
          requestId,
          seq: askSeq(item),
          turnId,
          toolUseId,
          tool,
          input,
          inputTruncated: item.inputTruncated ?? false,
          message,
          askedAtMs: before?.askedAtMs ?? at,
          expiresAtMs: item.expiresAtMs,
        },
      ];
    });
}

/** Whether the server's list already says more of `workerId`'s session than the event at `seq`. */
function isLate(
  sessions: ReadonlyMap<string, StoredSession>,
  workerId: string,
  seq: number,
): boolean {
  return seq <= (sessions.get(workerId)?.asOfSeq ?? -1);
}

/** Raises `heard` to `seq`; a caller without a seq raises nothing. */
function hear(heard: Map<string, number>, workerId: string, seq: number): void {
  if (Number.isFinite(seq) && seq > (heard.get(workerId) ?? -1)) heard.set(workerId, seq);
}

/** Merges one listed session's turn and questions into its transcript. */
function hydrateTranscript(
  t: TranscriptDraft,
  listed: AgentSessionSnapshot,
  asOfSeq: number,
  newerHeard: boolean,
): void {
  // Events past the list's head may have moved the turn on already; what they said stands.
  if (!newerHeard || t.currentTurnId === null) {
    t.currentTurnId = listed.turn && !isOver(t, listed.turn.turnId) ? listed.turn.turnId : null;
  }
  // The next message sent here must not be taken for the one that started this turn.
  if (
    t.currentTurnId !== null &&
    t.unmappedBubbles.length === 0 &&
    !t.turnBubbles.has(t.currentTurnId)
  ) {
    t.turnBubbles.set(t.currentTurnId, LISTED_TURN);
  }
  const named = new Set<Draft<PermissionItem>>();
  for (const ask of listed.openPermissions) {
    const { requestId, seq, turnId, toolUseId, tool, input, inputTruncated, message } = ask;
    const asked = seq ?? asOfSeq;
    if (isOver(t, turnId) || (t.endedAsks.get(turnId)?.get(requestId) ?? -1) > asked) continue;
    if (!questionRow(t, ask, seq, asked)) {
      const { workerId } = listed;
      const payload = { workerId, turnId, requestId, toolUseId, tool, input, message };
      const id = seq === null ? `listed:${turnId}:${requestId}` : `${seq}`;
      place(
        t,
        { id, kind: "permission", payload, state: "pending", seq, inputTruncated },
        seq !== null,
      );
    }
    const row = questionRow(t, ask, seq, asked);
    if (!row) continue;
    named.add(row);
    // The provider still waits: the answer whose reply was lost never arrived.
    if (row.state === "unknown") row.state = "pending";
    if (askSeq(row) === null) row.seq = seq;
    row.expiresAtMs = ask.expiresAtMs ?? null;
    recordAsk(t, row);
  }
  closeUnlisted(t, asOfSeq, named);
}

/**
 * Ends what a session that is gone leaves nobody to end: the running turn, and
 * every message the log holds. One on its way stays open, and so does what
 * streamed: after a server that died no log has those words.
 */
function abandon(t: TranscriptDraft): void {
  const held = new Set([...namedBubbles(t), ...t.turnBubbles.values()]);
  for (const id of t.openBubbles) if (held.has(id)) recorded(t, id, true);
  t.currentTurnId = null;
}

export const useAgentSessionStore = create<AgentSessionStoreState & AgentSessionStoreActions>()(
  immer((set, get) => ({
    sessions: new Map(),
    ended: new Map(),
    killed: new Map(),
    turnModels: new Map(),
    transcripts: new Map(),
    listed: false,
    lists: 0,
    listSeq: -1,
    slots: null,
    heard: new Map(),

    setSession(workerId, info, seq = Number.POSITIVE_INFINITY) {
      set((s) => {
        if (isLate(s.sessions, workerId, seq)) return;
        const session: SessionDraft = { ...info, turn: null, openPermissions: [] };
        if (Number.isFinite(seq)) session.startedSeq = seq;
        s.sessions.set(workerId, session);
        s.ended.delete(workerId);
        s.turnModels.delete(workerId);
        hear(s.heard, workerId, seq);
      });
    },

    hydrate({ asOfSeq, turns, sessions }) {
      set((s) => {
        if (asOfSeq < s.listSeq) return;
        s.listed = true;
        s.lists += 1;
        s.listSeq = asOfSeq;
        s.slots = turns;
        for (const listed of sessions) {
          const { workerId } = listed;
          const before = s.sessions.get(workerId);
          // A session that ended, was killed or started past the list's head is not the one it names.
          const changedAt = Math.max(
            s.ended.get(workerId)?.seq ?? -1,
            s.killed.get(workerId) ?? -1,
            before?.startedSeq ?? -1,
          );
          if (changedAt > asOfSeq) continue;
          const newerHeard = (s.heard.get(workerId) ?? -1) > asOfSeq;
          const session: SessionDraft = {
            ...listed,
            model: newerHeard && before ? before.model : listed.model,
            turn: listed.turn ?? null,
            asOfSeq,
          };
          s.sessions.set(workerId, session);
          s.ended.delete(workerId);
          const idle = !listed.turn && listed.openPermissions.length === 0;
          if (idle && !s.transcripts.has(workerId)) continue;
          const t = transcriptOf(s.transcripts, workerId);
          hydrateTranscript(t, listed, asOfSeq, newerHeard);
          if (s.turnModels.get(workerId)?.turnId !== t.currentTurnId) s.turnModels.delete(workerId);
          // What newer events said of the turn and the questions the list does not know is kept.
          if (listed.turn?.turnId !== t.currentTurnId) session.turn = before?.turn ?? null;
          session.openPermissions = [...listed.openPermissions, ...(before?.openPermissions ?? [])];
          follow(session, t, Date.now());
        }
        // A session the list leaves out may be attaching, but it asks nothing before it is attached.
        const listedIds = new Set(sessions.map((listed) => listed.workerId));
        for (const [workerId, t] of s.transcripts) {
          if (listedIds.has(workerId)) continue;
          const over = (s.heard.get(workerId) ?? -1) <= asOfSeq;
          if (over) abandon(t);
          else if (t.waitingApprovals === 0) continue;
          closeUnlisted(t, asOfSeq, new Set());
          follow(s.sessions.get(workerId), t, Date.now());
        }
      });
    },

    endSession(workerId, seq) {
      set((s) => {
        if (isLate(s.sessions, workerId, seq)) return;
        const provider = s.sessions.get(workerId)?.provider ?? null;
        s.ended.set(workerId, { seq, provider });
        s.sessions.delete(workerId);
        s.turnModels.delete(workerId);
        const t = s.transcripts.get(workerId);
        if (!t) return;
        endWaiting(t, "expired", () => true);
        t.endedAsks.clear();
        abandon(t);
        // Neither the log nor the reply to its send told of these: they reached no session.
        for (const bubbleId of t.openBubbles) {
          const bubble = bubbleOf(t, bubbleId);
          if (bubble) bubble.failure = "unsent";
          setOpen(t, bubbleId, false);
        }
      });
    },

    completeRequest(seq, payload) {
      set((s) => {
        const { workerId } = payload;
        const t = s.transcripts.get(workerId);
        const row = t && questionRow(t, payload, seq, seq);
        if (!t || !row) return;
        complete(t, row, seq, payload);
        follow(s.sessions.get(workerId), t, Date.now());
      });
    },

    removeSession(workerId, seq) {
      set((s) => {
        if (seq !== undefined) s.killed.set(workerId, seq);
        s.sessions.delete(workerId);
        s.ended.delete(workerId);
        s.turnModels.delete(workerId);
        s.transcripts.delete(workerId);
        s.heard.delete(workerId);
      });
    },

    changeModel(change, seq = Number.POSITIVE_INFINITY) {
      const { workerId, turnId, to, scope } = change;
      set((s) => {
        if (turnId != null && Number.isFinite(seq) && !s.killed.has(workerId)) {
          const t = transcriptOf(s.transcripts, workerId);
          const row = { id: `${seq}`, kind: "model" as const, payload: { ...change, turnId } };
          if (t.items.every(({ id }) => id !== row.id)) place(t, row, true);
        }
        const session = s.sessions.get(workerId);
        if (!session || isLate(s.sessions, workerId, seq)) return;
        if (scope === "session") session.model = to;
        else if (turnId != null) s.turnModels.set(workerId, { turnId, model: to });
        hear(s.heard, workerId, seq);
      });
    },

    applyEvent(event) {
      set((s) => {
        const { workerId } = event.payload;
        if (s.killed.has(workerId)) return;
        if (
          event.type === "agent_turn_settled" &&
          s.turnModels.get(workerId)?.turnId === event.payload.turnId
        ) {
          s.turnModels.delete(workerId);
        }
        const session = s.sessions.get(workerId);
        const t = transcriptOf(s.transcripts, workerId);
        const ran = t.currentTurnId;
        // The newest list speaks for a worker it leaves out as well: no session of that worker was attached at its head.
        const heard = s.heard.get(workerId) ?? -1;
        reduce(t, event, session, s.listSeq, heard, s.ended.has(workerId));
        hear(s.heard, workerId, event.seq);
        // Not on every delta: `follow` scans the rows.
        if (
          event.type === "agent_permission_request" ||
          event.type === "agent_permission_resolved" ||
          event.type === "agent_turn_settled" ||
          t.currentTurnId !== ran
        ) {
          follow(session, t, event.ts ?? Date.now());
        }
      });
    },

    breakStreams() {
      set((s) => {
        for (const t of s.transcripts.values()) {
          t.turnInSight = null;
          for (const block of t.streaming.values()) block.broken = true;
        }
      });
    },

    addUserTurn(workerId, bubbleId, text) {
      set((s) => {
        const t = transcriptOf(s.transcripts, workerId);
        const sent = s.listSeq < 0 ? {} : { sentAfter: s.listSeq };
        t.items.push({ id: bubbleId, kind: "user", text, failure: null, ...sent });
        t.unmappedBubbles.push(bubbleId);
        setOpen(t, bubbleId, true);
      });
    },

    recordSend(workerId, bubbleId, { requestId, seq }) {
      const bubble = get()
        .transcripts.get(workerId)
        ?.items.find(({ id }) => id === bubbleId);
      if (bubble?.kind !== "user" || bubble.requestId !== undefined) return;
      const payload = { workerId, requestId, clientRequestId: bubbleId };
      get().applyEvent({ type: "agent_turn_requested", seq, payload });
    },

    failUserTurn(workerId, bubbleId, failure = "unsent") {
      set((s) => {
        const t = s.transcripts.get(workerId);
        if (!t?.openBubbles.includes(bubbleId) || namedBubbles(t).has(bubbleId)) return;
        // Removed by id, never by position, so an earlier turn still
        // waiting for its first event keeps its own bubble.
        setOpen(t, bubbleId, false);
        const bubble = bubbleOf(t, bubbleId);
        if (bubble) bubble.failure = failure;
      });
    },

    requestCancel(workerId) {
      set((s) => {
        const t = s.transcripts.get(workerId);
        if (t?.currentTurnId === null) t.cancelRequestedFor = t.unmappedBubbles[0] ?? null;
      });
    },

    takeCancelRequest(workerId) {
      // Read first: this runs after every event, and an ordinary delta must not cost a second `set`.
      const t = get().transcripts.get(workerId);
      if (!t || t.cancelRequestedFor === null || t.currentTurnId === null) return null;
      if (t.turnBubbles.get(t.currentTurnId) !== t.cancelRequestedFor) return null;
      set((s) => {
        const draft = s.transcripts.get(workerId);
        if (draft) draft.cancelRequestedFor = null;
      });
      return t.currentTurnId;
    },

    setPermissionState(workerId, requestId, state, from) {
      let moved = false;
      set((s) => {
        const t = s.transcripts.get(workerId);
        if (!t) return;
        const item = requestRow(t, requestId);
        if (!item || (from !== undefined && item.state !== from)) return;
        item.state = state;
        recordAsk(t, item);
        recountWaiting(t);
        follow(s.sessions.get(workerId), t, Date.now());
        moved = true;
      });
      return moved;
    },
  })),
);

/** Subscribes a component to one worker's agent transcript. */
export function useAgentTranscript(workerId: string): AgentTranscript {
  return useAgentSessionStore((s) => s.transcripts.get(workerId)) ?? EMPTY_TRANSCRIPT;
}

/** The model that answers a worker's agent session now; `""` when the provider runs its own default. */
export function useSessionModel(workerId: string): string {
  return useAgentSessionStore(
    (s) => s.turnModels.get(workerId)?.model ?? s.sessions.get(workerId)?.model ?? "",
  );
}
