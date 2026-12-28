import type { StatusKind } from "#lib/thread/status";

export const WORDS: Readonly<Record<StatusKind, string>> = {
  needs_you: "Needs You",
  failed: "Failed",
  limited: "Limited",
  working: "Working",
  waiting: "Waiting",
  queued: "Queued",
  finished: "Finished",
  silent: "Silent",
  stopped: "Stopped",
  new: "New",
  idle: "Idle",
  ended: "Ended",
};

/** Each a different shape, so the state is there without its colour. The three that rest have none. */
const SHAPES: Partial<Record<StatusKind, React.ReactNode>> = {
  needs_you: <circle cx="6" cy="6" r="4.5" className="mark-fill mark-wait" />,
  failed: <path d="M6 .9 11.1 6 6 11.1.9 6z" className="mark-fill mark-fail" />,
  limited: <path d="M6 2a4 4 0 1 1 0 8 4 4 0 0 1 0-8M6 3.8V6l1.5 1.2" className="mark-wait" />,
  // A path for each line: shell.css moves them one behind the other.
  working: (
    <g className="mark-live">
      <path d="M1.5 2h9" />
      <path d="M1.5 4.7h9" />
      <path d="M1.5 7.4h9" />
      <path d="M1.5 10.1h9" />
    </g>
  ),
  waiting: <circle cx="6" cy="6" r="4" />,
  queued: <circle cx="6" cy="6" r="4" className="mark-dash" />,
  finished: <circle cx="6" cy="6" r="3" className="mark-fill" />,
  stopped: <rect x="2.5" y="2.5" width="7" height="7" rx="1" />,
  silent: <path d="M4 4.3a2 2 0 1 1 2.9 1.8c-.6.3-.9.7-.9 1.3M6 9.7h.01" />,
};

export function StatusMark({
  kind,
  child = false,
  tip = false,
}: {
  readonly kind: StatusKind;
  /** The state is not its own, but one of a thread that it started: hollow, with a dot in the middle. */
  readonly child?: boolean;
  /** Says its word under the pointer, where no word stands beside it. */
  readonly tip?: boolean;
}): React.ReactElement {
  const words = child ? `A Thread It Started: ${WORDS[kind]}` : WORDS[kind];
  return (
    <svg
      className="mark"
      viewBox="0 0 12 12"
      role="img"
      aria-label={words}
      data-kind={kind}
      data-child={child ? "" : undefined}
    >
      {tip && <title>{words}</title>}
      {SHAPES[kind]}
      {child && (
        <circle
          cx="6"
          cy="6"
          r="1.3"
          className={kind === "failed" ? "mark-dot mark-fail" : "mark-dot mark-wait"}
        />
      )}
    </svg>
  );
}
