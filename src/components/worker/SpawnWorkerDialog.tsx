import { open as openFolderPicker } from "@tauri-apps/plugin-dialog";
import { use, useActionState, useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "#components/ui/Button";
import { isOutside, showModalOnMount } from "#components/ui/dialog";
import { Reveal } from "#components/ui/Reveal";
import { PROVIDER_LABELS, type TrustTier, TrustTierSchema } from "#lib/agent-events";
import { escapeForDisplay, escapePathForDisplay } from "#lib/display-escape";
import { errorMessage } from "#lib/is-error";
import { failureLine } from "#lib/lost-reply";
import { DEFAULT_REPO_ROOT_KEY, getPersistedRepoRoot } from "#lib/project-root";
import {
  AgentSpawnCommandError,
  agentSpawn,
  DESKTOP_ONLY_REASON,
  hasCapability,
  spawnWorker,
  validateRepoRoot,
  writeConfig,
} from "#lib/tauri";
import {
  AGENT_PROVIDERS,
  type AgentProvider,
  DEFAULT_MODEL,
  MODEL_PLACEHOLDER,
  probe,
  sharedRead,
  TRUST_TIERS,
} from "#lib/thread/providers";
import { nextWorkerName } from "#lib/worker-name";
import { useWorkerStore } from "#store/workers";

/** Where a new worker's chat runs: the webview's own Claude client, or an attached agent CLI. */
type SpawnProvider = "webview_anthropic" | "claude_code" | "codex";

const ALL_PROVIDERS = ["webview_anthropic", ...AGENT_PROVIDERS] as const;

/** Why an agent provider cannot be used: `null` = available, a string = the reason. */
type ProbeReasons = Readonly<Partial<Record<AgentProvider, string | null>>>;

/** The saved project root as the dialog opens: the validated root (or `null`), and what went wrong reading it. */
interface SavedRoot {
  readonly root: string | null;
  readonly notice: string | null;
}

/**
 * Reads and revalidates the persisted project root. It never rejects: a
 * failure is a notice shown in the dialog itself, since a modal's top layer
 * paints over, and makes inert, the page-level toaster.
 */
function readSavedRoot(): Promise<SavedRoot> {
  return sharedRead(DEFAULT_REPO_ROOT_KEY, async () => {
    let persisted: string | null;
    try {
      persisted = await getPersistedRepoRoot();
    } catch (err) {
      return {
        root: null,
        notice: `Could Not Read The Saved Project Root: ${escapeForDisplay(errorMessage(err))}`,
      };
    }
    if (!persisted) return { root: null, notice: null };
    try {
      return { root: await validateRepoRoot(persisted), notice: null };
    } catch (err) {
      return {
        root: null,
        notice: `Could Not Validate The Saved Project Root ${escapePathForDisplay(persisted)}: ${escapeForDisplay(errorMessage(err))}`,
      };
    }
  });
}

const reasonOf = (provider: AgentProvider): Promise<string | null> =>
  probe(provider).then(({ reason }) => reason);

/** What the dialog reads as it opens, pinned for that open. */
function openReads(): {
  readonly probes: Readonly<Record<AgentProvider, Promise<string | null>>>;
  readonly savedRoot: Promise<SavedRoot>;
} {
  const probes = { claude_code: reasonOf("claude_code"), codex: reasonOf("codex") };
  return { probes, savedRoot: readSavedRoot() };
}

/**
 * Ref callback that makes `showModal()` focus this field. React's `autoFocus`
 * calls `focus()` while the dialog is still closed and leaves no attribute, so
 * the dialog would then focus its first control, the header's close button.
 */
function focusOnOpen(input: HTMLInputElement | null): void {
  input?.setAttribute("autofocus", "");
}

/** The working-directory path, with the full path as its tooltip. */
function RootPath({ root }: { readonly root: string | null }): React.ReactElement {
  return (
    <span
      className={REPO_ROOT_PATH_CLASS}
      title={root == null ? undefined : escapePathForDisplay(root)}
    >
      {root == null
        ? "No Project Root — Spawns Without Worktree Isolation"
        : escapePathForDisplay(root)}
    </span>
  );
}

function SavedRootPath({ read }: { readonly read: Promise<SavedRoot> }): React.ReactElement {
  return <RootPath root={use(read).root} />;
}

function Notice({ text }: { readonly text: string | null }): React.ReactElement | null {
  if (!text) return null;
  return (
    <div role="alert" className={ERROR_BANNER_CLASS}>
      {text}
    </div>
  );
}

function SavedRootNotice({
  read,
}: {
  readonly read: Promise<SavedRoot>;
}): React.ReactElement | null {
  return <Notice text={use(read).notice} />;
}

interface SpawnWorkerDialogProps {
  readonly onClose: () => void;
  /** Called with the new worker's id after a successful spawn, before the dialog closes. */
  readonly onSpawned?: (workerId: string) => void;
}

function isAgentProvider(p: SpawnProvider): p is AgentProvider {
  return p === "claude_code" || p === "codex";
}

// ── Styles (utility classes) ───────────────────────────────────────────────────────────

/**
 * Tailwind's preflight zeroes dialog margins; `m-auto` re-centers the modal.
 * The glow ring and the drop shadow are one composite `box-shadow`.
 */
const DIALOG_CLASS =
  "m-auto w-130 max-w-[calc(100vw-32px)] max-h-[85vh] overflow-hidden rounded-lg border border-border-2 bg-surface-1 p-0 text-fg shadow-[0_0_0_1px_oklch(from_var(--color-plasma)_l_c_h/0.1),0_16px_48px_oklch(from_var(--color-void)_l_c_h/0.6)]";

const FORM_CLASS = "flex max-h-[85vh] flex-col";

const HEADER_CLASS =
  "flex shrink-0 items-center justify-between border-b border-border px-4 py-3.5";

const TITLE_CLASS = "m-0 font-display font-semibold text-(length:--text-lg) text-fg-bright";

/** Matches `.swarm-btn:disabled` while spawning: the look of the footer Cancel button when disabled. */
function closeButtonClass(disabled: boolean): string {
  return `flex size-7 items-center justify-center rounded-[6px] border-none bg-transparent text-fg-dim ${
    disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer"
  }`;
}

const BODY_CLASS = "flex flex-1 flex-col gap-4.5 overflow-y-auto p-4";

const FIELD_GROUP_CLASS = "flex flex-col gap-2";

const FIELDSET_CLASS = `${FIELD_GROUP_CLASS} m-0 border-none p-0`;

const FIELD_LABEL_CLASS = "p-0 font-medium font-sans text-(length:--text-md) text-fg";

const SEGMENTED_GROUP_CLASS = "flex rounded-md border border-border bg-surface-0 p-0.5";

function segmentClass(active: boolean, disabled: boolean): string {
  const color = disabled ? "text-fg-dim" : active ? "text-plasma" : "text-fg-muted";
  return `flex flex-auto items-center justify-center gap-1.5 whitespace-nowrap rounded-[6px] px-3 py-2 font-medium font-sans text-(length:--text-md) ${
    active ? "bg-plasma/15" : "bg-transparent"
  } ${color} ${disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer"}`;
}

const UNAVAILABLE_NOTE_CLASS = "font-sans text-amber text-sm";

function tierCardClass(active: boolean): string {
  return `flex cursor-pointer items-start gap-2.5 rounded-md border px-3 py-2.5 ${
    active ? "border-[oklch(0.55_0.14_205)] bg-plasma/10" : "border-border bg-surface-0/60"
  }`;
}

/**
 * `accent-color` themes the trust-tier radios' native dot to the house accent.
 * The provider radios are `sr-only`: their segment's fill shows the choice,
 * plus a focus outline and, in forced colors, a Highlight outline when checked.
 */
const RADIO_CLASS = "mt-0.5 shrink-0 cursor-pointer accent-plasma";

const TIER_LABEL_CLASS = "font-sans font-semibold text-(length:--text-md) text-fg-bright";

const TIER_EXPLANATION_CLASS = "font-sans text-fg-dim text-xs leading-[1.4]";

const REPO_ROOT_PATH_CLASS =
  "min-w-0 flex-1 truncate rounded-md border border-border bg-surface-0/60 px-3 py-2 font-mono text-(length:--text-sm) text-fg-muted";

const ERROR_BANNER_CLASS =
  "rounded-md border border-[oklch(0.45_0.18_25)] bg-[oklch(0.16_0.08_25/0.4)] px-3 py-2 font-sans text-[oklch(0.82_0.19_25)] text-sm leading-[1.4]";

const FOOTER_CLASS = "flex shrink-0 justify-end gap-2 border-t border-border px-4 py-3";

// ── Component ─────────────────────────────────────────

/**
 * The Workers page's spawn dialog, a native modal `<dialog>` opened with
 * `showModal()` (top layer, inert page, native focus handling and focus
 * return; Escape and backdrop clicks close it via `closedby="any"`, and
 * a press-and-release backdrop test where the engine lacks `closedby`).
 *
 * - Name: starts as the first free `Worker N`, selected so typing replaces
 *   it; a blank field spawns under that default.
 * - Provider: Webview Anthropic, Claude Code or Codex. Webview Anthropic
 *   is the default where the build has the `localAiChat` capability;
 *   elsewhere (the swarmd web page) it is disabled with the reason shown
 *   and Claude Code is the default. Each agent CLI is probed every time the dialog opens, so an install or
 *   sign-in done while the app runs is picked up; an unavailable (or
 *   unprobeable) provider is disabled with the reason shown, never
 *   silently accepted. A provider stays enabled while its probe is in
 *   flight.
 * - Model alias and trust tier for agent providers, each tier explained
 *   per provider.
 * - Working directory: the persisted project root (revalidated as a git
 *   repository), changeable with the native folder picker, which is
 *   disabled with the reason shown where the build lacks the
 *   `workspaceBrowsing` capability.
 *
 * The caller mounts it only while open, so every field, probe and error
 * starts fresh on each open.
 */
export function SpawnWorkerDialog({
  onClose,
  onSpawned,
}: SpawnWorkerDialogProps): React.ReactElement {
  const formRef = useRef<HTMLFormElement>(null);
  const closeDialog = () => formRef.current?.closest("dialog")?.close();
  const titleId = useId();
  // A disabled button is out of the tab order and may show no tooltip, so the
  // reason is visible text that the button references.
  const canPickFolder = hasCapability("workspaceBrowsing");
  const folderReasonId = useId();
  // The webview's own Claude client exists only in the desktop app, so a
  // build without `localAiChat` (the swarmd web page) starts on an agent CLI.
  const webviewReason = hasCapability("localAiChat") ? null : DESKTOP_ONLY_REASON;
  const [defaultName] = useState(() =>
    nextWorkerName(
      useWorkerStore
        .getState()
        .workers.values()
        .map((worker) => worker.name),
    ),
  );
  const [name, setName] = useState(defaultName);
  const [provider, setProvider] = useState<SpawnProvider>(
    webviewReason === null ? "webview_anthropic" : "claude_code",
  );
  const [modelAliases, setModelAliases] = useState<Record<AgentProvider, string>>({
    ...DEFAULT_MODEL,
  });
  const [trustTier, setTrustTier] = useState<TrustTier>("standard");
  // The probes and the saved-root read, started once per open. Only the
  // saved root is read with `use()`, by the rows that show it, each under
  // its own boundary.
  const [reads] = useState(openReads);
  // The probe answers land in state, one at a time, and not through `use()`:
  // a boundary around the provider radios would replace them on every
  // answer, and a keyboard user on one would lose focus to the page body.
  const [reasons, setReasons] = useState<ProbeReasons>({});
  useEffect(() => {
    let ignore = false;
    for (const p of AGENT_PROVIDERS) {
      void reads.probes[p].then((reason) => {
        if (!ignore) setReasons((prev) => ({ ...prev, [p]: reason }));
      });
    }
    return () => {
      ignore = true;
    };
  }, [reads]);
  // A root chosen with the folder picker; undefined = none yet, so the saved one shows.
  const [pickedRoot, setPickedRoot] = useState<string | undefined>(undefined);
  // Project-root problems shown in the dialog itself: a modal's top layer
  // paints over, and makes inert, the page-level toaster. undefined = no
  // pick yet, so the saved root's own notice shows.
  const [notice, setNotice] = useState<string | null | undefined>(undefined);

  /** Why `p` cannot be used given the probe answers so far: undefined = probing, null = available, string = the reason. */
  function providerReason(p: SpawnProvider): string | null | undefined {
    return isAgentProvider(p) ? reasons[p] : webviewReason;
  }

  const [spawnError, spawn, isSpawning] = useActionState(async (): Promise<string | null> => {
    // A spawn started while a probe or the saved-root read is in flight waits for its answer.
    const reason = isAgentProvider(provider) ? await reads.probes[provider] : webviewReason;
    if (reason != null) return `${PROVIDER_LABELS[provider]} Unavailable: ${reason}`;
    const projectRoot = pickedRoot !== undefined ? pickedRoot : (await reads.savedRoot).root;
    const options = {
      name: name.trim() || defaultName,
      ...(projectRoot ? { repoRoot: projectRoot } : {}),
    };
    try {
      const id = isAgentProvider(provider)
        ? await agentSpawn(options, provider, modelAliases[provider].trim() || undefined, trustTier)
        : await spawnWorker(options);
      // `null`: no backend transport (a plain `pnpm dev` browser preview), so nothing spawned.
      if (!id) {
        const message = "Spawn Failed: No Backend Transport Available.";
        toast.error(message);
        return message;
      }
      toast.success(`Worker Spawned: ${id.slice(0, 8)}`);
      onSpawned?.(id);
      closeDialog();
      return null;
    } catch (err) {
      // The PTY worker exists as a plain terminal; only the agent session failed to attach.
      if (err instanceof AgentSpawnCommandError && err.workerId) {
        toast.error(`Worker Spawned Without An Agent Session: ${escapeForDisplay(err.message)}`);
        onSpawned?.(err.workerId);
        closeDialog();
        return null;
      }
      // The adapter's own report (an init timeout, a non-zero exit…),
      // never a guessed cause.
      const message = failureLine("Spawn", err);
      toast.error(message);
      return message;
    }
  }, null);

  // The one user-dismissal path for the close and Cancel buttons and, where
  // `closedby` is missing, a backdrop click (Escape and native light dismiss
  // go through `onCancel`, same rule): a dialog
  // dismissed mid-spawn leaves the result nowhere to go. The `spawn` action
  // calls `closeDialog` directly because it closes while `isSpawning` is
  // still true.
  const requestDismiss = () => {
    if (!isSpawning) closeDialog();
  };

  // Whether the current press began on the backdrop: a drag-select that
  // starts in an input and ends outside the dialog fires `click` on the
  // dialog too, and must not dismiss it.
  const backdropPressRef = useRef(false);

  const pickProjectRoot = async () => {
    let selected: string | null;
    try {
      selected = await openFolderPicker({
        title: "Choose Project Root For Worktree Isolation",
        directory: true,
        multiple: false,
      });
    } catch (err) {
      setNotice(`Could Not Open The Folder Picker: ${escapeForDisplay(errorMessage(err))}`);
      return;
    }
    if (!selected) return;
    let toplevel: string;
    try {
      toplevel = await validateRepoRoot(selected);
    } catch (err) {
      setNotice(
        `Could Not Use ${escapePathForDisplay(selected)} As The Project Root: ${escapeForDisplay(errorMessage(err))}`,
      );
      return;
    }
    setPickedRoot(toplevel);
    setNotice(null);
    try {
      await writeConfig(DEFAULT_REPO_ROOT_KEY, toplevel);
    } catch (err) {
      setNotice(`Could Not Save Project Root: ${escapeForDisplay(errorMessage(err))}`);
    }
  };

  const agent = isAgentProvider(provider) ? provider : null;

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the keyboard path is Escape (the dialog's native `cancel`); this click handler only adds backdrop dismissal where `closedby` is missing.
    <dialog
      ref={showModalOnMount}
      closedby="any"
      aria-labelledby={titleId}
      onClose={onClose}
      onPointerDown={(e) => {
        backdropPressRef.current =
          e.target === e.currentTarget && isOutside(e.currentTarget, e.clientX, e.clientY);
      }}
      onClick={(e) => {
        // Only engines without `closedby` (older WKWebView and WebKitGTK) take this path. A
        // backdrop click is pressed and released on the dialog itself at a
        // point outside its border box; mid-spawn it is refused like every
        // other dismissal.
        const pressed = backdropPressRef.current;
        backdropPressRef.current = false;
        if ("closedBy" in HTMLDialogElement.prototype) return;
        if (
          pressed &&
          e.target === e.currentTarget &&
          isOutside(e.currentTarget, e.clientX, e.clientY)
        )
          requestDismiss();
      }}
      onCancel={(e) => {
        // Escape and backdrop light-dismiss; never mid-spawn (see `requestDismiss`).
        if (isSpawning) e.preventDefault();
      }}
      className={`${DIALOG_CLASS} opacity-0 translate-y-2 transition-[opacity,translate,display,overlay] transition-discrete duration-200 ease-out-cubic open:translate-y-0 open:opacity-100 starting:open:translate-y-2 starting:open:opacity-0 backdrop:bg-[oklch(0.04_0.01_220/0.55)] backdrop:backdrop-blur-[2px] backdrop:opacity-0 backdrop:transition-opacity backdrop:duration-200 backdrop:ease-out-cubic open:backdrop:opacity-100 starting:open:backdrop:opacity-0`}
    >
      {/* Every field is controlled. React resets a form when its action settles, which would
          return the radios to the values they mounted with while the state keeps the user's choice. */}
      <form ref={formRef} action={spawn} onReset={(e) => e.preventDefault()} className={FORM_CLASS}>
        <div className={HEADER_CLASS}>
          <h2 id={titleId} className={TITLE_CLASS}>
            Spawn Worker
          </h2>
          <button
            type="button"
            onClick={requestDismiss}
            disabled={isSpawning}
            aria-label="Close Spawn Worker Dialog"
            className={closeButtonClass(isSpawning)}
          >
            <svg width={14} height={14} viewBox="0 0 14 14" fill="none" aria-hidden="true">
              <path
                d="M2 2l10 10M12 2L2 12"
                stroke="currentColor"
                strokeWidth={1.5}
                strokeLinecap="round"
              />
            </svg>
          </button>
        </div>

        <div className={BODY_CLASS}>
          <div className={FIELD_GROUP_CLASS}>
            <label htmlFor={`${titleId}-name`} className={FIELD_LABEL_CLASS}>
              Name
            </label>
            <input
              ref={focusOnOpen}
              id={`${titleId}-name`}
              className="swarm-input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              onFocus={(e) => e.currentTarget.select()}
              autoComplete="off"
              spellCheck={false}
            />
          </div>

          <fieldset className={FIELDSET_CLASS}>
            <legend className={`${FIELD_LABEL_CLASS} mb-2`}>Provider</legend>
            <div className={SEGMENTED_GROUP_CLASS}>
              {ALL_PROVIDERS.map((p) => {
                const reason = providerReason(p);
                const disabled = reason != null;
                return (
                  <label
                    key={p}
                    className={`relative ${segmentClass(provider === p, disabled)} has-focus-visible:outline-2 has-focus-visible:-outline-offset-2 has-focus-visible:outline-plasma forced-colors:has-checked:outline-2 forced-colors:has-checked:outline-[Highlight]`}
                    title={reason ?? undefined}
                  >
                    <input
                      type="radio"
                      name="provider"
                      value={p}
                      checked={provider === p}
                      disabled={disabled}
                      onChange={() => setProvider(p)}
                      className="sr-only"
                    />
                    {PROVIDER_LABELS[p]}
                  </label>
                );
              })}
            </div>
            {Map.groupBy(
              ALL_PROVIDERS.filter((p) => providerReason(p) != null),
              (p) => String(providerReason(p)),
            )
              .entries()
              .map(([reason, ps]) => (
                <span key={reason} className={UNAVAILABLE_NOTE_CLASS}>
                  {ps.map((p) => PROVIDER_LABELS[p]).join(" And ")} Unavailable — {reason}
                </span>
              ))
              .toArray()}
          </fieldset>

          {agent && (
            <>
              <div className={FIELD_GROUP_CLASS}>
                <label htmlFor={`${titleId}-model`} className={FIELD_LABEL_CLASS}>
                  Model Alias
                </label>
                <input
                  id={`${titleId}-model`}
                  className="swarm-input font-mono text-(length:--text-md)"
                  value={modelAliases[agent]}
                  onChange={(e) =>
                    setModelAliases((prev) => ({ ...prev, [agent]: e.target.value }))
                  }
                  placeholder={MODEL_PLACEHOLDER[agent]}
                  autoComplete="off"
                  spellCheck={false}
                />
              </div>

              <fieldset className={FIELDSET_CLASS}>
                <legend className={`${FIELD_LABEL_CLASS} mb-2`}>Trust Tier</legend>
                <div className="flex flex-col gap-1.5">
                  {TrustTierSchema.options.map((tier) => {
                    const info = TRUST_TIERS[agent][tier];
                    const explanationId = `${titleId}-tier-${tier}`;
                    return (
                      <label key={tier} className={tierCardClass(trustTier === tier)}>
                        <input
                          type="radio"
                          name="trust-tier"
                          value={tier}
                          checked={trustTier === tier}
                          onChange={() => setTrustTier(tier)}
                          aria-label={info.label}
                          aria-describedby={explanationId}
                          className={RADIO_CLASS}
                        />
                        <span className="flex flex-col gap-[3px]">
                          <span className={TIER_LABEL_CLASS}>{info.label}</span>
                          <span id={explanationId} className={TIER_EXPLANATION_CLASS}>
                            {info.explanation}
                          </span>
                        </span>
                      </label>
                    );
                  })}
                </div>
              </fieldset>
            </>
          )}

          <div className={FIELD_GROUP_CLASS}>
            <span className={FIELD_LABEL_CLASS}>Working Directory</span>
            <div className="flex items-center gap-2">
              {pickedRoot !== undefined ? (
                <RootPath root={pickedRoot} />
              ) : (
                <Reveal fallback={<span className={REPO_ROOT_PATH_CLASS}>Loading…</span>}>
                  <SavedRootPath read={reads.savedRoot} />
                </Reveal>
              )}
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void pickProjectRoot()}
                disabled={!canPickFolder}
                aria-describedby={canPickFolder ? undefined : folderReasonId}
              >
                Choose…
              </Button>
            </div>
            {!canPickFolder && (
              <span id={folderReasonId} className={UNAVAILABLE_NOTE_CLASS}>
                {DESKTOP_ONLY_REASON}
              </span>
            )}
          </div>

          {notice !== undefined ? (
            <Notice text={notice} />
          ) : (
            <Reveal fallback={null}>
              <SavedRootNotice read={reads.savedRoot} />
            </Reveal>
          )}

          {spawnError && (
            <div role="alert" className={ERROR_BANNER_CLASS}>
              {spawnError}
            </div>
          )}
        </div>

        <div className={FOOTER_CLASS}>
          <Button variant="ghost" size="sm" onClick={requestDismiss} disabled={isSpawning}>
            Cancel
          </Button>
          {/* Never disabled by a probe answer, which would drop focus from it; an unavailable provider is refused by the action. */}
          <Button
            type="submit"
            variant="primary"
            size="sm"
            loading={isSpawning}
            disabled={isSpawning}
          >
            Spawn Worker
          </Button>
        </div>
      </form>
    </dialog>
  );
}
