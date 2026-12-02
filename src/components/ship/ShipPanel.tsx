import { openUrl } from "@tauri-apps/plugin-opener";
import { useEffect, useEffectEvent, useState } from "react";
import { toast } from "sonner";
import { CodeText } from "#components/ui/CodeText";
import { Pill } from "#components/ui/Pill";
import { Spinner } from "#components/ui/Spinner";
import { type UseShipReturn, useShip } from "#hooks/useShip";
import { escapeForDisplay, spellInvisibleInCode } from "#lib/display-escape";
import { errorMessage } from "#lib/is-error";
import { isTauri } from "#lib/tauri";
import type { ShipError, ShipErrorKind, ShipPreflight, ShipRemedy } from "#store/types";
import { ShipPreview } from "./ShipPreview.tsx";
import { ShipProgress } from "./ShipProgress.tsx";

interface ShipPanelProps {
  readonly workerId: string;
}

const CONTAINER_CLASS = "scroll-area flex h-full flex-col overflow-y-auto bg-surface-1";
const CENTERED_CLASS = "flex flex-1 flex-col items-center justify-center gap-3 p-6";
const MESSAGE_CLASS = "text-center font-body text-[0.8125rem] text-fg-dim";
const RECEIPT_CLASS = "flex flex-col gap-2 p-4 font-mono text-[0.75rem]";
const RECEIPT_ROW_CLASS = "flex justify-between gap-2 text-[oklch(0.80_0.03_220)]";
const ERROR_BOX_CLASS =
  "flex scroll-mb-4 flex-col items-start gap-1.5 rounded-md border border-[oklch(0.68_0.20_25/0.3)] bg-[oklch(0.68_0.20_25/0.10)] px-3 py-2.5 font-body text-[0.8125rem] text-[oklch(0.80_0.15_25)]";
/** The notice's action pills draw in the `--color-fg` tone: the neutral fg-dim tone fell below 4.5:1 on the rose notice and read as disabled. */
const NOTICE_ACTION_CLASS = "[--pill-tone:var(--color-fg)]";
/** How long Copy Git Output reads "Copied" after a copy. */
const COPIED_MS = 2000;
const REMEDY_COMMAND_CLASS =
  "block select-all whitespace-pre-wrap rounded-[6px] bg-void px-2 py-1.5 font-mono text-[0.6875rem] text-fg";
/** The Git Output box around a failure's `output`: the remedy command's ground, scrolling on its own past 15rem with the house scrollbar, whose monospace `<pre>` keeps columns lined up and wraps long lines, so nothing scrolls sideways. */
const OUTPUT_CLASS =
  "scroll-area max-h-60 self-stretch overflow-auto rounded-[6px] bg-void px-2 py-1.5 -outline-offset-2";
/**
 * The output's text in monospace; `font-mono` carries the house ligatures-off
 * setting (tokens.css), so git's `->` or `!=` shows as the characters git
 * printed. A long line wraps (anywhere, so a URL or path breaks too) instead
 * of scrolling sideways: every source line starts at the left edge and its
 * continuations step in 2ch (`hanging each-line`; an engine without it drops
 * the declaration and wraps flush). Tabs stay raw on 8-column stops, as a
 * terminal sets them: Tailwind's preflight sets `tab-size: 4`, which would
 * misalign git's and a linter's tab-separated columns.
 */
const OUTPUT_TEXT_CLASS =
  "whitespace-pre-wrap wrap-anywhere font-mono text-[0.6875rem] text-fg [text-indent:2ch_hanging_each-line] [tab-size:8]";

/** A Title Case heading per failure kind, so the notice says *what* failed before the backend's own sentence says why. */
const ERROR_TITLES = {
  workerNotFound: "Worker Not Found",
  noWorktree: "No Worktree To Ship",
  primaryCheckout: "Primary Checkout Is Protected",
  invalidBranch: "Branch Cannot Be Shipped",
  noRemote: "No Remote Configured",
  nonGitHubHost: "Compare Links Need A GitHub Remote",
  nothingToCommit: "Nothing To Commit",
  identityMissing: "Git Identity Missing",
  hookFailed: "Commit Rejected",
  pushRejected: "Push Rejected",
  authExpired: "Authentication Failed",
  timeout: "Git Timed Out",
  unknown: "Ship Failed",
} as const satisfies Record<ShipErrorKind, string>;

/** Branch names pasted unquoted into a POSIX or PowerShell command line; git allows `$ ( ) ;` in branch names and the worker controls its branch. */
const SHELL_SAFE_BRANCH = /^[A-Za-z0-9._/][A-Za-z0-9._/-]*$/;

/** `branch` when it is inert in a pasted shell command, else the `<branch>` placeholder. */
function shellSafeBranch(branch: string | undefined): string {
  return branch != null && SHELL_SAFE_BRANCH.test(branch) ? branch : "<branch>";
}

/** What to do about each backend remedy: a Title Case hint plus the concrete command(s), run in the worker's worktree. */
function remedyInstructions(
  remedy: ShipRemedy,
  preflight: ShipPreflight | null,
): { readonly hint: string; readonly command: string } {
  switch (remedy) {
    case "fetchAndRebase":
      return {
        hint: "Rebase Onto The Remote Branch In The Worker's Worktree, Then Ship Again:",
        command: `git pull --rebase origin ${shellSafeBranch(preflight?.branch)}`,
      };
    case "reAuthenticate":
      return {
        hint: "Re-Authenticate Your Git Credential Helper, For Example:",
        command: "gh auth login",
      };
    case "configureIdentity":
      return {
        hint: "Set Your Git Identity, Then Ship Again:",
        command: 'git config user.name "Your Name"\ngit config user.email "you@example.com"',
      };
  }
}

/**
 * Opens the compare page from the receipt's button: a new browser tab
 * (`window.open`) in the browser build, the opener plugin in the desktop
 * shell, where "Commit + Push + Open Compare Page" also auto-opens it
 * (`useShip`). An opener failure (no default browser, a URL outside the opener
 * capability's scope) is surfaced as an error toast — never left as an
 * unhandled rejection from a click handler.
 */
async function openComparePage(url: string): Promise<void> {
  // The opener plugin needs the Tauri bridge; a browser page opens the link
  // itself (this runs from a click, so no popup blocker applies).
  if (!isTauri()) {
    window.open(url, "_blank", "noopener,noreferrer");
    return;
  }
  try {
    await openUrl(url);
  } catch (err) {
    toast.error(`Could Not Open The Compare Page: ${escapeForDisplay(errorMessage(err))}`);
  }
}

/** Focuses a flow step as it mounts, only when focus was lost (the step it replaces, holding focus, just unmounted); a user who moved focus elsewhere keeps it. Module-level, so React calls it once per mount. */
function focusIfLost(el: HTMLElement | null): void {
  if (el != null && (document.activeElement == null || document.activeElement === document.body)) {
    el.focus();
  }
}

/** Scrolls the failure notice into view; takes focus only when focus was lost, so a user who moved it elsewhere keeps it. */
function revealNotice(el: HTMLElement | null): void {
  if (el == null) return;
  el.scrollIntoView({ block: "nearest" });
  if (document.activeElement == null || document.activeElement === document.body)
    el.focus({ preventScroll: true });
}

/**
 * Ship tab content for a worker's worktree: a preflight-driven
 * preview → confirm → progress → receipt flow, backed by `useShip`.
 * Preflight runs automatically when the tab opens and again after
 * "Ship Again" (working-tree state can change between ships without
 * SWARM knowing).
 *
 * The flow is keyed by `workerId`: selecting another worker remounts it
 * with fresh state, so a preflight or ship still in flight for the
 * previous worker can never land in the new worker's preview.
 */
export function ShipPanel({ workerId }: ShipPanelProps): React.ReactElement {
  return <WorkerShipFlow key={workerId} workerId={workerId} />;
}

function WorkerShipFlow({ workerId }: ShipPanelProps): React.ReactElement {
  const ship = useShip(workerId);

  // `idle` is the start of every flow (mount, and after "Ship Again").
  // The effect event reads the latest `runPreflight` without making it a
  // dependency, so only a transition *into* idle starts a preflight.
  const startPreflight = useEffectEvent(() => {
    void ship.runPreflight();
  });
  useEffect(() => {
    if (ship.state === "idle") startPreflight();
  }, [ship.state]);

  if (ship.state === "idle" || ship.state === "preflighting") {
    return (
      <div className={CONTAINER_CLASS}>
        <div className={CENTERED_CLASS}>
          <Spinner size="md" />
          <span className={MESSAGE_CLASS}>Running Ship Preflight…</span>
        </div>
      </div>
    );
  }

  if (ship.state === "running") {
    return (
      <div className={CONTAINER_CLASS}>
        <section ref={focusIfLost} tabIndex={-1} aria-label="Ship In Progress">
          <ShipProgress rows={ship.progress} />
        </section>
      </div>
    );
  }

  if (ship.state === "settled") {
    return (
      <div className={CONTAINER_CLASS}>
        <ShipReceipt ship={ship} />
      </div>
    );
  }

  const preview = ship.preflight != null && (
    <ShipPreview
      preflight={ship.preflight}
      message={ship.message}
      onMessageChange={ship.setMessage}
      mode={ship.mode}
      onModeChange={ship.setMode}
      onCommitOnly={() => void ship.commitOnly()}
      onCommitAndPush={() => void ship.commitAndPush()}
      onCommitPushAndOpenCompare={() => void ship.commitPushAndOpenCompare()}
      context={ship.context}
      contextState={ship.contextState}
      onRetryContext={() => void ship.retryContext()}
      aiProse={ship.aiProse}
      onAiProseChange={ship.setAiProse}
      aiProseState={ship.aiProseState}
      aiProseError={ship.aiProseError}
      onRegenerateProse={() => void ship.regenerateProse()}
    />
  );

  if (ship.state === "failed") {
    return (
      <div className={CONTAINER_CLASS}>
        {preview}
        <div className={preview ? "px-4 pb-4" : "p-4"}>
          <ShipErrorNotice
            error={ship.error}
            preflight={ship.preflight}
            onRefresh={() => void ship.runPreflight()}
          />
        </div>
      </div>
    );
  }

  return <div className={CONTAINER_CLASS}>{preview}</div>;
}

/**
 * A tab stop only while the block scrolls, so a short output costs the
 * keyboard nothing and a long one can still be scrolled without a mouse
 * (WCAG 2.1.1). A ResizeObserver reads the overflow after layout, so nothing
 * forces a reflow; it also watches the `<pre>`, whose size changes with its
 * text. React never sets `tabIndex` on the block, so nothing fights the
 * observer, and React runs the returned cleanup on unmount.
 */
function overflowTabStop(el: HTMLElement | null): (() => void) | undefined {
  if (el == null) return undefined;
  const sync = (): void => {
    if (el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth) el.tabIndex = 0;
    else el.removeAttribute("tabindex");
  };
  const observer = new ResizeObserver(sync);
  observer.observe(el);
  for (const child of el.children) observer.observe(child);
  return () => observer.disconnect();
}

/**
 * A backticked run in a lead (a command, remote or branch): one or more
 * characters from a backtick to the first backtick followed by whitespace, a
 * full stop, a comma or the end. Git allows a backtick inside a branch name,
 * so the closing one is known by what follows it, never by the next backtick.
 */
const CODE_RUN = /`(.+?)`(?=[\s.,]|$)/g;

/** One stretch of a lead: plain text, or a backticked run without its backticks; `at` is where it starts. */
interface LeadPart {
  readonly text: string;
  readonly code: boolean;
  readonly at: number;
}

/**
 * A lead cut at its backticked runs, in order. Each run loses its two
 * backticks; a backtick without a partner stays in the text as typed.
 */
function splitLead(lead: string): LeadPart[] {
  const parts: LeadPart[] = [];
  let last = 0;
  for (const match of lead.matchAll(CODE_RUN)) {
    if (match.index > last)
      parts.push({ text: lead.slice(last, match.index), code: false, at: last });
    parts.push({ text: match[1] ?? "", code: true, at: match.index });
    last = match.index + match[0].length;
  }
  if (last < lead.length) parts.push({ text: lead.slice(last), code: false, at: last });
  return parts;
}

/**
 * The failure notice: a Title Case heading for the error's `kind`; the lead
 * (the backend's one-sentence `message`) in body type, escaped, with each
 * backticked run drawn as `<code>` (preflight's JetBrains Mono at the lead's
 * size and colour, no ground or border) and its backticks dropped; when the
 * error carries `output` (git's or a hook's own text, the failed call's error
 * text, or the paths a refusal names), that output as a Git Output code block
 * (`spellInvisibleInCode` through `CodeText`: tabs, newlines and backslashes as
 * git printed them, a lone carriage return and every invisible character
 * spelled and marked) that keeps its columns and line breaks, wraps a long
 * line with a hanging indent and scrolls on its own past 15rem, so a hook
 * that prints thousands of lines leaves the actions below in reach; the
 * concrete command behind its `remedy` (when it has one); and, last, the
 * action row: Refresh Preflight — a failed action may still have changed
 * the worktree (a commit landed, then the push was rejected), and the
 * preview must show the real state before a retry — and, beside it when
 * there is output, Copy Git Output, which writes `output` exactly as
 * received (not the spelled text the block shows) and reads "Copied" for
 * 2 s, while a status region outside the alert says "Git Output Copied.";
 * a refused write raises an error toast instead.
 */
function ShipErrorNotice({
  error,
  preflight,
  onRefresh,
}: {
  readonly error: ShipError | null;
  readonly preflight: ShipPreflight | null;
  readonly onRefresh: () => void;
}): React.ReactElement {
  const kind = error?.kind ?? "unknown";
  const remedy = error?.remedy != null ? remedyInstructions(error.remedy, preflight) : null;
  const lead =
    error?.message ?? "The Ship Failed Without Saying Why — Refresh Preflight To See What Landed.";
  const output = error?.output ?? null;
  // When the last copy succeeded (`performance.now()`), so a second copy restarts the 2 s.
  const [copiedAt, setCopiedAt] = useState<number | null>(null);
  useEffect(() => {
    if (copiedAt === null) return;
    const timer = setTimeout(() => setCopiedAt(null), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copiedAt]);
  const copy = async (text: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedAt(performance.now());
    } catch {
      toast.error("Could Not Copy The Git Output — Select It In The Notice And Copy It.");
    }
  };
  return (
    <>
      <div
        className={ERROR_BOX_CLASS}
        role="alert"
        ref={revealNotice}
        tabIndex={-1}
        data-kind={kind}
      >
        <strong>{ERROR_TITLES[kind]}</strong>
        <span className="wrap-anywhere">
          {splitLead(escapeForDisplay(lead)).map((part) =>
            part.code ? <code key={part.at}>{part.text}</code> : part.text,
          )}
        </span>
        {output !== null && (
          <section aria-label="Git Output" ref={overflowTabStop} className={OUTPUT_CLASS}>
            <pre className={OUTPUT_TEXT_CLASS}>
              <CodeText text={spellInvisibleInCode(output)} />
            </pre>
          </section>
        )}
        {remedy != null && (
          <>
            <span>{remedy.hint}</span>
            <code className={REMEDY_COMMAND_CLASS}>{remedy.command}</code>
          </>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Pill
            interactive
            tone="neutral"
            size="md"
            className={NOTICE_ACTION_CLASS}
            onClick={onRefresh}
          >
            {preflight == null ? "Retry Preflight" : "Refresh Preflight"}
          </Pill>
          {output !== null && (
            <Pill
              interactive
              tone="neutral"
              size="md"
              className={NOTICE_ACTION_CLASS}
              onClick={() => void copy(output)}
            >
              {/* Both labels share one grid cell, so the pill keeps the wider one's width and the row never jumps; the hidden one is not part of the name. */}
              <span className="inline-grid">
                <span className={`[grid-area:1/1] ${copiedAt === null ? "" : "invisible"}`}>
                  Copy Git Output
                </span>
                <span className={`[grid-area:1/1] ${copiedAt === null ? "invisible" : ""}`}>
                  Copied
                </span>
              </span>
            </Pill>
          )}
        </div>
      </div>
      {/* Outside the alert, and always rendered, so the live region exists before its text changes. */}
      <span role="status" className="sr-only">
        {copiedAt === null ? "" : "Git Output Copied."}
      </span>
    </>
  );
}

/** The settled receipt: what was committed and pushed, and the compare page (re-openable). */
function ShipReceipt({ ship }: { readonly ship: UseShipReturn }): React.ReactElement {
  const prUrl = ship.result?.prUrl;
  return (
    <>
      <div className={RECEIPT_CLASS} role="status" ref={focusIfLost} tabIndex={-1}>
        <span className="text-left font-body text-[0.8125rem] text-[oklch(0.75_0.16_150)]">
          Shipped
        </span>
        {ship.result?.commitSha != null && (
          <div className={RECEIPT_ROW_CLASS}>
            <span>Commit</span>
            <span>{ship.result.commitSha.slice(0, 12)}</span>
          </div>
        )}
        {ship.result?.pushedRef != null && (
          <div className={RECEIPT_ROW_CLASS}>
            <span>Pushed</span>
            <span>{escapeForDisplay(ship.result.pushedRef)}</span>
          </div>
        )}
        {prUrl != null && (
          <div className={RECEIPT_ROW_CLASS}>
            <span>Compare Page</span>
            <button
              type="button"
              aria-label="Open Compare Page"
              title={prUrl}
              onClick={() => void openComparePage(prUrl)}
              className="cursor-pointer rounded-sm border-0 bg-transparent p-0 text-plasma underline [font-family:inherit] [font-size:inherit]"
            >
              Open
            </button>
          </div>
        )}
      </div>
      <div className="px-4 pb-4">
        <Pill interactive tone="neutral" size="md" onClick={ship.reset}>
          Ship Again
        </Pill>
      </div>
    </>
  );
}
