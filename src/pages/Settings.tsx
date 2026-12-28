import "./settings.css";
import { useAtom, useAtomValue } from "jotai";
import {
  Fragment,
  use,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  useTransition,
} from "react";
import { flushSync } from "react-dom";
import { toast } from "sonner";
import * as z from "zod";
import { PageHeader } from "#components/layout/PageHeader";
import { Button } from "#components/ui/Button";
import { Input } from "#components/ui/Input";
import { Pill } from "#components/ui/Pill";
import { Reveal } from "#components/ui/Reveal";
import type { CapSync } from "#lib/acknowledged-sync";
import {
  type AlertThresholds,
  alertThresholdsAtom,
  DEFAULT_THRESHOLDS,
  type ThresholdsProblem,
  thresholdsError,
} from "#lib/alerts";
import { ANTHROPIC_API_KEY_CONFIG_KEY } from "#lib/anthropic-config";
import { escapeForDisplay } from "#lib/display-escape";
import { errorMessage } from "#lib/is-error";
import {
  bindingFromEvent,
  DEFAULT_KEYBINDINGS,
  formatBinding,
  type Keybindings,
} from "#lib/keybindings";
import {
  CLAUDE_MODELS,
  formatContextLabel,
  formatMaxOutputLabel,
  type ModelKey,
  warnIfModelGated,
} from "#lib/models";
import { clampNumberInput } from "#lib/number-input";
import {
  checkForUpdates,
  DESKTOP_ONLY_REASON,
  hasCapability,
  hasTransport,
  isTauri,
  readConfig,
  writeConfig,
} from "#lib/tauri";
import { COLOR_THEMES, type ColorTheme, colorThemeAtom } from "#store/color-theme";
import {
  AI_CONCURRENT_LIMIT_MAX,
  AI_CONCURRENT_LIMIT_MIN,
  type AppSettings,
  agentConcurrencySyncAtom,
  appSettingsAtom,
  DEFAULT_APP_SETTINGS,
  DEFAULT_MAX_WORKERS,
  DEFAULT_MODEL,
  DEFAULT_THEME_PREFS,
  keybindingsAtom,
  maxWorkersAtom,
  maxWorkersSyncAtom,
  selectedModelAtom,
  themeAtom,
} from "#store/ui";

type ThresholdKey = keyof AlertThresholds;

// ── Layout primitives ────────────────────────────────

const SECTIONS = [
  "Look",
  "Claude API Key",
  "Model Of The Built-In Chat",
  "Limits",
  "Sessions And Logs",
  "Alerts",
  "Keys",
  "Reading Aloud",
  "About",
] as const;

function SettingsSection({
  title,
  headingId,
  children,
}: {
  readonly title: (typeof SECTIONS)[number];
  /** The heading's id when a control in the section is labelled by it; generated otherwise. */
  readonly headingId?: string;
  readonly children: React.ReactNode;
}): React.ReactElement {
  const generatedId = useId();
  const id = headingId ?? generatedId;
  return (
    <section aria-labelledby={id} className="part">
      {/* It takes the focus when its name beside the column is pressed. */}
      <h2 id={id} tabIndex={-1}>
        {title}
      </h2>
      {children}
    </section>
  );
}

/** What a setting was before it was changed, and the way back to it. */
interface Changed {
  readonly from: string;
  /** Goes the way a new value goes, so what is asked or refused there is here as well. */
  readonly putBack: () => void;
}

const NUMBERS = new Intl.NumberFormat("en-US");
const onOff = (on: boolean): string => (on ? "On" : "Off");

/** The line under a setting that is not as it came. */
function ChangedLine({
  label,
  changed,
  controlRef,
}: {
  readonly label: string;
  readonly changed: Changed;
  /** Holds the control, which takes the focus when this line leaves. */
  readonly controlRef: React.RefObject<HTMLElement | null>;
}): React.ReactElement {
  return (
    <p className="setting-was">
      Default {changed.from}
      <Button
        variant="ghost"
        size="sm"
        aria-label={`Put Back ${label}`}
        onClick={() => {
          flushSync(changed.putBack);
          controlRef.current
            ?.querySelector<HTMLElement>(
              ':is(input:checked, input:not([type="radio"]), button):not(:disabled)',
            )
            ?.focus();
        }}
      >
        Put Back
      </Button>
    </p>
  );
}

/**
 * One setting: its name and description, and its control beside them, or under
 * them in one column. The description is a block paragraph the control
 * references via `aria-describedby` (`${id}-description`), so it is announced
 * as the description, not merged into the control's name. `feedback` is a
 * state message (applying, failed, unavailable) shown under the description.
 */
function SettingRow({
  id,
  label,
  description,
  controlId,
  feedback,
  changed,
  kind = "field",
  children,
}: {
  readonly id: string;
  readonly label: string;
  readonly description?: string | undefined;
  readonly feedback?: React.ReactNode | undefined;
  /** Says that the setting is not as it came. Marks the row. */
  readonly changed?: Changed | undefined;
  /** A switch stays at the end of its title's line where a field goes under the words. */
  readonly kind?: "field" | "switch";
  /** The labelled control's id; without it the name is plain text (the control names itself). */
  readonly controlId?: string;
  /** The control; a row without one only tells something. */
  readonly children?: React.ReactNode;
}): React.ReactElement {
  const controlRef = useRef<HTMLDivElement>(null);
  return (
    <div className="setting" data-kind={kind} data-changed={changed && ""}>
      <div className="setting-words">
        {controlId ? (
          <label id={`${id}-label`} htmlFor={controlId} className="line-title">
            {label}
          </label>
        ) : (
          <span id={`${id}-label`} className="line-title">
            {label}
          </span>
        )}
        {description && (
          <p id={`${id}-description`} className="line-note">
            {description}
          </p>
        )}
        {feedback !== undefined && <div id={`${id}-feedback`}>{feedback}</div>}
        {changed && <ChangedLine label={label} changed={changed} controlRef={controlRef} />}
      </div>
      {children !== undefined && (
        <div ref={controlRef} className="setting-control">
          {children}
        </div>
      )}
    </div>
  );
}

// ── Controls ─────────────────────────────────────────

function Toggle({
  checked,
  standard,
  onChange,
  label,
  description,
  unavailableReason,
}: {
  readonly checked: boolean;
  /** What it is by default. */
  readonly standard: boolean;
  readonly onChange: (checked: boolean) => void;
  readonly label: string;
  readonly description?: string | undefined;
  /** Why the switch cannot be used in this build; when set it is disabled and the reason describes it. */
  readonly unavailableReason?: string | undefined;
}): React.ReactElement {
  const id = useId();
  const describedBy =
    [description && `${id}-description`, unavailableReason && `${id}-feedback`]
      .filter(Boolean)
      .join(" ") || undefined;
  return (
    <SettingRow
      id={id}
      label={label}
      description={description}
      controlId={`${id}-switch`}
      kind="switch"
      changed={
        checked === standard || unavailableReason !== undefined
          ? undefined
          : { from: onOff(standard), putBack: () => onChange(standard) }
      }
      feedback={
        unavailableReason === undefined ? undefined : (
          <p className="line-note">{unavailableReason}</p>
        )
      }
    >
      <button
        id={`${id}-switch`}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-labelledby={`${id}-label`}
        aria-describedby={describedBy}
        disabled={unavailableReason !== undefined}
        onClick={() => onChange(!checked)}
        className="switch"
      />
    </SettingRow>
  );
}

/**
 * Numeric setting with a unit.
 *
 * Edits are staged in a local draft and committed only on blur or Enter,
 * clamped to [min, max] and rounded to a whole number (blank input restores
 * the current value). Never commits per keystroke: several consumers apply values destructively the
 * moment they change (log retention trims entries, the history cap evicts
 * workers), so a half-typed "1" on the way to "1000" must never reach them.
 */
function NumberField({
  label,
  description,
  unit,
  min,
  max,
  value,
  standard,
  onChange,
  busy = false,
  feedback: feedbackProp,
  unavailableReason,
}: {
  readonly label: string;
  readonly description: string;
  readonly unit: string;
  readonly min: number;
  readonly max: number;
  readonly value: number;
  /** What it is by default. */
  readonly standard: number;
  readonly onChange: (value: number) => void;
  /** Marks the field busy while a change is being applied. */
  readonly busy?: boolean;
  /** A state message shown under the description and announced with it. */
  readonly feedback?: React.ReactNode | undefined;
  /** Why the field cannot be used in this build; when set it is disabled and the reason replaces `feedback`. */
  readonly unavailableReason?: string | undefined;
}): React.ReactElement {
  const id = useId();
  const feedback =
    unavailableReason === undefined ? (
      feedbackProp
    ) : (
      <p className="line-note">{unavailableReason}</p>
    );
  /** The text being typed; `null` while the field shows `value`. */
  const [draft, setDraft] = useState<string | null>(null);

  const commit = (raw: string): void => {
    setDraft(null);
    const next = Math.round(clampNumberInput(raw, min, max, value));
    if (next !== value) onChange(next);
  };

  return (
    <SettingRow
      id={id}
      label={label}
      description={description}
      controlId={`${id}-input`}
      feedback={feedback}
      changed={
        value === standard || unavailableReason !== undefined
          ? undefined
          : { from: NUMBERS.format(standard), putBack: () => onChange(standard) }
      }
    >
      <Input
        id={`${id}-input`}
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        aria-describedby={
          feedback === undefined ? `${id}-description` : `${id}-description ${id}-feedback`
        }
        aria-busy={busy || undefined}
        disabled={unavailableReason !== undefined}
        value={draft ?? String(value)}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={(e) => commit(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit(e.currentTarget.value);
          }
        }}
        className="setting-number"
      />
      <span className="setting-unit">{unit}</span>
    </SettingRow>
  );
}

/**
 * Keybinding capture row: click the button, press the new combination
 * (must include a modifier or be a function key), Escape cancels.
 * `onChange` returns whether the binding was accepted (the parent
 * rejects duplicates with its own toast).
 */
function KeybindingField({
  label,
  description,
  value,
  standard,
  onChange,
}: {
  readonly label: string;
  readonly description: string;
  readonly value: string;
  /** What it is by default. */
  readonly standard: string;
  readonly onChange: (binding: string) => boolean;
}): React.ReactElement {
  const id = useId();
  const [listening, setListening] = useState(false);
  const shown = listening ? "Press Keys…" : formatBinding(value);

  const bind = (binding: string): void => {
    if (onChange(binding)) toast.success(`${label} Bound To ${formatBinding(binding)}`);
  };
  const onCaptured = useEffectEvent(bind);

  useEffect(() => {
    if (!listening) return;

    const handleKeyDown = (e: KeyboardEvent): void => {
      // Plain Tab / Shift+Tab can never be a binding (bindingFromEvent needs
      // Ctrl, Alt or Meta), so let it move focus; onBlur ends listening.
      if (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        setListening(false);
        return;
      }
      const binding = bindingFromEvent(e);
      if (binding) {
        setListening(false);
        onCaptured(binding);
      }
    };

    // Capture phase so the app's own shortcut listeners never see the
    // keystroke being assigned.
    document.addEventListener("keydown", handleKeyDown, true);
    return () => document.removeEventListener("keydown", handleKeyDown, true);
  }, [listening]);

  return (
    <SettingRow
      id={id}
      label={label}
      description={description}
      changed={
        value === standard
          ? undefined
          : { from: formatBinding(standard), putBack: () => bind(standard) }
      }
    >
      <button
        type="button"
        onClick={(e) => {
          // WebKit on macOS does not focus a clicked button; without focus, onBlur never ends the capture.
          e.currentTarget.focus();
          setListening(true);
        }}
        onBlur={() => setListening(false)}
        // The words on it come first, so that it can be named by who speaks to the screen.
        aria-label={`${shown}, Change Shortcut For ${label}`}
        aria-describedby={`${id}-description`}
        data-listening={listening || undefined}
        className="setting-key"
      >
        <span>
          {listening
            ? shown
            : shown.split("+").map((name, index) => (
                <Fragment key={name}>
                  {index > 0 && "+"}
                  <kbd>{name}</kbd>
                </Fragment>
              ))}
        </span>
      </button>
      <span role="status" className="sr-only">
        {listening ? `Press The New Shortcut For ${label}, Escape Cancels` : ""}
      </span>
    </SettingRow>
  );
}

const THEME_NAMES: Readonly<Record<ColorTheme, string>> = {
  system: "System",
  dark: "Dark",
  light: "Light",
};

/** The colours of the threads and of every page beside them: one of three, and it holds at once. */
function ThemePicker(): React.ReactElement {
  const id = useId();
  const [theme, setTheme] = useAtom(colorThemeAtom);
  return (
    <SettingRow
      id={id}
      label="Theme"
      description="The Classic View Stays Dark"
      changed={
        theme === "system"
          ? undefined
          : { from: THEME_NAMES.system, putBack: () => setTheme("system") }
      }
    >
      <div
        role="radiogroup"
        aria-labelledby={`${id}-label`}
        aria-describedby={`${id}-description`}
        className="setting-choices"
      >
        {COLOR_THEMES.map((name) => (
          <label key={name}>
            <input
              type="radio"
              name={`${id}-theme`}
              value={name}
              checked={theme === name}
              onChange={() => setTheme(name)}
              className="radio"
            />
            {THEME_NAMES[name]}
          </label>
        ))}
      </div>
    </SettingRow>
  );
}

/**
 * The model catalog as a native radio group (one choice): arrow keys move
 * the selection, and each line is the `<label>` of its radio. The radio is
 * named by the model name alone; the description and limits are its
 * description.
 */
function ModelPicker({ labelledBy }: { readonly labelledBy: string }): React.ReactElement {
  const id = useId();
  const [selectedModel, setSelectedModel] = useAtom(selectedModelAtom);
  const linesRef = useRef<HTMLDivElement>(null);
  const models = Object.entries(CLAUDE_MODELS) as Array<
    [ModelKey, (typeof CLAUDE_MODELS)[ModelKey]]
  >;
  const choose = (key: ModelKey): void => {
    const model = CLAUDE_MODELS[key];
    setSelectedModel(key);
    // A gated model gets its warning toast instead of the plain
    // "switched" toast — one toast per selection (see #lib/models).
    if (!warnIfModelGated(model)) toast.success(`Switched To ${model.label}`);
  };

  return (
    <div className="setting-models" data-changed={selectedModel === DEFAULT_MODEL ? undefined : ""}>
      <div ref={linesRef} role="radiogroup" aria-labelledby={labelledBy}>
        {models.map(([key, model]) => {
          const lineId = `${id}-${key}`;
          return (
            <label key={key} data-model-id={model.id} className="setting-model">
              <input
                type="radio"
                name={`${id}-model`}
                value={key}
                checked={selectedModel === key}
                onChange={() => choose(key)}
                aria-labelledby={`${lineId}-name`}
                aria-describedby={`${lineId}-description ${lineId}-limits`}
                className="radio"
              />
              <span className="setting-model-name">
                <span id={`${lineId}-name`}>{model.label}</span>
                {model.gated !== undefined && (
                  <Pill tone="warning" size="sm">
                    Requires Verification
                  </Pill>
                )}
              </span>
              <span id={`${lineId}-description`} className="setting-model-use">
                {model.description}
              </span>
              <span id={`${lineId}-limits`} className="setting-model-limits">
                <span>{formatContextLabel(model.contextWindow)}</span>{" "}
                <span>{formatMaxOutputLabel(model.maxOutputTokens)}</span>
              </span>
            </label>
          );
        })}
      </div>
      {selectedModel !== DEFAULT_MODEL && (
        <ChangedLine
          label="Model"
          changed={{
            from: CLAUDE_MODELS[DEFAULT_MODEL].label,
            putBack: () => choose(DEFAULT_MODEL),
          }}
          controlRef={linesRef}
        />
      )}
    </div>
  );
}

const THRESHOLD_FIELDS: ReadonlyArray<{ readonly key: ThresholdKey; readonly label: string }> = [
  { key: "cpuWarning", label: "CPU Warning" },
  { key: "cpuCritical", label: "CPU Critical" },
  { key: "memoryWarning", label: "Memory Warning" },
  { key: "memoryCritical", label: "Memory Critical" },
];

/**
 * The four alert thresholds, edited as a form: Edit stages drafts, each
 * field is clamped to 0–100 when it loses focus (blank restores the saved
 * value), and Save refuses a warning level at or above its critical level
 * (that would silently disable the warning tier). One that is put back is
 * saved at once, by the same rule.
 */
function ThresholdsForm(): React.ReactElement {
  const id = useId();
  const [thresholds, setThresholds] = useAtom(alertThresholdsAtom);
  /** Typed values while editing; `null` when not editing. */
  const [draft, setDraft] = useState<Record<ThresholdKey, string> | null>(null);
  const [error, setError] = useState<ThresholdsProblem | null>(null);
  const editing = draft !== null;
  const errorId = `${id}-error`;
  const firstFieldRef = useRef<HTMLInputElement>(null);
  const editButtonRef = useRef<HTMLButtonElement>(null);

  const parsed = (values: Record<ThresholdKey, string>): AlertThresholds => ({
    cpuWarning: clampNumberInput(values.cpuWarning, 0, 100, thresholds.cpuWarning),
    cpuCritical: clampNumberInput(values.cpuCritical, 0, 100, thresholds.cpuCritical),
    memoryWarning: clampNumberInput(values.memoryWarning, 0, 100, thresholds.memoryWarning),
    memoryCritical: clampNumberInput(values.memoryCritical, 0, 100, thresholds.memoryCritical),
  });

  // The Edit and Cancel/Save buttons swap places, so the activated button
  // unmounts: commit synchronously, then move focus to the control that
  // replaced it instead of letting it fall to <body>.
  const startEditing = (): void => {
    flushSync(() => {
      setError(null);
      setDraft({
        cpuWarning: String(thresholds.cpuWarning),
        cpuCritical: String(thresholds.cpuCritical),
        memoryWarning: String(thresholds.memoryWarning),
        memoryCritical: String(thresholds.memoryCritical),
      });
    });
    firstFieldRef.current?.focus();
  };

  const stopEditing = (): void => {
    flushSync(() => {
      setDraft(null);
      setError(null);
    });
    editButtonRef.current?.focus();
  };

  /** Saves the levels, or says why they cannot stand together; tells which. */
  const keep = (next: AlertThresholds): boolean => {
    const problem = thresholdsError(next);
    setError(problem);
    if (problem) {
      toast.error(problem.message);
      return false;
    }
    setThresholds(next);
    return true;
  };

  const save = (event: React.FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (!draft || !keep(parsed(draft))) return;
    stopEditing();
    toast.success("Alert Thresholds Updated");
  };

  return (
    <form onSubmit={save} noValidate>
      {THRESHOLD_FIELDS.map(({ key, label }, index) => {
        const invalid = editing && error?.keys.has(key) === true;
        const standard = DEFAULT_THRESHOLDS[key];
        return (
          <SettingRow
            key={key}
            id={`${id}-${key}`}
            label={label}
            controlId={`${id}-${key}-input`}
            changed={
              editing || thresholds[key] === standard
                ? undefined
                : {
                    from: `${standard}%`,
                    putBack: () => {
                      // The field is at rest until it is edited: the way to edit it has the focus.
                      if (keep({ ...thresholds, [key]: standard })) editButtonRef.current?.focus();
                    },
                  }
            }
          >
            <Input
              id={`${id}-${key}-input`}
              ref={index === 0 ? firstFieldRef : undefined}
              type="number"
              inputMode="numeric"
              min={0}
              max={100}
              value={draft?.[key] ?? String(thresholds[key])}
              disabled={!editing}
              aria-invalid={invalid || undefined}
              aria-describedby={invalid ? errorId : undefined}
              onChange={(e) => {
                const value = e.target.value;
                setDraft((prev) => (prev ? { ...prev, [key]: value } : prev));
              }}
              onBlur={(e) => {
                const value = String(clampNumberInput(e.target.value, 0, 100, thresholds[key]));
                setDraft((prev) => (prev ? { ...prev, [key]: value } : prev));
              }}
              className="setting-number"
            />
            <span className="setting-unit">%</span>
          </SettingRow>
        );
      })}
      {error && (
        <p id={errorId} role="alert" className="setting-problem">
          {error.message}
        </p>
      )}
      <div className="setting-acts">
        {editing ? (
          <>
            <Button variant="ghost" size="sm" onClick={stopEditing}>
              Cancel
            </Button>
            <Button type="submit" size="sm">
              Save Thresholds
            </Button>
          </>
        ) : (
          <Button ref={editButtonRef} variant="secondary" size="sm" onClick={startEditing}>
            Edit Thresholds
          </Button>
        )}
      </div>
    </form>
  );
}

/** Feedback under a backend-acknowledged cap (pushed by #hooks/useSettingsBridge; Retry re-applies). Returns undefined while idle so NumberField omits -feedback from aria-describedby, hence a function, not a component. */
function capSyncFeedback(sync: CapSync, unit: string): React.ReactNode {
  if (sync.status === "pending")
    return (
      <p role="status" className="line-note">
        Applying…
      </p>
    );
  if (sync.status === "failed")
    return (
      <div role="alert" className="setting-problem">
        <span>{`Could Not Apply ${sync.requested} ${unit} — ${sync.message}`}</span>
        <Button variant="ghost" size="sm" onClick={sync.retry}>
          Retry
        </Button>
      </div>
    );
  return undefined;
}

// ── API key ──────────────────────────────────────────

/**
 * Saved-key reads in flight, keyed by config key. The page pins the promise
 * it was handed (see {@link Settings}); a settled read leaves the cache, so
 * mounting the page again reads the key afresh, while reads that overlap —
 * Strict Mode's double mount — share a single `readConfig`.
 */
const savedKeyReads = new Map<string, Promise<string | null>>();

/**
 * The saved API key, or `null` when none is set or it cannot be read. It
 * never rejects: a rejection means the backend could not answer (transport
 * down, or a swarmd page, which is denied secret-shaped keys), and it never
 * carries the key, so it is logged and the field starts empty.
 */
function readSavedApiKey(): Promise<string | null> {
  const configKey = ANTHROPIC_API_KEY_CONFIG_KEY;
  const cached = savedKeyReads.get(configKey);
  if (cached !== undefined) return cached;
  const read = readConfig(configKey, z.string().min(1)).catch((err: unknown) => {
    console.warn("[settings] Could not read the saved API key:", err);
    return null;
  });
  savedKeyReads.set(configKey, read);
  void read.then(() => {
    if (savedKeyReads.get(configKey) === read) savedKeyReads.delete(configKey);
  });
  return read;
}

/** Suspends on the saved-key read, then hands the key to the form as its starting draft. */
function SavedApiKeyForm({ read }: { readonly read: Promise<string | null> }): React.ReactElement {
  return <ApiKeyForm savedKey={use(read) ?? ""} />;
}

/**
 * The API key field, written on Save via #lib/tauri. While the saved key is
 * still being read (`pending`, the Reveal fallback) the field is
 * read-only, so nothing typed is overwritten when the key arrives; after
 * that the draft is the user's own. The key itself is never logged, traced,
 * or included in a toast; a failed save shows the backend's error text,
 * which never contains the value.
 */
function ApiKeyForm({
  savedKey,
  pending = false,
}: {
  readonly savedKey: string;
  readonly pending?: boolean;
}): React.ReactElement {
  // Only the webview-direct Anthropic client reads the API key, and a swarmd
  // page is denied secret-shaped config keys, so there it can be neither read nor saved.
  const canUseWebviewChat = hasCapability("localAiChat");
  const id = useId();
  const [savingApiKey, startSavingApiKey] = useTransition();
  const [apiKeyDraft, setApiKeyDraft] = useState(savedKey);
  const [apiKeySaved, setApiKeySaved] = useState(savedKey);
  const apiKeyDirty = apiKeyDraft !== apiKeySaved;

  const handleSaveApiKey = (event: React.FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (pending || !apiKeyDirty || savingApiKey) return;
    const key = apiKeyDraft;
    startSavingApiKey(async () => {
      try {
        await writeConfig(ANTHROPIC_API_KEY_CONFIG_KEY, key);
        setApiKeySaved(key);
        toast.success(key === "" ? "API Key Removed" : "API Key Saved");
      } catch (err) {
        toast.error("Failed To Save API Key", { description: escapeForDisplay(errorMessage(err)) });
      }
    });
  };

  return (
    <SettingsSection title="Claude API Key">
      <form onSubmit={handleSaveApiKey} className="setting-secret">
        <label htmlFor={`${id}-key`} className="line-title">
          API Key
        </label>
        <div>
          <Input
            id={`${id}-key`}
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={apiKeyDraft}
            onChange={(e) => setApiKeyDraft(e.target.value)}
            placeholder="Enter Your Anthropic API Key"
            disabled={!canUseWebviewChat}
            readOnly={pending}
            aria-describedby={
              canUseWebviewChat ? `${id}-description` : `${id}-description ${id}-reason`
            }
          />
          <Button
            type="submit"
            size="sm"
            disabled={!canUseWebviewChat || pending || !apiKeyDirty}
            loading={savingApiKey}
          >
            Save API Key
          </Button>
        </div>
        <p id={`${id}-description`} className="line-note">
          Your Anthropic API Key. Required To Use Webview AI Chat. Stored In Your OS Keychain, Or In
          An Owner-Only File In App Data Where There Is None — Never Logged Or Displayed In Clear
          Text. Save An Empty Field To Remove It.
        </p>
        {!canUseWebviewChat && (
          <p id={`${id}-reason`} className="line-note">
            {DESKTOP_ONLY_REASON}
          </p>
        )}
      </form>
    </SettingsSection>
  );
}

// ── Page ─────────────────────────────────────────────

/**
 * The names of the sections beside the column, where a window has room for
 * them. The one in view is the one at the top; over the last half of a window,
 * where the rest cannot come up there any more, the line that tells goes down
 * to meet them.
 */
function useSections(): {
  readonly bodyRef: React.RefObject<HTMLDivElement | null>;
  readonly follow: () => void;
  readonly names: React.ReactElement;
} {
  const bodyRef = useRef<HTMLDivElement>(null);
  const [current, setCurrent] = useState(0);
  /** Where the page stands because a name was pressed: until it moves on, that one is in view. */
  const pressedAt = useRef<number | null>(null);
  const headings = (): readonly HTMLElement[] => [
    ...(bodyRef.current?.querySelectorAll("h2") ?? []),
  ];

  const follow = (): void => {
    const body = bodyRef.current;
    if (body === null || body.scrollTop === pressedAt.current) return;
    pressedAt.current = null;
    const tall = body.clientHeight;
    const left = body.scrollHeight - tall - body.scrollTop;
    const down = Math.max(24, tall * (1 - left / (tall / 2)));
    const line = body.getBoundingClientRect().top + down;
    const at = headings().findLastIndex((one) => one.getBoundingClientRect().top <= line);
    setCurrent(Math.max(0, at));
  };

  const go = (index: number): void => {
    const body = bodyRef.current;
    const heading = headings()[index];
    if (body === null || heading === undefined) return;
    body.scrollTop += heading.getBoundingClientRect().top - body.getBoundingClientRect().top - 8;
    pressedAt.current = body.scrollTop;
    setCurrent(index);
    heading.focus({ preventScroll: true });
  };

  const names = (
    <nav className="setting-names" aria-label="Sections Of Settings">
      <ul>
        {SECTIONS.map((name, index) => (
          <li key={name}>
            <button
              type="button"
              aria-current={index === current ? "true" : undefined}
              onClick={() => go(index)}
            >
              {name}
            </button>
          </li>
        ))}
      </ul>
    </nav>
  );
  return { bodyRef, follow, names };
}

/** Settings page for application configuration and preferences. */
export function Settings(): React.ReactElement {
  const { bodyRef, follow, names } = useSections();
  const logKeepsId = useId();
  const modelHeadingId = useId();
  const [theme, setTheme] = useAtom(themeAtom);
  const [appSettings, setAppSettings] = useAtom(appSettingsAtom);
  const agentConcurrencySync = useAtomValue(agentConcurrencySyncAtom);
  const canCheckForUpdates = hasCapability("autoUpdate");
  // Only the webview-direct Anthropic client reads the API key, and a swarmd
  // page is denied secret-shaped config keys, so there it is never read.
  // Pinned for this mount: the page reads the key once each time it mounts.
  const [savedApiKey] = useState(() => (hasCapability("localAiChat") ? readSavedApiKey() : null));
  const updatesReasonId = useId();
  const [keybindings, setKeybindings] = useAtom(keybindingsAtom);
  const [checkingUpdates, startUpdateCheck] = useTransition();

  const patchSettings = (patch: Partial<AppSettings>): void =>
    setAppSettings((prev) => ({ ...prev, ...patch }));

  const patchKeybinding = (key: keyof Keybindings, binding: string): boolean => {
    const taken = Object.entries(keybindings).some(
      ([other, existing]) => other !== key && existing === binding,
    );
    if (taken) {
      toast.error(`${formatBinding(binding)} Is Already Assigned To Another Shortcut`);
      return false;
    }
    setKeybindings((prev) => ({ ...prev, [key]: binding }));
    return true;
  };

  const handleCheckForUpdates = (): void =>
    startUpdateCheck(async () => {
      try {
        const result = await checkForUpdates();
        if (result.available) {
          toast.info(`Update Available: Version ${escapeForDisplay(result.version ?? "Unknown")}`);
        } else {
          toast.success("You Are On The Latest Version");
        }
      } catch (err) {
        toast.error("Update Check Failed", { description: escapeForDisplay(errorMessage(err)) });
      }
    });

  // ── Threads at most (backend-persisted via set_max_workers) ──
  const [shownMaxWorkers, setShownMaxWorkers] = useAtom(maxWorkersAtom);
  const maxWorkersSync = useAtomValue(maxWorkersSyncAtom);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <PageHeader
        title="Settings"
        subtitle={
          isTauri()
            ? "Saved On This Device"
            : hasTransport()
              ? "Saved In This Browser. Streams At Once And Threads At Most Are Saved On The Server"
              : "Saved In This Browser"
        }
      />
      <div ref={bodyRef} className="page-body settings" onScroll={follow}>
        <div>
          <SettingsSection title="Look">
            <ThemePicker />
            <Toggle
              checked={theme.particlesEnabled}
              standard={DEFAULT_THEME_PREFS.particlesEnabled}
              onChange={(v) => setTheme((prev) => ({ ...prev, particlesEnabled: v }))}
              label="Particle Background"
              description="Drawn By The GPU Behind The Classic View"
            />
            <Toggle
              checked={theme.gpuOverlay}
              standard={DEFAULT_THEME_PREFS.gpuOverlay}
              onChange={(v) => setTheme((prev) => ({ ...prev, gpuOverlay: v }))}
              label="GPU Frame Time"
              description="Shown In The Classic View's Foot"
            />
          </SettingsSection>

          {savedApiKey === null ? (
            <ApiKeyForm savedKey="" />
          ) : (
            <Reveal fallback={<ApiKeyForm savedKey="" pending />}>
              <SavedApiKeyForm read={savedApiKey} />
            </Reveal>
          )}

          <SettingsSection title="Model Of The Built-In Chat" headingId={modelHeadingId}>
            <ModelPicker labelledBy={modelHeadingId} />
          </SettingsSection>

          <SettingsSection title="Limits">
            <NumberField
              label="Threads At Most"
              description="Backend Limit On Simultaneous Thread Processes — Applies Immediately To New Spawns And Persists Across Restarts."
              unit="Threads"
              min={1}
              max={256}
              value={shownMaxWorkers}
              standard={DEFAULT_MAX_WORKERS}
              onChange={setShownMaxWorkers}
              busy={maxWorkersSync.status === "pending"}
              feedback={capSyncFeedback(maxWorkersSync, "Threads")}
            />
            <NumberField
              label="Streams At Once"
              description="Maximum Simultaneous AI Streams Across All Threads."
              unit="Streams"
              min={AI_CONCURRENT_LIMIT_MIN}
              max={AI_CONCURRENT_LIMIT_MAX}
              value={appSettings.aiConcurrentLimit}
              standard={DEFAULT_APP_SETTINGS.aiConcurrentLimit}
              onChange={(v) => patchSettings({ aiConcurrentLimit: v })}
              busy={agentConcurrencySync.status === "pending"}
              feedback={capSyncFeedback(agentConcurrencySync, "Streams")}
            />
            <NumberField
              label="Threads With Their Chat In Memory"
              description="How Many Threads Keep Chat History In Memory — Least-Recently-Used Threads Are Evicted Past The Cap."
              unit="Threads"
              min={5}
              max={200}
              value={appSettings.historyMaxWorkers}
              standard={DEFAULT_APP_SETTINGS.historyMaxWorkers}
              onChange={(v) => patchSettings({ historyMaxWorkers: v })}
            />
          </SettingsSection>

          <SettingsSection title="Sessions And Logs">
            <SettingRow
              id={logKeepsId}
              label="What The Log Keeps"
              description={`Each Message You Send To An Agent Session Is Kept In The Event Log ${isTauri() ? "On This Computer" : "On The Computer That Runs The Daemon"}, With Known Secrets Removed, Up To 256 KiB. Nothing Deletes It Yet.`}
            />
            <NumberField
              label="Auto-Snapshot Interval"
              description="How Often The Active Session Is Snapshotted Automatically."
              unit="Minutes"
              min={1}
              max={120}
              value={appSettings.snapshotIntervalMin}
              standard={DEFAULT_APP_SETTINGS.snapshotIntervalMin}
              onChange={(v) => patchSettings({ snapshotIntervalMin: v })}
              // Snapshots are local store files, which only the desktop transport offers.
              unavailableReason={hasCapability("localStores") ? undefined : DESKTOP_ONLY_REASON}
            />
            <NumberField
              label="Log Retention"
              description="Maximum Log Entries Kept In Memory — The Oldest Are Evicted Past The Cap."
              unit="Entries"
              min={100}
              max={100_000}
              value={appSettings.logMaxEntries}
              standard={DEFAULT_APP_SETTINGS.logMaxEntries}
              onChange={(v) => patchSettings({ logMaxEntries: v })}
            />
          </SettingsSection>

          <SettingsSection title="Alerts">
            <ThresholdsForm />
            <NumberField
              label="Alert Cooldown"
              description="Minimum Time Between Repeat Alerts For The Same Metric."
              unit="Seconds"
              min={5}
              max={600}
              value={appSettings.alertCooldownSec}
              standard={DEFAULT_APP_SETTINGS.alertCooldownSec}
              onChange={(v) => patchSettings({ alertCooldownSec: v })}
            />
            <Toggle
              checked={appSettings.nativeAlertNotifications}
              standard={DEFAULT_APP_SETTINGS.nativeAlertNotifications}
              onChange={(v) => patchSettings({ nativeAlertNotifications: v })}
              label="Native Alert Notifications"
              description="Also Send An OS Notification When An Alert Fires — Visible Even When The App Is In The Background."
              unavailableReason={
                hasCapability("nativeNotifications") ? undefined : DESKTOP_ONLY_REASON
              }
            />
          </SettingsSection>

          <SettingsSection title="Keys">
            <KeybindingField
              label="Command Palette"
              description="Open The Global Command Palette."
              value={keybindings.commandPalette}
              standard={DEFAULT_KEYBINDINGS.commandPalette}
              onChange={(b) => patchKeybinding("commandPalette", b)}
            />
            <KeybindingField
              label="Graph / List Toggle"
              description="Switch The Workers Page Between Graph And List View."
              value={keybindings.graphToggle}
              standard={DEFAULT_KEYBINDINGS.graphToggle}
              onChange={(b) => patchKeybinding("graphToggle", b)}
            />
            <KeybindingField
              label="Performance Overlay"
              description="Toggle The FPS / GPU Frame-Time Overlay (Dev Builds)."
              value={keybindings.perfOverlay}
              standard={DEFAULT_KEYBINDINGS.perfOverlay}
              onChange={(b) => patchKeybinding("perfOverlay", b)}
            />
          </SettingsSection>

          <SettingsSection title="Reading Aloud">
            <Toggle
              checked={appSettings.terminalScreenReader}
              standard={DEFAULT_APP_SETTINGS.terminalScreenReader}
              onChange={(v) => patchSettings({ terminalScreenReader: v })}
              label="Terminal Screen Reader Support"
              description="Expose Thread Terminal Output To Screen Readers Such As NVDA And VoiceOver."
            />
          </SettingsSection>

          <SettingsSection title="About">
            <dl className="setting-ledger">
              <dt>Version</dt>
              <dd>{__APP_VERSION__}</dd>
              <dt>Runtime</dt>
              <dd>Tauri + React</dd>
              <dt>Backend</dt>
              <dd>Rust + Tokio</dd>
              <dt>AI</dt>
              <dd>Anthropic SDK</dd>
              <dt>License</dt>
              <dd>MIT</dd>
            </dl>
            <div className="setting-acts">
              <Button
                size="sm"
                loading={checkingUpdates}
                disabled={!canCheckForUpdates}
                aria-describedby={canCheckForUpdates ? undefined : updatesReasonId}
                onClick={handleCheckForUpdates}
              >
                Check For Updates
              </Button>
              {!canCheckForUpdates && (
                <span id={updatesReasonId} className="line-note">
                  {DESKTOP_ONLY_REASON}
                </span>
              )}
            </div>
            <Toggle
              checked={appSettings.updateCheckOnLaunch}
              standard={DEFAULT_APP_SETTINGS.updateCheckOnLaunch}
              onChange={(v) => patchSettings({ updateCheckOnLaunch: v })}
              label="Check For Updates On Launch"
              description="Query The Update Endpoint Once Each Time The App Starts."
              unavailableReason={canCheckForUpdates ? undefined : DESKTOP_ONLY_REASON}
            />
          </SettingsSection>
        </div>
        {names}
      </div>
    </div>
  );
}
