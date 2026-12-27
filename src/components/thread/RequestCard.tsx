import { Fragment, type RefObject, useEffect, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Output } from "#components/thread/Output";
import { CodeText, MAX_MARKED_RUNS } from "#components/ui/CodeText";
import { ARMING_DELAY_MS, useArmed } from "#hooks/useArmed";
import { focusTile, leaveBox, useHandOff } from "#hooks/useHandOff";
import { useNow } from "#hooks/useNow";
import { useRecorderFeed } from "#hooks/useRecorderFeed";
import { useShownRows } from "#hooks/useShownRows";
import { useShownToEnd } from "#hooks/useShownToEnd";
import type { PermissionDecision } from "#lib/agent-events";
import {
  escapeForDisplay,
  escapePathForDisplay,
  type SpelledText,
  spellInvisibleInCode,
} from "#lib/display-escape";
import { pluralize } from "#lib/format";
import { errorMessage } from "#lib/is-error";
import { clock } from "#lib/recorder/clock";
import { appLog } from "#lib/recorder/feed";
import { titled } from "#lib/recorder/marks";
import { fields, text } from "#lib/recorder/payload";
import { CODEX_ASKS, type PermissionRequest } from "#lib/recorder/recording";
import { providerName } from "#lib/recorder/words";
import {
  askedFor,
  type CardSays,
  type Evidence,
  exactOf,
  readEvidence,
  recordedEvidence,
  SHELLS,
  unsaidOf,
} from "#lib/thread/ask";
import { directionRuns } from "#lib/thread/bidi";
import { isLogged } from "#lib/thread/live";
import { isInView, readFromStart, readOn, readStart, readToEnd } from "#lib/thread/read-on";
import type { ThreadRow } from "#lib/thread/threads";
import { remaining } from "#lib/thread/words";
import { nameOfQuestion, useAnswers } from "#store/answers";

const askerOf = ({ provider }: ThreadRow): string =>
  provider === null ? "The Agent" : providerName(provider);

/** Who asks for what, in one line. */
export function askTitle(thread: ThreadRow, request: PermissionRequest): string {
  return `${askerOf(thread)} Asks ${askedFor(request)}`;
}

/** The longest flag, with its value, that is kept on one line, where the line has room for it. */
const KEPT_LETTERS = 28;

/** A stretch of one direction (bidi.ts). */
interface Part {
  readonly text: SpelledText;
  readonly rightToLeft: boolean;
  /** How many invisible characters may still be marked: all lines share one budget. */
  readonly marks: number;
}

interface Piece {
  readonly parts: readonly Part[];
  /** `--apply` cut after its first dash would read as another command: a box of its own, which breaks only when it is longer than the line (shell.css). */
  readonly kept: boolean;
}

/** Where the words with a dash lie in `line`, a flag together with its value. */
function keptIn(line: string): { readonly start: number; readonly end: number }[] {
  const words = [...line.matchAll(/\S+/g)].map(({ 0: word, index }) => ({
    word,
    start: index,
    end: index + word.length,
  }));
  return words.flatMap(({ word, start, end }, index) => {
    if (!word.includes("-") || word.length > KEPT_LETTERS) return [];
    const value = words[index + 1];
    const together =
      word.startsWith("-") &&
      value !== undefined &&
      !/^[-\\]/.test(value.word) &&
      line.slice(end, value.start) === " " &&
      value.end - start <= KEPT_LETTERS;
    return [{ start, end: together ? value.end : end }];
  });
}

/** `lines` with what is invisible spelled, each cut into the pieces that are kept whole and the rest. */
function piecesOf(lines: readonly string[]): readonly (readonly Piece[])[] {
  let marks = MAX_MARKED_RUNS;
  return lines.map((line) => {
    const spelled = spellInvisibleInCode(line);
    const pieces: Piece[] = [];
    let run = 0;
    let at = 0;
    const part = (end: number, rightToLeft: boolean): Part => {
      const runs: SpelledText["runs"][number][] = [];
      for (let one = spelled.runs[run]; one !== undefined && one.start < end; ) {
        runs.push({ ...one, start: one.start - at, end: one.end - at });
        run += 1;
        one = spelled.runs[run];
      }
      const cut = { text: { text: spelled.text.slice(at, end), runs }, rightToLeft, marks };
      marks = Math.max(0, marks - runs.length);
      at = end;
      return cut;
    };
    const cut = (to: number, kept: boolean): void => {
      if (to <= at) return;
      const from = at;
      const runs = directionRuns(spelled.text.slice(from, to));
      pieces.push({
        parts: runs.map(({ end, rightToLeft }) => part(from + end, rightToLeft)),
        kept,
      });
    };
    for (const { start, end } of keptIn(spelled.text)) {
      cut(start, false);
      cut(end, true);
    }
    cut(spelled.text.length, false);
    return pieces;
  });
}

function ExactPiece({ parts, kept }: Piece): React.ReactNode {
  const drawn = parts.map(({ text: part, rightToLeft, marks }, index) => {
    const Direction = rightToLeft ? "bdi" : Fragment;
    return (
      // biome-ignore lint/suspicious/noArrayIndexKey: a part has no other name, and the parts of one text do not move
      <Direction key={index}>
        <CodeText text={part} maxMarked={marks} />
      </Direction>
    );
  });
  // Without a flag it is bare text: in thousands of lines, as many elements less.
  return kept ? <span className="exact-kept">{drawn}</span> : drawn;
}

/** So many lines are one block, which an engine lays out when it comes near the screen (shell.css). */
const BLOCK_LINES = 100;
/**
 * The last blocks are laid out at once. The height of another is a guess until
 * then, too low where lines wrap: at the end of a guessed text a person would
 * stand short of its real end. Two, because the last may be a single line, and
 * what grows over the ones on screen would push them down.
 */
const LAID_OUT_BLOCKS = 2;

/** All of what is asked for, a numbered line for each of its own. */
function ExactText({
  lines,
  startRef,
}: {
  readonly lines: readonly string[];
  /** Over the first line. */
  readonly startRef: RefObject<HTMLDivElement | null>;
}): React.ReactElement {
  const pieces = piecesOf(lines);
  const blocks = Array.from({ length: Math.ceil(pieces.length / BLOCK_LINES) }, (_, index) =>
    pieces.slice(index * BLOCK_LINES, (index + 1) * BLOCK_LINES),
  );
  return (
    <pre>
      <code>
        {blocks.map((block, index) => {
          const before = index * BLOCK_LINES;
          return (
            <span
              // biome-ignore lint/suspicious/noArrayIndexKey: a line has no other name, and the lines of one text do not move
              key={index}
              className={
                index < blocks.length - LAID_OUT_BLOCKS ? "exact-block exact-far" : "exact-block"
              }
              style={{ counterReset: `line ${before}`, "--lines": block.length }}
            >
              {block.map((line, at) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: as above
                <span key={at} className="exact-line">
                  {line.map((piece, place) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: as above
                    <ExactPiece key={place} {...piece} />
                  ))}
                  {before + at < pieces.length - 1 ? "\n" : ""}
                  {before + at === 0 && (
                    <span ref={startRef} className="exact-start">
                      <i />
                      <i />
                    </span>
                  )}
                </span>
              ))}
            </span>
          );
        })}
      </code>
    </pre>
  );
}

/** Why Allow is held although all of the request is here, by where the line is that has to be seen. */
const holdOf = (what: string, place: ReturnType<typeof useShownToEnd>["at"], to: string): string =>
  ({
    away: `Scroll To The ${to} To Allow`,
    covered: `Part Of The ${what} Is Hidden`,
    zoomed: "Zoom Out To Allow",
    // Its half second runs.
    glass: "",
  })[place];

/** Beside an Allow that lives although lines were scrolled past. */
const pastOf = (passed: number): string =>
  passed === 0 ? "" : `You Scrolled Past ${pluralize("Line", passed)}`;

/** When the provider answers by itself. A component of its own: it alone renders every second. */
function Expiry({ at }: { readonly at: number }): React.ReactElement {
  const now = useNow(1000);
  // The clock runs on while the machine sleeps, and the provider's timer does not.
  const left = at > now ? `In ${remaining(at - now)}` : "Soon";
  return <span className="ask-expiry">Auto-Denies {left}</span>;
}

/** A pause that a press begins, or begins again: for `ARMING_DELAY_MS` nothing it holds answers. */
function usePause(): {
  readonly paused: boolean;
  readonly pausedNow: RefObject<boolean>;
  readonly pause: () => void;
} {
  const [paused, setPaused] = useState(false);
  const pausedNow = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const set = (on: boolean): void => {
    pausedNow.current = on;
    setPaused(on);
  };
  useEffect(
    () => () => {
      // A hidden card's pause ends with it: it is unarmed again when it is shown.
      clearTimeout(timer.current);
      pausedNow.current = false;
      setPaused(false);
    },
    [],
  );
  return {
    paused,
    pausedNow,
    pause: () => {
      clearTimeout(timer.current);
      set(true);
      timer.current = setTimeout(() => set(false), ARMING_DELAY_MS);
    },
  };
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

/**
 * All that `request` asks for, from the loaded recording or else read from the
 * log; null until all of it is there. It is taken once: what a person reads
 * does not change under them, and nothing that is recorded later is part of
 * what was asked.
 */
function useEvidence(question: PermissionRequest): {
  readonly evidence: Evidence | null;
  /** Why the log could not give it, in words a person can read. */
  readonly failure: string | null;
  readonly readAgain: () => void;
} {
  const { recording } = useRecorderFeed(appLog).state;
  // The same question may come as a new object with every event, and is read once.
  const [request] = useState(question);
  const [evidence, setEvidence] = useState(() => recordedEvidence(request, recording));
  const [failure, setFailure] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  if (evidence === null) {
    const recorded = recordedEvidence(request, recording);
    if (recorded !== null) setEvidence(recorded);
  }
  // The log cannot give what it does not hold. Once it does, the question comes under the seq it has there.
  const missing = evidence === null && isLogged(request);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` reads again
  useEffect(() => {
    if (!missing) return;
    let late = false;
    readEvidence(request, appLog.read).then(
      (read) => {
        if (!late) setEvidence(read);
      },
      (error: unknown) => {
        if (!late) setFailure(errorMessage(error));
      },
    );
    return () => {
      late = true;
    };
  }, [missing, attempt, request]);
  return {
    evidence,
    failure,
    readAgain: () => {
      setFailure(null);
      setAttempt((n) => n + 1);
    },
  };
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

/** A separator in an escaped path: `/`, a spelled `\\`, or a `\` that begins no other escape. */
const SEPARATORS = /\/|\\\\|\\(?!u[{0-9A-Fa-f]|[nrt])/g;

/** A path: each name, with the separator after it, is a box that breaks only when it is longer than the line (shell.css). */
function PathText({ path }: { readonly path: string }): React.ReactNode {
  const drawn = escapePathForDisplay(path);
  const ends = [...drawn.matchAll(SEPARATORS)].map(({ 0: { length }, index }) => index + length);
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
 * A question of a provider, and its answer. Nothing answers it before it was on
 * screen: a press counts only when the card stood where it is for
 * `ARMING_DELAY_MS` before the press began and until it ended, and Allow only
 * when the last line of what it allows was on the glass for as long, and is
 * there when the press begins and when it ends. The first line, which names the
 * tool or begins the command, must have been there for as long once. A press on
 * a held Allow reads on instead, from the first row that was not shown yet.
 * Whoever scrolls past lines may allow, and is told how many. A request that
 * does not say what it would do can only be denied (`unsaidOf`). Deny waits only
 * for the card to stand still, because refusing what nobody has read is safe.
 * Key it by the request's `seq`: another question is another card.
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
  const { armed, armedNow, round } = useArmed(cardRef);
  /** Whether the first line was on the glass once for as long as the last one must be. */
  const [begun, setBegun] = useState(false);
  const watch = { revision: request.seq, dwell: ARMING_DELAY_MS, live: true, aroundRef: bodyRef };
  const start = useShownToEnd(wellRef, { ...watch, whole: evidence !== null && !begun });
  if (start.shown && !begun) setBegun(true);
  const { shown, known, at, end, readable, inView, again } = useShownToEnd(wellRef, {
    ...watch,
    whole: evidence !== null,
  });
  /** Why the last press did not read on: lines that it would have scrolled away cannot be read. */
  const [stuck, setStuck] = useState<Exclude<typeof at, "glass"> | null>(null);
  useEffect(() => {
    if (stuck === null) return;
    let frame = requestAnimationFrame(function look() {
      if (inView() === "glass") setStuck(null);
      else frame = requestAnimationFrame(look);
    });
    return () => cancelAnimationFrame(frame);
  }, [stuck, inView]);
  /** After a press on a held Allow, or an early one: Allow alone waits. */
  const held = usePause();
  /** After an answer that failed: both wait. */
  const rest = usePause();
  const [told, setTold] = useState(false);
  /** Whether what the provider sent for programs is shown. */
  const [unfolded, setUnfolded] = useState(false);
  /** What a press could have answered at the moment it began; null for a click that nothing began. */
  const beganRef = useRef<{
    readonly deny: boolean;
    readonly allow: boolean;
    readonly round: number;
  } | null>(null);
  const answered = useAnswers((s) => s.answers.get(request.seq));
  const open = answered === undefined || answered.state === "failed";
  const question = nameOfQuestion(request);
  /** Why it is denied, as far as it is written; null while nobody asked to say so. */
  const whyNot = useAnswers((s) => s.reasons.get(question)) ?? null;
  /** An allowance takes no words with it, and nobody may believe that they were read. */
  const isWritten = whyNot !== null && whyNot.trim() !== "";
  const isFull = whyNot !== null && whyNot.length >= LONGEST_NOTE;
  const write = (words: string | null): void => useAnswers.getState().write(request, words);
  /** Codex takes no words with an answer. */
  const takesWords = thread.provider === "claude_code";
  useHandOff(cardRef, question);
  useOpensAtTop(bodyRef);

  const all = evidence ?? { ...fields(request.input) };
  const isShell = SHELLS.has(request.tool);
  const { cwd, description, reason } = fields(all);
  /** Where a shell would run, as far as the request says it: to another tool its `cwd` is a field like any. */
  const runsIn = isShell ? cwd : null;
  // Any place but the thread's own worktree is one of the lines, which have to be read. A request that names none
  // may run elsewhere: Claude Code's shell stays where the command before it went.
  const isOwn = runsIn == null || runsIn === thread.worktreePath;
  const place = evidence === null || !isOwn ? null : thread.worktreePath;
  const card: CardSays = new Set(["description", "reason", ...(isOwn ? (["cwd"] as const) : [])]);
  const { what, lines, folded } = exactOf(all, request.tool, card);
  const count = lines.length === 1 ? "1 Line" : `${lines.length} Lines`;
  // What the lines leave out beside a command or a patch is said here, from where they leave it out.
  const why = CODEX_ASKS.has(request.tool) ? text(reason) : null;
  const remark = isShell ? text(description) : null;
  const said = new Set(
    [request.reason, ...(what === "Request" ? [] : [remark, why])].filter((one) => one !== null),
  );
  const rows = useShownRows(wellRef, {
    count: lines.length,
    whole: evidence !== null,
    dwell: ARMING_DELAY_MS,
    aroundRef: bodyRef,
  });

  const seen = evidence !== null && begun && shown;
  const unsaid = evidence === null ? null : unsaidOf(request.tool, evidence);
  const note = (): void => {
    const deny = armedNow.current && !rest.pausedNow.current;
    const allow = deny && !held.pausedNow.current && !isWritten && seen && readable();
    beganRef.current = { deny, allow, round: round.current };
  };
  const send = (decision: PermissionDecision): void => {
    void useAnswers
      .getState()
      .answer(request, decision, whyNot ?? undefined)
      .then(rest.pause);
    focusTile(cardRef.current);
    // When the denial comes back unsent, the next letters are the reason's and no message.
    if (whyNotRef.current && document.activeElement instanceof HTMLTextAreaElement) {
      leaveBox(question, whyNotRef.current);
    }
  };
  /** What a press on a held Allow does. The half second of the last line begins again. */
  const readFurther = (): void => {
    const [well, body, first, last] = [
      wellRef.current,
      bodyRef.current,
      start.end.current,
      end.current,
    ];
    const words = well?.firstElementChild;
    if (!well || !body || !first || !last || !words) return;
    // The half second of the first line runs, and nobody reads past it.
    if (!begun && start.at === "glass") return;
    // Whoever jumped to the end has not seen what it is the end of.
    if (!begun && (shown || !isInView(well, body, first.getBoundingClientRect()))) {
      readStart(well, body, first);
    } else {
      const seenNow = inView();
      if (seenNow !== "glass") {
        setStuck(seenNow);
        return;
      }
      const next = rows.next();
      // As for the first line: its half second runs.
      if (next !== null && isInView(well, body, next)) return;
      if (next === null) readToEnd(well, body, last);
      else readOn(well, body, words, next);
    }
    rows.look();
    again();
  };
  /** Home and End jump. WebKitGTK glides there, and stops on the way when the blocks that it passes are laid out and grow. */
  const onExactKeyDown = (event: React.KeyboardEvent): void => {
    const { key } = event;
    const [well, body, last] = [wellRef.current, bodyRef.current, end.current];
    if (event.altKey || event.shiftKey || event.metaKey || !well || !body || !last) return;
    if (key !== "Home" && key !== "End") return;
    event.preventDefault();
    if (key === "End") readToEnd(well, body, last);
    else readFromStart(well, body);
  };
  /** Whether a press that ends now may answer at all. Each press is asked once. */
  const press = (): { readonly deny: boolean; readonly allow: boolean } => {
    const began = beganRef.current;
    beganRef.current = null;
    const stood = began === null || began.round === round.current;
    const now = open && stood && armedNow.current && !rest.pausedNow.current;
    return { deny: now && began?.deny !== false, allow: now && began?.allow !== false };
  };
  const onDeny = (): void => {
    if (press().deny) send("deny");
  };
  const onAllow = (): void => {
    const { deny: fair, allow } = press();
    // Every press that comes too early begins the pause again, so no run of quick presses gets through.
    const early = !fair || held.pausedNow.current;
    const read = seen && readable();
    if (unsaid !== null || isWritten) return;
    if (!early && read && allow) {
      send("allow");
      return;
    }
    if (!early && !read) {
      readFurther();
      setTold(true);
    }
    // After what was scrolled to: its half second is over when the pause is.
    held.pause();
  };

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
  /** Why Allow is held, or what it would allow unread. */
  const holds = (): string => {
    if (unsaid !== null) return `It Does Not Say What It Would ${unsaid}`;
    if (unread !== null) return "";
    if (isWritten) return "Empty The Box To Allow";
    if (evidence === null) {
      return isLogged(request)
        ? "Reading The Whole Request"
        : "Allow Waits Until The Log Holds This Request";
    }
    if (!known) return "";
    if (seen) return pastOf(rows.passed);
    if (stuck !== null) return holdOf(what, stuck, "End");
    return shown ? holdOf(what, start.at, "Start") : holdOf(what, at, "End");
  };
  // One short line, whose room is always kept: the buttons beside it must not move for it.
  const hold = isFull ? MOST_LETTERS : holds();
  const unsent = answered?.state === "failed" ? escapeForDisplay(answered.message) : null;
  const denies = open && armed && !rest.paused;

  return (
    <section
      ref={cardRef}
      data-ask=""
      tabIndex={-1}
      aria-label="Waiting For Your Answer"
      className="ask"
      onPointerDownCapture={note}
      onKeyDownCapture={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        // In the box of the reason they are letters, also while they are held down.
        if (event.target instanceof HTMLTextAreaElement) return;
        if (!event.repeat) note();
        // A browser clicks a button on every repeat of a held Enter, and at the end of a held Space that only
        // repeats here because the focus came while it was down. Neither click says so.
        else event.preventDefault();
      }}
    >
      <div ref={bodyRef} className="ask-body">
        <p className="ask-head">
          <strong>{askTitle(thread, request)}</strong>
          {request.expires === null ? (
            <span className="ask-expiry">Waits Until You Answer</span>
          ) : (
            <Expiry at={request.expires} />
          )}
        </p>
        {said.size > 0 && (
          <FewLines name="What It Says" className="ask-words">
            {[...said].map((words) => (
              <p key={words} className="ask-says">
                It Says: <bdi>{escapeForDisplay(words)}</bdi>
              </p>
            ))}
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
            <ExactText lines={lines} startRef={start.end} />
            {/* Over the last line, with the two corners that say it is on screen. */}
            <div ref={end} className="exact-end">
              <i />
              <i />
            </div>
          </section>
        </div>
        <dl className="ask-facts">
          {thread.tier !== null && <Fact name="Why It Asks">Trust Tier {titled(thread.tier)}</Fact>}
          {place !== null && (
            <Fact name="Worktree">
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
        {unfolded && <Output name="Fields For Programs" value={folded.flat().join("\n")} />}
      </div>
      <div className="ask-foot">
        {(unread !== null || unsent !== null) && (
          <div className="ask-fault">
            <FewLines name="What Went Wrong" className="ask-failed">
              {unsent !== null && <p role="alert">Your Answer Was Not Sent. {unsent}</p>}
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
            aria-disabled={!denies || held.paused || !seen || unsaid !== null || isWritten}
            aria-describedby={unread === null ? holdId : faultId}
            onClick={onAllow}
          >
            Allow Once
          </button>
        </div>
        <p id={holdId} className="ask-hold">
          {hold}
        </p>
      </div>
      <p role="status" className="sr-only">
        {isFull ? MOST_LETTERS : told && `Allow Is Held Until The Whole ${what} Was Shown`}
      </p>
    </section>
  );
}
