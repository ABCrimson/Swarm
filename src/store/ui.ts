import { atom, type PrimitiveAtom } from "jotai";
import * as z from "zod";
import type { CapSync } from "#lib/acknowledged-sync";
import { DEFAULT_KEYBINDINGS, type Keybindings } from "#lib/keybindings";
import { MODEL_KEYS, type ModelKey } from "#lib/models";
import { atomWithSettings } from "#store/persisted";

// ── Panel state (ephemeral) ─────────────────────────

/** Whether the command palette modal is open. */
export const commandPaletteOpenAtom = atom(false);

/** What the command palette lists and runs. */
export interface PaletteCommand {
  readonly id: string;
  readonly label: string;
  readonly group: string;
  readonly keywords: readonly string[];
  readonly action: () => void;
}

/** The commands of a frame that loads after the first screen, for as long as it is on screen. */
export const frameCommandsAtom = atom<readonly PaletteCommand[]>([]);

/** Those of the threads' frame that follow what it shows, read each time the palette opens. */
export const shellCommandsAtom = atom<{ readonly read: () => readonly PaletteCommand[] } | null>(
  null,
);

/** Currently selected worker UUID, or `null` if none selected. */
export const selectedWorkerIdAtom = atom<string | null>(null);

/** A page of the classic view. */
export type ClassicPage =
  | "dashboard"
  | "workers"
  | "recorder"
  | "sessions"
  | "metrics"
  | "logs"
  | "tools"
  | "workspace"
  | "settings";

const classicPlaceAtom = atom<ClassicPage>("dashboard");
/** Kept, so that a reload opens the frame that was open. */
const threadsOpenAtom = atomWithSettings("swarm:ui:threads", false, {
  label: "Threads On Screen",
  schema: z.boolean(),
  ofWindow: true,
});

/** The classic view's page. It keeps its place while the threads are on screen. */
export const classicPageAtom = atom((get) => get(classicPlaceAtom));

/** What is on screen: the threads, or a page of the classic view. */
export const currentPageAtom = atom(
  (get): ClassicPage | "threads" => (get(threadsOpenAtom) ? "threads" : get(classicPlaceAtom)),
  (_get, set, page: ClassicPage | "threads") => {
    set(threadsOpenAtom, page === "threads");
    if (page !== "threads") set(classicPlaceAtom, page);
  },
);

/**
 * Whether a media query matches. Starts from the answer at module load, so
 * the very first frame already honors it, and follows its changes for as
 * long as any component reads it.
 */
export function mediaAtom(condition: string): PrimitiveAtom<boolean> {
  const query = globalThis.matchMedia?.(condition);
  const matches = atom(query?.matches ?? false);
  matches.onMount = (set) => {
    if (!query) return;
    set(query.matches);
    const onChange = (e: MediaQueryListEvent): void => set(e.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  };
  return matches;
}

/** Whether the user prefers reduced motion. */
export const reducedMotionAtom = mediaAtom("(prefers-reduced-motion: reduce)");

/**
 * Whether the window is too narrow for the expanded sidebar beside a page.
 * Only the browser build gets there: the desktop window is at least 800 wide.
 */
export const narrowWindowAtom = mediaAtom("(width < 640px)");

/** Whether the threads' frame has room for one column alone: the bound of shell.css. */
export const oneColumnAtom = mediaAtom("(width < 760px)");

/** Whether the worker detail panel is expanded. */
export const detailPanelOpenAtom = atom(false);

/** The worker detail panel's tab, shared so the top bar can open a worker on its chat. */
export const detailTabAtom = atom<"detail" | "ai" | "ship">("detail");

/** Workers page view mode: dependency graph or flat list. */
export const graphViewAtom = atom<"graph" | "list">("graph");

/**
 * Target seq for the causality inspector overlay (`CausalityPanel`),
 * or `null` when closed. Opened from a measured edge click
 * (`WorkerGraph.tsx`'s `handleEdgeClick`) or from `WorkerDetail`'s
 * "View Causality" action — both just set this to the seq of the
 * measured event whose causal chain to walk backward from. A shared
 * atom (rather than component-local state) is what lets both entry
 * points drive one overlay instance rendered once, at the `Workers`
 * page level.
 */
export const causalityInspectorAtom = atom<{ readonly startSeq: number } | null>(null);

/**
 * The kill waiting for the user's answer in `KillWorkerDialog`, or `null`:
 * the worker it ends and the asking surface's own kill, run on a yes. Set it
 * through `useRequestKill`, which knows when no question is needed.
 */
export const killRequestAtom = atom<{
  readonly workerId: string;
  readonly run: () => void;
} | null>(null);

// ── Backend cap sync (ephemeral) ────────────────────

/**
 * Where the backend's copy of the agent concurrency cap stands relative to
 * the Streams At Once field of Settings (`CapSync` in #lib/acknowledged-sync
 * describes the states). Written by `useSettingsBridge`, read by the Settings
 * page.
 */
export const agentConcurrencySyncAtom = atom<CapSync>({ status: "idle" });

/** The sync state of the Threads At Most field, written by `useSettingsBridge`. */
export const maxWorkersSyncAtom = atom<CapSync>({ status: "idle" });

/** What the backend allows for the worker registry until `max_workers` is set. */
export const DEFAULT_MAX_WORKERS = 64;

/** What the Threads At Most field shows (the last value the backend acknowledged). */
export const maxWorkersAtom = atom(DEFAULT_MAX_WORKERS);

// ── Persisted (swarm-settings.json, see #store/persisted) ──

const Percent = z.number().min(0).max(100);

/** Persisted split-pane sizes (percentages) for the main/detail layout. */
export const paneSizesAtom = atomWithSettings(
  "swarm:ui:paneSizes",
  { main: 60, detail: 40 },
  { label: "Pane Sizes", schema: z.object({ main: Percent, detail: Percent }) },
);

/** Whether the user collapsed the sidebar to icons; {@link sidebarIconsAtom} says what it shows. */
export const sidebarCollapsedAtom = atomWithSettings("swarm:ui:sidebarCollapsed", false, {
  label: "Sidebar",
  schema: z.boolean(),
});

/** Whether the sidebar shows icons only: by the user's choice, or for want of room, which leaves the choice as it is. */
export const sidebarIconsAtom = atom((get) => get(narrowWindowAtom) || get(sidebarCollapsedAtom));

interface ThemePrefs {
  readonly particlesEnabled: boolean;
  readonly gpuOverlay: boolean;
}

export const DEFAULT_THEME_PREFS: ThemePrefs = { particlesEnabled: true, gpuOverlay: false };

/**
 * Persisted theme preferences (particle background toggle, GPU overlay),
 * stored under a v2 key.
 *
 * `gpuOverlay` defaults `false`: the readout is opt-in from Settings or
 * the status bar's Show GPU button, which both read and write this field.
 * The legacy key's `gpuOverlay` was never honoured, so `migrate` carries
 * over `particlesEnabled` alone.
 */
export const themeAtom = atomWithSettings<ThemePrefs>("swarm:ui:theme2", DEFAULT_THEME_PREFS, {
  label: "Theme",
  schema: z.object({
    particlesEnabled: z.boolean().catch(DEFAULT_THEME_PREFS.particlesEnabled),
    gpuOverlay: z.boolean().catch(DEFAULT_THEME_PREFS.gpuOverlay),
  }),
  migrate(initial, readRaw) {
    const legacy = z.object({ particlesEnabled: z.boolean() }).safeParse(readRaw("swarm:ui:theme"));
    return legacy.success ? { ...initial, ...legacy.data } : undefined;
  },
});

// ── App settings (persisted) ────────────────────────

/**
 * Tunable app behavior. Every field is consumed live — see useAlerts
 * (cooldown, native notifications), useAutoSnapshot (interval),
 * useTerminal (screen reader support), and useSettingsBridge, which
 * pushes the rest into the logs store (retention), the ai store and
 * backend agent concurrency (concurrent limit), and message-history
 * (LRU cap), and runs the update-on-launch check.
 */
export interface AppSettings {
  /** Seconds between repeat alerts for the same metric. */
  readonly alertCooldownSec: number;
  /** Minutes between automatic session snapshots. */
  readonly snapshotIntervalMin: number;
  /** Maximum retained log entries before the oldest are evicted. */
  readonly logMaxEntries: number;
  /** Maximum simultaneous AI streams. */
  readonly aiConcurrentLimit: number;
  /** Maximum workers whose chat history is retained (LRU-evicted). */
  readonly historyMaxWorkers: number;
  /** Check for app updates once on launch. */
  readonly updateCheckOnLaunch: boolean;
  /** Also send native OS notifications when an alert fires. */
  readonly nativeAlertNotifications: boolean;
  /** Expose terminal output to screen readers (xterm's `screenReaderMode`). */
  readonly terminalScreenReader: boolean;
}

export const DEFAULT_APP_SETTINGS: AppSettings = {
  alertCooldownSec: 30,
  snapshotIntervalMin: 5,
  logMaxEntries: 10_000,
  aiConcurrentLimit: 3,
  historyMaxWorkers: 50,
  updateCheckOnLaunch: false,
  nativeAlertNotifications: false,
  terminalScreenReader: false,
};

/** Bounds of the Settings page's Streams At Once field; the persisted value is clamped to them. */
export const AI_CONCURRENT_LIMIT_MIN = 1;
export const AI_CONCURRENT_LIMIT_MAX = 10;

/** A whole number clamped to the Settings page's `[min, max]`; anything that is not a finite number becomes `fallback`. */
function boundedInt(min: number, max: number, fallback: number) {
  return z
    .number()
    .transform((n) => Math.round(Math.min(max, Math.max(min, n))))
    .catch(fallback);
}

/**
 * Field by field, so one corrupt or missing field (a settings object
 * written by an older version lacks newer keys) falls back to its own
 * default without discarding the rest. Bounds match the Settings page
 * inputs.
 */
const AppSettingsSchema = z.object({
  alertCooldownSec: boundedInt(5, 600, DEFAULT_APP_SETTINGS.alertCooldownSec),
  snapshotIntervalMin: boundedInt(1, 120, DEFAULT_APP_SETTINGS.snapshotIntervalMin),
  logMaxEntries: boundedInt(100, 100_000, DEFAULT_APP_SETTINGS.logMaxEntries),
  aiConcurrentLimit: boundedInt(
    AI_CONCURRENT_LIMIT_MIN,
    AI_CONCURRENT_LIMIT_MAX,
    DEFAULT_APP_SETTINGS.aiConcurrentLimit,
  ),
  historyMaxWorkers: boundedInt(5, 200, DEFAULT_APP_SETTINGS.historyMaxWorkers),
  updateCheckOnLaunch: z.boolean().catch(DEFAULT_APP_SETTINGS.updateCheckOnLaunch),
  nativeAlertNotifications: z.boolean().catch(DEFAULT_APP_SETTINGS.nativeAlertNotifications),
  terminalScreenReader: z.boolean().catch(DEFAULT_APP_SETTINGS.terminalScreenReader),
});

export const appSettingsAtom = atomWithSettings<AppSettings>(
  "swarm:settings:app",
  DEFAULT_APP_SETTINGS,
  { label: "App Settings", schema: AppSettingsSchema },
);

/** Persisted remappable keyboard shortcuts (see #lib/keybindings). */
export const keybindingsAtom = atomWithSettings<Keybindings>(
  "swarm:settings:keybindings",
  DEFAULT_KEYBINDINGS,
  {
    label: "Keybindings",
    schema: z.object({
      commandPalette: z.string().min(1).catch(DEFAULT_KEYBINDINGS.commandPalette),
      graphToggle: z.string().min(1).catch(DEFAULT_KEYBINDINGS.graphToggle),
      perfOverlay: z.string().min(1).catch(DEFAULT_KEYBINDINGS.perfOverlay),
    }),
  },
);

// ── AI model selection ──────────────────────────────

export const DEFAULT_MODEL: ModelKey = "sonnet";

/**
 * Persisted Anthropic model selection for AI streaming. A persisted key
 * that is no longer in the `#lib/models` catalog falls back to the
 * default instead of reaching the request path.
 */
export const selectedModelAtom = atomWithSettings<ModelKey>("swarm:ai:model", DEFAULT_MODEL, {
  label: "AI Model",
  schema: z.enum(MODEL_KEYS).catch(DEFAULT_MODEL),
});

// ── WebGPU performance ──────────────────────────────

/** Current GPU frame time in milliseconds for the particle system. */
export const gpuFrameTimeAtom = atom(0);

/** Target particle count for the WebGPU compute pipeline. */
export const particleCountAtom = atom(10_000);

// ── Performance overlay ─────────────────────────────

/** Whether the developer performance overlay is visible. */
export const perfOverlayOpenAtom = atom(false);
