import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";

const stores = vi.hoisted(() => {
  const fakeStore = () => ({
    entries: vi.fn(async (): Promise<Array<[string, unknown]>> => []),
    delete: vi.fn(async (_key: string) => true),
  });
  return {
    settingsStore: fakeStore(),
    snapshotsStore: fakeStore(),
    templatesStore: fakeStore(),
  };
});
const persisted = vi.hoisted(() => ({
  removePersistedSetting: vi.fn(async (_key: string) => {}),
}));

vi.mock(import("#lib/tauri"), () => ({ isTauri: () => true }));
// String form: the fake is a partial NativeStore, which the typed overload rejects.
vi.mock("#lib/lazy-store", () => stores);
vi.mock(import("#store/persisted"), async () => {
  const z = await import("zod");
  return {
    persistedSettings: new Map([
      ["swarm:ui:paneSizes", { label: "Pane Sizes", schema: z.object({ main: z.number() }) }],
    ]),
    removePersistedSetting: persisted.removePersistedSetting,
  };
});

import { invoke } from "@tauri-apps/api/core";
import { validateStoreData } from "#lib/store-integrity";

const SESSION = "11111111-1111-4111-8111-111111111111";
const validSnapshot = {
  id: "22222222-2222-4222-8222-222222222222",
  sessionId: SESSION,
  timestamp: "2026-09-23T12:00:00Z",
  data: {},
};

describe("validateStoreData", () => {
  beforeEach(() => {
    for (const store of Object.values(stores)) store.entries.mockResolvedValue([]);
  });

  it("keeps a template array that holds an invalid entry", async () => {
    stores.templatesStore.entries.mockResolvedValue([["swarm:templates", [{ id: "nope" }]]]);

    const results = await validateStoreData();

    expect(results).toStrictEqual([
      { file: "swarm-templates.json", key: "swarm:templates", valid: true },
    ]);
    expect(stores.templatesStore.delete).not.toHaveBeenCalled();
  });

  it("keeps a session's snapshots when one entry among them is invalid", async () => {
    const key = `swarm:snapshots:${SESSION}`;
    stores.snapshotsStore.entries.mockResolvedValue([[key, [validSnapshot, { id: "nope" }]]]);

    const results = await validateStoreData();

    expect(results).toStrictEqual([{ file: "swarm-snapshots.json", key, valid: true }]);
    expect(stores.snapshotsStore.delete).not.toHaveBeenCalled();
  });

  it("reaches the files only through the three store handles, never with a command of its own", async () => {
    await validateStoreData();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("deletes only the invalid keys, leaves valid and unknown keys alone, and toasts once", async () => {
    stores.settingsStore.entries.mockResolvedValue([
      ["swarm:ui:paneSizes", { main: "wide" }],
      ["swarm:tools:custom", []],
      ["swarm:ui:theme", { legacy: true }],
    ]);
    stores.snapshotsStore.entries.mockResolvedValue([
      [`swarm:snapshots:${SESSION}`, [validSnapshot]],
      ["swarm:snapshots:broken", "not-an-array"],
    ]);
    stores.templatesStore.entries.mockResolvedValue([["swarm:templates", "not-an-array"]]);
    using warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const results = await validateStoreData();

    expect(results.map(({ file, key, valid }) => [file, key, valid])).toStrictEqual([
      ["swarm-settings.json", "swarm:ui:paneSizes", false],
      ["swarm-settings.json", "swarm:tools:custom", true],
      ["swarm-snapshots.json", `swarm:snapshots:${SESSION}`, true],
      ["swarm-snapshots.json", "swarm:snapshots:broken", false],
      ["swarm-templates.json", "swarm:templates", false],
    ]);
    expect(persisted.removePersistedSetting).toHaveBeenCalledExactlyOnceWith("swarm:ui:paneSizes");
    expect(stores.settingsStore.delete).not.toHaveBeenCalled();
    expect(stores.snapshotsStore.delete).toHaveBeenCalledExactlyOnceWith("swarm:snapshots:broken");
    expect(stores.templatesStore.delete).toHaveBeenCalledExactlyOnceWith("swarm:templates");
    expect(toast.warning).toHaveBeenCalledExactlyOnceWith(
      "Some Saved Data Was Corrupted And Has Been Reset.",
      { description: "Pane Sizes, Session Snapshots, Session Templates" },
    );
    expect(warn).toHaveBeenCalledOnce();
  });

  it("reports a settings key whose delete failed, and does not toast a reset", async () => {
    stores.settingsStore.entries.mockResolvedValue([["swarm:ui:paneSizes", { main: "wide" }]]);
    persisted.removePersistedSetting.mockRejectedValueOnce(new Error("locked"));

    const results = await validateStoreData();

    expect(results[0]?.error).toBe("Invalid data could not be deleted: locked");
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it("stays quiet when everything is valid", async () => {
    stores.snapshotsStore.entries.mockResolvedValue([[`swarm:snapshots:${SESSION}`, []]]);

    const results = await validateStoreData();

    expect(results).toStrictEqual([
      { file: "swarm-snapshots.json", key: `swarm:snapshots:${SESSION}`, valid: true },
    ]);
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it("reports an unreadable file and still checks the others", async () => {
    stores.settingsStore.entries.mockRejectedValue(new Error("EACCES"));
    stores.templatesStore.entries.mockResolvedValue([["swarm:templates", []]]);
    using _warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const results = await validateStoreData();

    expect(results).toStrictEqual([
      {
        file: "swarm-settings.json",
        key: "*",
        valid: false,
        error: "Store read failed: EACCES",
      },
      { file: "swarm-templates.json", key: "swarm:templates", valid: true },
    ]);
  });

  it("records a failed delete per key and keeps validating the later keys", async () => {
    stores.snapshotsStore.entries.mockResolvedValue([
      ["swarm:snapshots:a", "not-an-array"],
      ["swarm:snapshots:b", "not-an-array"],
    ]);
    stores.snapshotsStore.delete.mockRejectedValueOnce(new Error("disk full"));
    using _warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const results = await validateStoreData();

    expect(results.map(({ key, valid }) => [key, valid])).toStrictEqual([
      ["swarm:snapshots:a", false],
      ["swarm:snapshots:b", false],
    ]);
    expect(results[0]?.error).toBe("Invalid data could not be deleted: disk full");
    expect(results[1]?.error).toMatch(/^Invalid data was deleted: /);
    expect(stores.snapshotsStore.delete).toHaveBeenCalledTimes(2);
  });
});
