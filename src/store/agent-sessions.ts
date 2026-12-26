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
  AgentSessionList,
  AgentSessionSnapshot,
  AgentSessionStartedPayload,
  AgentToolCallPayload,
  AgentToolResultPayload,
  AgentTurnDeltaPayload,
  AgentTurnSettledPayload,
  OpenPermission,
  OpenTurn,
  PermissionDecision,
  ProviderId,
  TrustTier,
  TurnSlots,
} from "#lib/agent-events";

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
 * `answering`: an answer is in flight; `allow`/`deny`: answered;
 * `expired`: its turn settled or its session ended before it was answered;
 * `gone`: the server's list no longer names it, so it was answered elsewhere,
 * timed out or was withdrawn, and nothing here says which.
 */
export type PermissionState =
  "report" | "pending" | "answering" | PermissionDecision | "expired" | "gone";

/** One row of an agent chat transcript. */
export type AgentTranscriptItem =
  | {
      readonly id: string;
      readonly kind: "user";
      readonly text: string;
      /**
       * `unsent`: no turn ran, because the backend refused the send or the
       * session ended before the message's turn began; `turn`:
       * the send was admitted and its turn settled as an error (a cancel
       * included); `null`: neither.
       */
      readonly failure: "unsent" | "turn" | null;
      /**
       * The head of the newest list when the message was sent: no event at or
       * below it is this message's. Absent when no list had been read.
       */
      readonly sentAfter?: number;
    }
  | { readonly id: string; readonly kind: "block"; readonly payload: AgentBlockPayload }
  | {
      readonly id: string;
      readonly kind: "tool_call";
      readonly payload: AgentToolCallPayload;
      /** `null` until the matching `agent_tool_result` (same `toolUseId`) arrives. */
      readonly result: AgentToolResultPayload | null;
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
    }
  | { readonly id: string; readonly kind: "settled"; readonly payload: AgentTurnSettledPayload };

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
}

/** One worker's agent chat. */
export interface AgentTranscript {
  readonly items: readonly AgentTranscriptItem[];
  /** In-progress blocks keyed `turnId:blockIndex`, replaced by their `agent_block` when finalized. */
  readonly streaming: ReadonlyMap<string, StreamingBlock>;
  /**
   * Turns admitted but not yet settled — a count, not a flag: queued
   * sends each await their own `agent_turn_settled`.
   */
  readonly pendingTurns: number;
  /**
   * Permission requests still open in the chat (`pending` or `answering`).
   * No event reports one that ended without the user's answer (Claude Code's
   * ask timed out, Codex withdrew it), so such a request counts until it is
   * answered here, a list no longer names it, its turn settles or the session
   * exits. Kept as a count, so the shell's Needs Approval marks never scan the
   * rows.
   */
  readonly waitingApprovals: number;
  /**
   * What became here of each permission request that waited, by the seq of its
   * event: when it was answered, or null while it is open. No event records an
   * answer, so the Recorder asks this.
   */
  readonly asks: ReadonlyMap<number, number | null>;
  /**
   * The turn currently producing events — what Cancel targets.
   * `agent_send_turn` returns no turn id, but a session runs its turns
   * strictly in order, so the latest event's `turnId` is the running one,
   * unless a newer list says otherwise. A sub-agent's permission request never
   * sets it (`isSubAgentRequest`).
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
   * oldest first: turns run in submission order, so the first event
   * with an unmapped `turnId` belongs to the oldest bubble here, unless a
   * list newer than that event had been read when the bubble was sent.
   */
  readonly unmappedBubbles: readonly string[];
  /**
   * `turnId` → the user bubble that started it (to mark it failed on an error
   * settle), or `NO_BUBBLE`.
   */
  readonly turnBubbles: ReadonlyMap<string, string>;
}

/** The empty transcript every session starts from. */
const EMPTY_TRANSCRIPT: AgentTranscript = {
  items: [],
  streaming: new Map(),
  pendingTurns: 0,
  waitingApprovals: 0,
  asks: new Map(),
  currentTurnId: null,
  cancelRequestedFor: null,
  unmappedBubbles: [],
  turnBubbles: new Map(),
};

/** An `agent_*` transcript event, as the bus delivers it (`seq` is its stable row id, `ts` its time in Unix ms). */
export type AgentTranscriptEvent =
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
      readonly type: "agent_turn_settled";
      readonly seq: number;
      readonly ts?: number;
      readonly payload: AgentTurnSettledPayload;
    };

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
  /** Ends a worker's session and keeps its transcript: open questions expire, and messages whose turn never began are unsent. */
  readonly endSession: (workerId: string, seq: number) => void;
  /** Puts the event of a listed question, read back from the log, into its row. */
  readonly completeRequest: (seq: number, payload: AgentPermissionRequestPayload) => void;
  /** Adds the tool call that holds a file change's patch, read back from the log. */
  readonly addPatchCall: (seq: number, payload: AgentToolCallPayload) => void;
  /**
   * Drops all that is kept of a worker: its session, its transcript and its
   * end. With the `seq` of its kill, no list read before that restores them.
   */
  readonly removeSession: (workerId: string, seq?: number) => void;
  /**
   * Shows the model that really answers: for the rest of the session (scope
   * `session`) or until the named turn settles (scope `turn`).
   */
  readonly changeModel: (change: AgentModelChangedPayload, seq?: number) => void;
  /** Reduces one `agent_*` event into its worker's transcript. */
  readonly applyEvent: (event: AgentTranscriptEvent) => void;
  /** Appends the caller's own message as an optimistic bubble and counts its turn as pending. */
  readonly addUserTurn: (workerId: string, bubbleId: string, text: string) => void;
  /** Reconciles a send the backend never admitted: no settle will come, so the bubble fails now. */
  readonly failUserTurn: (workerId: string, bubbleId: string) => void;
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

/** What `turnBubbles` holds for a turn this window did not send and never counted as pending. */
const NO_BUBBLE = "";

function streamKey(turnId: string, blockIndex: number): string {
  return `${turnId}:${blockIndex}`;
}

/**
 * Maps `turnId` to the oldest unmapped bubble, once. A turn heard only from
 * events older than the list is `NO_BUBBLE` when that bubble was sent after the
 * list was read, or when there is none.
 */
function mapTurn(t: TranscriptDraft, turnId: string, seq: number, late: boolean): void {
  if (t.turnBubbles.has(turnId)) return;
  if (late) {
    const oldest = t.items.find((item) => item.id === t.unmappedBubbles[0]);
    if (oldest?.kind !== "user" || seq <= (oldest.sentAfter ?? -1)) {
      t.turnBubbles.set(turnId, NO_BUBBLE);
      return;
    }
  }
  const bubbleId = t.unmappedBubbles.shift();
  if (bubbleId) t.turnBubbles.set(turnId, bubbleId);
}

/**
 * Whether Codex forwarded this request for a sub-agent, whose thread shares the
 * session's connection. Its turn is not one of this session's: no output or
 * settle arrives for it, and Cancel cannot stop it.
 */
function isSubAgentRequest(
  { input }: AgentPermissionRequestPayload,
  session: AgentSessionStartedPayload | undefined,
): boolean {
  return (
    session?.provider === "codex" &&
    typeof input === "object" &&
    input !== null &&
    "threadId" in input &&
    input.threadId !== session.sessionKey
  );
}

const isWaiting = (item: Pick<PermissionItem, "state">): boolean =>
  item.state === "pending" || item.state === "answering";

/** Recounts `waitingApprovals`; for the only changes that can move it: a request, its answer, an end, a list. */
function recountWaiting(t: TranscriptDraft): void {
  t.waitingApprovals = t.items.filter(
    (item) => item.kind === "permission" && isWaiting(item),
  ).length;
}

/** The newest row of a request: a provider may use a request id again in a later turn. */
function requestRow(
  t: TranscriptDraft,
  requestId: string,
  turnId?: string,
): Draft<PermissionItem> | undefined {
  const row = t.items.findLast(
    (item) =>
      item.kind === "permission" &&
      item.payload.requestId === requestId &&
      (turnId === undefined || item.payload.turnId === turnId),
  );
  return row?.kind === "permission" ? row : undefined;
}

/** Records in `asks` where a request stands: open, or when it was answered here. */
function recordAsk(t: TranscriptDraft, row: Draft<PermissionItem>): void {
  const seq = askSeq(row);
  if (seq === null) return;
  if (isWaiting(row)) t.asks.set(seq, null);
  else if (row.state === "allow" || row.state === "deny") {
    t.asks.set(seq, t.asks.get(seq) ?? Date.now());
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
    return item.state === "pending" && !named.has(item) && (seq === null || seq <= asOfSeq);
  });
}

/**
 * Reduces one event into its transcript. A `late` one is older than the
 * server's list: it brings its row, in its place, and moves nothing the list
 * already said more of.
 */
function reduce(
  t: TranscriptDraft,
  event: AgentTranscriptEvent,
  session: AgentSessionStartedPayload | undefined,
  late: boolean,
): void {
  const id = `${event.seq}`;
  const runs = (turnId: string): void => {
    if (!late) t.currentTurnId = turnId;
    mapTurn(t, turnId, event.seq, late);
  };
  switch (event.type) {
    case "agent_turn_delta": {
      const { turnId, blockIndex, kind, text } = event.payload;
      runs(turnId);
      const key = streamKey(turnId, blockIndex);
      t.streaming.set(key, { turnId, kind, text: (t.streaming.get(key)?.text ?? "") + text });
      return;
    }
    case "agent_block": {
      const { turnId, blockIndex } = event.payload;
      runs(turnId);
      t.streaming.delete(streamKey(turnId, blockIndex));
      place(t, { id, kind: "block", payload: event.payload }, late);
      return;
    }
    case "agent_tool_call":
      runs(event.payload.turnId);
      // The call of a listed file change may have been read back already (`addPatchCall`).
      if (t.items.some((item) => item.id === id)) return;
      place(t, { id, kind: "tool_call", payload: event.payload, result: null }, late);
      return;
    case "agent_tool_result": {
      const result = event.payload;
      const target = t.items.find(
        (item) => item.kind === "tool_call" && item.payload.toolUseId === result.toolUseId,
      );
      if (target?.kind === "tool_call") {
        target.result = result;
      } else {
        // No matching call in this transcript (e.g. it predates the
        // backfill window): show the result honestly under an unknown
        // tool rather than dropping it or guessing a name.
        const payload = {
          workerId: result.workerId,
          turnId: result.turnId,
          toolUseId: result.toolUseId,
          name: "Unknown Tool",
          input: {},
        };
        place(t, { id, kind: "tool_call", payload, result }, late);
      }
      return;
    }
    case "agent_permission_request": {
      const request = event.payload;
      // A turn's first event can be a request, and that turn must be cancellable.
      if (!isSubAgentRequest(request, session)) runs(request.turnId);
      const row = requestRow(t, request.requestId, request.turnId);
      if (row) {
        complete(t, row, event.seq, request);
        recountWaiting(t);
        return;
      }
      // A request that carries a suggested decision reports one the
      // provider already made (a Claude Code denial, classified or not), and
      // so does any from a session known to take no answers. Every other one
      // is a question the provider is blocked on, also while the session is
      // unknown here, unless a newer list does not name it.
      const reported =
        request.suggestedDecision != null || session?.capabilities.interactivePermissions === false;
      const state: PermissionState = reported ? "report" : late ? "gone" : "pending";
      place(t, { id, kind: "permission", payload: request, state }, late);
      if (state === "pending") t.asks.set(event.seq, null);
      recountWaiting(t);
      return;
    }
    case "agent_turn_settled": {
      const { turnId, status } = event.payload;
      mapTurn(t, turnId, event.seq, late);
      place(t, { id, kind: "settled", payload: event.payload }, late);
      // A settled (or cancelled) turn's unfinalized blocks are dead.
      for (const [key, block] of t.streaming) {
        if (block.turnId === turnId) t.streaming.delete(key);
      }
      // Its unanswered permission questions can no longer be answered.
      endWaiting(t, "expired", (item) => item.payload.turnId === turnId);
      const bubbleId = t.turnBubbles.get(turnId);
      if (bubbleId !== NO_BUBBLE) t.pendingTurns = Math.max(0, t.pendingTurns - 1);
      // The list may already name the turn after this one.
      if (t.currentTurnId === turnId) t.currentTurnId = null;
      if (status === "error" && bubbleId) {
        const bubble = t.items.find((item) => item.id === bubbleId && item.kind === "user");
        if (bubble?.kind === "user") bubble.failure = "turn";
      }
      if (bubbleId && t.cancelRequestedFor === bubbleId) t.cancelRequestedFor = null;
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
      const { requestId, turnId, tool, input, message } = item.payload;
      const before = known.find((ask) => ask.requestId === requestId && ask.turnId === turnId);
      return [
        {
          requestId,
          seq: askSeq(item),
          turnId,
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
  const settled = (turnId: string): boolean =>
    t.items.some((item) => item.kind === "settled" && item.payload.turnId === turnId);
  // Events past the list's head may have moved the turn on already; what they said stands.
  if (!newerHeard || t.currentTurnId === null) {
    t.currentTurnId = listed.turn && !settled(listed.turn.turnId) ? listed.turn.turnId : null;
  }
  // The next message sent here must not be taken for the one that started this turn.
  if (
    t.currentTurnId !== null &&
    t.unmappedBubbles.length === 0 &&
    !t.turnBubbles.has(t.currentTurnId)
  ) {
    t.turnBubbles.set(t.currentTurnId, NO_BUBBLE);
  }
  const named = new Set<Draft<PermissionItem>>();
  for (const ask of listed.openPermissions) {
    const { requestId, seq, turnId, tool, input, inputTruncated, message } = ask;
    if (settled(turnId)) continue;
    if (!requestRow(t, requestId, turnId)) {
      const payload = { workerId: listed.workerId, turnId, requestId, tool, input, message };
      const id = seq === null ? `listed:${turnId}:${requestId}` : `${seq}`;
      place(
        t,
        { id, kind: "permission", payload, state: "pending", seq, inputTruncated },
        seq !== null,
      );
    }
    const row = requestRow(t, requestId, turnId);
    if (!row) continue;
    named.add(row);
    if (askSeq(row) === null) row.seq = seq;
    row.expiresAtMs = ask.expiresAtMs ?? null;
    recordAsk(t, row);
  }
  closeUnlisted(t, asOfSeq, named);
}

export const useAgentSessionStore = create<AgentSessionStoreState & AgentSessionStoreActions>()(
  immer((set, get) => ({
    sessions: new Map(),
    ended: new Map(),
    killed: new Map(),
    turnModels: new Map(),
    transcripts: new Map(),
    listed: false,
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
          if (listedIds.has(workerId) || t.waitingApprovals === 0) continue;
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
        t.streaming.clear();
        t.pendingTurns = 0;
        t.currentTurnId = null;
        t.cancelRequestedFor = null;
        // A message still waiting for its turn never ran, and no settle names it.
        for (const bubbleId of t.unmappedBubbles) {
          const bubble = t.items.find((item) => item.id === bubbleId);
          if (bubble?.kind === "user") bubble.failure = "unsent";
        }
        t.unmappedBubbles = [];
      });
    },

    completeRequest(seq, payload) {
      set((s) => {
        const { workerId, requestId, turnId } = payload;
        const t = s.transcripts.get(workerId);
        const row = t && requestRow(t, requestId, turnId);
        if (!t || !row) return;
        complete(t, row, seq, payload);
        follow(s.sessions.get(workerId), t, Date.now());
      });
    },

    addPatchCall(seq, payload) {
      set((s) => {
        const t = s.transcripts.get(payload.workerId);
        if (!t || t.items.some((item) => item.id === `${seq}`)) return;
        place(t, { id: `${seq}`, kind: "tool_call", payload, result: null }, true);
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

    changeModel({ workerId, turnId, to, scope }, seq = Number.POSITIVE_INFINITY) {
      set((s) => {
        const session = s.sessions.get(workerId);
        if (!session || isLate(s.sessions, workerId, seq)) return;
        if (scope === "session") session.model = to;
        else if (turnId != null) s.turnModels.set(workerId, { turnId, model: to });
        hear(s.heard, workerId, seq);
      });
    },

    applyEvent(event) {
      set((s) => {
        const { workerId, turnId } = event.payload;
        if (event.type === "agent_turn_settled" && s.turnModels.get(workerId)?.turnId === turnId) {
          s.turnModels.delete(workerId);
        }
        const session = s.sessions.get(workerId);
        const t = transcriptOf(s.transcripts, workerId);
        const ran = t.currentTurnId;
        // The newest list speaks for a worker it leaves out as well: no session of that worker was attached at its head.
        reduce(t, event, session, event.seq <= s.listSeq);
        hear(s.heard, workerId, event.seq);
        // Not on every delta: `follow` scans the rows.
        if (
          event.type === "agent_permission_request" ||
          event.type === "agent_turn_settled" ||
          t.currentTurnId !== ran
        ) {
          follow(session, t, event.ts ?? Date.now());
        }
      });
    },

    addUserTurn(workerId, bubbleId, text) {
      set((s) => {
        const t = transcriptOf(s.transcripts, workerId);
        const sent = s.listSeq < 0 ? {} : { sentAfter: s.listSeq };
        t.items.push({ id: bubbleId, kind: "user", text, failure: null, ...sent });
        t.unmappedBubbles.push(bubbleId);
        t.pendingTurns += 1;
      });
    },

    failUserTurn(workerId, bubbleId) {
      set((s) => {
        const t = transcriptOf(s.transcripts, workerId);
        // Removed by id, never by position, so an earlier turn still
        // waiting for its first event keeps its own bubble.
        t.unmappedBubbles = t.unmappedBubbles.filter((id) => id !== bubbleId);
        t.pendingTurns = Math.max(0, t.pendingTurns - 1);
        const bubble = t.items.find((item) => item.id === bubbleId && item.kind === "user");
        if (bubble?.kind === "user") bubble.failure = "unsent";
        if (t.cancelRequestedFor === bubbleId) t.cancelRequestedFor = null;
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
