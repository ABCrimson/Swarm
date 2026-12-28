import { Fragment, useId, useState } from "react";
import { Button } from "#components/ui/Button";
import { escapeForDisplay } from "#lib/display-escape";

// What an approval surface shows of a call: every input field as escaped,
// labelled data, and the gate on Allow: while any shortened value has not been
// expanded with Show All, `useApprovalReview` reports `blocked`. Both approval
// surfaces (the webview tool prompt and the agent permission row) take the
// gate from here, so a change to the rule lands on both. Both also answer
// nothing for a call's first 500 ms on screen (`#hooks/useArmed`), and both
// hold Allow until what it would run has been on screen (`#hooks/useShownToEnd`):
// the webview prompt, whose arguments scroll in it, until their end has, and the
// permission row, which scrolls with the transcript, until its head and their last
// line have, and for as long as that line is on the glass. Only the sentences are
// shared here. The permission row's own hold is `#hooks/useWholeRequest`: Allow
// waits until the whole request is on this page.

/** Keys in Hanken Grotesk, values in IBM Plex Mono, one rule per row across both columns. */
const ARGS = "m-0 grid grid-cols-[fit-content(40%)_minmax(0,1fr)] text-[12px] leading-normal";

/** The key's `pr-3` is the column gap: a `gap-x-3` would break the row's rule in two. */
const LABEL =
  "m-0 border-t border-border py-1 pr-3 font-sans text-fg-muted wrap-anywhere first-of-type:border-t-0";

/**
 * The text grows with the row, so it ends where the longer one of label and
 * value does, and `useShownRows` counts the lines of both.
 */
const VALUE =
  "m-0 flex min-w-0 flex-col border-t border-border py-1 font-mono whitespace-pre-wrap wrap-anywhere text-[oklch(0.88_0.03_220)] first-of-type:border-t-0";

/** Every sentence that says why Allow is off, the agent chat's own included. */
export const HOLD_REASON = "mt-1.5 mb-0 mx-0 shrink-0 text-[12px] text-[oklch(0.78_0.1_75)]";

/** Over the last line, as high as it is. A corner stands at each end of it (`useShownToEnd`). */
const LAST_LINE = "pointer-events-none absolute inset-x-0 bottom-0 flex h-lh justify-between";

/** Show All and the hidden count, or Show Less, on a line of their own in the sans face. */
const TOGGLE_ROW = "flex items-center gap-2 font-sans whitespace-normal";
/** Below a value that nobody has expanded yet, where its text is cut. */
const TOGGLE_BELOW = `${TOGGLE_ROW} mt-1.5 mb-0.5`;
/** Above the value from then on, cut again or not: nothing may stand between its last line and Allow. `order` moves it, so it keeps the focus. */
const TOGGLE_ABOVE = `${TOGGLE_ROW} order-first mt-0.5 mb-1.5`;

const HIDDEN_COUNT = "text-(length:--text-sm) text-fg-dim";

/** Values longer than this are cut until the user asks for the rest. */
const TRUNCATE_AT = 500;

/** JSON with object keys sorted at every depth, so equal values print equally. */
function canonicalJson(value: unknown): string {
  return (
    JSON.stringify(value, (_key, inner: unknown) =>
      typeof inner === "object" && inner !== null && !Array.isArray(inner)
        ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
        : inner,
    ) ?? String(value)
  );
}

interface ApprovalArg {
  readonly key: string;
  readonly label: string;
  /** The raw value: a string as is, anything else as canonical JSON. */
  readonly value: string;
  /** Whether a long value may be cut behind "Show All". */
  readonly truncatable: boolean;
}

/** `maxLines` becomes `Max Lines`, `workerId` becomes `Worker Id`. */
function humanize(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(
      /(^|\s)(\p{L})/gu,
      (_match, gap: string, letter: string) => gap + letter.toUpperCase(),
    );
}

/** Commands (the webview's `run_command`, Codex's `commandExecution`, Claude Code's `Bash`), file paths and working directories are always shown whole. */
function neverTruncated(tool: string, key: string): boolean {
  return (
    /path|cwd/i.test(key) ||
    (key === "command" && ["run_command", "commandExecution", "Bash"].includes(tool))
  );
}

/**
 * Every field of the validated input that will execute, in parsed key
 * order: each label escaped here, each raw value escaped at render time. Per-tool extras
 * (the byte size of `write_file` content) are added beside the fields,
 * never in place of them.
 */
function approvalArgs(tool: string, input: unknown): ReadonlyArray<ApprovalArg> {
  const entries: ReadonlyArray<readonly [string, unknown]> =
    typeof input === "object" && input !== null && !Array.isArray(input)
      ? Object.entries(input).filter(([, value]) => value !== undefined)
      : input === undefined
        ? []
        : [["input", input]];
  const args: ApprovalArg[] = [];
  for (const [key, value] of entries) {
    if (tool === "write_file" && key === "content" && typeof value === "string") {
      args.push({
        key: "size",
        label: "Size",
        value: `${new TextEncoder().encode(value).length} Bytes`,
        truncatable: false,
      });
    }
    args.push({
      key,
      label: escapeForDisplay(humanize(key)),
      value: typeof value === "string" ? value : canonicalJson(value),
      truncatable: !neverTruncated(tool, key),
    });
  }
  return args;
}

function isTruncated(arg: ApprovalArg): boolean {
  return arg.truncatable && arg.value.length > TRUNCATE_AT;
}

/** Where to cut a raw value: never between the halves of a surrogate pair. */
function cutPoint(raw: string): number {
  const last = raw.charCodeAt(TRUNCATE_AT - 1);
  return last >= 0xd800 && last <= 0xdbff ? TRUNCATE_AT - 1 : TRUNCATE_AT;
}

function ArgValue({
  arg,
  showing,
  seen,
  onToggle,
  endRef,
}: {
  readonly arg: ApprovalArg;
  readonly showing: boolean;
  /** Whether it was expanded once, as it is now. */
  readonly seen: boolean;
  readonly onToggle: () => void;
  /** Over the last line of the text. */
  readonly endRef?: React.Ref<HTMLSpanElement> | undefined;
}): React.ReactElement {
  const long = isTruncated(arg);
  const cut = long && !showing ? cutPoint(arg.value) : arg.value.length;
  // Cut the raw value, then escape it, so an escape is never split.
  const hidden = [...arg.value.slice(cut)].length;
  return (
    <dd className={VALUE}>
      <span className="exact-block flex grow flex-col">
        <span className="relative grow">
          {escapeForDisplay(arg.value.slice(0, cut))}
          {hidden > 0 && "…"}
          {endRef !== undefined && (
            <span ref={endRef} className={LAST_LINE}>
              <i className="size-px" />
              <i className="size-px self-end" />
            </span>
          )}
        </span>
      </span>
      {long && (
        <span className={seen ? TOGGLE_ABOVE : TOGGLE_BELOW}>
          <Button size="sm" variant="secondary" onClick={onToggle}>
            {showing ? "Show Less" : "Show All"}
          </Button>
          {hidden > 0 && <span className={HIDDEN_COUNT}>{`${hidden} More Characters`}</span>}
        </span>
      )}
    </dd>
  );
}

/** The approval gate for one call: its fields, which long values are still unseen, and the Show All state. */
interface ApprovalReview {
  readonly args: ReadonlyArray<ApprovalArg>;
  /** Shortened values the user has not yet expanded. */
  readonly unseen: ReadonlyArray<ApprovalArg>;
  /** Shortened values shown cut right now (never expanded, or expanded and then put back with Show Less). */
  readonly collapsed: ReadonlyArray<ApprovalArg>;
  /** Allow stays off while this is true. */
  readonly blocked: boolean;
  /** The id of the reason text; point `aria-describedby` at it while blocked. */
  readonly reasonId: string;
  readonly showing: ReadonlySet<string>;
  /** How many times Show All has grown a value; each one adds content the user has not seen. */
  readonly expansions: number;
  /** How many times the arguments themselves have changed. Key Allow by it, so what is on screen now arms anew. */
  readonly revision: number;
  toggle(key: string): void;
}

/** Whether `values` holds this argument exactly as it is now. */
function holds(values: ReadonlyMap<string, string>, arg: ApprovalArg): boolean {
  return values.get(arg.key) === arg.value;
}

/** Whether two readings of a call show the same fields with the same values. */
function sameArgs(a: ReadonlyArray<ApprovalArg>, b: ReadonlyArray<ApprovalArg>): boolean {
  return (
    a.length === b.length &&
    a.every((arg, index) => arg.key === b[index]?.key && arg.value === b[index].value)
  );
}

/**
 * Tracks which shortened values are expanded and which have been seen;
 * `blocked` clears once every one has been expanded. Both are remembered by
 * value: a field whose value changes under the review (the whole input taking
 * the place of a part of it) is cut and unseen again.
 */
export function useApprovalReview(tool: string, input: unknown): ApprovalReview {
  const [shown, setShown] = useState<ReadonlyMap<string, string>>(new Map());
  const [seen, setSeen] = useState<ReadonlyMap<string, string>>(new Map());
  const [expansions, setExpansions] = useState(0);
  const reasonId = useId();
  const args = approvalArgs(tool, input);
  // Counted while rendering, so no commit shows the new arguments beside an Allow armed for the old ones.
  const [reading, setReading] = useState({ args, revision: 0 });
  if (!sameArgs(reading.args, args)) setReading({ args, revision: reading.revision + 1 });
  const showing = new Set(args.filter((arg) => holds(shown, arg)).map((arg) => arg.key));
  const unseen = args.filter((arg) => isTruncated(arg) && !holds(seen, arg));
  const collapsed = args.filter((arg) => isTruncated(arg) && !showing.has(arg.key));
  const toggle = (key: string): void => {
    const arg = args.find((candidate) => candidate.key === key);
    if (arg === undefined) return;
    if (showing.has(key)) {
      setShown((prev) => new Map([...prev].filter(([shownKey]) => shownKey !== key)));
      return;
    }
    setExpansions((count) => count + 1);
    setShown((prev) => new Map(prev).set(key, arg.value));
    setSeen((prev) => new Map(prev).set(key, arg.value));
  };
  return {
    args,
    unseen,
    collapsed,
    blocked: unseen.length > 0,
    reasonId,
    showing,
    expansions,
    revision: reading.revision,
    toggle,
  };
}

/** Every field of the call as escaped, labelled data. */
export function ApprovalArgList({
  review,
  endRef,
}: {
  readonly review: ApprovalReview;
  /** Over the last line of the last field. */
  readonly endRef?: React.Ref<HTMLSpanElement> | undefined;
}): React.ReactElement {
  return (
    <dl className={ARGS}>
      {review.args.map((arg, index) => (
        <Fragment key={arg.key}>
          <dt className={LABEL}>{arg.label}</dt>
          <ArgValue
            arg={arg}
            showing={review.showing.has(arg.key)}
            seen={!review.unseen.includes(arg)}
            onToggle={() => review.toggle(arg.key)}
            endRef={index === review.args.length - 1 ? endRef : undefined}
          />
        </Fragment>
      ))}
    </dl>
  );
}

/**
 * What has not been on screen yet, or, for the end that was, is not there now:
 * `left` when it is scrolled away, `covered` when something lies over it, and
 * `zoomed` when the page is zoomed in too far to show a whole line.
 */
export type Unshown = "start" | "end" | "left" | "covered" | "zoomed";

const SCROLL_REASONS: Readonly<Record<Unshown, string>> = {
  start: "Allow Is Off Until You Have Scrolled To The Start Of This Request.",
  end: "Allow Is Off Until You Have Scrolled To The End Of The Arguments.",
  left: "Allow Is Off While The End Of The Arguments Is Off Screen.",
  covered: "Allow Is Off While Something Lies Over This Request.",
  zoomed: "Allow Is Off Until You Zoom Out.",
};

/**
 * Why Allow is off, as the element the held buttons' `aria-describedby`
 * names (`review.reasonId`): the Show All sentence while a shortened value
 * is unexpanded, naming those values; while `scrollHeld` says that the end of
 * the arguments has not been on screen the same sentence names the values Show
 * Less has cut again, since their end can only come on screen expanded, and
 * the scroll sentence for what is missing shows when none is cut. When neither
 * holds Allow it renders `note`, if there is one, or else nothing; with
 * `keepBox` it renders that scroll sentence's box too, invisible, hidden from
 * assistive technology and with no id, so a release moves nothing.
 */
export function ApprovalBlockedReason({
  review,
  scrollHeld = null,
  keepBox = null,
  note = null,
}: {
  readonly review: ApprovalReview;
  readonly scrollHeld?: Unshown | null;
  readonly keepBox?: Unshown | null;
  /** What is said beside an Allow that is live. */
  readonly note?: string | null;
}): React.ReactElement | null {
  const named = review.blocked ? review.unseen : scrollHeld === "end" ? review.collapsed : [];
  if (named.length > 0) {
    return (
      <p id={review.reasonId} className={HOLD_REASON}>
        Allow Is Off Until You Have Used Show All On Every Shortened Value (
        {named.map((arg) => arg.label).join(", ")}).
      </p>
    );
  }
  const words = scrollHeld === null ? note : SCROLL_REASONS[scrollHeld];
  const said = words !== null && (
    <p id={review.reasonId} className={HOLD_REASON}>
      {words}
    </p>
  );
  const kept = keepBox !== null && keepBox !== scrollHeld && (
    <p aria-hidden="true" className={`${HOLD_REASON} invisible`}>
      {SCROLL_REASONS[keepBox]}
    </p>
  );
  if (said && kept) {
    return (
      <div className="grid *:col-start-1 *:row-start-1">
        {kept}
        {said}
      </div>
    );
  }
  return said || kept || null;
}
