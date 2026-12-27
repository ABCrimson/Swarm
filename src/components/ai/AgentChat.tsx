import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "#components/ui/Button";
import { CodeText } from "#components/ui/CodeText";
import { Pill, type PillTone } from "#components/ui/Pill";
import { ARMING_DELAY_MS, useArmed } from "#hooks/useArmed";
import { useShownRows } from "#hooks/useShownRows";
import { useShownToEnd } from "#hooks/useShownToEnd";
import { useWholeRequest, type WholeRequest } from "#hooks/useWholeRequest";
import { listAfterLoss, readAfterDeadline, readSessionList } from "#lib/agent-attach";
import type { PermissionDecision, ResolvedBy } from "#lib/agent-events";
import { PROVIDER_LABELS } from "#lib/agent-events";
import { escapeForDisplay, settledStreamText, spellInvisibleInCode } from "#lib/display-escape";
import { pluralize } from "#lib/format";
import { failureLine, LOST, mayHaveArrived } from "#lib/lost-reply";
import { isUnacknowledged } from "#lib/recorder/recording";
import { agentCancel, agentPermissionRespond, agentSendTurn } from "#lib/tauri";
import { unsaidOf } from "#lib/thread/ask";
import { onTranscriptKeyDown } from "#lib/transcript-keys";
import {
  type AgentTranscriptItem,
  isWaiting,
  type PermissionItem,
  type PermissionState,
  useAgentSessionStore,
  useAgentTranscript,
} from "#store/agent-sessions";
import { AIMessageStream } from "./AIMessageStream.tsx";
import {
  ApprovalArgList,
  ApprovalBlockedReason,
  HOLD_REASON,
  type Unshown,
  useApprovalReview,
} from "./ApprovalArgs.tsx";
import { Composer } from "./Composer.tsx";
import { type Endings, endingsOf } from "./endings.ts";
import { ToolCallDisplay } from "./ToolCallDisplay.tsx";

interface AgentChatProps {
  readonly workerId: string;
}

// ── Labels ───────────────────────────────────────────

/** Claude Code's classified denial reasons, in Title Case. */
const DENIAL_SUBCLASS_LABELS: Readonly<Record<string, string>> = {
  mode: "Mode Denied",
  ungranted_write: "Write Not Granted",
  redirection_guard: "Redirection Blocked",
};

/** What ended a question that nobody answered. */
const ENDED_LABELS: Readonly<Record<Exclude<ResolvedBy, "user">, string>> = {
  timeout: "Nobody Answered In Time",
  provider: "Withdrawn By The Agent",
  turn_cancelled: "Stopped With Its Turn",
  turn_ended: "Ended With Its Turn",
  session_closed: "Ended With Its Session",
};

/** What a message without a good ending says of itself. */
const FAILURE_LABELS = {
  unsent: "Not Sent",
  turn: "Turn Failed",
  unknown: "Outcome Unknown",
} as const;

/** What the log says ended a question comes first; the state alone covers the rest, and a log that does not say. */
function permissionLabel(
  { state, by, why }: Pick<PermissionItem, "state" | "by" | "why">,
  subclass: string | null | undefined,
): string {
  if (why !== undefined) return "Declined By Swarm";
  if (by !== undefined && by !== "user") return ENDED_LABELS[by];
  switch (state) {
    case "report":
      return (subclass && DENIAL_SUBCLASS_LABELS[subclass]) || "Permission Denied";
    case "pending":
    case "answering":
      return "Permission Requested";
    case "unknown":
      return "Outcome Unknown";
    case "allow":
      return "Allowed";
    case "deny":
      return "Denied";
    case "expired":
      return "Expired Unanswered";
    case "gone":
      return "No Longer Open";
  }
}

const PERMISSION_TONE: Readonly<Record<PermissionState, PillTone>> = {
  report: "danger",
  pending: "warning",
  answering: "warning",
  unknown: "warning",
  allow: "success",
  deny: "danger",
  expired: "neutral",
  gone: "neutral",
};

/** A tool input as a record for `ToolCallDisplay`; a non-object input is wrapped, not dropped. */
function toRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : { value };
}

function isTextBlock(value: unknown): value is { readonly type: "text"; readonly text: string } {
  return (
    value !== null &&
    typeof value === "object" &&
    "type" in value &&
    value.type === "text" &&
    "text" in value &&
    typeof value.text === "string"
  );
}

/**
 * Tool result content for `ToolCallDisplay`'s viewer: a string verbatim, an
 * array of only text blocks as their texts joined with newlines (the rule of
 * Rust's `tool_result_text`), anything else as JSON, so an image block beside
 * the text is never dropped.
 */
function toResultString(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content) && content.length > 0 && content.every(isTextBlock)) {
    return content.map((block) => block.text).join("\n");
  }
  return JSON.stringify(content);
}

/** Compact duration — milliseconds under a second, else one decimal of seconds. */
function formatDurationMs(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/** The displayable text of a finalized block (`text`/`thinking` content objects, else JSON). */
function blockText(kind: string, content: unknown): string {
  if (content !== null && typeof content === "object") {
    const field = kind === "thinking" ? "thinking" : kind === "text" ? "text" : null;
    const value = field ? (content as Record<string, unknown>)[field] : undefined;
    if (typeof value === "string") return value;
  }
  return typeof content === "string" ? content : JSON.stringify(content);
}

// ── Styles (utilities; literals with no token wait for the W4.8 design direction (docs/roadmap.md)) ──

/**
 * `round()` keeps the chat whole pixels tall in a pane the splitter leaves a
 * fraction tall. The transcript takes its height from here, and WebKit can
 * unpin a `column-reverse` scroller from its newest row as a row in it grows
 * when the scroller's height is not whole. A question grows by the line that says
 * why Allow is held, where that has no room beside the buttons.
 */
const CONTAINER = "@container-size flex h-[round(down,100%,1px)] flex-col overflow-hidden";

/** `column-reverse` pins the scroll position to the newest row natively, and leaves it alone once the user scrolls up. `scroll-area` marks it as a house scroller (`src/styles/components.css`). The container clips overflow, so the focus ring is drawn inside the scroller (`-outline-offset-2`). The top 12px fade out under the pane label, so a row is never cut hard mid-line there, and the scroll padding says so: what is scrolled to stops below them, and a line under them does not count as shown (`fades` in `useShownToEnd.ts`). A chat under 200px has no fade: its transcript is a few lines high, and Allow needs the last of them. The mask drops while the scroller or a row in it has keyboard focus, so no ring is faded. */
const SCROLLER =
  "scroll-area flex flex-1 flex-col-reverse overflow-y-auto -outline-offset-2 [@container(height>=200px)]:scroll-pt-3 [@container(height>=200px)]:mask-t-from-[calc(100%-12px)] focus-visible:mask-none has-focus-visible:mask-none";

const TRANSCRIPT = "flex flex-col gap-2 p-3";

/**
 * Every transcript row. `content-visibility: auto` skips rendering a row
 * while it is off-screen; it stays in the DOM, the accessibility tree and
 * find-in-page. `contain-intrinsic-size` sizes the content box: a row
 * reserves 51px (the median border-box height on the e2e transcript
 * fixture at 1440x900) plus its own padding and border until it has
 * rendered once, and its real size after that. Paint containment clips at
 * the padding box, so the text row trades `-m-1` for `p-1` to keep its code
 * blocks' focus rings.
 */
const ROW = "[contain-intrinsic-size:auto_51px] [content-visibility:auto]";

const BUBBLE_BASE = "rounded-md px-3 py-2 font-sans text-[13px] leading-normal wrap-anywhere";

const USER_BUBBLE = `${BUBBLE_BASE} max-w-[85%] self-end whitespace-pre-wrap`;
const USER_BUBBLE_OK = `${USER_BUBBLE} bg-plasma/15 text-[oklch(0.92_0.03_205)]`;
const USER_BUBBLE_FAILED = `${USER_BUBBLE} border border-[oklch(0.45_0.18_25)] bg-[oklch(0.16_0.08_25/0.35)] text-[oklch(0.92_0.03_205)]`;

/** A message that did not run its course, though nothing failed: a person stopped it, or nobody knows. */
const USER_BUBBLE_QUIET = `${USER_BUBBLE} border border-border bg-surface-2/60 text-fg`;

const STREAM_WRAP = "w-full max-w-[90%] self-start";

const THINKING_BLOCK = `${BUBBLE_BASE} max-w-[90%] self-start whitespace-pre-wrap bg-transparent text-fg-dim italic`;

const PERMISSION = "m-0 flex min-w-0 flex-col gap-1.5 self-stretch rounded-md border px-3 py-2";
const PERMISSION_DENIED = `${PERMISSION} border-[oklch(0.45_0.18_25)] bg-[oklch(0.16_0.08_25/0.4)]`;
const PERMISSION_PENDING = `${PERMISSION} border-[oklch(0.55_0.15_75)] bg-[oklch(0.18_0.06_75/0.4)]`;

const PERMISSION_QUIET = `${PERMISSION} border-border bg-surface-2/60`;

/** The row's frame agrees with its pill: red only for a denial, quiet once allowed or no longer waiting. */
const PERMISSION_FRAME: Readonly<Record<PermissionState, string>> = {
  report: PERMISSION_DENIED,
  pending: PERMISSION_PENDING,
  answering: PERMISSION_PENDING,
  unknown: PERMISSION_PENDING,
  allow: PERMISSION_QUIET,
  deny: PERMISSION_DENIED,
  expired: PERMISSION_QUIET,
  gone: PERMISSION_QUIET,
};

const PERMISSION_HEADER = "relative flex items-center gap-2";

/** The row clips what leaves it, so a name of any length wraps. */
const PERMISSION_TOOL =
  "min-w-0 wrap-anywhere font-mono text-(length:--text-xs) text-[oklch(0.85_0.12_60)]";

const PERMISSION_MESSAGE =
  "font-mono text-[12px] leading-[1.4] wrap-anywhere whitespace-pre-wrap text-[oklch(0.88_0.06_60)]";

/** Status lines are words in the text face; only their numbers are mono (`SETTLED_NUMBER`). Red is for a failure. */
const SETTLED = "self-center font-sans text-(length:--text-xs) text-fg-dim";
const SETTLED_ERROR = "self-center font-sans text-(length:--text-xs) text-[oklch(0.72_0.20_25)]";
const SETTLED_NUMBER = "font-mono tabular-nums";

/**
 * `leading-4` keeps the note whole pixels tall, where the line this size
 * inherits is 16.5 px. The note takes its height from the scroller, whose
 * height must stay whole (see `CONTAINER`).
 */
const CAPABILITY_NOTE =
  "shrink-0 px-3 py-1 font-mono text-(length:--text-xs) leading-4 text-fg-dim";

const FORM = "flex shrink-0 items-end gap-2 border-t border-[oklch(0.20_0.03_220)] p-2.5";

// ── Rows ─────────────────────────────────────────────

/**
 * The ref for a button an event can take away at any moment: Allow and Deny
 * when the request closes, Retry when the read succeeds, Cancel when the turn
 * settles. That would drop its keyboard focus to <body>: a layout effect's
 * cleanup runs before the button leaves the document, while it still has the
 * focus to hand to the message box.
 */
function useFocusHandoff(
  inputRef: React.RefObject<HTMLTextAreaElement | null>,
): React.RefObject<HTMLButtonElement | null> {
  const button = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const el = button.current;
    return () => {
      if (el !== null && document.activeElement === el) inputRef.current?.focus();
    };
  }, [inputRef]);
  return button;
}

/**
 * One answer to a request the provider is waiting on. Mounted only while it
 * waits, so every request starts unarmed (`useArmed`), and it starts again
 * whenever its row moves: a new row pushes the others up and puts its buttons
 * where the last ones were, and another row's where the one before it stood. A
 * press aimed at what stood there must answer neither. `ready` is asked when a
 * press begins and when it ends.
 */
function AnswerButton({
  children,
  variant,
  held = false,
  waits = false,
  ready,
  answering,
  describedBy,
  rowRef,
  inputRef,
  onPress,
}: {
  readonly children: string;
  readonly variant: "primary" | "secondary" | "danger";
  /** The answer stays off, whatever the arming says. */
  readonly held?: boolean;
  /** The answer is off for as long as what it answers is not on the glass. The button keeps its place in the Tab order: focus scrolls it into view, and what stands above it with it. */
  readonly waits?: boolean;
  /** Whether what it answers is on the glass at this very moment. */
  readonly ready?: () => boolean;
  /** An answer is in flight. */
  readonly answering: boolean;
  /** The ids of the texts saying why the answer is held. */
  readonly describedBy?: string | undefined;
  /** The request's row. */
  readonly rowRef: React.RefObject<HTMLElement | null>;
  readonly inputRef: React.RefObject<HTMLTextAreaElement | null>;
  readonly onPress: () => void;
}): React.ReactElement {
  const button = useFocusHandoff(inputRef);
  const { armed, armedNow, round } = useArmed(rowRef);
  // How the button was armed when the press under way began. The click goes to
  // the button as it is when the press ends, so a slow press aimed at what was
  // there before the button was armed, or before it was armed again, would
  // answer the request.
  const began = useRef<{ readonly armed: boolean; readonly round: number } | null>(null);
  const note = (): void => {
    began.current = { armed: armedNow.current && ready?.() !== false, round: round.current };
  };
  return (
    // The wrapper takes the pointerdown: a disabled button never gets one.
    <span
      className="flex"
      onPointerDownCapture={note}
      onKeyDownCapture={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        if (!event.repeat) note();
        // A browser clicks a button on every repeat of a held Enter, and at the end of a held Space that only
        // repeats here because the focus came while it was down. Neither click says so.
        else event.preventDefault();
      }}
    >
      <Button
        ref={button}
        size="sm"
        variant={variant}
        loading={answering}
        disabled={held}
        // Never `disabled` for the half second: what Tab scrolls to moves the row, and the next Tab would pass the button by.
        aria-disabled={answering || !armed || waits || undefined}
        className="scroll-mt-7"
        aria-describedby={describedBy}
        onClick={({ detail }) => {
          const press = began.current;
          // Each press is asked once.
          began.current = null;
          // Nothing answers while unarmed, even before the render that says so.
          if (!armedNow.current || held || ready?.() === false) return;
          // A finger that went down elsewhere clicks what stands under it when it lifts. Only what no pointer made
          // (its `detail` is 0) begins and ends at once.
          if (press === null ? detail !== 0 : !press.armed || press.round !== round.current) return;
          onPress();
        }}
      >
        {children}
      </Button>
    </span>
  );
}

/** Cancel and Retry: a plain button that hands its focus on ({@link useFocusHandoff}). */
function PassingButton({
  inputRef,
  ...props
}: Omit<React.ComponentProps<typeof Button>, "ref"> & {
  readonly inputRef: React.RefObject<HTMLTextAreaElement | null>;
}): React.ReactElement {
  const button = useFocusHandoff(inputRef);
  return <Button ref={button} {...props} />;
}

/** Why a request is not all here, and the way to try again. */
function MissingPart({
  id,
  whole,
  inputRef,
}: {
  readonly id: string;
  readonly whole: Exclude<WholeRequest, { kind: "whole" }>;
  readonly inputRef: React.RefObject<HTMLTextAreaElement | null>;
}): React.ReactElement {
  const failed = whole.kind === "failed";
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
      {/* The sentence is `shrink-0`, for the webview prompt's column; as a child of this row it would keep its one-line width and be cut. */}
      <div className="min-w-0">
        <p id={id} className={HOLD_REASON}>
          {failed ? `${whole.reason} Deny Still Works.` : "Reading The Whole Request…"}
        </p>
      </div>
      {(failed || whole.retrying) && (
        <PassingButton
          size="sm"
          variant="secondary"
          // 44 px, a finger's target, in a window under 760 px wide.
          className="max-[760px]:min-h-11"
          inputRef={inputRef}
          loading={!failed}
          onClick={() => failed && whole.retry()}
        >
          Retry
        </PassingButton>
      )}
    </div>
  );
}

/** What the scroll hold's sentence says of a part that has to be read, by where that part is. */
const unshownAt = (
  known: boolean,
  at: ReturnType<typeof useShownToEnd>["at"],
  away: Unshown,
): Unshown | null => (!known || at === "glass" ? null : at === "away" ? away : at);

/**
 * One request. Allow waits until its head, with all of the tool's name, was on
 * the glass for the arming time once, and the last line of its arguments too;
 * that line has to be there when Allow is pressed as well. Whoever scrolled
 * past lines may allow, and is told how many.
 */
function PermissionRow({
  workerId,
  item,
  scrollerRef,
  inputRef,
}: {
  readonly workerId: string;
  readonly scrollerRef: React.RefObject<HTMLElement | null>;
  readonly inputRef: React.RefObject<HTMLTextAreaElement | null>;
  readonly item: PermissionItem;
}): React.ReactElement {
  const { payload, state } = item;
  const waiting = isWaiting(item);
  /** Its answer went out, and nobody can say whether it arrived: neither button takes another. */
  const isUntold = state === "unknown";
  // The exact arguments are what the user approves; the provider's message
  // is only prose beside them (Codex sends none).
  const review = useApprovalReview(payload.tool, payload.input);

  const whole = useWholeRequest(item);
  const missingId = useId();
  const unsaid = waiting && whole.kind === "whole" ? unsaidOf(payload.tool, payload.input) : null;
  const unsaidId = useId();
  // The transcript is pinned to its end, so the head of a tall request can lie above it.
  const rowRef = useRef<HTMLFieldSetElement>(null);
  const watch = { dwell: ARMING_DELAY_MS, live: true, aroundRef: scrollerRef, fades: true };
  const hasArgs = review.args.length > 0;
  /** The `revision` whose head was shown. */
  const [begunAt, setBegunAt] = useState<number | null>(null);
  const begun = begunAt === review.revision;
  const {
    shown: headShown,
    known: headKnown,
    at: headAt,
    readable: isHeadThere,
    end: headRef,
  } = useShownToEnd(rowRef, {
    ...watch,
    revision: review.revision,
    // A request without arguments ends with its head.
    whole: waiting && !(begun && hasArgs),
  });
  if (headShown && !begun) setBegunAt(review.revision);
  // Each Show All uncovers what nobody has seen.
  const drawn = review.revision + review.expansions;
  const {
    shown: tailShown,
    known: tailKnown,
    at: tailAt,
    readable: isTailThere,
    end: tailRef,
  } = useShownToEnd(rowRef, { ...watch, revision: drawn, whole: waiting && hasArgs });
  const endShown = hasArgs ? tailShown : headShown;
  /** The `drawn` whose last line was shown while no value was cut. */
  const [readAt, setReadAt] = useState<number | null>(null);
  const read = readAt === drawn;
  if (endShown && review.collapsed.length === 0 && !read) setReadAt(drawn);
  const { passed } = useShownRows(rowRef, {
    count: review.args.length,
    whole: waiting && hasArgs,
    dwell: ARMING_DELAY_MS,
    aroundRef: scrollerRef,
    endRef: tailRef,
    fades: true,
    revision: review.revision,
    cut: new Set(review.collapsed.map((arg) => review.args.indexOf(arg))),
    unit: "row",
  });
  // Of what is on screen, and has not been for long enough, nothing is said.
  const unshown: Unshown | null =
    (hasArgs && !tailShown ? unshownAt(tailKnown, tailAt, read ? "left" : "end") : null) ??
    (headShown || (begun && hasArgs) ? null : unshownAt(headKnown, headAt, "start"));
  // Once shown, the sentence keeps its room: the row would move as it goes, and start its half second again.
  // The start's and the end's are the longest: what is said later stands in their room.
  const [boxKept, setBoxKept] = useState(unshown);
  const isLong = unshown === "start" || unshown === "end";
  if (unshown !== null && unshown !== boxKept && (isLong || boxKept === null)) setBoxKept(unshown);
  const held = review.blocked || whole.kind !== "whole" || unsaid !== null || !begun || !read;
  const note =
    !held && endShown && passed > 0 ? `You Scrolled Past ${pluralize("Line", passed)}` : null;
  const { expiresAtMs } = item;
  useEffect(() => {
    if (!waiting || expiresAtMs == null) return;
    const stop = new AbortController();
    void readAfterDeadline(expiresAtMs, stop.signal);
    return () => stop.abort();
  }, [waiting, expiresAtMs]);
  const describedBy =
    [
      (review.blocked || unshown !== null || note !== null) && review.reasonId,
      whole.kind !== "whole" && missingId,
      unsaid !== null && unsaidId,
    ]
      .filter((id) => id !== false)
      .join(" ") || undefined;

  const answer = async (decision: PermissionDecision) => {
    const { setPermissionState } = useAgentSessionStore.getState();
    setPermissionState(workerId, payload.requestId, "answering");
    // Both outcomes move the row only while it is still `answering`: the log
    // may say how the question ended before the answer resolves.
    try {
      const reply = await agentPermissionRespond(workerId, payload.requestId, decision);
      const counted = reply === null || reply.applied;
      setPermissionState(workerId, payload.requestId, counted ? decision : "gone", "answering");
    } catch (err) {
      const lost = mayHaveArrived(err);
      const next = lost ? "unknown" : "pending";
      if (setPermissionState(workerId, payload.requestId, next, "answering")) {
        toast.error(failureLine("Permission Answer", err));
        if (lost) {
          listAfterLoss(err);
          return;
        }
        // An answer that could not be written leaves the question open, and one that
        // came after its end says `applied: false`. But a list that closed the question
        // meanwhile left the row to its answer, so the list is read again: the row must
        // not go on offering what the server no longer asks.
        readSessionList().catch((unread: unknown) => {
          console.warn("AgentChat: the session list could not be read", unread);
        });
      }
    }
  };

  return (
    // A fieldset groups the request with its answer buttons; `loading`, not `disabled`, holds them while an answer is in flight, so keyboard focus stays on the pressed button.
    <fieldset
      ref={rowRef}
      aria-label={`Permission Request: ${escapeForDisplay(payload.tool)}`}
      className={`${PERMISSION_FRAME[state]} ${ROW}`}
    >
      <div className={PERMISSION_HEADER}>
        <Pill tone={PERMISSION_TONE[state]} size="sm">
          {permissionLabel(item, payload.denialSubclass)}
        </Pill>
        <span className={PERMISSION_TOOL}>{escapeForDisplay(payload.tool)}</span>
        {waiting && (
          <div ref={headRef} className="pointer-events-none absolute inset-0 flex justify-between">
            <i className="size-px" />
            <i className="size-px self-end" />
          </div>
        )}
      </div>
      {/* Prose of the provider's, of any length: between the arguments and Allow it would push their last line off the glass. */}
      {payload.message && (
        <span className={PERMISSION_MESSAGE}>{escapeForDisplay(payload.message)}</span>
      )}
      {item.why !== undefined && (
        <span className={PERMISSION_MESSAGE}>{escapeForDisplay(item.why)}</span>
      )}
      {hasArgs && <ApprovalArgList review={review} endRef={waiting ? tailRef : undefined} />}
      {waiting && whole.kind !== "whole" && (
        <MissingPart id={missingId} whole={whole} inputRef={inputRef} />
      )}
      {unsaid !== null && (
        <p id={unsaidId} className={HOLD_REASON}>
          {`The Request Does Not Say What It Would ${unsaid}, So It Cannot Be Allowed. Deny Still Works.`}
        </p>
      )}
      {isUntold && <p className={HOLD_REASON}>{`${LOST}.`}</p>}
      {waiting && (
        <div className="flex flex-wrap items-start gap-x-2">
          {/* Keyed by what the request shows and whether that is all of it, so whatever a read or an event brings is on screen for the arming time before Allow answers it; Deny keeps its focus. */}
          <AnswerButton
            key={whole.kind === "whole" ? `whole:${review.revision}` : "part"}
            variant="primary"
            held={held || isUntold}
            waits={!endShown}
            ready={() => endShown && (hasArgs ? isTailThere() : isHeadThere())}
            answering={state === "answering"}
            describedBy={describedBy}
            rowRef={rowRef}
            inputRef={inputRef}
            onPress={() => void answer("allow")}
          >
            Allow
          </AnswerButton>
          <AnswerButton
            variant="danger"
            held={isUntold}
            answering={state === "answering"}
            rowRef={rowRef}
            inputRef={inputRef}
            onPress={() => void answer("deny")}
          >
            Deny
          </AnswerButton>
          {/* Beside the buttons, or under them where there is no room: above them it would stand between Allow and the last line. */}
          <div className="min-w-0 flex-[1_1_16rem]">
            <ApprovalBlockedReason
              review={review}
              scrollHeld={unshown}
              keepBox={boxKept}
              note={note}
            />
          </div>
        </div>
      )}
    </fieldset>
  );
}

function TranscriptRow({
  workerId,
  item,
  endings,
  scrollerRef,
  inputRef,
}: {
  readonly workerId: string;
  readonly scrollerRef: React.RefObject<HTMLElement | null>;
  readonly endings: Endings;
  readonly inputRef: React.RefObject<HTMLTextAreaElement | null>;
  readonly item: AgentTranscriptItem;
}): React.ReactNode {
  switch (item.kind) {
    case "user":
      if (item.failure !== null) {
        // The red tint is not the only sign of a failure: the words tell a refused send, a turn that ran and failed, and a message nobody can speak for.
        const stopped = endings.stopped.has(item.id);
        const failure = endings.unknown.has(item.id) ? "unknown" : item.failure;
        const quiet = stopped || failure === "unknown";
        return (
          <div className={`${quiet ? USER_BUBBLE_QUIET : USER_BUBBLE_FAILED} ${ROW}`}>
            <span className="sr-only">You: </span>
            {item.text}
            <div className={quiet ? SETTLED : SETTLED_ERROR}>
              {stopped && failure === "turn" ? "Turn Stopped" : FAILURE_LABELS[failure]}
            </div>
          </div>
        );
      }
      return (
        <div className={`${USER_BUBBLE_OK} ${ROW}`}>
          <span className="sr-only">You: </span>
          {item.text}
        </div>
      );
    case "block": {
      // tool_use blocks render through their agent_tool_call event instead.
      if (item.payload.kind === "tool_use") return null;
      const text = blockText(item.payload.kind, item.payload.content);
      if (!text.trim()) return null;
      if (item.payload.kind === "thinking") {
        return (
          <div className={`${THINKING_BLOCK} ${ROW}`}>
            <span className="sr-only">Assistant (thinking): </span>
            <CodeText text={spellInvisibleInCode(text)} />
          </div>
        );
      }
      return (
        <div className={`${STREAM_WRAP} ${ROW} -m-1 p-1`}>
          <span className="sr-only">Assistant: </span>
          <AIMessageStream content={text} isStreaming={false} />
        </div>
      );
    }
    case "model":
      // The badge over the chat names the model that answers.
      return null;
    case "tool_call":
      // The card has no class of its own to take; the wrapper is the row.
      return (
        <div className={ROW}>
          <ToolCallDisplay
            name={item.payload.name}
            input={toRecord(item.payload.input)}
            result={item.result ? toResultString(item.result.content) : undefined}
            status={endings.calls.get(item.id) ?? "requested"}
          />
        </div>
      );
    case "permission":
      return (
        <PermissionRow
          workerId={workerId}
          item={item}
          scrollerRef={scrollerRef}
          inputRef={inputRef}
        />
      );
    case "settled": {
      const { status, error, cancelled, durationMs, numTurns, costUsd } = item.payload;
      const why = error ? `: ${escapeForDisplay(error)}` : "";
      if (item.unsent) {
        const unknown = isUnacknowledged(error ?? null);
        return (
          <div className={`${cancelled || unknown ? SETTLED : SETTLED_ERROR} ${ROW}`}>
            {unknown
              ? `What Became Of The Message Is Not Known${why}`
              : cancelled
                ? "Message Stopped Before It Was Sent"
                : `Message Not Sent${why}`}
          </div>
        );
      }
      return (
        <div className={`${cancelled || status === "ok" ? SETTLED : SETTLED_ERROR} ${ROW}`}>
          {/* What the provider says of a stop is how its process went, and no reason: a person was the reason. */}
          {cancelled ? "Turn Stopped" : status === "ok" ? "Turn Complete" : `Turn Failed${why}`}
          {/* A stop that ended the process has no length: its settle says 0. */}
          {!(cancelled && durationMs === 0) && (
            <>
              {", "}
              <span className={SETTLED_NUMBER}>{formatDurationMs(durationMs)}</span>
            </>
          )}
          {numTurns != null && (
            <>
              {", "}
              <span className={SETTLED_NUMBER}>{numTurns}</span>
              {` Turn${numTurns === 1 ? "" : "s"}`}
            </>
          )}
          {costUsd != null && (
            <>
              {", "}
              <span className={SETTLED_NUMBER}>{`$${costUsd.toFixed(4)}`}</span>
            </>
          )}
        </div>
      );
    }
  }
}

// ── Component ────────────────────────────────────────

/**
 * Chat with a worker's provider-adapter session (Claude Code or Codex).
 * The transcript is reduced from the `agent_*` events in
 * `#store/agent-sessions`, so it outlives this component; this renders
 * it, sends turns (`agent_send_turn`), cancels the running one, and
 * answers permission requests (`agent_permission_respond`) when the
 * provider is actually waiting for an answer
 * (`capabilities.interactivePermissions` and no `suggestedDecision`) —
 * otherwise a request is a report of a decision the provider already made.
 *
 * Sending while a turn runs never blocks: the session either interrupts
 * (`interruptMidturn`) or queues the new turn, and the send button and
 * note say which.
 */
export function AgentChat({ workerId }: AgentChatProps): React.ReactElement {
  const transcript = useAgentTranscript(workerId);
  const session = useAgentSessionStore((s) => s.sessions.get(workerId));
  const ended = useAgentSessionStore((s) => s.ended.get(workerId));
  const { items, currentTurnId } = transcript;
  const endings = endingsOf(items, {
    provider: session?.provider ?? ended?.provider ?? null,
    root: session?.cwd ?? null,
    turn: currentTurnId,
    over: ended !== undefined,
  });
  const [draftEmpty, setDraftEmpty] = useState(true);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const providerId = session?.provider ?? ended?.provider;
  const provider = providerId ? PROVIDER_LABELS[providerId] : "Agent";
  // No session announcement yet → never claim an interrupt it hasn't reported.
  const canInterrupt = session?.capabilities.interruptMidturn ?? false;
  // A turn this window did not send (it was reloaded mid-turn, or another client sent it) has no pending count, only an id.
  const busy = transcript.pendingTurns > 0 || transcript.currentTurnId !== null;
  const streaming = [...transcript.streaming].filter(([, block]) => block.text.trim());
  // The turn waits for a person then, and a line under the question would take the room that the last line of its
  // arguments needs beside Allow. The note over the message box and Cancel go on saying that the turn is not over.
  const asking = items.some((item) => item.kind === "permission" && isWaiting(item));

  const send = (formData: FormData) => {
    if (ended) return;
    const text = String(formData.get("message") ?? "").trim();
    if (!text) return;
    const bubbleId = crypto.randomUUID();
    const { addUserTurn, recordSend } = useAgentSessionStore.getState();
    addUserTurn(workerId, bubbleId, text);
    setDraftEmpty(true);
    const replied = agentSendTurn(workerId, text, bubbleId).then((reply) => {
      if (reply) recordSend(workerId, bubbleId, reply);
    });
    replied.catch((err: unknown) => {
      // Refused (e.g. the scheduler queue is full) is not the same as a lost
      // reply: then the message may be recorded and run, and only the log can
      // say. The store lets what the log says win over both.
      const failure = mayHaveArrived(err) ? "unknown" : "unsent";
      useAgentSessionStore.getState().failUserTurn(workerId, bubbleId, failure);
      toast.error(failureLine("Send Turn", err));
    });
  };

  const cancel = () => {
    // A turn has no id until it starts. A Cancel pressed before that is
    // kept in the store, and `useAgentSessionEvents` sends it when the id
    // arrives; the button is busy meanwhile.
    const turnId = transcript.currentTurnId;
    if (!turnId) {
      useAgentSessionStore.getState().requestCancel(workerId);
      return;
    }
    agentCancel(workerId, turnId).catch((err: unknown) => {
      toast.error(failureLine("Cancel", err));
    });
  };

  return (
    <div className={CONTAINER}>
      <div
        ref={scrollerRef}
        role="log"
        aria-label={`${provider} Chat`}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: WebKit (macOS, Linux) never makes a scroll container focusable on its own, and the transcript must scroll from the keyboard (WCAG 2.1.1).
        tabIndex={0}
        className={SCROLLER}
        onKeyDown={onTranscriptKeyDown}
      >
        <div className={TRANSCRIPT}>
          {transcript.items.length === 0 && streaming.length === 0 && (
            <div className={`${SETTLED} mt-6`}>No Messages Yet — Say Something Below</div>
          )}
          {transcript.items.map((item) => (
            <TranscriptRow
              key={item.id}
              workerId={workerId}
              item={item}
              endings={endings}
              scrollerRef={scrollerRef}
              inputRef={inputRef}
            />
          ))}
          {streaming.map(([key, block]) => (
            <Fragment key={key}>
              {/* Over the block: where in it they are, its markdown would not say. */}
              {block.breaks !== undefined && (
                <div className={SETTLED}>
                  Words May Be Missing Below.
                  {busy && " The Whole Text Comes When This Part Is Done"}
                </div>
              )}
              {block.kind === "thinking" ? (
                <div className={THINKING_BLOCK} aria-busy={busy}>
                  <span className="sr-only">Assistant (thinking): </span>
                  <CodeText text={spellInvisibleInCode(settledStreamText(block.text))} />
                </div>
              ) : (
                <div className={STREAM_WRAP}>
                  <span className="sr-only">Assistant: </span>
                  <AIMessageStream content={block.text} isStreaming={busy} />
                </div>
              )}
            </Fragment>
          ))}
          {busy && !asking && streaming.length === 0 && <div className={SETTLED}>Working…</div>}
        </div>
      </div>

      {busy && (
        <div className={CAPABILITY_NOTE}>
          {canInterrupt
            ? "Sending Now Interrupts The Current Turn."
            : "This Provider Has No Mid-Turn Interrupt — Sending Now Queues Behind The Current Turn."}
        </div>
      )}

      {ended && (
        <div className={CAPABILITY_NOTE}>
          This Agent Session Has Ended. Its Chat Stays Readable Until The Worker Is Killed.
        </div>
      )}

      {/* The message box stays editable after the session ends: disabling it would drop the focus to <body>, and the draft can still be copied. */}
      <form action={send} className={FORM}>
        <Composer
          ref={inputRef}
          label={`Message ${provider}`}
          placeholder={`Message ${provider}… (Shift+Enter For A New Line)`}
          canSend={!draftEmpty && !ended}
          onDraftEmptyChange={setDraftEmpty}
        />
        {busy && (
          <PassingButton
            variant="danger"
            inputRef={inputRef}
            // The session's own flag also covers a cancel another window asked for.
            loading={transcript.cancelRequestedFor !== null || (session?.turn?.cancelling ?? false)}
            onClick={cancel}
            aria-label="Cancel Turn"
          >
            Cancel
          </PassingButton>
        )}
        <Button type="submit" variant="primary" disabled={draftEmpty || ended !== undefined}>
          {busy ? (canInterrupt ? "Interrupt" : "Queue Next Turn") : "Send"}
        </Button>
      </form>
    </div>
  );
}
