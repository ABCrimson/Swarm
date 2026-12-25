// One answer per request, whichever surface gives it. An answer is no event, so
// what this window sent is kept here until the log shows what became of it.

import { create } from "zustand";
import type { PermissionDecision } from "#lib/agent-events";
import { errorMessage } from "#lib/is-error";
import type { PermissionRequest } from "#lib/recorder/recording";
import { agentPermissionRespond } from "#lib/tauri";
import {
  type AgentTranscript,
  type PermissionState,
  useAgentSessionStore,
} from "#store/agent-sessions";

export type AnswerState =
  | { readonly state: "sending" | "sent"; readonly decision: PermissionDecision }
  | { readonly state: "failed"; readonly message: string };

/**
 * Moves the agent chat's row of `request`, so that neither frame offers what the
 * other has answered. The chat finds a row by the provider's id, and Codex
 * counts its ids from 0 again in every process: when the chat's first row with
 * that id is another request, nothing is moved. Nor is a row that expired with
 * its turn, which an answer that failed would offer again.
 */
function moveChatRow(
  { worker, requestId, seq }: PermissionRequest,
  state: PermissionState,
  from?: PermissionState,
): void {
  if (requestId === null) return;
  const { transcripts, setPermissionState } = useAgentSessionStore.getState();
  const row = transcripts
    .get(worker)
    ?.items.find((item) => item.kind === "permission" && item.payload.requestId === requestId);
  if (row?.kind !== "permission" || row.id !== `${seq}` || row.state === "expired") return;
  setPermissionState(worker, requestId, state, from);
}

/** Whether the agent chat already sent an answer to the request at `seq`. */
function chatAnswered(transcript: AgentTranscript | undefined, seq: number): boolean {
  const row = transcript?.items.find((item) => item.id === `${seq}`);
  return (
    row?.kind === "permission" &&
    (row.state === "answering" || row.state === "allow" || row.state === "deny")
  );
}

interface AnswersStore {
  /** By the seq of the request, which stays unique when Codex numbers its requests again. */
  readonly answers: ReadonlyMap<number, AnswerState>;
  /** Sends one answer. The first press wins; a request that failed to send can be answered again. */
  readonly answer: (request: PermissionRequest, decision: PermissionDecision) => Promise<void>;
}

export const useAnswers = create<AnswersStore>()((set, get) => {
  const put = (seq: number, answer: AnswerState): void =>
    set(({ answers }) => ({ answers: new Map(answers).set(seq, answer) }));
  return {
    answers: new Map(),
    async answer(request, decision) {
      const { seq, worker, requestId, expires } = request;
      const known = get().answers.get(seq);
      if (known !== undefined && known.state !== "failed") return;
      if (expires !== null && Date.now() >= expires) return;
      if (chatAnswered(useAgentSessionStore.getState().transcripts.get(worker), seq)) return;
      if (requestId === null) {
        put(seq, { state: "failed", message: "This Request Has No Id To Answer" });
        return;
      }
      put(seq, { state: "sending", decision });
      moveChatRow(request, "answering");
      try {
        await agentPermissionRespond(worker, requestId, decision);
        put(seq, { state: "sent", decision });
        moveChatRow(request, decision);
      } catch (error) {
        put(seq, { state: "failed", message: errorMessage(error) });
        // Only a row that this answer holds: the chat may have sent one of its own since.
        moveChatRow(request, "pending", "answering");
      }
    },
  };
});

/** The seqs of the requests that the agent chats of this window have answered or are answering, in seq order. */
export function answeredInChats(transcripts: ReadonlyMap<string, AgentTranscript>): number[] {
  const seqs: number[] = [];
  for (const { asks, items, waitingApprovals } of transcripts.values()) {
    for (const [seq, at] of asks) if (at !== null) seqs.push(seq);
    // Runs on every streamed token, so the rows are read only while a question is open.
    if (waitingApprovals === 0) continue;
    for (const item of items) {
      if (item.kind === "permission" && item.state === "answering") seqs.push(Number(item.id));
    }
  }
  return seqs.sort((a, b) => a - b);
}

/** Every request answered from this window: by the shell, and by the agent chats. */
export function answeredHere(
  answers: ReadonlyMap<number, AnswerState>,
  inChats: readonly number[],
): ReadonlySet<number> {
  const seqs = new Set(inChats);
  for (const [seq, { state }] of answers) if (state !== "failed") seqs.add(seq);
  return seqs;
}
