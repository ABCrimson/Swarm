import { invoke } from "@tauri-apps/api/core";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The setup file stubs this module with empty stores; this suite tests
// the real seam over the `invoke` stub, which `#lib/tauri`'s Tauri
// transport forwards to.
const { NativeStore, settingsStore, snapshotsStore, templatesStore } =
  await vi.importActual<typeof import("#lib/lazy-store")>("#lib/lazy-store");

// Every source module, as text (Vite's raw import).
const sources = import.meta.glob<string>(["/src/**/*.{ts,tsx}", "!/src/**/*.test.{ts,tsx}"], {
  query: "?raw",
  import: "default",
  eager: true,
});

const ipc = vi.mocked(invoke);

describe("#lib/lazy-store in the desktop shell", () => {
  beforeEach(() => {
    vi.stubGlobal("isTauri", true);
    ipc.mockReset().mockResolvedValue(null);
  });

  it("names each store file by its closed-set name, never a path", async () => {
    for (const store of [settingsStore, snapshotsStore, templatesStore]) await store.entries();

    expect(ipc.mock.calls).toStrictEqual([
      ["store_entries", { store: "settings" }],
      ["store_entries", { store: "snapshots" }],
      ["store_entries", { store: "templates" }],
    ]);
  });

  it("runs one store command per method, with the shell's argument names", async () => {
    const store = new NativeStore("templates");
    ipc.mockResolvedValueOnce([{ id: "t" }]).mockResolvedValueOnce(null);
    expect(await store.get("swarm:templates")).toStrictEqual([{ id: "t" }]);
    expect(await store.get("missing")).toBeUndefined();

    ipc.mockResolvedValueOnce(null);
    await store.set("swarm:templates", []);
    ipc.mockResolvedValueOnce(true);
    expect(await store.delete("swarm:templates")).toBe(true);
    ipc.mockResolvedValueOnce([["swarm:templates", []]]);
    expect(await store.entries()).toStrictEqual([["swarm:templates", []]]);
    ipc.mockResolvedValueOnce(null);
    await store.save();

    expect(ipc.mock.calls).toStrictEqual([
      ["store_get", { store: "templates", key: "swarm:templates" }],
      ["store_get", { store: "templates", key: "missing" }],
      ["store_set", { store: "templates", key: "swarm:templates", value: [] }],
      ["store_delete", { store: "templates", key: "swarm:templates" }],
      ["store_entries", { store: "templates" }],
      ["store_save", { store: "templates" }],
    ]);
  });

  it("rejects with the shell's error, such as a write over the size bound", async () => {
    ipc.mockRejectedValueOnce("A Store Key Is At Most 256 Bytes.");
    await expect(settingsStore.set("k".repeat(257), 1)).rejects.toBe(
      "A Store Key Is At Most 256 Bytes.",
    );
  });
});

describe("#lib/lazy-store without the Tauri bridge (a swarmd-served page, a browser preview)", () => {
  beforeEach(() => {
    ipc.mockReset().mockResolvedValue(null);
  });

  it("rejects every method without sending a command", async () => {
    const calls = [
      settingsStore.get("k"),
      settingsStore.set("k", 1),
      snapshotsStore.delete("k"),
      templatesStore.entries(),
      settingsStore.save(),
    ];
    for (const call of calls) {
      await expect(call).rejects.toThrow("Local Stores Need The Desktop App");
    }
    expect(ipc).not.toHaveBeenCalled();
  });
});

describe("store access in the sources", () => {
  it("no module reaches tauri-plugin-store from the webview", () => {
    // Its `load` takes any path; the capability grants none of its commands.
    const plugin = /@tauri-apps\/plugin-store|plugin:store\|/;
    const offenders = Object.entries(sources)
      .filter(([, text]) => plugin.test(text))
      .map(([path]) => path);

    expect(Object.keys(sources).length).toBeGreaterThan(50);
    expect(offenders).toStrictEqual([]);
  });

  it("only #lib/lazy-store runs a store command", () => {
    const command = /["'`]store_(?:get|set|delete|entries|save)["'`]/;
    const runners = Object.entries(sources)
      .filter(([, text]) => command.test(text))
      .map(([path]) => path);

    expect(runners).toStrictEqual(["/src/lib/lazy-store.ts"]);
  });
});
