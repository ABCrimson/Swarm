// The one way to answer a question from the shell: the card and the rail share
// it, and every key and button goes through it.

import { type RefObject, useEffect, useEffectEvent, useRef, useState } from "react";
import { ARMING_DELAY_MS, useArmed } from "#hooks/useArmed";
import { useRecorderFeed } from "#hooks/useRecorderFeed";
import { useShownRows } from "#hooks/useShownRows";
import { useShownToEnd } from "#hooks/useShownToEnd";
import type { PermissionDecision } from "#lib/agent-events";
import { pluralize } from "#lib/format";
import { errorMessage } from "#lib/is-error";
import { appLog } from "#lib/recorder/feed";
import type { PermissionRequest } from "#lib/recorder/recording";
import {
  type Evidence,
  type Exact,
  readEvidence,
  recordedEvidence,
  unsaidOf,
} from "#lib/thread/ask";
import { isLogged } from "#lib/thread/live";
import { isInView, readFromStart, readOn, readStart, readToEnd } from "#lib/thread/read-on";
import { type AnswerState, nameOfQuestion, useAnswers, useStanding } from "#store/answers";
import { useNotices } from "#store/notices";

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

/** `unasked`: no frame has looked yet. `there`: on the glass, for less than `ARMING_DELAY_MS`. */
type Beside = "unasked" | "hidden" | "there" | "read";

/**
 * How it stands with what is read beside the well, by `isClear`, which is asked in every frame: `read` once it
 * has said yes for `ARMING_DELAY_MS` without a break, and for as long as it does. Without it nothing stands there.
 */
function useBeside(isClear: (() => boolean) | undefined): Beside {
  const [beside, setBeside] = useState<Beside>("unasked");
  const askRef = useRef(isClear);
  useEffect(() => {
    askRef.current = isClear;
  });
  const isAsked = isClear !== undefined;
  useEffect(() => {
    if (!isAsked) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let seen: boolean | null = null;
    const show = (): void => {
      // What came over it since the last frame: the next one begins again.
      if (askRef.current?.() === false) seen = null;
      else setBeside("read");
    };
    let frame = requestAnimationFrame(function look() {
      const now = askRef.current?.() !== false;
      if (now !== seen) {
        seen = now;
        clearTimeout(timer);
        setBeside(now ? "there" : "hidden");
        if (now) timer = setTimeout(show, ARMING_DELAY_MS);
      }
      frame = requestAnimationFrame(look);
    });
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      setBeside("unasked");
    };
  }, [isAsked]);
  return isAsked ? beside : "read";
}

/**
 * All that `request` asks for, from the loaded recording or else read from the
 * log; null until all of it is there. It is taken once: what a person reads
 * does not change under them, and nothing that is recorded later is part of
 * what was asked.
 */
export function useEvidence(question: PermissionRequest): {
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

/** A question that can be answered: what is known of it, and what its two buttons may do now. */
export interface AnswerGate {
  readonly answered: AnswerState | undefined;
  /** Whether Deny, and whether Allow, would answer. A button that would not is drawn held and still takes a press. */
  readonly denies: boolean;
  readonly allows: boolean;
  /** Whether what is left before Allow is to read: the text is here, and its first or its last line is not on the glass. */
  readonly toRead: boolean;
  /** Whether Allow is held only because what is read beside the text is not all on the glass (`isClear`). The block says it. */
  readonly isPartHidden: boolean;
  /** Any other reason why Allow is held, or what was scrolled past; empty while nothing is to be said. */
  readonly hold: string;
  /** Why it is denied, as far as it is written; null while nobody asked to say so. It goes out with a denial from any block. */
  readonly whyNot: string | null;
  /** Whether those are words: Allow is held for as long as they stand. */
  readonly isWritten: boolean;
  /** Whether a press on a held Allow was answered by reading on. */
  readonly told: boolean;
  /** Over the first line (`ExactText`). */
  readonly startRef: RefObject<HTMLDivElement | null>;
  /** Over the last line, with two corners in it (`useShownToEnd`). */
  readonly endRef: RefObject<HTMLDivElement | null>;
  /** Both ask the click whether a pointer made it. */
  readonly onDeny: (click: React.MouseEvent) => void;
  readonly onAllow: (click: React.MouseEvent) => void;
  /** Both go on the block, for the way down: they note what a press could have answered when it began. */
  readonly onPointerDownCapture: () => void;
  readonly onKeyDownCapture: (event: React.KeyboardEvent) => void;
  /** Goes on the well. */
  readonly onExactKeyDown: (event: React.KeyboardEvent) => void;
}

/**
 * The one way to answer a question. Nothing answers it before it was on
 * screen: a press counts only when the block stood where it is for
 * `ARMING_DELAY_MS` before the press began and until it ended, and Allow only
 * when the last line of what it allows was on the glass for as long, and is
 * there when the press begins and when it ends. A pointer's click counts only
 * for the block that it went down on. The first line, which names the
 * tool or begins the command, must have been there for as long once. A press on
 * a held Allow reads on instead, from the first row that was not shown yet.
 * Whoever scrolls past lines may allow, and is told how many. A request that
 * does not say what it would do can only be denied (`unsaidOf`). Deny waits only
 * for the block to stand still, because refusing what nobody has read is safe.
 * It takes the reason with it that a person wrote in the card, whichever block
 * is pressed, and Allow waits until there is none. The component is keyed by
 * the request's `seq`: another question is another block.
 */
export function useAnswerGate(
  request: PermissionRequest,
  {
    evidence,
    failure,
    what,
    count,
    blockRef,
    aroundRef,
    wellRef,
    isClear,
    over = false,
    onSent,
    onReadOn,
  }: {
    /** From `useEvidence`: null until all that is asked is there. */
    readonly evidence: Evidence | null;
    readonly failure: string | null;
    readonly what: Exact["what"];
    /** How many lines the well shows. */
    readonly count: number;
    readonly blockRef: RefObject<HTMLElement | null>;
    /** What the well scrolls in. */
    readonly aroundRef: RefObject<HTMLElement | null>;
    /** Its first child holds the text. */
    readonly wellRef: RefObject<HTMLElement | null>;
    /**
     * Whether what stands beside the well and is allowed with it can be read at this moment. A block whose words
     * may be scrolled away while its text stands on the glass gives it. They need their half second as the text
     * does: it is asked in every frame, and when a press begins and ends.
     */
    readonly isClear?: () => boolean;
    /** The thread does not ask it any more: neither button answers. */
    readonly over?: boolean;
    /** Once an answer is on its way: the block is about to leave. */
    readonly onSent: () => void;
    /** A held Allow was pressed, and there is more to read. True when the block moved for that itself, and nothing else scrolls. */
    readonly onReadOn?: () => boolean;
  },
): AnswerGate {
  const { armed, armedNow, round } = useArmed(blockRef);
  /** Whether the first line was on the glass once for as long as the last one must be. */
  const [begun, setBegun] = useState(false);
  const watch = { revision: request.seq, dwell: ARMING_DELAY_MS, live: true, aroundRef };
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
  /** After an answer that failed, and once a notice went that may have lain over the block: both wait. */
  const rest = usePause();
  const uncovered = useEffectEvent(rest.pause);
  useEffect(
    () =>
      useNotices.subscribe((now, before) => {
        if (now.notice === null && before.notice !== null) uncovered();
      }),
    [],
  );
  const [told, setTold] = useState(false);
  /** What a press could have answered at the moment it began; null for a click whose beginning this block never saw. */
  const beganRef = useRef<{
    readonly deny: boolean;
    readonly allow: boolean;
    readonly round: number;
  } | null>(null);
  const answered = useStanding(request);
  const open = !over && (answered === undefined || answered.state === "failed");
  const question = nameOfQuestion(request);
  const whyNot = useAnswers((s) => s.reasons.get(question)) ?? null;
  /** An allowance takes no words with it, and nobody may believe that they were read. */
  const isWritten = whyNot !== null && whyNot.trim() !== "";
  const rows = useShownRows(wellRef, {
    count,
    whole: evidence !== null,
    dwell: ARMING_DELAY_MS,
    aroundRef,
    endRef: end,
  });

  const beside = useBeside(isClear);

  const seen = evidence !== null && begun && shown;
  const unsaid = evidence === null ? null : unsaidOf(request.tool, evidence.input);
  const denies = open && armed && !rest.paused;
  /** Whether all of it that a press allows by is there at this moment, and whether it was there for long enough. */
  const isThere = (): boolean => seen && readable() && isClear?.() !== false;
  const isRead = (): boolean => beside === "read" && isThere();
  const note = (): void => {
    const deny = armedNow.current && !rest.pausedNow.current;
    const allow = deny && !held.pausedNow.current && !isWritten && isRead();
    beganRef.current = { deny, allow, round: round.current };
  };
  const send = (decision: PermissionDecision): void => {
    void useAnswers
      .getState()
      .answer(request, decision, whyNot ?? undefined)
      .then(rest.pause);
    onSent();
  };
  /** What a press on a held Allow does. The half second of the last line begins again. */
  const readFurther = (): void => {
    const [well, body, first, last] = [
      wellRef.current,
      aroundRef.current,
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
    const [well, body, last] = [wellRef.current, aroundRef.current, end.current];
    if (event.altKey || event.shiftKey || event.metaKey || !well || !body || !last) return;
    if (key !== "Home" && key !== "End") return;
    event.preventDefault();
    if (key === "End") readToEnd(well, body, last);
    else readFromStart(well, body);
  };
  /** Whether a press that ends now, with `click`, may answer at all. Each press is asked once. */
  const press = (click: React.MouseEvent): { readonly deny: boolean; readonly allow: boolean } => {
    const began = beganRef.current;
    beganRef.current = null;
    // A finger that went down on another question lifts on this one, and the browser clicks what stands there then.
    // Only what no pointer made (its `detail` is 0) begins and ends at once: a script, or assistive technology.
    const stood = began === null ? click.detail === 0 : began.round === round.current;
    const now = open && stood && armedNow.current && !rest.pausedNow.current;
    return { deny: now && began?.deny !== false, allow: now && began?.allow !== false };
  };
  const onDeny = (click: React.MouseEvent): void => {
    if (press(click).deny) send("deny");
  };
  const onAllow = (click: React.MouseEvent): void => {
    const { deny: fair, allow } = press(click);
    const read = isRead();
    // Every press that comes too early begins the pause again, so no run of quick presses gets through. One in
    // the half second of what stands beside the text is early too: there is nothing to read on to.
    const early = !fair || held.pausedNow.current || (!read && isThere());
    if (unsaid !== null || isWritten) return;
    if (!early && read && allow) {
      send("allow");
      return;
    }
    if (!early && !read) {
      // A block that opens or moves draws its text anew: what is there now is no place to read on from.
      if (onReadOn?.() === true) rows.look();
      else readFurther();
      setTold(true);
    }
    // After what was scrolled to: its half second is over when the pause is.
    held.pause();
  };

  const isPartHidden = seen && beside === "hidden" && unsaid === null && !isWritten;
  const holds = (): string => {
    // A second answer would count where the first was lost, and nobody knows that yet.
    if (answered?.state === "unknown") return "Held Until The Server Says What Arrived";
    if (unsaid !== null) return `It Does Not Say What It Would ${unsaid}`;
    if (evidence === null && failure !== null) return "";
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
  return {
    answered,
    denies,
    allows: denies && !held.paused && seen && beside === "read" && unsaid === null && !isWritten,
    // One that is there waits for its half second, and nobody has anything to do.
    toRead:
      evidence !== null && unsaid === null && known && !seen && (shown ? start.at : at) !== "glass",
    isPartHidden,
    hold: holds(),
    whyNot,
    isWritten,
    told,
    startRef: start.end,
    endRef: end,
    onDeny,
    onAllow,
    onPointerDownCapture: note,
    onKeyDownCapture: (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      // In the box of the reason they are letters, also while they are held down.
      if (event.target instanceof HTMLTextAreaElement) return;
      if (!event.repeat) note();
      // A browser clicks a button on every repeat of a held Enter, and at the end of a held Space that only
      // repeats here because the focus came while it was down. Neither click says so.
      else event.preventDefault();
    },
    onExactKeyDown,
  };
}
