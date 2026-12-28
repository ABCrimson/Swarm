// The slider over the traces in real Chromium and WebKit: jsdom has no layout, so
// it cannot see that a step of the slider lies on the sample it reads.

import "#test/browser-styles";
import "#styles/view.css";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { Measures } from "#components/metrics/Measures";
import { SAMPLE_EVERY_MS } from "#lib/samples";
import { useSystemStore } from "#store/system";

let host: HTMLElement;
/** What the page does each second: a polled assertion would run faked timers on. */
let sample = (): void => {};
let root: Root;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const every = globalThis.setInterval;
  vi.spyOn(globalThis, "setInterval").mockImplementation((run: () => void, delay?: number) => {
    if (delay !== SAMPLE_EVERY_MS) return every(run, delay);
    sample = run;
    return every(() => {}, delay);
  });
  useSystemStore.setState(useSystemStore.getInitialState(), true);
  host = document.createElement("div");
  host.style.cssText = "position: fixed; inset-block-start: 0; inset-inline-start: 40px";
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  root.unmount();
  host.remove();
});

const hear = (cpuPercent: number): void =>
  useSystemStore
    .getState()
    .recordSample(
      { cpuPercent, memoryMb: 8000, memoryTotalMb: 16_000, workerCount: 1, tokensPerSec: 0 },
      Date.now(),
    );

it.each([800, 340])("reads the sample under the pointer, %i px wide", async (width) => {
  host.style.width = `${width}px`;
  hear(10);
  flushSync(() => root.render(<Measures />));
  for (const cpu of [20, 30, 40]) {
    vi.setSystemTime(Date.now() + SAMPLE_EVERY_MS);
    hear(cpu);
    flushSync(sample);
  }
  const slider = page.getByRole("slider", { name: "Moment" });
  const cpu = page.getByRole("listitem", { name: "CPU" });
  await expect.element(cpu).toHaveTextContent("CPU40.0%");

  const trace = host.querySelector(".trace")?.getBoundingClientRect();
  const box = slider.element().getBoundingClientRect();
  if (trace === undefined) throw new Error("No trace was drawn");
  // Four samples: the last three of the nineteen steps of a trace.
  const xOf = (index: number) => trace.right - ((3 - index) * trace.width) / 19;
  expect(box.left).toBeCloseTo(xOf(0) - 8, 0);
  expect(box.right).toBeCloseTo(trace.right + 8, 0);

  const over = (index: number) => ({
    position: { x: xOf(index) - box.left, y: trace.top + 4 - box.top },
  });
  await userEvent.hover(slider, over(1));
  await expect.element(cpu).toHaveTextContent("CPU20.0%");
  // The browser's own place for the thumb is the same sample, and a click keeps it.
  await userEvent.click(slider, over(2));
  await expect.element(cpu).toHaveTextContent("CPU30.0%");
  await userEvent.hover(page.getByRole("status"));
  await expect.element(cpu).toHaveTextContent("CPU30.0%");
  await userEvent.keyboard("{Escape}");
  await expect.element(cpu).toHaveTextContent("CPU40.0%");
});
