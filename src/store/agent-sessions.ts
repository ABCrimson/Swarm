/**
 * Live provider-adapter agent sessions (Claude Code, Codex) and their
 * chat transcripts, fed by the `agent_*` event family through
 * `#hooks/useAgentSessionEvents` (mounted once at the app root).
 *
 * - `sessions`: one entry per worker with a live session, from
 *   `agent_session_started` / `agent_session_exited`. An entry's
 *   presence is what makes `WorkerAIPanel` render `AgentChat` (turns go
 *   to the session via `agent_send_turn`) instead of the webview
 *   `AIChat`; a worker's PTY and its agent session are independent
 *   resources.
 * - `turnModels`: the model of a turn the provider moved to another one,
 *   until that turn settles. `useSessionModel` reads it before the session's.
 * - `transcripts`: each session's chat, reduced from its events here
 *   rather than inside `AgentChat`, so it survives the chat unmounting
 *   (tab switches) and is rebuilt from the backfilled event log.
 *
 * Every transcript item traces to a real `agent_*` event, except the
 * caller's own optimistic outgoing message — nothing is fabricated.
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
  AgentSessionStartedPayload,
  AgentToolCallPayload,
  AgentToolResultPayload,
  AgentTurnDeltaPayload,
  AgentTurnSettledPayload,
  PermissionDecision,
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
 * `expired`: the turn settled before it was answered.
 */
export type PermissionState = "report" | "pending" | "answering" | PermissionDecision | "expired";

/** One row of an agent chat transcript. */
export type AgentTranscriptItem =
  | {
      readonly id: string;
      readonly kind: "user";
      readonly text: string;
      /**
       * `unsent`: the backend refused the send, so no turn ran; `turn`:
       * the send was admitted and its turn settled as an error (a cancel
       * included); `null`: neither.
       */
      readonly failure: "unsent" | "turn" | null;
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
      readonly id: string;
      readonly kind: "permission";
      readonly payload: AgentPermissionRequestPayload;
      readonly state: PermissionState;
    }
  | { readonly id: string; readonly kind: "settled"; readonly payload: AgentTurnSettledPayload };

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
   * answered here, its turn settles or the session exits. Kept as a count, so
   * the shell's Needs Approval marks never scan the rows.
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
   * strictly in order, so the latest event's `turnId` is the running one. A
   * sub-agent's permission request never sets it (`isSubAgentRequest`).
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
   * with an unmapped `turnId` belongs to the oldest bubble here.
   */
  readonly unmappedBubbles: readonly string[];
  /** `turnId` → the user bubble that started it (to mark it failed on an error settle). */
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

/** An `agent_*` transcript event, as the bus delivers it (`seq` is its stable row id). */
export type AgentTranscriptEvent =
  | {
      readonly type: "agent_turn_delta";
      readonly seq: number;
      readonly payload: AgentTurnDeltaPayload;
    }
  | { readonly type: "agent_block"; readonly seq: number; readonly payload: AgentBlockPayload }
  | {
      readonly type: "agent_tool_call";
      readonly seq: number;
      readonly payload: AgentToolCallPayload;
    }
  | {
      readonly type: "agent_tool_result";
      readonly seq: number;
      readonly payload: AgentToolResultPayload;
    }
  | {
      readonly type: "agent_permission_request";
      readonly seq: number;
      readonly payload: AgentPermissionRequestPayload;
    }
  | {
      readonly type: "agent_turn_settled";
      readonly seq: number;
      readonly payload: AgentTurnSettledPayload;
    };

interface AgentSessionStoreState {
  readonly sessions: Map<string, AgentSessionStartedPayload>;
  readonly turnModels: Map<string, { readonly turnId: string; readonly model: string }>;
  readonly transcripts: Map<string, AgentTranscript>;
}

interface AgentSessionStoreActions {
  readonly setSession: (workerId: string, info: AgentSessionStartedPayload) => void;
  /** Drops a worker's session and its transcript (the chat falls back to the webview `AIChat`). */
  readonly removeSession: (workerId: string) => void;
  /**
   * Shows the model that really answers: for the rest of the session (scope
   * `session`) or until the named turn settles (scope `turn`).
   */
  readonly changeModel: (change: AgentModelChangedPayload) => void;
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
   * Moves a permission request (by `requestId`) to `state`. With `from`,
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

function streamKey(turnId: string, blockIndex: number): string {
  return `${turnId}:${blockIndex}`;
}

/** Maps `turnId` to the oldest unmapped bubble, once. */
function mapTurn(t: TranscriptDraft, turnId: string): void {
  if (t.turnBubbles.has(turnId)) return;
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

/** Recounts `waitingApprovals`; for the only changes that can move it: a request, its answer, a settle. */
function recountWaiting(t: TranscriptDraft): void {
  t.waitingApprovals = t.items.filter(
    (item) =>
      item.kind === "permission" && (item.state === "pending" || item.state === "answering"),
  ).length;
}

function reduce(
  t: TranscriptDraft,
  event: AgentTranscriptEvent,
  session: AgentSessionStartedPayload | undefined,
): void {
  const id = `${event.seq}`;
  switch (event.type) {
    case "agent_turn_delta": {
      const { turnId, blockIndex, kind, text } = event.payload;
      t.currentTurnId = turnId;
      mapTurn(t, turnId);
      const key = streamKey(turnId, blockIndex);
      t.streaming.set(key, { turnId, kind, text: (t.streaming.get(key)?.text ?? "") + text });
      return;
    }
    case "agent_block": {
      const { turnId, blockIndex } = event.payload;
      t.currentTurnId = turnId;
      mapTurn(t, turnId);
      t.streaming.delete(streamKey(turnId, blockIndex));
      t.items.push({ id, kind: "block", payload: event.payload });
      return;
    }
    case "agent_tool_call":
      t.currentTurnId = event.payload.turnId;
      mapTurn(t, event.payload.turnId);
      t.items.push({ id, kind: "tool_call", payload: event.payload, result: null });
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
        t.items.push({
          id,
          kind: "tool_call",
          payload: {
            workerId: result.workerId,
            turnId: result.turnId,
            toolUseId: result.toolUseId,
            name: "Unknown Tool",
            input: {},
          },
          result,
        });
      }
      return;
    }
    case "agent_permission_request": {
      const request = event.payload;
      // A turn's first event can be a request, and that turn must be cancellable.
      if (!isSubAgentRequest(request, session)) {
        t.currentTurnId = request.turnId;
        mapTurn(t, request.turnId);
      }
      // A request that carries a suggested decision reports one the
      // provider already made (a Claude Code denial, classified or not);
      // one without it, from a session with interactive permissions, is a
      // question the provider is blocked on until it is answered.
      const state: PermissionState =
        session?.capabilities.interactivePermissions && request.suggestedDecision == null
          ? "pending"
          : "report";
      t.items.push({ id, kind: "permission", payload: request, state });
      if (state === "pending") t.asks.set(event.seq, null);
      recountWaiting(t);
      return;
    }
    case "agent_turn_settled": {
      const { turnId, status } = event.payload;
      mapTurn(t, turnId);
      t.items.push({ id, kind: "settled", payload: event.payload });
      // A settled (or cancelled) turn's unfinalized blocks are dead.
      for (const [key, block] of t.streaming) {
        if (block.turnId === turnId) t.streaming.delete(key);
      }
      // Its unanswered permission questions can no longer be answered.
      const unanswered = t.items.filter(
        (item) =>
          item.kind === "permission" &&
          item.payload.turnId === turnId &&
          (item.state === "pending" || item.state === "answering"),
      );
      for (const item of unanswered) {
        if (item.kind !== "permission") continue;
        item.state = "expired";
        t.asks.delete(Number(item.id));
      }
      recountWaiting(t);
      t.pendingTurns = Math.max(0, t.pendingTurns - 1);
      t.currentTurnId = null;
      const bubbleId = t.turnBubbles.get(turnId);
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

export const useAgentSessionStore = create<AgentSessionStoreState & AgentSessionStoreActions>()(
  immer((set, get) => ({
    sessions: new Map(),
    turnModels: new Map(),
    transcripts: new Map(),

    setSession(workerId, info) {
      set((s) => {
        s.sessions.set(workerId, info);
        s.turnModels.delete(workerId);
      });
    },

    removeSession(workerId) {
      set((s) => {
        s.sessions.delete(workerId);
        s.turnModels.delete(workerId);
        s.transcripts.delete(workerId);
      });
    },

    changeModel({ workerId, turnId, to, scope }) {
      set((s) => {
        const session = s.sessions.get(workerId);
        if (!session) return;
        if (scope === "session") session.model = to;
        else if (turnId != null) s.turnModels.set(workerId, { turnId, model: to });
      });
    },

    applyEvent(event) {
      set((s) => {
        const { workerId, turnId } = event.payload;
        if (event.type === "agent_turn_settled" && s.turnModels.get(workerId)?.turnId === turnId) {
          s.turnModels.delete(workerId);
        }
        reduce(transcriptOf(s.transcripts, workerId), event, s.sessions.get(workerId));
      });
    },

    addUserTurn(workerId, bubbleId, text) {
      set((s) => {
        const t = transcriptOf(s.transcripts, workerId);
        t.items.push({ id: bubbleId, kind: "user", text, failure: null });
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
        const item = t.items.find(
          (row) => row.kind === "permission" && row.payload.requestId === requestId,
        );
        if (item?.kind !== "permission" || (from !== undefined && item.state !== from)) return;
        item.state = state;
        const answered = state === "allow" || state === "deny";
        t.asks.set(Number(item.id), answered ? Date.now() : null);
        recountWaiting(t);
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
