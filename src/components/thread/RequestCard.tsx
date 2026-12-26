import { type RefObject, useEffect, useId, useRef, useState } from "react";
import { CodeText, MAX_MARKED_RUNS } from "#components/ui/CodeText";
import { ARMING_DELAY_MS, useArmed } from "#hooks/useArmed";
import { focusTile, useHandOff } from "#hooks/useHandOff";
import { useNow } from "#hooks/useNow";
import { useRecorderFeed } from "#hooks/useRecorderFeed";
import { useShownToEnd } from "#hooks/useShownToEnd";
import type { PermissionDecision } from "#lib/agent-events";
import {
  escapeForDisplay,
  escapePathForDisplay,
  type SpelledText,
  spellInvisibleInCode,
} from "#lib/display-escape";
import { errorMessage } from "#lib/is-error";
import { clock } from "#lib/recorder/clock";
import { appLog } from "#lib/recorder/feed";
import { titled } from "#lib/recorder/marks";
import { fields, text } from "#lib/recorder/payload";
import type { PermissionRequest } from "#lib/recorder/recording";
import { providerName } from "#lib/recorder/words";
import {
  type Evidence,
  type Exact,
  exactOf,
  readEvidence,
  recordedEvidence,
} from "#lib/thread/ask";
import type { ThreadRow } from "#lib/thread/threads";
import { remaining } from "#lib/thread/words";
import { useAnswers } from "#store/answers";

/** The tools whose `command` is a shell's. Another tool's field of that name means what that tool says. */
const SHELLS = new Set(["Bash", "PowerShell", "commandExecution"]);
/** Codex's request for a patch, whose changes the evidence shows. */
const PATCH = "fileChange";

/** What is asked for, in the shell's words, and whether they leave open which tool it is. */
function asks(tool: string, what: Exact["what"]): { readonly to: string; readonly named: boolean } {
  if (what === "Command" && SHELLS.has(tool)) return { to: "To Run A Command", named: true };
  if (tool === PATCH) return { to: "To Change Files", named: true };
  return { to: "For Permission", named: false };
}

/** The longest flag, with its value, that is kept on one line. */
const KEPT_LETTERS = 28;

interface Piece {
  readonly text: SpelledText;
  /** `--apply` cut after its first dash would read as another command. */
  readonly kept: boolean;
  /** How many invisible characters may still be marked: all lines share one budget. */
  readonly marks: number;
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

/** `lines` with what is invisible spelled, each cut into the pieces that may not break and the rest. */
function piecesOf(lines: readonly string[]): readonly (readonly Piece[])[] {
  let marks = MAX_MARKED_RUNS;
  return lines.map((line) => {
    const spelled = spellInvisibleInCode(line);
    const pieces: Piece[] = [];
    let run = 0;
    let at = 0;
    const cut = (end: number, kept: boolean): void => {
      if (end <= at) return;
      const runs: SpelledText["runs"][number][] = [];
      for (let one = spelled.runs[run]; one !== undefined && one.start < end; ) {
        runs.push({ ...one, start: one.start - at, end: one.end - at });
        run += 1;
        one = spelled.runs[run];
      }
      pieces.push({ text: { text: spelled.text.slice(at, end), runs }, kept, marks });
      marks = Math.max(0, marks - runs.length);
      at = end;
    };
    for (const { start, end } of keptIn(spelled.text)) {
      cut(start, false);
      cut(end, true);
    }
    cut(spelled.text.length, false);
    return pieces;
  });
}

/** When the provider answers by itself. A component of its own: it alone renders every second. */
function Expiry({ at }: { readonly at: number }): React.ReactElement {
  const now = useNow(1000);
  return <span className="ask-expiry">Denied By Itself In {remaining(at - now)}</span>;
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
  const missing = evidence === null;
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

/** Holds the wheel at the well's ends while it has more to show: Chromium holds it on one that has not, too. */
function useHeldWheel(wellRef: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const well = wellRef.current;
    const inside = well?.firstElementChild;
    if (!well || !inside || typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(() => {
      well.toggleAttribute("data-scrolls", well.scrollHeight - well.clientHeight >= 4);
    });
    observer.observe(well);
    observer.observe(inside);
    return () => observer.disconnect();
  }, [wellRef]);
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

/**
 * A question of a provider, and its answer. Nothing answers it before it was on
 * screen: a press counts only when the card stood where it is for
 * `ARMING_DELAY_MS` before the press began, and Allow only when the last line of
 * what it allows was on screen for as long. A press on a held Allow reads on
 * instead. Deny waits for the first alone, because refusing what nobody has
 * read is safe. Key it by the request's `seq`: another question is another card.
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
  const wellRef = useRef<HTMLElement>(null);
  const holdId = useId();
  const { evidence, failure, readAgain } = useEvidence(request);
  const { armed, armedNow } = useArmed(cardRef);
  const { shown, known, atEnd, end, showMore } = useShownToEnd(wellRef, {
    revision: request.seq,
    whole: evidence !== null,
    dwell: ARMING_DELAY_MS,
  });
  /** After a press on a held Allow, or an early one: Allow alone waits. */
  const held = usePause();
  /** After an answer that failed: both wait. */
  const rest = usePause();
  const [told, setTold] = useState(false);
  /** What a press could have answered at the moment it began; null for a click that nothing began. */
  const beganRef = useRef<{ readonly deny: boolean; readonly allow: boolean } | null>(null);
  const answered = useAnswers((s) => s.answers.get(request.seq));
  const open = answered === undefined || answered.state === "failed";
  useHandOff(cardRef);
  useHeldWheel(wellRef);

  const seen = evidence !== null && shown;
  const note = (): void => {
    const deny = armedNow.current && !rest.pausedNow.current;
    beganRef.current = { deny, allow: deny && !held.pausedNow.current && seen };
  };
  const send = (decision: PermissionDecision): void => {
    void useAnswers.getState().answer(request, decision).then(rest.pause);
    focusTile(cardRef.current);
  };
  /** Whether a press that ends now may answer at all. Each press is asked once. */
  const press = (): { readonly deny: boolean; readonly allow: boolean } => {
    const began = beganRef.current;
    beganRef.current = null;
    const now = open && armedNow.current && !rest.pausedNow.current;
    return { deny: now && began?.deny !== false, allow: now && began?.allow !== false };
  };
  const onDeny = (): void => {
    if (press().deny) send("deny");
  };
  const onAllow = (): void => {
    const { deny: fair, allow } = press();
    // Every press that comes too early begins the pause again, so no run of quick presses gets through.
    const early = !fair || held.pausedNow.current;
    if (!early && seen && allow) {
      send("allow");
      return;
    }
    held.pause();
    if (early || seen) return;
    showMore();
    setTold(true);
  };

  const all = evidence ?? { ...fields(request.input) };
  const { what, lines } = exactOf(all, request.tool);
  const pieces = piecesOf(lines);
  const count = lines.length === 1 ? "1 Line" : `${lines.length} Lines`;
  const provider = thread.provider === null ? "The Agent" : providerName(thread.provider);
  const { to, named } = asks(request.tool, what);
  // The lines leave a description out beside a command or a patch, and the reason may be another text.
  const { cwd, description } = fields(all);
  const said = new Set(
    [request.reason, what === "Request" ? null : text(description)].filter((one) => one !== null),
  );
  const place = evidence === null ? null : (text(cwd) ?? thread.worktreePath);
  const hold =
    evidence === null
      ? escapeForDisplay(failure ?? "Reading The Whole Request")
      : shown || !known || atEnd
        ? ""
        : "Scroll To The End To Allow";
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
        if (!event.repeat) note();
        // A browser clicks a button on every repeat of a held Enter, and the click does not say so.
        else if (event.key === "Enter") event.preventDefault();
      }}
    >
      <p className="ask-head">
        <strong>
          {provider} Asks {to}
        </strong>
        {request.expires === null ? (
          <span className="ask-expiry">Waits Until You Answer</span>
        ) : (
          <Expiry at={request.expires} />
        )}
      </p>
      {[...said].map((words) => (
        <p key={words} className="ask-says">
          It Says: <bdi>{escapeForDisplay(words)}</bdi>
        </p>
      ))}
      <section
        ref={wellRef}
        dir="ltr"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroller must take the focus so that it scrolls without a mouse (WCAG 2.1.1)
        tabIndex={0}
        aria-label={`The Exact ${what}, ${evidence === null ? "Not Read Yet" : count}`}
        className="exact"
        style={{ "--digits": `${lines.length}`.length }}
      >
        <pre>
          <code>
            {pieces.map((line, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a line has no other name, and the lines of one text do not move
              <span key={index} className="exact-line">
                {line.map(({ text: piece, kept, marks }, at) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: as above
                  <span key={at} className={kept ? "exact-kept" : undefined}>
                    <CodeText text={piece} maxMarked={marks} />
                  </span>
                ))}
                {index < pieces.length - 1 ? "\n" : ""}
              </span>
            ))}
          </code>
        </pre>
        {/* The two corners that say the last line is on screen, over its last row of pixels. */}
        <div ref={end} className="exact-end">
          <i />
          <i />
        </div>
      </section>
      <dl className="ask-facts">
        {!named && (
          <Fact name="Tool">
            <code>{escapeForDisplay(request.tool)}</code>
          </Fact>
        )}
        {thread.tier !== null && <Fact name="Why It Asks">Trust Tier {titled(thread.tier)}</Fact>}
        {place !== null && (
          <Fact name="Runs In">
            <code dir="ltr">{escapePathForDisplay(place)}</code>
          </Fact>
        )}
        <Fact name="Asked">
          {clock(request.at)}, By {provider}
        </Fact>
      </dl>
      {answered?.state === "failed" && (
        <p role="alert" className="ask-failed">
          Your Answer Was Not Sent. {escapeForDisplay(answered.message)}
        </p>
      )}
      <div className="acts ask-acts">
        <button type="button" className="button" aria-disabled={!denies} onClick={onDeny}>
          Deny
        </button>
        <button
          type="button"
          className="button main"
          aria-disabled={!denies || held.paused || !seen}
          aria-describedby={holdId}
          onClick={onAllow}
        >
          Allow Once
        </button>
      </div>
      <div className="ask-hold">
        <span id={holdId}>{hold}</span>
        {evidence === null && failure !== null && (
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
      <p role="status" className="sr-only">
        {told && `Allow Is Held Until The Whole ${what} Was Shown`}
      </p>
    </section>
  );
}
