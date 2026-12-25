/**
 * Persisted registry of user-authored tools from the Tools page builder.
 * Loads once from the Tauri settings store, at module load; every
 * mutation writes the whole list back, so none runs before the stored
 * list has been read. Consumed by the Tools page
 * (display/edit) and the AI request path (`#lib/tools`: schemas sent to
 * Claude, execution on `tool_use`).
 *
 * @module custom-tools-store
 */

import { toast } from "sonner";
import { create } from "zustand";
import { type CustomToolDef, parsePersistedCustomTools } from "#lib/custom-tools";
import { escapeForDisplay } from "#lib/display-escape";
import { errorMessage } from "#lib/is-error";
import { settingsStore } from "#lib/lazy-store";
import { isTauri } from "#lib/tauri";

const STORE_KEY = "swarm:tools:custom";

interface CustomToolsState {
  readonly customTools: readonly CustomToolDef[];
}

interface CustomToolsActions {
  /**
   * Inserts a tool, or replaces the one with the same `id`. Resolves
   * `true` once the list holds it, `false` when the stored list could not
   * be read and nothing changed (a toast says so and offers a retry).
   * Never rejects.
   */
  readonly saveTool: (tool: CustomToolDef) => Promise<boolean>;
  /** Removes a tool; resolves like `saveTool`. */
  readonly deleteTool: (id: string) => Promise<boolean>;
}

/**
 * Writes the whole list to the settings file. Never rejects: a refused or
 * failed write (a size bound, a full disk) is logged and shown as a toast,
 * because the list on screen then differs from the one a restart loads.
 */
async function persist(tools: readonly CustomToolDef[]): Promise<void> {
  if (!isTauri()) return;
  try {
    await settingsStore.set(STORE_KEY, tools);
    await settingsStore.save();
  } catch (err) {
    console.error("[custom-tools] Saving custom tools failed:", err);
    toast.error(`Could Not Save Custom Tools: ${escapeForDisplay(errorMessage(err))}`, {
      // The id `#lib/lazy-store` uses for a failed save, so the two do not stack.
      id: "store-save-failed",
    });
  }
}

export const useCustomToolsStore = create<CustomToolsState & CustomToolsActions>()(() => ({
  customTools: [],

  saveTool(tool) {
    return mutate((tools) =>
      tools.some((t) => t.id === tool.id)
        ? tools.map((t) => (t.id === tool.id ? tool : t))
        : [...tools, tool],
    );
  },

  deleteTool(id) {
    return mutate((tools) => tools.filter((t) => t.id !== id));
  },
}));

/** Whether the store holds the persisted list (or there is none to read, outside Tauri). */
let loaded = false;

/** Reads the persisted list into the store, unless an earlier call did. Rejects when it cannot be read. */
async function load(): Promise<void> {
  if (loaded) return;
  if (isTauri()) {
    // Entries are validated individually — a corrupted or
    // invalid-named entry drops only itself (see parsePersistedCustomTools).
    const customTools = parsePersistedCustomTools(await settingsStore.get<unknown>(STORE_KEY));
    useCustomToolsStore.setState({ customTools });
  }
  loaded = true;
}

/** The load at launch, then every mutation, one at a time. Never rejects. */
let queue: Promise<unknown> = load().catch((err: unknown) => {
  console.error("[custom-tools] Reading custom tools failed:", err);
});

/** The settings writes, in mutation order: the shell runs each command on its own thread. */
let writes: Promise<void> = Promise.resolve();

/**
 * Applies a list transform, then queues the write of the result. The
 * stored list must have been read first, because the write replaces it: a
 * load that failed is tried again here, and while it still fails the
 * mutation changes nothing and resolves `false`.
 */
function mutate(
  next: (tools: readonly CustomToolDef[]) => readonly CustomToolDef[],
): Promise<boolean> {
  const run = queue.then(async () => {
    try {
      await load();
    } catch (err) {
      console.error("[custom-tools] Reading custom tools failed:", err);
      toast.error("Custom Tools Could Not Be Read, So Nothing Was Changed", {
        description: escapeForDisplay(errorMessage(err)),
        action: { label: "Try Again", onClick: () => void mutate(next) },
      });
      return false;
    }
    const tools = next(useCustomToolsStore.getState().customTools);
    useCustomToolsStore.setState({ customTools: tools });
    writes = writes.then(() => persist(tools));
    return true;
  });
  queue = run;
  return run;
}

/** Resolves once the load at launch and every mutation so far have settled (tests await it after mutating). */
export async function customToolsReady(): Promise<void> {
  await queue;
}
