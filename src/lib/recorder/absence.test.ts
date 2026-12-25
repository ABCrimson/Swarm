// The record of when the window was last hidden. The module keeps its state,
// so every case gets a fresh one, as every start of the app does.

import { afterEach, beforeEach, expect, it, vi } from "vitest";

const HOUR = 3_600_000;
const EVENING = Date.UTC(2026, 11, 23, 22, 36);
let stop: (() => void) | undefined;

async function start() {
  vi.resetModules();
  const module = await import("#lib/recorder/absence");
  stop = module.watchAbsence();
  return module;
}

function turn(state: DocumentVisibilityState): void {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  vi.useFakeTimers({ now: EVENING, toFake: ["Date"] });
  localStorage.clear();
  turn("visible");
});

afterEach(() => {
  stop?.();
  stop = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("is not known before the window was ever hidden", async () => {
  expect((await start()).lastAbsence()).toBeNull();
});

it("spans from hiding the window to showing it, and tells its listeners once", async () => {
  const { lastAbsence, onAbsence } = await start();
  const heard = vi.fn();
  onAbsence(heard);
  turn("hidden");
  vi.setSystemTime(EVENING + 8 * HOUR);
  turn("visible");
  turn("visible");
  expect(lastAbsence()).toEqual({ left: EVENING, back: EVENING + 8 * HOUR });
  expect(heard).toHaveBeenCalledOnce();
});

it("does not take a glance at another window for an absence", async () => {
  const { lastAbsence } = await start();
  turn("hidden");
  vi.setSystemTime(EVENING + 8 * HOUR);
  turn("visible");
  const night = lastAbsence();
  turn("hidden");
  vi.setSystemTime(EVENING + 8 * HOUR + 60_000);
  turn("visible");
  expect(lastAbsence()).toBe(night);
});

it("counts a window closed at night and opened in the morning", async () => {
  await start();
  window.dispatchEvent(new Event("pagehide"));
  stop?.();
  vi.setSystemTime(EVENING + 8 * HOUR);
  const { lastAbsence } = await start();
  expect(lastAbsence()).toEqual({ left: EVENING, back: EVENING + 8 * HOUR });
});

it("still knows the last absence after a reload", async () => {
  await start();
  turn("hidden");
  vi.setSystemTime(EVENING + 8 * HOUR);
  turn("visible");
  const { lastAbsence } = await start();
  expect(lastAbsence()).toEqual({ left: EVENING, back: EVENING + 8 * HOUR });
});

it.each(["not json", '{"hidden":"yesterday"}', "[]"])(
  "ignores a record that holds %s",
  async (raw) => {
    localStorage.setItem("swarm.recorder.absence", raw);
    expect((await start()).lastAbsence()).toBeNull();
  },
);
