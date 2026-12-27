// ── settings-sync ───────────────────────────────────
// Pushes persisted app settings into the non-React (zustand) stores and
// the backend that consume them, and runs the once-on-launch update
// check. `createSettingsSync` subscribes to the jotai store directly
// (`store.sub`), so a settings change never re-renders a component;
// `useSettingsBridge` starts it once at the app root, after
// `appSettingsAtom` is preloaded (#store/persisted), so every value seen
// here is the user's real setting — never a pre-hydration default.
//
// The backend's agent concurrency cap and worker registry cap are the
// settings whose push can fail or hang, so their state is acknowledged:
// see `createAgentConcurrencySync`, `createMaxWorkersSync` and their
// sync atoms. Both syncs live at app lifetime: a page host that hides
// Settings must not be able to cancel a deadline or strand a queue.

import type { getDefaultStore } from "jotai";
import { toast } from "sonner";
import * as z from "zod";
import { createAcknowledgedSync } from "#lib/acknowledged-sync";
import { escapeForDisplay } from "#lib/display-escape";
import {
  checkForUpdates,
  hasCapability,
  hasTransport,
  isTauri,
  readConfig,
  setAgentConcurrency,
  setMaxWorkers,
} from "#lib/tauri";
import { useAiStore } from "#store/ai";
import { useLogStore } from "#store/logs";
import { useMessageHistoryStore } from "#store/message-history";
import {
  AI_CONCURRENT_LIMIT_MAX,
  AI_CONCURRENT_LIMIT_MIN,
  type AppSettings,
  agentConcurrencySyncAtom,
  appSettingsAtom,
  maxWorkersAtom,
  maxWorkersSyncAtom,
} from "#store/ui";

/**
 * What the backend runs with while the `agent_concurrency` config key is
 * unset, or its file is damaged: `AgentSchedulerConfig::default().concurrent_limit` in
 * `crates/swarm-core/src/agent/scheduler.rs`.
 */
const BACKEND_DEFAULT_AGENT_CONCURRENCY = 3;

/** The backend's accepted range (`set_agent_concurrency`), wider than the Settings field's. */
const BackendAgentConcurrency = z.int().min(1).max(16);

/** The backend's accepted range (`MIN_MAX_WORKERS..=MAX_MAX_WORKERS`, worker/registry.rs); a saved value outside it is ignored at startup. */
const BackendMaxWorkers = z.int().min(1).max(256);

/** Identifies the failure toast, so a later push or a late resolve can dismiss it. */
const AGENT_CONCURRENCY_TOAST_ID = "agent-concurrency-sync";

/** Identifies the failure toast, so a later push or a late resolve can dismiss it. */
const MAX_WORKERS_TOAST_ID = "max-workers-sync";

type Store = ReturnType<typeof getDefaultStore>;

/**
 * Owns the acknowledged push of the agent concurrency cap through the
 * shared one-slot sync (`createAcknowledgedSync`, which documents the
 * ordering, rollback and timeout rules) and adds launch reconciliation.
 */
function createAgentConcurrencySync(store: Store) {
  const sync = createAcknowledgedSync({
    initial: store.get(appSettingsAtom).aiConcurrentLimit,
    call: setAgentConcurrency,
    show: (limit) =>
      store.set(appSettingsAtom, (prev) =>
        prev.aiConcurrentLimit === limit ? prev : { ...prev, aiConcurrentLimit: limit },
      ),
    getStatus: () => store.get(agentConcurrencySyncAtom),
    setStatus: (status) => store.set(agentConcurrencySyncAtom, status),
    logPrefix: "useSettingsBridge: setAgentConcurrency",
    failureTitle: "Agent Concurrency Not Applied",
    toastId: AGENT_CONCURRENCY_TOAST_ID,
  });
  let reconciling = false;

  return {
    apply: sync.apply,

    /**
     * Once per launch, when a backend is reachable: shows the cap the
     * backend actually runs with. It is saved there for every window, and
     * what this one kept may be older: the webview's settings file, or the
     * storage of the browser that shows a swarmd page. A backend value the
     * field cannot show (11 to 16) is overwritten by pushing the field's
     * value, so the two never silently disagree.
     */
    async reconcile(): Promise<void> {
      if (reconciling || !hasTransport()) return;
      reconciling = true;
      let backend = BACKEND_DEFAULT_AGENT_CONCURRENCY;
      try {
        backend = (await readConfig("agent_concurrency", BackendAgentConcurrency)) ?? backend;
      } catch (err) {
        console.warn("useSettingsBridge: could not read agent_concurrency", err);
        // From a damaged file ("It Is Not A JSON Object", "It Is Empty": `read_file` in
        // crates/swarm-core/src/config.rs) the backend took no cap either, so the field shows the
        // default, unpushed: a push would replace the file. After any other failure nobody knows.
        if (!String(err).includes(": It Is ")) return;
      }
      // The user already changed the cap while the read was in flight.
      if (sync.touched) return;
      if (backend === store.get(appSettingsAtom).aiConcurrentLimit) {
        sync.acknowledge(backend);
      } else if (backend >= AI_CONCURRENT_LIMIT_MIN && backend <= AI_CONCURRENT_LIMIT_MAX) {
        sync.adopt(backend);
      } else {
        console.warn(
          `useSettingsBridge: backend agent_concurrency ${backend} is outside the Settings range ${AI_CONCURRENT_LIMIT_MIN}-${AI_CONCURRENT_LIMIT_MAX}; pushing the field's value`,
        );
        sync.push(store.get(appSettingsAtom).aiConcurrentLimit);
      }
    },

    cancelTimers: sync.cancelTimers,
  };
}

/**
 * Owns the acknowledged push of the worker registry cap, driven by
 * `maxWorkersAtom` the way the agent sync is driven by the settings
 * field: the Settings page writes the requested cap to the atom, and the
 * sync shows the server's replied value through the same atom. The
 * backend persists `max_workers` itself, so `reconcile` reads the saved
 * cap once instead of pushing the default.
 */
function createMaxWorkersSync(store: Store) {
  const sync = createAcknowledgedSync({
    initial: store.get(maxWorkersAtom),
    call: setMaxWorkers,
    show: (cap) => store.set(maxWorkersAtom, cap),
    getStatus: () => store.get(maxWorkersSyncAtom),
    setStatus: (status) => store.set(maxWorkersSyncAtom, status),
    logPrefix: "useSettingsBridge: setMaxWorkers",
    failureTitle: "Failed To Update Worker Registry Cap",
    toastId: MAX_WORKERS_TOAST_ID,
    onApplied: (applied) => toast.success(`Worker Registry Cap Set To ${applied}`),
  });
  let reconciling = false;

  return {
    apply: sync.apply,

    /** Once per launch, when a backend is reachable: shows the saved cap. */
    async reconcile(): Promise<void> {
      if (reconciling || !hasTransport()) return;
      reconciling = true;
      try {
        const saved = await readConfig("max_workers", BackendMaxWorkers);
        // A cap committed while the read was in flight is newer than the saved one.
        if (saved !== null && !sync.touched) sync.adopt(saved);
      } catch (err) {
        // Unset resolves null; a rejection means the backend could not answer — keep the default.
        console.warn("useSettingsBridge: could not read max_workers", err);
      }
    },

    cancelTimers: sync.cancelTimers,
  };
}

/**
 * One settings sync for one store. `start` pushes the current values once,
 * then follows `appSettingsAtom` and `maxWorkersAtom` with `store.sub`
 * until the returned function runs. The acknowledged syncs, the launch
 * reconciliation and the update check belong to the instance, not to a
 * start, so a stop followed by a start (React StrictMode's remount) neither
 * reconciles nor checks for updates a second time.
 */
export function createSettingsSync(store: Store): { start: () => () => void } {
  const agentConcurrency = createAgentConcurrencySync(store);
  const maxWorkersSync = createMaxWorkersSync(store);
  let updateCheckRan = false;

  // Once per app launch. Quiet on failure: the check fails whenever
  // the endpoint is unreachable or serves no valid manifest (offline,
  // or no release has published latest.json yet), and a check the
  // user did not ask for shouldn't toast an error. Skipped outright
  // where the build or shell cannot update (the swarmd browser page).
  function checkForUpdatesOnce(): void {
    if (
      !store.get(appSettingsAtom).updateCheckOnLaunch ||
      updateCheckRan ||
      !hasCapability("autoUpdate") ||
      !isTauri()
    ) {
      return;
    }
    updateCheckRan = true;

    checkForUpdates()
      .then((result) => {
        if (result.available) {
          toast.info(`Update Available: Version ${escapeForDisplay(result.version ?? "Unknown")}`);
        }
      })
      .catch(() => {});
  }

  return {
    start() {
      // `undefined` before the first pass, so that pass applies every field.
      let seen: AppSettings | undefined;
      let seenCap: number | undefined;

      const onSettings = (): void => {
        const next = store.get(appSettingsAtom);
        const prev = seen;
        seen = next;
        if (next.logMaxEntries !== prev?.logMaxEntries) {
          useLogStore.getState().setMaxEntries(next.logMaxEntries);
        }
        if (next.aiConcurrentLimit !== prev?.aiConcurrentLimit) {
          // Client-side limiter for the webview-direct chat streaming path
          // (`#lib/ai-chat`, through `#store/ai`'s `acquireStreamSlot`): purely
          // in-memory, so it is applied on every run.
          useAiStore.getState().setConcurrentLimit(next.aiConcurrentLimit);

          // Backend agent-turn scheduler cap for the provider-adapter path
          // (`agent_spawn`/`agent_send_turn`). Each push resizes the live
          // scheduler and writes `agent_concurrency` to disk.
          agentConcurrency.apply(next.aiConcurrentLimit);
        }
        if (next.historyMaxWorkers !== prev?.historyMaxWorkers) {
          useMessageHistoryStore.getState().setMaxWorkers(next.historyMaxWorkers);
        }
        if (next.updateCheckOnLaunch !== prev?.updateCheckOnLaunch) checkForUpdatesOnce();
      };

      const onMaxWorkers = (): void => {
        const next = store.get(maxWorkersAtom);
        if (next === seenCap) return;
        seenCap = next;
        maxWorkersSync.apply(next);
      };

      onSettings();
      onMaxWorkers();
      void agentConcurrency.reconcile();
      void maxWorkersSync.reconcile();
      const unsubSettings = store.sub(appSettingsAtom, onSettings);
      const unsubMaxWorkers = store.sub(maxWorkersAtom, onMaxWorkers);

      return () => {
        unsubSettings();
        unsubMaxWorkers();
        agentConcurrency.cancelTimers();
        maxWorkersSync.cancelTimers();
      };
    },
  };
}
