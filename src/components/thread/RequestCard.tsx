import { Fragment, type RefObject, useEffect, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ExactText } from "#components/thread/ExactText";
import { Output } from "#components/thread/Output";
import { useAnswerGate, useEvidence } from "#hooks/useAnswerGate";
import { ARMING_DELAY_MS } from "#hooks/useArmed";
import { focusTile, leaveBox, useHandOff } from "#hooks/useHandOff";
import { useNow } from "#hooks/useNow";
import { escapeForDisplay, escapePathForDisplay, isWindowsPath } from "#lib/display-escape";
import { pluralize } from "#lib/format";
import { clock } from "#lib/recorder/clock";
import { titled } from "#lib/recorder/marks";
import { fields, text } from "#lib/recorder/payload";
import { CODEX_ASKS, type PermissionRequest, WHOSE_WORDS } from "#lib/recorder/recording";
import { providerName } from "#lib/recorder/words";
import { askedFor, type CardSays, exactOf, plain, SHELLS } from "#lib/thread/ask";
import { directionRuns } from "#lib/thread/bidi";
import type { ThreadRow } from "#lib/thread/threads";
import { remaining } from "#lib/thread/words";
import { faultOf, nameOfQuestion, useAnswers } from "#store/answers";
import { useLostAt } from "#store/link";

const askerOf = ({ provider }: ThreadRow): string =>
  provider === null ? "The Agent" : providerName(provider);

/** Who asks for what, in one line. */
export function askTitle(thread: ThreadRow, request: PermissionRequest): string {
  return `${askerOf(thread)} Asks ${askedFor(request)}`;
}

/** When the provider answers by itself. A component of its own: it alone renders every second. */
function Expiry({ at }: { readonly at: number }): React.ReactElement {
  const now = useNow(1000);
  const isAway = useLostAt() !== null;
  // Nobody knows whether the agent that counts is still there.
  if (isAway) return <span className="ask-expiry">{`Set To Auto-Deny At ${clock(at)}`}</span>;
  // The clock runs on while the machine sleeps, and the provider's timer does not.
  const left = at > now ? `In ${remaining(at - now)}` : "Soon";
  return <span className="ask-expiry">Auto-Denies {left}</span>;
}

/** What a person scrolls the card with. */
const MOVES = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

/**
 * Opens `bodyRef` at its top. WebKit brings what was focused into view a moment
 * later, and by then the card may have taken the focus: who asks, the deadline
 * and the reason would stand above the edge. For the half second in which
 * nothing answers, nobody but a person scrolls it.
 */
function useOpensAtTop(bodyRef: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const body = bodyRef.current;
    if (body === null) return;
    const toTop = (): void => {
      if (body.scrollTop !== 0) body.scrollTop = 0;
    };
    toTop();
    const opened = new AbortController();
    const { signal } = opened;
    const timer = setTimeout(() => opened.abort(), ARMING_DELAY_MS);
    body.addEventListener("scroll", toTop, { signal });
    const isMoved = (event: Event): void => {
      // The key that opened the thread may still be down.
      if (!(event instanceof KeyboardEvent && event.repeat)) opened.abort();
    };
    for (const type of MOVES) {
      body.addEventListener(type, isMoved, { signal, passive: true });
    }
    return () => {
      clearTimeout(timer);
      opened.abort();
    };
  }, [bodyRef]);
}

/** Whether `boxRef` has more to show than it has room for. Its first child holds all that may grow. */
function useScrolls(boxRef: RefObject<HTMLElement | null>): boolean {
  const [scrolls, setScrolls] = useState(false);
  useEffect(() => {
    const box = boxRef.current;
    const inside = box?.firstElementChild;
    if (!box || !inside || typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(() => {
      setScrolls(box.scrollHeight - box.clientHeight >= 4);
    });
    observer.observe(box);
    observer.observe(inside);
    return () => observer.disconnect();
  }, [boxRef]);
  return scrolls;
}

/**
 * Words of somebody else, who may write as many as they like. A few lines, and
 * the rest is scrolled to: what is asked for stays on screen.
 */
function FewLines({
  name,
  className,
  children,
}: {
  readonly name: string;
  readonly className: string;
  readonly children: React.ReactNode;
}): React.ReactElement {
  const boxRef = useRef<HTMLElement>(null);
  const scrolls = useScrolls(boxRef);
  return (
    <section
      ref={boxRef}
      aria-label={name}
      // Only a box that scrolls is a Tab stop, so that it scrolls without a mouse (WCAG 2.1.1).
      tabIndex={scrolls ? 0 : -1}
      className={className}
    >
      <div>{children}</div>
    </section>
  );
}

function Fact({
  name,
  children,
}: {
  readonly name: string;
  readonly children: React.ReactNode;
}): React.ReactElement {
  return (
    <div>
      <dt>{name}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/** The separators in a path with a drive or a server, as it is shown. */
const WINDOWS_SEPARATORS = /[\\/]+/g;

/** A separator in any other escaped path: `/`, a spelled `\\`, or a `\` that begins no other escape. */
const SEPARATORS = /\/|\\\\|\\(?!u[{0-9A-Fa-f]|[nrt])/g;

/** A path: each name, with the separator after it, is a box that breaks only when it is longer than the line (shell.css). */
function PathText({ path }: { readonly path: string }): React.ReactNode {
  const drawn = escapePathForDisplay(path);
  const separators = isWindowsPath(path) ? WINDOWS_SEPARATORS : SEPARATORS;
  const ends = [...drawn.matchAll(separators)].map(({ 0: { length }, index }) => index + length);
  return [0, ...ends].map((from, index) => {
    const name = drawn.slice(from, ends[index]);
    if (name === "") return null;
    return (
      <span key={from} className="path-name">
        {directionRuns(name).map(({ start, end, rightToLeft }) => {
          const Direction = rightToLeft ? "bdi" : Fragment;
          return <Direction key={start}>{name.slice(start, end)}</Direction>;
        })}
      </span>
    );
  });
}

/** As many letters are at most 3,072 bytes, and `agent_permission_respond` takes 4,096. */
const LONGEST_NOTE = 1024;
const MOST_LETTERS = "1,024 Letters At Most";

/**
 * A question of a provider, and its answer (`useAnswerGate`). Key it by the
 * request's `seq`: another question is another card.
 */
export function RequestCard({
  thread,
  request,
}: {
  readonly thread: ThreadRow;
  /** One that the thread's status calls open: the card does not ask whether it is. */
  readonly request: PermissionRequest;
}): React.ReactElement {
  const cardRef = useRef<HTMLElement>(null);
  /** All that is asked: it scrolls in a window that has no room for it. */
  const bodyRef = useRef<HTMLDivElement>(null);
  const wellRef = useRef<HTMLElement>(null);
  const holdId = useId();
  const faultId = useId();
  const whyId = useId();
  const whyRef = useRef<HTMLButtonElement>(null);
  const whyNotRef = useRef<HTMLTextAreaElement>(null);
  const { evidence, failure, readAgain } = useEvidence(request);
  const heardAt = useLostAt();
  /** Whether what the provider sent for programs is shown. */
  const [unfolded, setUnfolded] = useState(false);
  const question = nameOfQuestion(request);
  const write = (words: string | null): void => useAnswers.getState().write(request, words);
  /** Codex takes no words with an answer. */
  const takesWords = thread.provider === "claude_code";
  useHandOff(cardRef, question);
  useOpensAtTop(bodyRef);

  const all = evidence ?? { input: { ...fields(request.input) }, reason: request.reason };
  const isShell = SHELLS.has(request.tool);
  const { cwd, description, reason } = fields(all.input);
  /** Where a shell would run, as far as the request says it: to another tool its `cwd` is a field like any. */
  const runsIn = isShell ? cwd : null;
  // Any place but the thread's own worktree is one of the lines, which have to be read. A request that names none
  // may run elsewhere: Claude Code's shell stays where the command before it went.
  const isOwn = runsIn == null || runsIn === thread.worktreePath;
  const place = evidence === null || !isOwn ? null : thread.worktreePath;
  const card: CardSays = new Set(["description", "reason", ...(isOwn ? (["cwd"] as const) : [])]);
  const { what, lines, folded } = exactOf(all.input, request.tool, card);
  const count = lines.length === 1 ? "1 Line" : `${lines.length} Lines`;
  // What the lines leave out beside a command or a patch is said here, from where they leave it out.
  const isBeside = what !== "Request";
  const isCodex = CODEX_ASKS.has(request.tool);
  const why = isBeside && isCodex ? text(reason) : null;
  const said = new Set([all.reason, why].filter((one) => one !== null));
  const remark = isBeside && isShell ? text(description) : null;
  // The words of the provider are its own also where the agent has them too.
  const agentSays = remark === null || said.has(remark) ? null : remark;
  const {
    answered,
    denies,
    allows,
    hold,
    whyNot,
    isWritten,
    told,
    startRef,
    endRef,
    onDeny,
    onAllow,
    onPointerDownCapture,
    onKeyDownCapture,
    onExactKeyDown,
  } = useAnswerGate(request, {
    evidence,
    failure,
    what,
    count: lines.length,
    blockRef: cardRef,
    aroundRef: bodyRef,
    wellRef,
    onSent: () => {
      focusTile(cardRef.current);
      // When the denial comes back unsent, the next letters are the reason's and no message.
      if (whyNotRef.current && document.activeElement instanceof HTMLTextAreaElement) {
        leaveBox(question, whyNotRef.current);
      }
    },
  });
  const isFull = whyNot !== null && whyNot.length >= LONGEST_NOTE;

  const openWhyNot = (): void => {
    flushSync(() => write(""));
    whyNotRef.current?.focus({ preventScroll: true });
  };
  const closeWhyNot = (): void => {
    write(null);
    whyRef.current?.focus({ preventScroll: true });
  };

  /** Why the log could not give the whole request. */
  const unread = evidence === null && failure !== null ? escapeForDisplay(failure) : null;
  const unsent = faultOf(answered);

  return (
    <section
      ref={cardRef}
      data-ask=""
      tabIndex={-1}
      aria-label="Waiting For Your Answer"
      className="ask"
      onPointerDownCapture={onPointerDownCapture}
      onKeyDownCapture={onKeyDownCapture}
    >
      <div ref={bodyRef} className="ask-body">
        <p className="ask-head">
          <strong>{askTitle(thread, request)}</strong>
          {request.expires === null ? (
            <span className="ask-expiry">
              {heardAt === null
                ? "Waits Until You Answer"
                : `Last Heard ${clock(heardAt || request.at)}`}
            </span>
          ) : (
            <Expiry at={request.expires} />
          )}
        </p>
        {(said.size > 0 || agentSays !== null) && (
          <FewLines name={isCodex ? "Reason Given" : "What It Says"} className="ask-words">
            {[...said].map((words) => (
              <p key={words} className="ask-says">
                {isCodex ? `Reason Given (${WHOSE_WORDS})` : "It Says"}:{" "}
                <bdi>{escapeForDisplay(words)}</bdi>
              </p>
            ))}
            {agentSays !== null && (
              <p className="ask-says">
                The Agent's Description: <bdi>{escapeForDisplay(agentSays)}</bdi>
              </p>
            )}
          </FewLines>
        )}
        <div className="exact-room">
          <section
            ref={wellRef}
            dir="ltr"
            // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroller must take the focus so that it scrolls without a mouse (WCAG 2.1.1)
            tabIndex={0}
            aria-label={`The Exact ${what}, ${evidence === null ? "Not Read Yet" : count}`}
            className="exact"
            onKeyDown={onExactKeyDown}
            style={{ "--digits": `${lines.length}`.length }}
          >
            <ExactText lines={lines} startRef={startRef} />
            {/* Over the last line, with the two corners that say it is on screen. */}
            <div ref={endRef} className="exact-end">
              <i />
              <i />
            </div>
          </section>
        </div>
        <dl className="ask-facts">
          {thread.tier !== null && <Fact name="Trust Tier">{titled(thread.tier)}</Fact>}
          {place !== null && (
            <Fact name={thread.inHome ? "Home Folder" : "Worktree"}>
              <code dir="ltr">
                <PathText path={place} />
              </code>
            </Fact>
          )}
          <Fact name="Asked">
            {clock(request.at)}, By {askerOf(thread)}
          </Fact>
          {folded.length > 0 && (
            <Fact name="Also Sent">
              <button
                type="button"
                className="ask-more"
                aria-expanded={unfolded}
                onClick={() => setUnfolded(!unfolded)}
              >
                {pluralize("Field", folded.length)} For Programs
              </button>
            </Fact>
          )}
        </dl>
        {unfolded && (
          <Output name="Fields For Programs" value={folded.flat().map(plain).join("\n")} />
        )}
      </div>
      <div className="ask-foot">
        {(unread !== null || unsent !== null) && (
          <div className="ask-fault">
            <FewLines name="What Went Wrong" className="ask-failed">
              {unsent !== null && (
                <p role="alert" data-doubt={answered?.state === "unknown" ? "" : undefined}>
                  {unsent}
                </p>
              )}
              {unread !== null && <p id={faultId}>{unread}</p>}
            </FewLines>
            {unread !== null && (
              <button
                type="button"
                className="button"
                onClick={() => {
                  // The button goes with the failure, and must not take the focus with it.
                  wellRef.current?.focus({ preventScroll: true });
                  readAgain();
                }}
              >
                Read It Again
              </button>
            )}
          </div>
        )}
        {whyNot !== null && (
          <textarea
            ref={whyNotRef}
            id={whyId}
            className="ask-why"
            rows={2}
            dir="auto"
            aria-label="Why Not"
            placeholder="Why Not"
            maxLength={LONGEST_NOTE}
            value={whyNot}
            onChange={({ currentTarget }) => write(currentTarget.value)}
            onKeyDown={(event) => {
              const { isComposing, keyCode } = event.nativeEvent;
              // As in the message box: 229 is still an input method's key.
              if (event.key !== "Escape" || isComposing || keyCode === 229) return;
              event.stopPropagation();
              closeWhyNot();
            }}
          />
        )}
        <div className="acts ask-acts">
          {takesWords && (
            <button
              ref={whyRef}
              type="button"
              className="button plain"
              aria-expanded={whyNot !== null}
              aria-controls={whyNot === null ? undefined : whyId}
              onClick={whyNot === null ? openWhyNot : closeWhyNot}
            >
              Say Why
            </button>
          )}
          <button
            type="button"
            className={isWritten ? "button main" : "button"}
            aria-disabled={!denies}
            onClick={onDeny}
          >
            Deny
          </button>
          <button
            type="button"
            className={isWritten ? "button" : "button main"}
            aria-disabled={!allows}
            aria-describedby={unread === null ? holdId : faultId}
            onClick={onAllow}
          >
            Allow Once
          </button>
        </div>
        <p id={holdId} className="ask-hold">
          {/* One short line, whose room is always kept: the buttons beside it must not move for it. */}
          {isFull ? MOST_LETTERS : hold}
        </p>
      </div>
      <p role="status" className="sr-only">
        {isFull ? MOST_LETTERS : told && `Allow Is Held Until The Whole ${what} Was Shown`}
      </p>
    </section>
  );
}
