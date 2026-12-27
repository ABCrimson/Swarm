import { useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { focusTile, useHandOff } from "#hooks/useHandOff";
import { escapeForDisplay, nameInSentence } from "#lib/display-escape";
import { tellsWindows } from "#lib/page-lock";
import {
  isInDoubt,
  type QueuedMessage,
  rewrite,
  senderAway,
  stacked,
  stopAndSend,
  type ThreadQueue,
  unstopped,
  useCompose,
} from "#store/compose";
import { useLostAt } from "#store/link";
import { useNotices } from "#store/notices";
import { useWorkerStore } from "#store/workers";

/** One function for every render: another one would take the focus again. */
const focusOnce = (box: HTMLTextAreaElement | null): void => box?.focus();

/** A message of the queue while it is changed. It does not go out meanwhile, and what was typed is kept however the field is left, except by Escape. */
function Rewrite({
  thread,
  message,
  onDone,
}: {
  readonly thread: string;
  readonly message: QueuedMessage;
  readonly onDone: () => void;
}): React.ReactElement {
  const { id } = message;
  const [text, setText] = useState(message.text);
  const left = useRef(false);
  const ref = useRef<HTMLDivElement>(null);
  // It goes by itself when the message goes out.
  useHandOff(ref, `queued-${id}`);
  const keep = useEffectEvent(() => {
    const words = text.trim();
    if (left.current || words === "" || words === message.text) return;
    const { drafts, edit, setDraft } = useCompose.getState();
    if (edit(thread, id, words)) return;
    // Another window sent it or took it away. What was typed is not lost with it.
    const key = `thread:${thread}` as const;
    setDraft(key, stacked(drafts.get(key) ?? "", words));
  });
  useLayoutEffect(() => {
    rewrite(thread, id);
    return () => {
      keep();
      rewrite(thread, null);
    };
  }, [thread, id]);
  const leave = (): void => {
    left.current = true;
    onDone();
  };
  return (
    <div ref={ref} className="queued-edit">
      <textarea
        aria-label="Change The Message"
        dir="auto"
        rows={2}
        value={text}
        ref={focusOnce}
        onChange={({ currentTarget }) => setText(currentTarget.value)}
        onKeyDown={(event) => {
          const { key, shiftKey, nativeEvent } = event;
          if (nativeEvent.isComposing || nativeEvent.keyCode === 229) return;
          if (key === "Escape") leave();
          if (key !== "Enter" || shiftKey) return;
          event.preventDefault();
          if (!nativeEvent.repeat) onDone();
        }}
      />
      <button type="button" className="button" onClick={onDone}>
        Keep
      </button>
      <button type="button" className="button plain" onClick={leave}>
        Leave As It Was
      </button>
    </div>
  );
}

const onOneLine = (text: string): string => text.replaceAll(/[\r\n]+/g, " ");

/** Why nothing goes out, or when it does. */
function lineOf(
  open: boolean,
  { held, why, also, sender }: ThreadQueue,
  {
    someWent,
    paused,
    isAway,
  }: { readonly someWent: boolean; readonly paused: boolean; readonly isAway: boolean },
): string {
  if (!open) {
    return someWent
      ? "The Thread Has Ended. Swarm Does Not Know Whether The Agent Received What Was Sent"
      : "Never Sent. The Thread Has Ended";
  }
  if (held === "restored") return `${tellsWindows() ? "Held" : "Held Here"}. ${senderAway()}`;
  if (held === "failed") {
    return ["Held", why, also]
      .flatMap((one) => (one == null ? [] : escapeForDisplay(one)))
      .join(". ");
  }
  if (isAway) return "Waits. The Server Is Away";
  if (paused) return "Waits. The Worker Is Paused";
  return `Sent From ${sender === "here" ? "This" : "Another"} Window When The Turn Ends`;
}

/** One message of the queue. It goes by itself when its turn comes, with whatever of it has the focus. */
function Row({ children }: { readonly children: React.ReactNode }): React.ReactElement {
  const ref = useRef<HTMLLIElement>(null);
  useHandOff(ref, "queued");
  return <li ref={ref}>{children}</li>;
}

/** The messages that wait for the turns before them, over the message box, where they can still be changed. */
export function QueuedMessages({
  thread,
  open,
  standing,
  editing = null,
  onEdit,
}: {
  readonly thread: string;
  /** False once the thread has ended: nothing here goes out any more. */
  readonly open: boolean;
  /** The messages of this window that the transcript shows, by their bubbles. */
  readonly standing: ReadonlySet<string>;
  /** The message that is being changed. */
  readonly editing?: string | null;
  readonly onEdit?: (id: string | null) => void;
}): React.ReactElement | null {
  const ref = useRef<HTMLElement>(null);
  const queue = useCompose((s) => s.queues.get(thread));
  const keeps = useCompose((s) => s.keeps);
  const release = useCompose((s) => s.release);
  const isAway = useLostAt() !== null;
  const paused = useWorkerStore((s) => s.workers.get(thread)?.state === "paused");
  // What the transcript shows is not listed a second time.
  const messages = queue?.messages.filter(({ id }) => !standing.has(id)) ?? [];
  if (queue === undefined || messages.length === 0) return null;
  const next = messages.findIndex(({ sending }) => !sending);
  const { held } = queue;

  const drop = ({ id, text }: QueuedMessage): void => {
    // The button goes with its message, and must not take the focus with it.
    focusTile(ref.current);
    const undo = useCompose.getState().remove(thread, id);
    useNotices.getState().say(`Removed: ${nameInSentence(onOneLine(text))}`, undo);
  };
  const go = ({ id, text }: QueuedMessage): void => {
    focusTile(ref.current);
    stopAndSend(thread, text, id).catch((error: unknown) => {
      useNotices.getState().say(unstopped(error));
    });
  };
  const someWent = messages.some(({ sending }) => sending);
  const line = lineOf(open, queue, { someWent, paused, isAway });

  return (
    <section ref={ref} className="queue" aria-label="Queued Messages">
      <ol>
        {messages.map((message, at) => {
          const { id, text, sending } = message;
          const doubt = isInDoubt(queue, message);
          const waits = !open ? "Unsent" : at === next ? "Next" : "Then";
          const word = doubt ? "Sent?" : sending ? "Going" : waits;
          return (
            <Row key={id}>
              <span className="queued-when">{word}</span>
              {editing === id && !sending ? (
                <Rewrite thread={thread} message={message} onDone={() => onEdit?.(null)} />
              ) : (
                <>
                  <span className="queued-text" dir="auto">
                    {/* Two lines have room for more of it when its own breaks are spaces. */}
                    {escapeForDisplay(onOneLine(text))}
                  </span>
                  <span className="queued-acts">
                    {open && !sending && (
                      <button type="button" className="button plain" onClick={() => onEdit?.(id)}>
                        Edit
                      </button>
                    )}
                    {open && (!sending || doubt) && (
                      <button
                        type="button"
                        className="button plain"
                        // The list has moved under the second press of a double one.
                        onClick={({ detail }) => detail < 2 && go(message)}
                      >
                        {doubt ? "Send Again" : "Send Now"}
                      </button>
                    )}
                    {(!sending || doubt) && (
                      <button
                        type="button"
                        className="button plain"
                        onClick={({ detail }) => detail < 2 && drop(message)}
                      >
                        Remove
                      </button>
                    )}
                  </span>
                </>
              )}
            </Row>
          );
        })}
      </ol>
      <p className="queue-note" role={open && held !== null ? "status" : undefined}>
        {line}
        {!keeps && ". It Lasts As Long As This Window"}
      </p>
      {open && held !== null && queue.messages[0]?.sending === false && (
        <button
          type="button"
          className="button"
          onClick={() => {
            focusTile(ref.current);
            release(thread);
          }}
        >
          Send Them When It Is Idle
        </button>
      )}
    </section>
  );
}
