import { useId, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { PassingButton } from "#components/thread/PassingButton";
import { QueuedMessages } from "#components/thread/QueuedMessages";
import { focusTile, useLeaveToTranscript } from "#hooks/useHandOff";
import { listAfterLoss } from "#lib/agent-attach";
import { escapeForDisplay } from "#lib/display-escape";
import { mayHaveArrived } from "#lib/lost-reply";
import { newId } from "#lib/new-id";
import { agentCancel } from "#lib/tauri";
import { toLatest } from "#lib/thread/hold";
import type { ThreadStatus } from "#lib/thread/status";
import type { ThreadRow } from "#lib/thread/threads";
import {
  type AgentTranscript,
  useAgentSessionStore,
  useAgentTranscript,
} from "#store/agent-sessions";
import { sendFailed, sendNow, stacked, stopAndSend, unstopped, useCompose } from "#store/compose";
import { useHeardThread } from "#store/heard-turns";

/** The turn that runs by what the log says, as far as `status` holds it. */
function openTurnOf(status: ThreadStatus): string | null {
  if (status.kind === "needs_you") return status.request.outlived ? null : status.request.turn;
  return "turn" in status && status.turn?.outcome === "open" ? status.turn.id : null;
}

/** The turn that runs: the live session's, else the log's, whose end may not be recorded yet. */
function runningTurn(
  status: ThreadStatus,
  { currentTurnId, items }: AgentTranscript,
): string | null {
  if (currentTurnId !== null) return currentTurnId;
  const turn = openTurnOf(status);
  const over = items.some((item) => item.kind === "settled" && item.payload.turnId === turn);
  return over ? null : turn;
}

/** The message to a thread, the way to send it and the way to stop the turn that runs. */
function MessageBox({
  thread,
  standing,
}: {
  readonly thread: ThreadRow;
  readonly standing: ReadonlySet<string>;
}): React.ReactElement {
  const { id, status } = thread;
  const composerRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLTextAreaElement>(null);
  const reasonId = useId();
  const draft = useCompose((s) => s.drafts.get(`thread:${id}`)) ?? "";
  const reason = useCompose((s) => s.refusals.get(id)?.reason) ?? null;
  const setDraft = useCompose((s) => s.setDraft);
  const enqueue = useCompose((s) => s.enqueue);
  const queue = useCompose((s) => s.queues.get(id));
  const keeps = useCompose((s) => s.keeps);
  /** The message of the queue that is being changed. */
  const [editing, setEditing] = useState<string | null>(null);
  const transcript = useAgentTranscript(id);
  const cancelling = useAgentSessionStore((s) => s.sessions.get(id)?.turn?.cancelling ?? false);
  /**
   * The turn whose cancel was asked for here, and what went wrong with that.
   * `lists`: how many lists were read when its reply was lost; the next one says
   * whether it arrived. Null when it was refused.
   */
  const [cancelled, setCancelled] = useState<{
    readonly turn: string;
    readonly fault: { readonly words: string; readonly lists: number | null } | null;
  } | null>(null);
  const lists = useAgentSessionStore((s) => s.lists);

  useLeaveToTranscript(composerRef);

  const running = runningTurn(status, transcript);
  const busy = running !== null || transcript.pendingTurns > 0;
  const asked = cancelled !== null && cancelled.turn === running ? cancelled : null;
  const stopping =
    cancelling || transcript.cancelRequestedFor !== null || (asked !== null && !asked.fault);
  const isInDoubt = asked?.fault?.lists === lists;
  const fault =
    asked?.fault == null || (cancelling && asked.fault.lists !== null)
      ? null
      : asked.fault.lists === null || isInDoubt
        ? asked.fault.words
        : "The Turn Was Not Stopped. The Stop Did Not Arrive";
  const typed = draft.trim() !== "";
  const asks = status.kind === "needs_you";
  /** The message that is being changed may have gone out from under its field. */
  const isEditing = queue?.messages.some((one) => one.id === editing && !one.sending) === true;
  /** So many messages stand in the queue that is not drawn. */
  const waits = asks ? (queue?.messages.filter((one) => !standing.has(one.id)).length ?? 0) : 0;

  const notStopped = (turn: string, error: unknown): void => {
    const lost = mayHaveArrived(error);
    const { lists } = useAgentSessionStore.getState();
    setCancelled({ turn, fault: { words: unstopped(error), lists: lost ? lists : null } });
    if (lost) listAfterLoss(error);
  };
  const send = (now = false): void => {
    const text = draft.trim();
    if (text === "") return;
    // Behind what goes out by itself, and past what is held and waits for a word. Nothing begins in the transcript yet.
    if (busy || queue?.held === null) {
      if (busy && now) {
        stopAndSend(id, text).catch((error: unknown) => notStopped(running ?? "", error));
      } else enqueue(id, text);
      setDraft(`thread:${id}`, "");
      if (document.activeElement !== boxRef.current) focusTile(boxRef.current);
      return;
    }
    const bubble = newId();
    const sent = sendNow(id, text, bubble);
    setDraft(`thread:${id}`, "");
    // The turn begins at the end of the transcript, wherever its reader is.
    toLatest(boxRef.current);
    if (document.activeElement !== boxRef.current) focusTile(boxRef.current);
    sent.catch((error: unknown) => {
      const box = boxRef.current;
      const { selectionStart = 0, selectionEnd = 0, value = "" } = box ?? {};
      // At once: a letter typed into a box that does not hold the text yet would write over it.
      flushSync(() => sendFailed(id, bubble, text, error));
      if (box === null || document.activeElement !== box) return;
      // The text came in above the words that are being typed: the caret stays in those.
      const by = box.value.length - value.length;
      box.setSelectionRange(selectionStart + by, selectionEnd + by);
    });
  };

  const cancel = (): void => {
    if (stopping) return;
    if (running === null) {
      // The turn has no id before its first event: useAgentSessionEvents sends the cancel then.
      useAgentSessionStore.getState().requestCancel(id);
      return;
    }
    setCancelled({ turn: running, fault: null });
    agentCancel(id, running).catch((error: unknown) => notStopped(running, error));
  };

  const onKeyDown = (event: React.KeyboardEvent): void => {
    const { key, shiftKey, repeat, nativeEvent } = event;
    // WebKit ends a composition before the key that ends it: 229 is still an input method's key.
    if (nativeEvent.isComposing || nativeEvent.keyCode === 229) return;
    const last = queue?.messages.findLast(({ sending }) => !sending);
    const isBare = !shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey;
    if (key === "ArrowUp" && isBare && draft === "" && last !== undefined) {
      event.preventDefault();
      setEditing(last.id);
      return;
    }
    if (key !== "Enter" || shiftKey) return;
    event.preventDefault();
    // The Enter that answered a question a moment ago is still down when the focus comes here.
    if (!repeat) send(event.ctrlKey || event.metaKey);
  };

  return (
    <>
      {/* A question has the room first: the list is back when it is over, and stays for whoever types in it. */}
      {(!asks || isEditing) && (
        <QueuedMessages
          thread={id}
          open
          standing={standing}
          editing={editing}
          onEdit={(next) => {
            setEditing(next);
            // The field goes, and must not take the focus with it.
            if (next === null) focusTile(boxRef.current);
          }}
        />
      )}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: a press beside the text is a press on its box */}
      <div
        ref={composerRef}
        className="composer"
        data-typed={draft === "" ? undefined : ""}
        onMouseDown={(event) => {
          if (event.target instanceof Element && event.target.closest("textarea, button")) return;
          event.preventDefault();
          boxRef.current?.focus();
        }}
      >
        <textarea
          ref={boxRef}
          rows={1}
          dir="auto"
          aria-label="Message"
          aria-describedby={reason === null ? undefined : reasonId}
          placeholder={
            busy
              ? `Queue The Next Message${waits === 0 ? "" : `, ${waits} Wait${waits === 1 ? "s" : ""}`}`
              : thread.unheard || thread.lastSeq === 0
                ? "Message"
                : status.kind === "new"
                  ? "What Should Be Done?"
                  : "Ask For The Next Step"
          }
          value={draft}
          onChange={({ currentTarget }) => setDraft(`thread:${id}`, currentTarget.value)}
          onKeyDown={onKeyDown}
        />
        <div className="composer-acts">
          {busy && (
            <PassingButton className="button" aria-busy={stopping} onClick={cancel}>
              {stopping ? "Stopping" : isInDoubt ? "Stop Again" : "Stop"}
            </PassingButton>
          )}
          <button
            type="button"
            className="send"
            aria-label={busy ? "Queue This Message" : "Send"}
            aria-disabled={!typed}
            onClick={() => send()}
          >
            <svg className="icon" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M8 13V3.5M4 7.3 8 3.3l4 4" />
            </svg>
          </button>
        </div>
      </div>
      {busy && typed && !asks && <p className="hint">Enter Queues, Ctrl+Enter Stops And Sends</p>}
      {!keeps && typed && (
        <p className="hint">
          This Browser Keeps Nothing. What You Type Lasts As Long As This Window
        </p>
      )}
      {reason !== null && (
        <p id={reasonId} role="alert" className="refused">
          {`Not Sent. ${escapeForDisplay(reason)}`}
        </p>
      )}
      {fault !== null && (
        <p role="alert" className="refused" data-doubt={isInDoubt ? "" : undefined}>
          {fault}
        </p>
      )}
    </>
  );
}

/**
 * What stands in the place of the message box once the thread has ended. What
 * was typed and never ran is still there to be copied: the draft, and the
 * messages that waited for their turn when the session went. One that the
 * transcript shows stands there, with what became of it.
 */
function Ended({
  id,
  standing,
  onGoOn,
}: {
  readonly id: string;
  readonly standing: ReadonlySet<string>;
  readonly onGoOn: (unsent: readonly string[]) => void;
}): React.ReactElement {
  const ref = useRef<HTMLDivElement>(null);
  const queue = useCompose((s) => s.queues.get(id));
  const draft = useCompose((s) => s.drafts.get(`thread:${id}`)) ?? "";
  const returned = useCompose((s) => s.refusals.get(id)?.ids);
  const { items } = useAgentTranscript(id);
  const { left, kept = [] } = useHeardThread(id) ?? {};
  const waited = [...kept, ...items].flatMap((item) =>
    item.kind === "user" &&
    (item.failure === "unsent" || left?.includes(item.id)) &&
    !standing.has(item.id) &&
    !returned?.has(item.id)
      ? [item.text]
      : [],
  );
  const unsent = stacked(...waited, draft);

  // A field of the queue had the focus when the thread ended.
  useLayoutEffect(() => {
    if (document.activeElement === document.body) focusTile(ref.current);
  }, []);

  return (
    <div ref={ref} className="over">
      <QueuedMessages thread={id} open={false} standing={standing} />
      <p>This Thread Has Ended</p>
      {unsent !== "" && (
        <>
          <p className="over-why">What You Wrote Last Was Not Sent.</p>
          <textarea
            readOnly
            className="unsent"
            rows={1}
            dir="auto"
            aria-label="Not Sent"
            value={unsent}
          />
        </>
      )}
      <button
        type="button"
        className="button"
        onClick={() => {
          // One that may have gone out is not written out a second time.
          const queued = queue?.messages.flatMap(({ sending, text }) => (sending ? [] : [text]));
          onGoOn([...(queued ?? []), unsent]);
        }}
      >
        New Thread With This Context
      </button>
    </div>
  );
}

const NOTHING: ReadonlySet<string> = new Set();

/**
 * Where a thread is written to, and what it cost, whatever is typed. The key
 * gives every thread a box of its own, whose undo knows no other's words.
 */
export function ThreadComposer({
  thread,
  cost,
  standing = NOTHING,
  onGoOn,
}: {
  readonly thread: ThreadRow;
  readonly cost: string;
  /** The messages of this window that the transcript shows, by their bubbles. */
  readonly standing?: ReadonlySet<string>;
  /** Leads an ended thread on in a new one, with what was written here and never went out. */
  readonly onGoOn: (unsent: readonly string[]) => void;
}): React.ReactElement {
  const { id, open } = thread;
  return (
    <>
      {open === false ? (
        <Ended key={id} id={id} standing={standing} onGoOn={onGoOn} />
      ) : (
        <MessageBox key={id} thread={thread} standing={standing} />
      )}
      <div className="under">{cost}</div>
    </>
  );
}
