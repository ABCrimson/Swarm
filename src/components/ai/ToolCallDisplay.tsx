import { useState } from "react";
import { CodeText } from "#components/ui/CodeText";
import { Pill } from "#components/ui/Pill";
import { escapeForDisplay, spellInvisibleInCode } from "#lib/display-escape";
import { HighlightedJson } from "./HighlightedJson.tsx";

// ── Types ───────────────────────────────────────────

/**
 * `not_run`, `stopped` and `unknown` are the calls that are over without a
 * result to judge them by: never allowed, stopped by a person, and with an
 * outcome nobody knows. `requested` is one of which nobody knows whether it
 * began, and `held` one whose question is open. None of these is a fault, and
 * none is said to run.
 */
export type ToolStatus =
  "executing" | "complete" | "error" | "not_run" | "stopped" | "unknown" | "requested" | "held";

interface ToolCallDisplayProps {
  /** Tool name (e.g., "spawn_worker"). */
  readonly name: string;
  /** Tool input as a record. */
  readonly input: Record<string, unknown>;
  /** Tool result, once the call has run. */
  readonly result?: string | undefined;
  /** Current execution status. */
  readonly status: ToolStatus;
}

const STATUS_LABEL: Record<ToolStatus, string> = {
  executing: "Executing",
  complete: "Complete",
  error: "Error",
  not_run: "Not Run",
  stopped: "Stopped",
  unknown: "Outcome Unknown",
  requested: "Requested",
  held: "Waiting For Your Answer",
};

/** The statuses that the card also says in words: their marks alone would leave a reader guessing. */
const SPOKEN: ReadonlySet<ToolStatus> = new Set([
  "not_run",
  "stopped",
  "unknown",
  "requested",
  "held",
]);

// ── Styles (utilities; literals with no token wait for the W4.8 design direction (docs/roadmap.md)) ──

const CONTAINER =
  "my-1.5 overflow-hidden rounded-md border border-border bg-[oklch(0.10_0.02_220/0.8)]";

/** The card clips overflow, so the focus ring is drawn inside the summary (`-outline-offset-2`). */
const HEADER =
  "flex w-full cursor-pointer items-center gap-2 border-none px-3 py-2 -outline-offset-2 text-left text-inherit select-none [font-family:inherit] [font-size:inherit]";

/** Per-tool accent classes for the built-in tools; custom tools get the neutral default. */
const TOOL_BADGE_CLASSES: Record<string, string> = {
  spawn_worker: "bg-[oklch(0.18_0.06_205/0.4)] text-plasma border-[oklch(0.35_0.10_205)]",
  kill_worker: "bg-[oklch(0.18_0.06_10/0.4)] text-rose border-[oklch(0.35_0.10_10)]",
  run_command: "bg-[oklch(0.18_0.06_70/0.4)] text-amber border-[oklch(0.35_0.10_70)]",
  read_file: "bg-[oklch(0.18_0.06_140/0.4)] text-lime border-[oklch(0.35_0.10_140)]",
  write_file:
    "bg-[oklch(0.18_0.06_290/0.4)] text-[oklch(0.72_0.20_290)] border-[oklch(0.35_0.10_290)]",
  get_metrics:
    "bg-[oklch(0.18_0.06_170/0.4)] text-[oklch(0.78_0.18_170)] border-[oklch(0.35_0.10_170)]",
};

const DEFAULT_BADGE_CLASSES =
  "bg-[oklch(0.18_0.04_220/0.4)] text-[oklch(0.65_0.06_220)] border-[oklch(0.30_0.05_220)]";

/** Every input and result `<pre>`; `boxFor` adds `LONG_LINE_BOX` to one with a long line. */
const JSON_BOX =
  "border-t border-[oklch(0.18_0.03_220)] bg-surface-0 px-3.5 py-2.5 text-[12px] leading-[1.6]";

/** The most characters a line of an input or result holds before its `<pre>` takes `LONG_LINE_BOX`. */
const LONG_LINE = 1000;

/**
 * An opened card is as wide as its longest line, up to the width it is given:
 * `AIChat`'s assistant bubble shrinks to fit, and the disclosure's grid
 * (`DISCLOSURE`) sizes its column from its content. Measuring a long line is
 * what WebKit is slow at: in `AIChat` at 900 px, a result of 50,000 spelled
 * NULs on one line, 1,000 of them marked, took 1.23 to 1.31 s to lay out
 * measured and 0.33 to 0.38 s with this box, while a line of 1,000 marked NULs
 * or U+202E, the most a line of `LONG_LINE` characters marks, took 0.07 s
 * measured. So a `<pre>` with a longer line is not measured:
 * `contain-inline-size` drops its content from its width, and the viewport's
 * width stands in, which every cap is under. 1,000 characters of 12 px
 * IBM Plex Mono are 7,200 px in both engines, so a card with such a line
 * reaches its cap either way, unless the line is mostly combining marks.
 */
const LONG_LINE_BOX = "contain-inline-size [contain-intrinsic-inline-size:100vw]";

/** Whether a line of `text` is longer than `LONG_LINE` characters. */
function hasLongLine(text: string): boolean {
  let start = 0;
  for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
    if (end - start > LONG_LINE) return true;
    start = end + 1;
  }
  return text.length - start > LONG_LINE;
}

/** `JSON_BOX` for a `<pre>` showing `text`, with `LONG_LINE_BOX` when a line of it is long. */
function boxFor(text: string): string {
  return hasLongLine(text) ? `${JSON_BOX} ${LONG_LINE_BOX}` : JSON_BOX;
}

/** `data` as highlighted JSON in its box, measured on the text `HighlightedJson` prints. */
function JsonBox({ data }: { readonly data: unknown }): React.ReactElement {
  return (
    <HighlightedJson data={data} className={boxFor(JSON.stringify(data, null, 2) ?? "undefined")} />
  );
}

const SECTION_LABEL =
  "block bg-surface-0 px-3.5 pt-1.5 pb-0.5 font-display text-(length:--text-md) font-semibold tracking-[-0.01em] text-fg-dim";

const EXPAND_BUTTON =
  "block w-full cursor-pointer border-0 border-t border-[oklch(0.18_0.03_220)] bg-surface-0 px-3.5 py-1 text-center text-[11px] text-[oklch(0.65_0.10_205)]";

// ── Status Indicator ────────────────────────────────

/** A status mark in the sidebar icons' line style (24-unit viewBox, round currentColor strokes); 2.2 units at 14px draws about the 1.35px line their 1.8 draws at 18px. */
function GlyphIcon({
  className,
  children,
}: {
  readonly className: string;
  readonly children: React.ReactNode;
}): React.ReactElement {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={`size-3.5 ${className}`}
    >
      {children}
    </svg>
  );
}

function StatusGlyph({ status }: { readonly status: ToolStatus }): React.ReactElement {
  switch (status) {
    case "executing":
      return (
        <span
          className="inline-block size-2 rounded-full bg-amber motion-safe:animate-[tool-pulse_1.5s_ease-in-out_infinite]"
          aria-hidden="true"
        />
      );
    case "complete":
      return (
        <GlyphIcon className="text-lime">
          <path d="M5 12.5l4.5 4.5L19 7.5" />
        </GlyphIcon>
      );
    case "error":
      return (
        <GlyphIcon className="text-rose">
          <path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />
        </GlyphIcon>
      );
    case "not_run":
      return (
        <GlyphIcon className="text-fg-dim">
          <path d="M5.5 12h13" />
        </GlyphIcon>
      );
    case "stopped":
      return (
        <GlyphIcon className="text-fg-dim">
          <path d="M7 7h10v10H7z" />
        </GlyphIcon>
      );
    case "unknown":
      return (
        <GlyphIcon className="text-fg-dim">
          <path d="M8 9a4 4 0 1 1 5.6 3.7c-1 .5-1.6 1.2-1.6 2.3M12 19h.01" />
        </GlyphIcon>
      );
    case "requested":
      return (
        <GlyphIcon className="text-fg-dim">
          <circle cx="12" cy="12" r="5" />
        </GlyphIcon>
      );
    case "held":
      return (
        <GlyphIcon className="text-amber">
          <path d="M12 6v7M12 18h.01" />
        </GlyphIcon>
      );
  }
}

function StatusIndicator({ status }: { readonly status: ToolStatus }): React.ReactElement {
  return (
    <span aria-hidden="true" className="inline-grid size-4 shrink-0 place-items-center">
      <StatusGlyph status={status} />
    </span>
  );
}

// ── Collapsible Result Viewer ───────────────────────

/** Results longer than this start collapsed. */
const COLLAPSE_THRESHOLD = 500;

/** How many code points of a collapsed result its preview shows at most, in whole grapheme clusters. */
const PREVIEW_CODE_POINTS = 200;

/**
 * The preview shows at most six lines and is cut between two of them: the
 * engine's own clamp (`-webkit-line-clamp: 6`) ends the box after the sixth of
 * the pre's 19.2 px lines, so the clip never runs through a line's descenders
 * or the dotted underline of a marked escape on it, and the pre's bottom
 * padding stays empty below it. When the 200 code points run past line six,
 * the typed ellipsis falls on a hidden line and the clamp draws its own at the
 * end of line six, in Chromium and WebKit alike, so the preview never ends on
 * a whole line that reads as the complete output; a preview of six lines or
 * fewer shows the typed one.
 */
const PREVIEW_CLIP = "line-clamp-6";

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** The whole grapheme clusters at the start of `text` that together hold at most `count` code points, so the cut never splits an emoji or a letter from its marks. */
function graphemePrefix(text: string, count: number): string {
  let end = 0;
  let taken = 0;
  for (const { segment } of GRAPHEMES.segment(text)) {
    taken += [...segment].length;
    if (taken > count) break;
    end += segment.length;
  }
  return text.slice(0, end);
}

/** `text` parsed as JSON. Numbers keep their source text, so an id past 2^53 or a trailing zero is shown as the tool printed it. */
function parseJson(
  text: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return {
      ok: true,
      value: JSON.parse(text, (_key, value: unknown, { source }) =>
        typeof value === "number" && source !== undefined ? JSON.rawJSON(source) : value,
      ),
    };
  } catch {
    return { ok: false };
  }
}

function ResultViewer({ result }: { readonly result: string }): React.ReactElement {
  const [collapsed, setCollapsed] = useState(result.length > COLLAPSE_THRESHOLD);
  // Parsed only when shown: a collapsed preview is the raw text.
  const parsed = collapsed ? undefined : parseJson(result);

  return (
    <div>
      {collapsed ? (
        <pre className={`${JSON_BOX} m-0 font-mono wrap-anywhere whitespace-pre-wrap`}>
          <span className={PREVIEW_CLIP}>
            <CodeText text={spellInvisibleInCode(graphemePrefix(result, PREVIEW_CODE_POINTS))} />…
          </span>
        </pre>
      ) : parsed?.ok ? (
        <JsonBox data={parsed.value} />
      ) : (
        <pre
          className={`${boxFor(result)} m-0 font-mono wrap-anywhere whitespace-pre-wrap text-fg`}
        >
          <CodeText text={spellInvisibleInCode(result)} />
        </pre>
      )}
      {/* One button in both states, so keyboard focus stays on it; its label carries the state. */}
      {result.length > COLLAPSE_THRESHOLD && (
        <button type="button" onClick={() => setCollapsed(!collapsed)} className={EXPAND_BUTTON}>
          {collapsed ? "Show Full Result" : "Show Less"}
        </button>
      )}
    </div>
  );
}

/**
 * The collapse is the details element's own `::details-content` box: a grid
 * whose single row runs 0fr to 1fr, with `content-visibility` transitioned
 * discretely so the closed content stays rendered until the row has shrunk.
 * WebKit has no `interpolate-size`, which is why this is not a height
 * transition. An engine without `::details-content` drops these rules and
 * the card opens and closes instantly.
 */
const DISCLOSURE =
  "details-content:grid details-content:grid-rows-[0fr] details-content:transition-[grid-template-rows,content-visibility] details-content:transition-discrete details-content:duration-200 details-content:ease-in-out open:details-content:grid-rows-[1fr] motion-reduce:details-content:transition-none";

/**
 * The opened body fades in over the row's growth, so the card settles rather
 * than slides. A closed card's content is skipped (`content-visibility`), so
 * the body has no computed style to transition from when it first renders on
 * open, and Chromium would show it at full opacity at once. `starting:` emits
 * `@starting-style` as that start; it is written with `group-open:` because a
 * starting rule loses to the open rule's higher specificity unless it matches
 * it. WebKit fades without it. Reduced motion drops the transition.
 */
const BODY =
  "min-h-0 overflow-hidden opacity-0 transition-opacity duration-200 ease-in-out group-open:opacity-100 starting:group-open:opacity-0 motion-reduce:transition-none";

/**
 * The open card draws a `border-2` border, and hovering its summary, open or
 * closed, a `border-3` one. The hover rule (`:has(> summary:hover)`,
 * specificity 0,2,1) outranks the open rule (`:is([open], :popover-open,
 * :open)`, 0,2,0), so the order they are emitted in does not matter.
 */
const CARD_STATES =
  "transition-[border-color] duration-150 ease-(--ease-out) open:border-border-2 has-[>summary:hover]:border-border-3";

/** The summary tints on hover and darker while pressed (a 50 ms transition in); the open state adds no tint of its own. */
const SUMMARY_STATES =
  "group/summary list-none bg-transparent transition-[background-color] duration-150 ease-(--ease-out) hover:bg-surface-2 active:bg-surface-3 active:duration-50";

/** The open and close arrow, brighter while the summary is hovered. */
const CHEVRON =
  "ml-auto text-[14px] text-[oklch(0.55_0.03_220)] transition-[color] duration-150 ease-(--ease-out) group-hover/summary:text-fg-muted";

// ── Component ───────────────────────────────────────

/**
 * Collapsible card for one tool call: a status indicator (reduced-motion
 * aware), the tool's name badge, and — expanded — its input and result
 * as highlighted JSON, or plain text for a result that is not JSON (long
 * results start collapsed, and Show Less collapses them again). The browser owns the open state of the native
 * details element; the summary's accessible name carries the tool and its
 * status. The name goes through `escapeForDisplay`, the input, result and
 * collapsed preview through `spellInvisibleInCode`, so no bidi, zero-width or
 * other invisible character in the card reaches the screen raw (only the
 * joiners and selectors of an emoji or of an Arabic, Syriac or Indic word
 * do), as none does in the escaped approval row beside it. Each spelled
 * character in them is drawn as a marked escape (`#components/ui/CodeText`),
 * up to `MAX_MARKED_RUNS` in each of the input, the result and the preview,
 * across all of its lines; any after that stay spelled, unmarked.
 */
export function ToolCallDisplay({
  name,
  input,
  result,
  status,
}: ToolCallDisplayProps): React.ReactElement {
  const badgeClasses = TOOL_BADGE_CLASSES[name] ?? DEFAULT_BADGE_CLASSES;

  return (
    <details className={`group ${CONTAINER} ${DISCLOSURE} ${CARD_STATES}`}>
      <summary
        className={`${HEADER} ${SUMMARY_STATES} [&::-webkit-details-marker]:hidden`}
        aria-label={`Tool Call: ${escapeForDisplay(name)}, ${STATUS_LABEL[status]}`}
      >
        <StatusIndicator status={status} />
        <Pill
          tone="neutral"
          size="sm"
          className={`rounded-sm border px-2 font-mono ${badgeClasses}`}
        >
          {escapeForDisplay(name)}
        </Pill>
        {SPOKEN.has(status) && (
          <span className="shrink-0 font-sans text-(length:--text-xs) text-fg-dim">
            {STATUS_LABEL[status]}
          </span>
        )}
        <span className={CHEVRON} aria-hidden="true">
          <span className="group-open:hidden">▾</span>
          <span className="hidden group-open:inline">▴</span>
        </span>
      </summary>

      <div className={BODY}>
        <span className={SECTION_LABEL}>Input</span>
        <JsonBox data={input} />
        {result !== undefined && (
          <>
            <span className={SECTION_LABEL}>Result</span>
            <ResultViewer result={result} />
          </>
        )}
      </div>
    </details>
  );
}
