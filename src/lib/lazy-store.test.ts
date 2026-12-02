import { invoke } from "@tauri-apps/api/core";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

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

  it("rejects with a typed StoreError when the shell refuses", async () => {
    const refusal = {
      kind: "fileTooLarge",
      message: "swarm-snapshots.json Would Grow Past 1 GiB, So The Snapshot Was Not Saved.",
    };
    ipc.mockRejectedValueOnce(refusal);

    const error = await snapshotsStore.set("swarm:snapshots:s", []).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({
      name: "StoreError",
      kind: "fileTooLarge",
      message: refusal.message,
      cause: refusal,
    });
  });

  it("passes any other rejection through unchanged", async () => {
    const transport = new Error("IPC Closed");
    ipc.mockRejectedValueOnce(transport);
    await expect(settingsStore.get("k")).rejects.toBe(transport);
    ipc.mockRejectedValueOnce("invalid args `store` for command `store_get`");
    await expect(settingsStore.get("k")).rejects.toBe(
      "invalid args `store` for command `store_get`",
    );
  });
});

describe("#lib/lazy-store store problems", () => {
  /** A fresh module, so its one-time subscription happens in this test; returns its handler. */
  async function subscribe() {
    vi.resetModules();
    vi.stubGlobal("isTauri", true);
    const { listen } = await import("@tauri-apps/api/event");
    const fresh = await vi.importActual<typeof import("#lib/lazy-store")>("#lib/lazy-store");
    vi.mocked(invoke).mockResolvedValue(null);
    await fresh.settingsStore.get("k");
    await fresh.templatesStore.get("k");
    const subscriptions = vi
      .mocked(listen)
      .mock.calls.filter(([event]) => event === "swarm://store-problem");
    expect(subscriptions).toHaveLength(1);
    const handler = subscriptions[0]?.[1];
    if (!handler) throw new Error("no store-problem handler");
    return (payload: unknown) => handler({ event: "swarm://store-problem", id: 1, payload });
  }

  it("subscribes once, before the first command, and toasts a file set aside", async () => {
    const send = await subscribe();

    send({ kind: "setAside", store: "settings", keptAs: "swarm-settings.json.corrupt-1" });

    expect(toast.error).toHaveBeenCalledExactlyOnceWith("Saved Settings Could Not Be Read", {
      id: "store-set-aside-settings",
      description:
        "The Old File Was Kept As swarm-settings.json.corrupt-1; New Changes Start From Empty.",
    });
  });

  it("toasts a failed write under one id, which the next failure replaces", async () => {
    const send = await subscribe();

    send({ kind: "saveFailed", store: "snapshots", message: "No space left on device" });

    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      "Could Not Save Snapshots: No space left on device",
      { id: "store-save-failed" },
    );
  });

  it("spells out invisible characters in the shell's message and file name", async () => {
    const send = await subscribe();

    send({ kind: "saveFailed", store: "settings", message: "Disk \u202EFull\u200B" });
    send({ kind: "setAside", store: "templates", keptAs: "swarm-templates.json\u202E" });

    expect(toast.error).toHaveBeenCalledWith(
      String.raw`Could Not Save Settings: Disk \u202EFull\u200B`,
      { id: "store-save-failed" },
    );
    expect(toast.error).toHaveBeenCalledWith("Saved Templates Could Not Be Read", {
      id: "store-set-aside-templates",
      description: String.raw`The Old File Was Kept As swarm-templates.json\u202E; New Changes Start From Empty.`,
    });
  });

  it("ignores a payload it does not recognize", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const send = await subscribe();

    send({ kind: "somethingElse", store: "settings" });

    expect(toast.error).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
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
    // The shell registers no store plugin, and its `load` would take any path.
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
