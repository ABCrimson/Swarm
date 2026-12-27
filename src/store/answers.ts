// One answer per request, whichever surface gives it. What this window sent is
// kept here until the log says what became of it, which a daemon of an older
// build never does in so many words.

import { create } from "zustand";
import { listAfterLoss } from "#lib/agent-attach";
import type { PermissionDecision } from "#lib/agent-events";
import { escapeForDisplay } from "#lib/display-escape";
import { errorMessage } from "#lib/is-error";
import { LOST, mayHaveArrived } from "#lib/lost-reply";
import type { PermissionRequest } from "#lib/recorder/recording";
import { agentPermissionRespond } from "#lib/tauri";
import { isAsk, replaces } from "#lib/thread/live";
import {
  type AgentTranscript,
  type AgentTranscriptItem,
  askSeq,
  isWaiting,
  type PermissionItem,
  type PermissionState,
  useAgentSessionStore,
} from "#store/agent-sessions";

export type AnswerState =
  | { readonly state: "sending"; readonly decision: PermissionDecision }
  /** `at`: when the provider had it. */
  | { readonly state: "sent"; readonly decision: PermissionDecision; readonly at: number }
  /** The question was over before this answer reached it: it counted for nothing. */
  | { readonly state: "late"; readonly at: number }
  /** Its reply was lost: nobody can say whether it arrived. Without a decision the agent chat gave it. */
  | { readonly state: "unknown"; readonly decision?: PermissionDecision }
  /** Without a message it was lost on the way: the server still asks. */
  | { readonly state: "failed"; readonly message?: string };

const isQuestion = (item: AgentTranscriptItem): item is PermissionItem =>
  item.kind === "permission";

/** What names the question of a chat's row: its event's seq, which its key need not be. */
const nameOf = (row: PermissionItem) => ({
  requestId: row.payload.requestId,
  turnId: row.payload.turnId,
  seq: askSeq(row),
});

/** The agent chat's row of `request`. */
const rowOf = (
  transcript: AgentTranscript | undefined,
  request: PermissionRequest,
): PermissionItem | undefined =>
  transcript?.items.filter(isQuestion).find((row) => isAsk(nameOf(row), request));

/**
 * Moves the agent chat's row of `request`, so that neither frame offers what the
 * other has answered. The chat moves its newest row with the provider's id, and
 * Codex counts its ids from 0 again in every process: when that row is another
 * request, nothing is moved. Nor is a row that expired with its turn, which an
 * answer that failed would offer again.
 */
function moveChatRow(
  request: PermissionRequest,
  state: PermissionState,
  from?: PermissionState,
): void {
  const { worker, requestId } = request;
  if (requestId === null) return;
  const { transcripts, setPermissionState } = useAgentSessionStore.getState();
  const row = transcripts
    .get(worker)
    ?.items.filter(isQuestion)
    .findLast(({ payload }) => payload.requestId === requestId);
  // The log has said how one with `by` ended.
  if (row === undefined || row.state === "expired" || row.by !== undefined) return;
  if (!isAsk(nameOf(row), request)) return;
  setPermissionState(worker, requestId, state, from);
}

const UNTOLD: AnswerState = { state: "unknown" };
const ASTRAY: AnswerState = { state: "failed" };

/**
 * What became of the answer to `request`, as far as it is known; undefined while
 * none was given. The chat's row says it where a reply was lost, whichever frame
 * gave the answer: the log closes that row, and a list that still names the
 * question opens it again.
 */
export function standingOf(
  answers: ReadonlyMap<number, AnswerState>,
  transcripts: ReadonlyMap<string, AgentTranscript>,
  request: PermissionRequest,
): AnswerState | undefined {
  const own = answers.get(request.seq);
  const row = rowOf(transcripts.get(request.worker), request)?.state;
  if (own?.state === "unknown") return row === "pending" ? ASTRAY : own;
  return row === "unknown" ? UNTOLD : own;
}

/** {@link standingOf}, for a component. */
export function useStanding(request: PermissionRequest): AnswerState | undefined {
  const answers = useAnswers((s) => s.answers);
  return useAgentSessionStore((s) => standingOf(answers, s.transcripts, request));
}

/** What the answer buttons are called. */
const PRESSED = { allow: "Allow Once", deny: "Deny" } as const;

/** Why an answer that was given does not count, or not for certain, safe to draw; null when there is nothing to say. */
export function faultOf(answer: AnswerState | undefined): string | null {
  if (answer?.state === "unknown") {
    const { decision } = answer;
    return decision === undefined ? LOST : `You Pressed ${PRESSED[decision]}. ${LOST}`;
  }
  if (answer?.state !== "failed") return null;
  const { message } = answer;
  return message === undefined
    ? "Your Answer Did Not Arrive. It Is Still Asked"
    : `Your Answer Was Not Sent. ${escapeForDisplay(message)}`;
}

/** Whether the agent chat already sent an answer to `request`. */
function chatAnswered(
  transcript: AgentTranscript | undefined,
  request: PermissionRequest,
): boolean {
  const state = rowOf(transcript, request)?.state;
  return state === "answering" || state === "unknown" || state === "allow" || state === "deny";
}

/**
 * Why nobody can answer `request` any more; null while it is open. An answer
 * names the provider's id, which Codex counts from 0 again in every process, and
 * the log that the shell reads may lag behind the chat: sent for a request that
 * is over, an answer would count for a newer one that nobody has read.
 */
function whyOver(
  request: PermissionRequest,
  transcript: AgentTranscript | undefined,
): string | null {
  const { seq, outcome, call, expires } = request;
  const replaced = transcript?.items.filter(isQuestion).some((row) => {
    const name = nameOf(row);
    // A row that closed before the log had its event may be the older one.
    const counts = name.seq !== null || isWaiting(row);
    return counts && replaces(name, request);
  });
  const closed = outcome !== "waiting" && outcome !== "unanswered";
  // The server's list no longer names one that is gone.
  if (replaced === true || closed || rowOf(transcript, request)?.state === "gone") {
    return "This Request Is Over";
  }
  // The clock runs on while the machine sleeps, and the adapter's timer does not (`asksStill`, status.ts).
  const offered = call !== null && transcript?.asks.get(seq) === null;
  return expires !== null && Date.now() >= expires && !offered
    ? "The Time To Answer Is Over"
    : null;
}

/**
 * What names a question for as long as it is open. Its seq does not: the server's list can name it before the
 * log does (`unloggedSeq`).
 */
export const nameOfQuestion = ({ worker, turn, requestId }: PermissionRequest): string =>
  `${worker} ${turn} ${requestId}`;

interface AnswersStore {
  /** By the seq of the request, which stays unique when Codex numbers its requests again. */
  readonly answers: ReadonlyMap<number, AnswerState>;
  /** Sends one answer, a denial with the words in `note`. The first press wins; one that did not arrive can be given again. */
  readonly answer: (
    request: PermissionRequest,
    decision: PermissionDecision,
    note?: string,
  ) => Promise<void>;
  /**
   * Why each question is denied, by its name, as far as it is written. It is not the card's, because the card
   * goes when another thread is opened, while an answer is on its way, and when the log takes the question over.
   */
  readonly reasons: ReadonlyMap<string, string>;
  /** Keeps what is written of `request` until an answer went out; null throws it away. */
  readonly write: (request: PermissionRequest, words: string | null) => void;
}

export const useAnswers = create<AnswersStore>()((set, get) => {
  const put = (seq: number, answer: AnswerState): void =>
    set(({ answers }) => ({ answers: new Map(answers).set(seq, answer) }));
  return {
    answers: new Map(),
    reasons: new Map(),
    write(request, words) {
      const { worker, turn } = request;
      set(({ reasons }) => {
        const kept = new Map(reasons);
        if (words === null) {
          kept.delete(nameOfQuestion(request));
          return { reasons: kept };
        }
        // A question can end without an answer from here. What was written for it goes when a later turn asks.
        for (const name of reasons.keys()) {
          if (name.startsWith(`${worker} `) && !name.startsWith(`${worker} ${turn} `)) {
            kept.delete(name);
          }
        }
        return { reasons: kept.set(nameOfQuestion(request), words) };
      });
    },
    async answer(request, decision, note) {
      const { seq, worker, requestId } = request;
      const { transcripts } = useAgentSessionStore.getState();
      const known = standingOf(get().answers, transcripts, request);
      if (known !== undefined && known.state !== "failed") return;
      const transcript = transcripts.get(worker);
      if (chatAnswered(transcript, request)) return;
      const over = whyOver(request, transcript);
      if (over !== null) {
        put(seq, { state: "failed", message: over });
        return;
      }
      if (requestId === null) {
        put(seq, { state: "failed", message: "This Request Has No Id To Answer" });
        return;
      }
      const words = note?.trim();
      // The command refuses words that come with an allowance.
      const said = words && decision === "deny" ? ([words] as const) : ([] as const);
      put(seq, { state: "sending", decision });
      moveChatRow(request, "answering");
      try {
        const reply = await agentPermissionRespond(worker, requestId, decision, ...said);
        // A daemon that answers nothing took it.
        const applied = reply?.applied !== false;
        const at = Date.now();
        put(seq, applied ? { state: "sent", decision, at } : { state: "late", at });
        get().write(request, null);
        moveChatRow(request, applied ? decision : "gone");
      } catch (error) {
        const lost = mayHaveArrived(error);
        // Only a row that this answer holds: the chat may have sent one of its own since.
        moveChatRow(request, lost ? "unknown" : "pending", "answering");
        put(
          seq,
          lost ? { state: "unknown", decision } : { state: "failed", message: errorMessage(error) },
        );
        if (lost) listAfterLoss(error);
      }
    },
  };
});

/** The chat of a worker goes when that is killed. What was answered in it stands: the turn that asked is still shown. */
useAgentSessionStore.subscribe(({ transcripts, killed }, { transcripts: before }) => {
  if (transcripts === before) return;
  for (const [worker, { items, asks }] of before) {
    if (transcripts.has(worker) || !killed.has(worker)) continue;
    const { answers } = useAnswers.getState();
    const kept = [...decisionsIn(new Map(), items)].flatMap(([seq, decision]) => {
      const at = asks.get(seq);
      return at == null ? [] : [[seq, { state: "sent", decision, at }] as const];
    });
    if (kept.length > 0) useAnswers.setState({ answers: new Map([...answers, ...kept]) });
  }
});

/** What was answered from this window, in the shell or in the chat of `items`, by the seq of the request. */
export function decisionsIn(
  answers: ReadonlyMap<number, AnswerState>,
  items: AgentTranscript["items"],
): ReadonlyMap<number, PermissionDecision> {
  const decisions = new Map<number, PermissionDecision>();
  for (const item of items) {
    if (item.kind !== "permission" || (item.state !== "allow" && item.state !== "deny")) continue;
    const seq = askSeq(item);
    if (seq !== null) decisions.set(seq, item.state);
  }
  for (const [seq, answer] of answers) {
    if (answer.state === "late") decisions.delete(seq);
    else if (answer.state === "sending" || answer.state === "sent") {
      decisions.set(seq, answer.decision);
    }
  }
  return decisions;
}

/** An answer that is on its way has no time yet, and is later than all that was heard before it. */
const ON_ITS_WAY = Number.POSITIVE_INFINITY;

/**
 * What the agent chats of this window know of each request, by its seq: when
 * they answered it, {@link ON_ITS_WAY}, or null while they still offer it.
 */
export function askedInChats(
  transcripts: ReadonlyMap<string, AgentTranscript>,
): ReadonlyMap<number, number | null> {
  const known = new Map<number, number | null>();
  for (const { asks, items, waitingApprovals } of transcripts.values()) {
    for (const [seq, at] of asks) known.set(seq, at);
    // Runs on every streamed token, so the rows are read only while a question is open.
    if (waitingApprovals === 0) continue;
    for (const item of items) {
      if (item.kind !== "permission" || item.state !== "answering") continue;
      const seq = askSeq(item);
      if (seq !== null) known.set(seq, ON_ITS_WAY);
    }
  }
  return known;
}

/** When each request was answered from this window, by its seq: in the shell, and in the agent chats. One that was over by then is as closed. */
export function answeredHere(
  answers: ReadonlyMap<number, AnswerState>,
  inChats: ReadonlyMap<number, number | null>,
): ReadonlyMap<number, number> {
  const times = new Map<number, number>();
  for (const [seq, at] of inChats) if (at !== null) times.set(seq, at);
  for (const [seq, answer] of answers) {
    if (answer.state === "sent" || answer.state === "late") times.set(seq, answer.at);
    else if (answer.state === "sending") times.set(seq, ON_ITS_WAY);
  }
  return times;
}

/** The seqs of the requests that the agent chats still offer. */
export function openInChats(inChats: ReadonlyMap<number, number | null>): ReadonlySet<number> {
  return new Set([...inChats].flatMap(([seq, at]) => (at === null ? [seq] : [])));
}
