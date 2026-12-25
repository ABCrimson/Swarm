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
  vi.useFakeTimers({ now: EVENING, toFake: ["Date", "setInterval", "clearInterval"] });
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
  vi.setSystemTime(EVENING + 10_000);
  window.dispatchEvent(new Event("pagehide"));
  stop?.();
  vi.setSystemTime(EVENING + 8 * HOUR);
  const { lastAbsence } = await start();
  expect(lastAbsence()).toEqual({ left: EVENING + 10_000, back: EVENING + 8 * HOUR });
});

it("counts from the last note when the window closes without a word", async () => {
  await start();
  vi.advanceTimersByTime(HOUR);
  stop?.();
  vi.setSystemTime(EVENING + 9 * HOUR);
  const { lastAbsence } = await start();
  expect(lastAbsence()).toEqual({ left: EVENING + HOUR, back: EVENING + 9 * HOUR });
});

it("counts from hiding, not from closing, when a hidden window is closed", async () => {
  await start();
  turn("hidden");
  vi.advanceTimersByTime(7 * HOUR);
  window.dispatchEvent(new Event("pagehide"));
  stop?.();
  vi.setSystemTime(EVENING + 8 * HOUR);
  turn("visible");
  const { lastAbsence } = await start();
  expect(lastAbsence()).toEqual({ left: EVENING, back: EVENING + 8 * HOUR });
});

it("counts the time the machine slept with the window open", async () => {
  const { lastAbsence } = await start();
  vi.setSystemTime(EVENING + 8 * HOUR);
  vi.advanceTimersByTime(30_000);
  expect(lastAbsence()).toEqual({ left: EVENING, back: EVENING + 8 * HOUR + 30_000 });
});

it("takes a window that Windows has parked for a hidden one", async () => {
  const { lastAbsence } = await start();
  const place = (at: number) => {
    vi.spyOn(window, "screenX", "get").mockReturnValue(at);
    vi.spyOn(window, "screenY", "get").mockReturnValue(at);
  };
  // The focus goes first, then the window; the page stays "visible".
  vi.setSystemTime(EVENING + 5000);
  window.dispatchEvent(new Event("blur"));
  place(-21_333);
  vi.advanceTimersByTime(8 * HOUR);
  expect(lastAbsence()).toBeNull();
  place(40);
  window.dispatchEvent(new Event("focus"));
  expect(lastAbsence()).toEqual({ left: EVENING + 5000, back: EVENING + 5000 + 8 * HOUR });
});

it("still knows the last absence after a reload", async () => {
  await start();
  turn("hidden");
  vi.setSystemTime(EVENING + 8 * HOUR);
  turn("visible");
  const { lastAbsence } = await start();
  expect(lastAbsence()).toEqual({ left: EVENING, back: EVENING + 8 * HOUR });
});

it.each(["not json", '{"seen":"yesterday"}', "[]"])(
  "ignores a record that holds %s",
  async (raw) => {
    localStorage.setItem("swarm.recorder.absence", raw);
    expect((await start()).lastAbsence()).toBeNull();
  },
);
