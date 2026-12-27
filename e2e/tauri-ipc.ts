import type { Page } from "@playwright/test";

/**
 * A stand-in for the desktop shell's IPC bridge, installed before any app
 * code runs. `@tauri-apps/api` reaches the shell only through
 * `window.__TAURI_INTERNALS__` (`invoke`, `transformCallback`) and
 * `isTauri()` reads `globalThis.isTauri`, so defining them makes the
 * production bundle take its desktop path unchanged: `tauriTransport`,
 * `connectEventBus` listening on `swarm://events` through
 * `plugin:event|listen`, every command through `invoke`. Nothing in `src/`
 * knows it is under test.
 *
 * Commands answer from {@link IpcScript} layered over a fresh backend
 * (`FRESH_BACKEND`); any other command resolves `null`. `list_workers` also
 * names each worker that an emitted event spawned, until one kills it, as
 * the backend's registry does. Events are
 * delivered with {@link emitEvents} in the Rust `DomainEvent` envelope,
 * the frames the shell emits, and reach listeners as Tauri's
 * `{ event, id, payload }` callback argument.
 */
export interface IpcScript {
  /** Fixed results per command name. */
  readonly replies?: Readonly<Record<string, unknown>>;
  /**
   * `read_config` results per config key (`swarm-config.json`, or the keychain for the API key).
   * What the page writes takes their place, also after a reload.
   */
  readonly config?: Readonly<Record<string, unknown>>;
  /** The persisted events `events_since` pages through, in seq order; what is emitted later joins them. */
  readonly log?: readonly DomainEventFrame[];
}

/** The Rust `DomainEvent` envelope (`#lib/event-bus`'s `DomainEventSchema`). */
export interface DomainEventFrame {
  readonly seq: number;
  readonly ts: number;
  readonly type: string;
  readonly payload: Record<string, unknown>;
  readonly originWorker?: string | undefined;
  readonly causeSeq?: number | undefined;
}

/**
 * A fresh backend: no workers, no sessions and no startup notices. The store
 * files (`store_set`, `store_delete`, `store_entries`) begin empty and keep
 * what the page writes, also after a reload; `store_get` falls through to
 * `null`, a missing key. `events_since` answers from {@link IpcScript.log}.
 */
const FRESH_BACKEND: Readonly<Record<string, unknown>> = {
  list_workers: [],
  list_sessions: [],
  startup_notices: [],
};

/** `PAGE_LIMIT` in `crates/swarm-core/src/commands/orchestration.rs`: the most rows one `events_since` returns. */
const PAGE_LIMIT = 5000;

/** What the init script leaves on `window` for the spec side. */
interface IpcProbe {
  readonly calls: Array<{ cmd: string; args: unknown }>;
  emit(event: string, payload: unknown): void;
  /** Whether the app listens on `event`. */
  isHeard(event: string): boolean;
}

declare global {
  interface Window {
    __swarmIpc?: IpcProbe;
  }
}

/** Installs the bridge on every document the page loads; call before `page.goto`. */
export async function installTauriIpc(page: Page, script: IpcScript = {}): Promise<void> {
  await page.addInitScript(
    ({ replies, config, log, pageLimit }) => {
      type Callback = (data: unknown) => void;
      const callbacks = new Map<number, Callback>();
      const listeners = new Map<string, Set<number>>();
      const calls: IpcProbe["calls"] = [];
      const written = [...log];
      const KEPT = "swarm-e2e-config";
      const kept: Record<string, unknown> = JSON.parse(sessionStorage.getItem(KEPT) ?? "{}");
      const STORES = "swarm-e2e-stores";
      const stores: Record<string, Record<string, unknown>> = JSON.parse(
        sessionStorage.getItem(STORES) ?? "{}",
      );
      const spawned = new Map<unknown, unknown>();
      let nextId = 1;

      const unregisterCallback = (id: number): void => {
        callbacks.delete(id);
        for (const ids of listeners.values()) ids.delete(id);
      };

      const invoke = async (cmd: string, args: Record<string, unknown> = {}): Promise<unknown> => {
        calls.push({ cmd, args });
        switch (cmd) {
          case "plugin:event|listen": {
            const { event: eventName, handler: callbackId } = args;
            const event = String(eventName);
            const handler = Number(callbackId);
            const ids = listeners.get(event) ?? new Set<number>();
            listeners.set(event, ids.add(handler));
            return handler;
          }
          case "plugin:event|unlisten": {
            const { eventId } = args;
            unregisterCallback(Number(eventId));
            return null;
          }
          case "read_config": {
            const { key } = args;
            return structuredClone(kept[String(key)] ?? config[String(key)] ?? null);
          }
          case "write_config": {
            const { key, value } = args;
            kept[String(key)] = structuredClone(value);
            sessionStorage.setItem(KEPT, JSON.stringify(kept));
            return null;
          }
          case "store_entries": {
            const { store } = args;
            return structuredClone(Object.entries(stores[String(store)] ?? {}));
          }
          case "store_set":
          case "store_delete": {
            const { store, key, value } = args;
            const { [String(key)]: _, ...rest } = stores[String(store)] ?? {};
            stores[String(store)] =
              cmd === "store_set" ? { ...rest, [String(key)]: structuredClone(value) } : rest;
            sessionStorage.setItem(STORES, JSON.stringify(stores));
            return cmd === "store_set" ? null : true;
          }
          case "events_since": {
            const { afterSeq = 0, limit = pageLimit } = args;
            const after = written.filter(({ seq }) => seq > Number(afterSeq));
            return structuredClone(after.slice(0, Math.min(Number(limit), pageLimit)));
          }
          case "list_workers": {
            const { list_workers: rows } = replies;
            return structuredClone([...(rows as unknown[]), ...spawned.values()]);
          }
          default:
            return structuredClone(replies[cmd] ?? null);
        }
      };

      Object.assign(window, {
        isTauri: true,
        __TAURI_INTERNALS__: {
          metadata: {
            currentWindow: { label: "main" },
            currentWebview: { windowLabel: "main", label: "main" },
          },
          invoke,
          transformCallback(callback: Callback | undefined, once = false): number {
            const id = nextId++;
            callbacks.set(id, (data) => {
              if (once) unregisterCallback(id);
              callback?.(data);
            });
            return id;
          },
          unregisterCallback,
          runCallback(id: number, data: unknown): void {
            callbacks.get(id)?.(data);
          },
          convertFileSrc: (path: string): string => path,
        },
        __TAURI_EVENT_PLUGIN_INTERNALS__: {
          unregisterListener: (_event: string, id: number): void => unregisterCallback(id),
        },
        __swarmIpc: {
          calls,
          emit(event: string, payload: unknown): void {
            // The backend persists an event before it emits it, but for these (`is_persistent` in
            // `crates/swarm-core/src/orchestration/engine.rs`).
            const frame = payload as DomainEventFrame;
            const { type, ts, payload: about } = frame;
            const { source, workerId, name, pid = null } = about;
            // A Rust `WorkerInfo`, whose `startedAt` is in seconds.
            const row = {
              id: workerId,
              state: "running",
              name,
              pid,
              startedAt: Math.trunc(ts / 1000),
            };
            if (type === "worker_spawned") {
              spawned.set(workerId, { ...row, worktreePath: null, branch: null });
            }
            if (type === "worker_killed") spawned.delete(workerId);
            const passing =
              ["worker_output", "system_metrics", "system_log", "agent_turn_delta"].includes(
                type,
              ) ||
              (type === "worker_input" && source === "terminal");
            if (event === "swarm://events" && !passing) written.push(frame);
            for (const id of listeners.get(event) ?? []) {
              callbacks.get(id)?.({ event, id, payload });
            }
          },
          isHeard: (event: string): boolean =>
            [...(listeners.get(event) ?? [])].some((id) => callbacks.has(id)),
        } satisfies IpcProbe,
      });
    },
    {
      replies: { ...FRESH_BACKEND, ...script.replies },
      config: script.config ?? {},
      log: script.log ?? [],
      pageLimit: PAGE_LIMIT,
    },
  );
}

/** The arguments of every `invoke` of `cmd` so far, in call order. */
export async function ipcCalls(page: Page, cmd: string): Promise<unknown[]> {
  return page.evaluate(
    (name) => window.__swarmIpc?.calls.filter((call) => call.cmd === name).map((c) => c.args) ?? [],
    cmd,
  );
}

/**
 * Delivers `events` on `swarm://events`, in order, in one task (as one IPC batch would), once the
 * app listens there. The page's heading can be on screen before that, and what nobody hears is
 * lost, but for a worker's spawn, which `list_workers` still tells.
 */
export async function emitEvents(page: Page, events: readonly DomainEventFrame[]): Promise<void> {
  await page.waitForFunction(() => window.__swarmIpc?.isHeard("swarm://events"));
  await page.evaluate((frames) => {
    for (const frame of frames) window.__swarmIpc?.emit("swarm://events", frame);
  }, events);
}
