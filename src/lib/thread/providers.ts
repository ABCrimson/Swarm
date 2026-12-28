// The two agent programs that a thread can run in: what each trust tier lets
// them do, the model each starts with, and whether they are there.

import { PROVIDER_LABELS, type ProviderId, type TrustTier } from "#lib/agent-events";
import { escapeForDisplay } from "#lib/display-escape";
import { errorMessage } from "#lib/is-error";
import { agentProbe } from "#lib/tauri";

/** The providers that attach an agent session, and take a model alias and a trust tier. */
export type AgentProvider = Extract<ProviderId, "claude_code" | "codex">;

export const AGENT_PROVIDERS: readonly AgentProvider[] = ["claude_code", "codex"];

/** Codex where it asks about everything. What is typed into a command that runs would not ask. */
const EACH_ASKS =
  "Every Command And File Change Asks You First, And No Command Gets A Terminal To Type Into;";
/** Swarm names no Windows sandbox in Codex's configuration, and without one Codex uses none. */
const NO_SANDBOX = "On Windows There Is No Sandbox:";
const CAN_WRITE = "What You Allow Can Write Anywhere";

/**
 * Plain-language trust tiers, restating what each adapter configures
 * (`crates/swarm-core/src/agent/claude_code/tier.rs`, `agent/codex/tier.rs`).
 *
 * - Claude Code: Restricted = `--restricted` + `--permission-mode
 *   dontAsk` plus a deny list for the writing tools; Standard =
 *   `--permission-mode manual` (commands with side effects and file
 *   edits are asked of the human); Write-Enabled = `--permission-mode
 *   acceptEdits` (file edits and mkdir/touch/rm/rmdir/cp/sed in the
 *   working directory run, as do mv before Claude Code 2.1.340 and
 *   PowerShell's Set-Content, Add-Content, Clear-Content and Remove-Item
 *   where that tool is on; other commands are asked). Asks are answered
 *   in the worker's chat or in its thread. Restricted has no command
 *   tools; Standard and Write-Enabled deny a few destructive Bash
 *   spellings, a convenience fence and not a boundary (`rm -fr` is not
 *   matched).
 * - Codex: Restricted = `approvalPolicy: "untrusted"` + read-only
 *   sandbox; Standard = `untrusted` + workspace-write sandbox, read-only
 *   in the home folder; neither gives a command a terminal.
 *   Write-Enabled = `on-request` + workspace-write: Codex asks when a
 *   command or a patch goes beyond the sandbox, and about every one on
 *   Windows, where it has none. Codex's approval requests are answered in
 *   the same two places.
 *
 * In the home folder, and in a folder that contains it, the server refuses
 * Write-Enabled for both (`agent/work_folder.rs`).
 */
export const TRUST_TIERS = {
  claude_code: {
    restricted: {
      label: "Restricted",
      explanation: "Commands And File Writes Are Denied — Read-Only Exploration.",
    },
    standard: {
      label: "Standard",
      explanation:
        "Reads Run; Commands With Side Effects And File Edits Ask You First. Common Spellings Of sudo And rm -rf Are Blocked Outright.",
    },
    write_enabled: {
      label: "Write-Enabled",
      explanation:
        "File Edits And The Commands mkdir, touch, rm, rmdir, cp And sed Run In The Working Directory Without Asking, And So Do mv Before Claude Code 2.1.340 And PowerShell's Set-Content, Add-Content, Clear-Content And Remove-Item; Other Commands Ask You First. Common Spellings Of sudo And rm -rf Are Blocked Outright.",
    },
  },
  codex: {
    restricted: {
      label: "Restricted",
      explanation: `${EACH_ASKS} The Sandbox Is Read-Only. ${NO_SANDBOX} ${CAN_WRITE}.`,
    },
    standard: {
      label: "Standard",
      explanation: `${EACH_ASKS} File Writes Are Sandboxed To The Folder It Works In, And The Home Folder Is Read-Only. ${NO_SANDBOX} ${CAN_WRITE}.`,
    },
    write_enabled: {
      label: "Write-Enabled",
      explanation: `Commands And File Changes Run Without Asking In A Sandbox That Can Write To The Folder It Works In; To Leave It, They Ask You First. ${NO_SANDBOX} Each One Asks You First, ${CAN_WRITE}, And What Is Typed Into It Later Does Not Ask.`,
    },
  },
} as const satisfies Record<
  AgentProvider,
  Record<TrustTier, { readonly label: string; readonly explanation: string }>
>;

/** A model alias each CLI understands; Codex runs its own configured default when blank. */
export const DEFAULT_MODEL = {
  claude_code: "sonnet",
  codex: "",
} as const satisfies Record<AgentProvider, string>;

export const MODEL_PLACEHOLDER = {
  claude_code: "E.g. Sonnet Or Opus",
  codex: "Blank Uses Codex's Configured Default",
} as const satisfies Record<AgentProvider, string>;

/**
 * Reads in flight, keyed by what they read (a provider's probe, the saved
 * project root). A settled read leaves the map, so the next page that asks
 * reads afresh and picks up an install or a sign-in done while the app runs;
 * reads that overlap (Strict Mode's double mount) share one call.
 */
const inFlight = new Map<string, Promise<unknown>>();

export function sharedRead<T>(key: string, read: () => Promise<T>): Promise<T> {
  const cached = inFlight.get(key) as Promise<T> | undefined;
  if (cached !== undefined) return cached;
  const promise = read();
  inFlight.set(key, promise);
  const leave = (): void => {
    if (inFlight.get(key) === promise) inFlight.delete(key);
  };
  // One that failed leaves too, or it would fail every later read.
  void promise.then(leave, leave);
  return promise;
}

/** Whether a CLI can be used. */
export interface Probe {
  /** Why it cannot, safe to draw; null when it can. */
  readonly reason: string | null;
  /** As the CLI said it, safe to draw. */
  readonly version: string | null;
}

/** Asks after `provider`'s CLI and its sign-in. It never rejects: a probe that failed is a reason too. */
export function probe(provider: AgentProvider): Promise<Probe> {
  return sharedRead(`probe:${provider}`, () =>
    agentProbe(provider).then(
      ({ available, detail, version }) => ({
        reason: available
          ? null
          : detail != null
            ? escapeForDisplay(detail)
            : `${PROVIDER_LABELS[provider]} CLI Not Available`,
        version: version == null ? null : escapeForDisplay(version),
      }),
      (error: unknown) => ({
        reason: `Probe Failed: ${escapeForDisplay(errorMessage(error))}`,
        version: null,
      }),
    ),
  );
}
