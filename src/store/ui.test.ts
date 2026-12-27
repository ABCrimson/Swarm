import { act, render, screen } from "@testing-library/react";
import { type Atom, createStore, Provider, useAtomValue } from "jotai";
import { createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock(import("#lib/tauri"), () => ({ isTauri: () => true }));
// String form: the fake is a partial NativeStore, which the typed overload rejects.
vi.mock("#lib/lazy-store", () => ({
  settingsStore: { entries: vi.fn(async () => []), set: vi.fn(async () => {}) },
}));

import { resetPersistedSettingsCache } from "#store/persisted";
import {
  agentConcurrencySyncAtom,
  appSettingsAtom,
  classicPageAtom,
  currentPageAtom,
  DEFAULT_APP_SETTINGS,
  keybindingsAtom,
  paneSizesAtom,
  selectedModelAtom,
  sidebarCollapsedAtom,
  themeAtom,
} from "#store/ui";

/** Renders an atom's value as text under an accessible name. */
function Probe({ name, atom }: { readonly name: string; readonly atom: Atom<boolean> }) {
  return createElement("output", { "aria-label": name }, String(useAtomValue(atom)));
}

describe("persisted UI settings", () => {
  beforeEach(() => {
    resetPersistedSettingsCache();
  });

  describe("appSettingsAtom", () => {
    it("clamps out-of-range numbers to the Settings page bounds instead of trusting them", () => {
      resetPersistedSettingsCache([
        [
          "swarm:settings:app",
          { ...DEFAULT_APP_SETTINGS, snapshotIntervalMin: 0, aiConcurrentLimit: 99 },
        ],
      ]);

      const settings = createStore().get(appSettingsAtom);
      expect(settings.snapshotIntervalMin).toBe(1);
      expect(settings.aiConcurrentLimit).toBe(10);
    });

    it("replaces a corrupt field with its own default and keeps the valid fields", () => {
      resetPersistedSettingsCache([
        [
          "swarm:settings:app",
          { snapshotIntervalMin: "5", logMaxEntries: null, alertCooldownSec: 45 },
        ],
      ]);

      expect(createStore().get(appSettingsAtom)).toStrictEqual({
        ...DEFAULT_APP_SETTINGS,
        alertCooldownSec: 45,
      });
    });

    it("fills keys a settings object from an older version lacks", () => {
      resetPersistedSettingsCache([["swarm:settings:app", { alertCooldownSec: 60 }]]);

      expect(createStore().get(appSettingsAtom)).toStrictEqual({
        ...DEFAULT_APP_SETTINGS,
        alertCooldownSec: 60,
      });
    });
  });

  describe("themeAtom", () => {
    it("carries particlesEnabled over from the legacy key and takes the opt-in gpuOverlay default", () => {
      resetPersistedSettingsCache([
        ["swarm:ui:theme", { particlesEnabled: false, gpuOverlay: true }],
      ]);

      expect(createStore().get(themeAtom)).toStrictEqual({
        particlesEnabled: false,
        gpuOverlay: false,
      });
    });

    it("prefers the v2 key when it exists", () => {
      resetPersistedSettingsCache([
        ["swarm:ui:theme", { particlesEnabled: true }],
        ["swarm:ui:theme2", { particlesEnabled: false, gpuOverlay: false }],
      ]);

      expect(createStore().get(themeAtom)).toStrictEqual({
        particlesEnabled: false,
        gpuOverlay: false,
      });
    });
  });

  it("falls back to the default model when the persisted key left the catalog", () => {
    resetPersistedSettingsCache([["swarm:ai:model", "claude-2"]]);
    expect(createStore().get(selectedModelAtom)).toBe("sonnet");
  });

  it("keeps a persisted model that is still in the catalog", () => {
    resetPersistedSettingsCache([["swarm:ai:model", "opus"]]);
    expect(createStore().get(selectedModelAtom)).toBe("opus");
  });

  it("restores a blanked keybinding to its default", () => {
    resetPersistedSettingsCache([
      ["swarm:settings:keybindings", { commandPalette: "", graphToggle: "ctrl+g", perfOverlay: 3 }],
    ]);

    expect(createStore().get(keybindingsAtom)).toStrictEqual({
      commandPalette: "ctrl+k",
      graphToggle: "ctrl+g",
      perfOverlay: "ctrl+shift+p",
    });
  });

  it("keeps the sidebar collapsed across a restart", () => {
    resetPersistedSettingsCache([["swarm:ui:sidebarCollapsed", true]]);
    expect(createStore().get(sidebarCollapsedAtom)).toBe(true);
  });

  it("rejects pane sizes outside 0–100%", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    resetPersistedSettingsCache([["swarm:ui:paneSizes", { main: 160, detail: -60 }]]);

    expect(createStore().get(paneSizesAtom)).toStrictEqual({ main: 60, detail: 40 });
    warn.mockRestore();
  });
});

describe("agentConcurrencySyncAtom", () => {
  it("starts idle in every store, since it only describes this launch's pushes", () => {
    expect(createStore().get(agentConcurrencySyncAtom)).toStrictEqual({ status: "idle" });
  });
});

describe("reducedMotionAtom", () => {
  /** A controllable `matchMedia` result: flip `matches`, then `emit` to notify listeners. */
  function stubReducedMotion(initial: boolean) {
    const listeners = new Set<(e: MediaQueryListEvent) => void>();
    const query = {
      matches: initial,
      addEventListener: (_type: string, fn: (e: MediaQueryListEvent) => void) => listeners.add(fn),
      removeEventListener: (_type: string, fn: (e: MediaQueryListEvent) => void) =>
        listeners.delete(fn),
    };
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => query),
    );
    return {
      query,
      listeners,
      emit: (matches: boolean) => {
        query.matches = matches;
        for (const fn of listeners) fn({ matches } as MediaQueryListEvent);
      },
    };
  }

  async function freshAtom() {
    vi.resetModules();
    return (await import("#store/ui")).reducedMotionAtom;
  }

  it("starts from the OS setting at module load", async () => {
    stubReducedMotion(true);
    expect(createStore().get(await freshAtom())).toBe(true);
  });

  it("every React subscriber sees the synchronous onMount correction (jotai 3.0.1 #3373)", async () => {
    const media = stubReducedMotion(false);
    const atom = await freshAtom();
    media.query.matches = true;

    const store = createStore();
    render(
      createElement(
        Provider,
        { store },
        createElement(Probe, { name: "a", atom }),
        createElement(Probe, { name: "b", atom }),
      ),
    );
    await act(async () => {});

    expect(screen.getByLabelText("a").textContent).toBe("true");
    expect(screen.getByLabelText("b").textContent).toBe("true");
  });

  it("follows OS changes while subscribed and detaches its listener on unmount", async () => {
    const media = stubReducedMotion(false);
    const atom = await freshAtom();

    const store = createStore();
    const unsub = store.sub(atom, () => {});
    expect(media.listeners.size).toBe(1);

    media.emit(true);
    expect(store.get(atom)).toBe(true);

    unsub();
    expect(media.listeners.size).toBe(0);
  });
});

describe("the two frames", () => {
  it("keeps the classic view's page while the threads are on screen", () => {
    const store = createStore();
    expect(store.get(currentPageAtom)).toBe("dashboard");
    store.set(currentPageAtom, "recorder");
    store.set(currentPageAtom, "threads");
    expect(store.get(currentPageAtom)).toBe("threads");
    expect(store.get(classicPageAtom)).toBe("recorder");
    store.set(currentPageAtom, "logs");
    expect(store.get(currentPageAtom)).toBe("logs");
  });

  it("opens the frame that was open, in this window", () => {
    const store = createStore();
    store.set(currentPageAtom, "threads");
    // Another window left them.
    localStorage.setItem("swarm:ui:threads", "false");
    expect(createStore().get(currentPageAtom)).toBe("threads");
    store.set(currentPageAtom, "logs");
    expect(createStore().get(currentPageAtom)).toBe("dashboard");
  });
});
