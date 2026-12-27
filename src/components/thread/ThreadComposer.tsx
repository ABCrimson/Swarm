import { useAtomValue, useSetAtom } from "jotai";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { PassingButton } from "#components/thread/PassingButton";
import { focusTile } from "#hooks/useHandOff";
import { escapeForDisplay } from "#lib/display-escape";
import { errorMessage } from "#lib/is-error";
import { agentCancel, agentSendTurn } from "#lib/tauri";
import { toLatest } from "#lib/thread/hold";
import type { ThreadStatus } from "#lib/thread/status";
import type { ThreadRow } from "#lib/thread/threads";
import { isOutcomeUnknown } from "#lib/transport";
import {
  type AgentTranscript,
  useAgentSessionStore,
  useAgentTranscript,
} from "#store/agent-sessions";
import { useHeardThread } from "#store/heard-turns";
import {
  draftsAtom,
  refusalsAtom,
  returnMessageAtom,
  stacked,
  writeDraftAtom,
} from "#store/places";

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
function MessageBox({ thread }: { readonly thread: ThreadRow }): React.ReactElement {
  const { id, status } = thread;
  const boxRef = useRef<HTMLTextAreaElement>(null);
  const reasonId = useId();
  const draft = useAtomValue(draftsAtom).get(id) ?? "";
  const reason = useAtomValue(refusalsAtom).get(id)?.reason ?? null;
  const writeDraft = useSetAtom(writeDraftAtom);
  const returnMessage = useSetAtom(returnMessageAtom);
  const transcript = useAgentTranscript(id);
  const cancelling = useAgentSessionStore((s) => s.sessions.get(id)?.turn?.cancelling ?? false);
  /** The turn whose cancel was asked for here, and why that was refused. */
  const [cancelled, setCancelled] = useState<{
    readonly turn: string;
    readonly refused: string | null;
  } | null>(null);

  const running = runningTurn(status, transcript);
  const busy = running !== null || transcript.pendingTurns > 0;
  const asked = cancelled !== null && cancelled.turn === running ? cancelled : null;
  const stopping =
    cancelling || transcript.cancelRequestedFor !== null || (asked !== null && !asked.refused);
  const typed = draft.trim() !== "";

  const send = (): void => {
    const text = draft.trim();
    if (text === "") return;
    const bubble = crypto.randomUUID();
    const { addUserTurn, recordSend } = useAgentSessionStore.getState();
    addUserTurn(id, bubble, text);
    writeDraft(id, "");
    // The turn begins at the end of the transcript, wherever its reader is.
    toLatest(boxRef.current);
    if (document.activeElement !== boxRef.current) focusTile(boxRef.current);
    const replied = agentSendTurn(id, text, bubble).then((reply) => {
      if (reply) recordSend(id, bubble, reply);
    });
    replied.catch((error: unknown) => {
      // With its reply lost it may be recorded and run: it stays where it stands, and what the log says wins.
      const lost = isOutcomeUnknown(error);
      useAgentSessionStore.getState().failUserTurn(id, bubble, lost ? "unknown" : "unsent");
      if (lost) return;
      const box = boxRef.current;
      const { selectionStart = 0, selectionEnd = 0, value = "" } = box ?? {};
      // At once: a letter typed into a box that does not hold the text yet would write over it.
      flushSync(() => returnMessage({ thread: id, bubble, text, reason: errorMessage(error) }));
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
    setCancelled({ turn: running, refused: null });
    agentCancel(id, running).catch((error: unknown) => {
      setCancelled({ turn: running, refused: errorMessage(error) });
    });
  };

  const onKeyDown = (event: React.KeyboardEvent): void => {
    const { key, shiftKey, repeat, nativeEvent } = event;
    // WebKit ends a composition before the key that ends it: 229 is still an input method's key.
    if (nativeEvent.isComposing || nativeEvent.keyCode === 229) return;
    if (key !== "Enter" || shiftKey) return;
    event.preventDefault();
    // The Enter that answered a question a moment ago is still down when the focus comes here.
    if (!repeat) send();
  };

  return (
    <>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: a press beside the text is a press on its box */}
      <div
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
              ? "Queue The Next Message"
              : thread.unheard || thread.lastSeq === 0
                ? "Message"
                : status.kind === "new"
                  ? "What Should Be Done?"
                  : "Ask For The Next Step"
          }
          value={draft}
          onChange={({ currentTarget }) => writeDraft(id, currentTarget.value)}
          onKeyDown={onKeyDown}
        />
        <div className="composer-acts">
          {busy && (
            <PassingButton className="button" aria-busy={stopping} onClick={cancel}>
              {stopping ? "Stopping" : "Stop"}
            </PassingButton>
          )}
          <button
            type="button"
            className="send"
            aria-label={busy ? "Queue This Message" : "Send"}
            aria-disabled={!typed}
            onClick={send}
          >
            <svg className="icon" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M8 13V3.5M4 7.3 8 3.3l4 4" />
            </svg>
          </button>
        </div>
      </div>
      {reason !== null && (
        <p id={reasonId} role="alert" className="refused">
          {`Not Sent. ${escapeForDisplay(reason)}`}
        </p>
      )}
      {asked?.refused != null && (
        <p role="alert" className="refused">
          {`The Turn Was Not Stopped. ${escapeForDisplay(asked.refused)}`}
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
}: {
  readonly id: string;
  readonly standing: ReadonlySet<string>;
}): React.ReactElement {
  const ref = useRef<HTMLDivElement>(null);
  const draft = useAtomValue(draftsAtom).get(id) ?? "";
  const returned = useAtomValue(refusalsAtom).get(id)?.bubbles;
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

  // The message box had the focus when the thread ended.
  useLayoutEffect(() => {
    if (document.activeElement === document.body) focusTile(ref.current);
  }, []);

  return (
    <div ref={ref} className="over">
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
}: {
  readonly thread: ThreadRow;
  readonly cost: string;
  /** The messages of this window that the transcript shows, by their bubbles. */
  readonly standing?: ReadonlySet<string>;
}): React.ReactElement {
  const { id, open } = thread;
  return (
    <>
      {open === false ? (
        <Ended key={id} id={id} standing={standing} />
      ) : (
        <MessageBox key={id} thread={thread} />
      )}
      <div className="under">{cost}</div>
    </>
  );
}
