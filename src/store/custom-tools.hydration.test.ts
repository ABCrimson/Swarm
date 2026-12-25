// A settings file that cannot be read at launch must not cost the user the
// tools it holds: a save replaces the whole stored list, so it waits for a
// read that succeeds, and writes reach the shell in mutation order.

import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CustomToolDef } from "#lib/custom-tools";

const { get, set, save } = vi.hoisted(() => ({
  get: vi.fn<(key: string) => Promise<unknown>>(),
  set: vi.fn<(key: string, value: unknown) => Promise<void>>(),
  save: vi.fn<() => Promise<void>>(),
}));

vi.mock(import("#lib/tauri"), async (importOriginal) => ({
  ...(await importOriginal<typeof import("#lib/tauri")>()),
  isTauri: () => true,
}));
// String form: the fake is a partial NativeStore, which the typed overload rejects.
vi.mock("#lib/lazy-store", () => ({ settingsStore: { get, set, save } }));

const tool = (id: string): CustomToolDef => ({
  id,
  name: `tool_${id}`,
  description: "",
  params: [],
  script: "return 1;",
});

/** A fresh store module: it reads the settings store when it is imported. */
async function launch() {
  vi.resetModules();
  const { customToolsReady, useCustomToolsStore } = await import("#store/custom-tools");
  await customToolsReady();
  return useCustomToolsStore;
}

describe("custom tools store", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    get.mockReset().mockResolvedValue([tool("old")]);
    set.mockReset().mockResolvedValue();
    save.mockReset().mockResolvedValue();
  });

  it("refuses a save until the stored list has been read, then adds to it", async () => {
    get.mockRejectedValueOnce(new Error("locked at launch"));
    get.mockRejectedValueOnce(new Error("still\u202Elocked"));
    const store = await launch();

    await expect(store.getState().saveTool(tool("new"))).resolves.toBe(false);
    expect(set).not.toHaveBeenCalled();
    expect(store.getState().customTools).toEqual([]);
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      "Custom Tools Could Not Be Read, So Nothing Was Changed",
      {
        description: String.raw`still\u202Elocked`,
        action: { label: "Try Again", onClick: expect.any(Function) },
      },
    );

    await expect(store.getState().saveTool(tool("new"))).resolves.toBe(true);
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(set).toHaveBeenCalledExactlyOnceWith("swarm:tools:custom", [tool("old"), tool("new")]);
  });

  it("starts a write only after the one before it has finished", async () => {
    const store = await launch();
    const first = Promise.withResolvers<void>();
    set.mockReturnValueOnce(first.promise);

    await store.getState().saveTool(tool("a"));
    await store.getState().saveTool(tool("b"));
    await vi.waitFor(() => expect(set).toHaveBeenCalledOnce());

    first.resolve();
    await vi.waitFor(() => expect(set).toHaveBeenCalledTimes(2));
    expect(set.mock.lastCall?.[1]).toEqual([tool("old"), tool("a"), tool("b")]);
  });

  it("toasts a write the shell refuses, and still runs the next one", async () => {
    const store = await launch();
    set.mockRejectedValueOnce(new Error("Too Large\u202E"));

    await store.getState().saveTool(tool("a"));
    await store.getState().saveTool(tool("b"));

    await vi.waitFor(() => expect(set).toHaveBeenCalledTimes(2));
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      String.raw`Could Not Save Custom Tools: Too Large\u202E`,
      { id: "store-save-failed" },
    );
  });
});
