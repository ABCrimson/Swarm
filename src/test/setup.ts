import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";

// Explicit, so unmounting does not depend on Testing Library detecting
// a global `afterEach` (vitest.config.ts `globals`).
afterEach(cleanup);

// ── Tauri APIs ──────────────────────────────────────
// jsdom has no Tauri bridge; every module the source imports is stubbed
// here with the members the source actually uses. A test that needs a
// different behavior re-mocks the module (or the #lib wrapper) itself.
//
// Isolation between tests is the unit project's config (vitest.config.ts):
// call history is cleared, spies and global/env stubs are restored before
// every test. The `vi.fn().mockResolvedValue(...)` defaults below are not
// spies, so those restores leave them in place. An override a test sets on
// one of them (mockResolvedValue, mockImplementation) stays for later tests
// in the file, because mockReset is off: reseed it in that file's beforeEach.

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn().mockRejectedValue(new Error("invoke not mocked")),
  // Same probe as the real `isTauri()`: the desktop shell defines
  // `globalThis.isTauri`. A test opts in with `vi.stubGlobal("isTauri", true)`.
  isTauri: () => Boolean(Reflect.get(globalThis, "isTauri")),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn().mockResolvedValue(() => {}),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  ask: vi.fn().mockResolvedValue(false),
  open: vi.fn().mockResolvedValue(null),
  save: vi.fn().mockResolvedValue(null),
}));

vi.mock("@tauri-apps/plugin-fs", () => ({
  readDir: vi.fn().mockResolvedValue([]),
  readTextFile: vi.fn().mockResolvedValue(""),
  stat: vi.fn().mockResolvedValue({}),
  writeTextFile: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@tauri-apps/plugin-store", () => {
  function MockStore() {
    return {
      get: vi.fn().mockResolvedValue(undefined),
      set: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(true),
      entries: vi.fn().mockResolvedValue([]),
      save: vi.fn().mockResolvedValue(undefined),
    };
  }
  return {
    LazyStore: vi.fn(MockStore),
    load: vi.fn(async () => MockStore()),
  };
});

// ── sonner ──────────────────────────────────────────
// Every module imports `toast` from sonner directly, so this one mock covers them all.
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    error: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  }),
  Toaster: () => null,
}));
