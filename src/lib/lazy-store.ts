import { toast } from "sonner";
import * as z from "zod";
import { escapeForDisplay, escapePathForDisplay } from "#lib/display-escape";
import { invoke, isTauri, listen } from "#lib/tauri";

// The webview's three store files, one handle per file. Each method is
// one desktop-shell command (`store_get`, `store_set`, `store_delete`,
// `store_entries`, `store_save`; `src-tauri/src/commands/native/store.rs`)
// that names its file from a closed set and never a path: the shell reads
// `swarm-settings.json`, `swarm-snapshots.json` or `swarm-templates.json`
// in the app data directory on first use (swarm-core's `stores` module),
// and there is no store plugin for the webview to reach. The shell writes
// a file atomically 100 ms after its last change, on a blocking thread,
// and at exit when a change is still unsaved. A file that is not a JSON
// object is set aside before the store opens empty, and that or a failed
// write reaches the user as one toast (`swarm://store-problem`).
//
// `swarm-config.json` belongs to the Rust side (`read_config` /
// `write_config`) and is not a store: no command reaches it.
//
// The commands exist only in the desktop shell (`NATIVE_ONLY`), so a
// swarmd-served page and a plain-browser preview have no stores: every
// caller checks `isTauri()` first and falls back (defaults, hidden
// controls), and a call that gets here anyway rejects without sending
// anything: `#lib/tauri`'s `invoke` alone would resolve `undefined` in a
// browser preview, and send the command to swarmd on a served page.

const StoreNameSchema = z.enum(["settings", "snapshots", "templates"]);

/** A store file, by the name the `store_*` commands take. */
export type StoreName = z.infer<typeof StoreNameSchema>;

/** What each file holds, as the user knows it. */
const STORE_LABELS: Readonly<Record<StoreName, string>> = {
  settings: "Settings",
  snapshots: "Snapshots",
  templates: "Templates",
};

/** The shell's `STORE_PROBLEM_EVENT` (`store.rs`) and swarm-core's `StoreProblem` payload (`stores.rs`). */
const STORE_PROBLEM_EVENT = "swarm://store-problem";
const StoreProblemSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("setAside"), store: StoreNameSchema, keptAs: z.string() }),
  z.object({ kind: z.literal("saveFailed"), store: StoreNameSchema, message: z.string() }),
]);

/** Shows the user one toast for a store problem the shell reports, its file name and message escaped (`#lib/display-escape`). */
function reportStoreProblem(payload: unknown): void {
  const parsed = StoreProblemSchema.safeParse(payload);
  if (!parsed.success) {
    console.warn("[lazy-store] Unrecognized store problem:", payload);
    return;
  }
  const problem = parsed.data;
  const label = STORE_LABELS[problem.store];
  if (problem.kind === "setAside") {
    toast.error(`Saved ${label} Could Not Be Read`, {
      id: `store-set-aside-${problem.store}`,
      description: `The Old File Was Kept As ${escapePathForDisplay(problem.keptAs)}; New Changes Start From Empty.`,
    });
  } else {
    toast.error(`Could Not Save ${label}: ${escapeForDisplay(problem.message)}`, {
      id: "store-save-failed",
    });
  }
}

let problemListener: Promise<void> | undefined;

/**
 * Subscribes to the shell's store problems once, and resolves once the
 * subscription stands: the first command can open a file, and a problem
 * found then is sent at once.
 */
function listenForStoreProblems(): Promise<void> {
  problemListener ??= listen<unknown>(STORE_PROBLEM_EVENT, reportStoreProblem).then(
    () => {},
    (err: unknown) => {
      console.warn("[lazy-store] Could not listen for store problems:", err);
    },
  );
  return problemListener;
}

/** swarm-core's `StoreError` (`stores.rs`), as the shell returns it: `{ kind, message }`. */
const StoreErrorSchema = z.object({
  kind: z.enum(["keyTooLong", "entryTooLarge", "fileTooLarge", "io"]),
  message: z.string(),
});

/** Why a store command failed: a bound it would grow past, or `io`. */
type StoreErrorKind = z.infer<typeof StoreErrorSchema>["kind"];

/**
 * A `store_*` command's failure (`name` is `"StoreError"`). Branch on
 * `kind`, never on the wording; `message` is the shell's Title Case
 * sentence, which says what happened and, for a size refusal, what to
 * delete.
 */
class StoreError extends Error {
  readonly kind: StoreErrorKind;

  constructor(kind: StoreErrorKind, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "StoreError";
    this.kind = kind;
  }
}

/**
 * Runs one `store_*` command on the Tauri transport; rejects outside the
 * desktop shell, and with a {@link StoreError} when the shell refuses.
 */
async function storeCommand<T>(command: string, args: Record<string, unknown>): Promise<T> {
  if (!isTauri()) throw new Error("Local Stores Need The Desktop App");
  await listenForStoreProblems();
  try {
    return await invoke<T>(command, args);
  } catch (err) {
    const refusal = StoreErrorSchema.safeParse(err);
    if (!refusal.success) throw err;
    throw new StoreError(refusal.data.kind, refusal.data.message, { cause: err });
  }
}

/**
 * One store file's key-value API. Values are JSON; the shell bounds the
 * key, each entry and the file, and refuses only growth past a bound.
 */
export class NativeStore {
  readonly #name: StoreName;

  constructor(name: StoreName) {
    this.#name = name;
  }

  /** The value stored under `key`, or `undefined` when there is none. `T` is not checked: validate it. */
  async get<T>(key: string): Promise<T | undefined> {
    return (await storeCommand<T | null>("store_get", { store: this.#name, key })) ?? undefined;
  }

  /** Stores `value` under `key`; the shell writes the file 100 ms after its last change. */
  async set(key: string, value: unknown): Promise<void> {
    await storeCommand<null>("store_set", { store: this.#name, key, value });
  }

  /** Removes `key`; `true` when it was present. */
  async delete(key: string): Promise<boolean> {
    return storeCommand<boolean>("store_delete", { store: this.#name, key });
  }

  /** Every `[key, value]` pair in the file. `T` is not checked: validate each value. */
  async entries<T>(): Promise<Array<[key: string, value: T]>> {
    return storeCommand<Array<[string, T]>>("store_entries", { store: this.#name });
  }

  /** Writes the file now; rejects on an I/O error (disk full, an unwritable app data directory). */
  async save(): Promise<void> {
    await storeCommand<null>("store_save", { store: this.#name });
  }
}

/** `swarm-settings.json`: persisted UI preferences (see `#store/persisted`). */
export const settingsStore = new NativeStore("settings");

/** `swarm-snapshots.json`: session snapshots, one `swarm:snapshots:<sessionId>` key per session. */
export const snapshotsStore = new NativeStore("snapshots");

/** `swarm-templates.json`: user-created session templates under `swarm:templates`. */
export const templatesStore = new NativeStore("templates");
