// The metrics charts' mono text in real Chromium and WebKit (vitest.config.ts,
// project `browser`). CHART_THEME sets `fontFamily: "var(--font-mono)"` inline
// on the tick text and the tooltip, where neither the `font-mono` utility nor
// preflight reaches, so the calt-off token reaches them through the
// `.recharts-wrapper` rule in tokens.css, inherited. This suite renders a real
// chart in ChartPanel (which installs CHART_THEME) with the app's stylesheets
// (`#test/browser-styles`) and reads the computed `font-feature-settings` on an
// axis tick and on the tooltip, which `defaultIndex` keeps open, and the
// computed `fill` of every tick label, which Recharts writes inline in the axis
// stroke and tokens.css overrides. It also reads a series' computed stroke,
// whose token Recharts writes into the SVG presentation attribute, and hovers
// the system chart, whose tooltip must round the raw floats the backend
// measures.

import "#test/browser-styles";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { Line, LineChart, Tooltip, XAxis, YAxis } from "recharts";
import { afterEach, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { userEvent } from "vitest/browser";
import { ChartPanel } from "#components/metrics/ChartPanel";
import { MetricsChart } from "#components/metrics/MetricsChart";
import { METRIC_COLOR } from "#lib/chart-theme";
import { ensureTemporal } from "#lib/polyfills";
import { useSystemStore } from "#store/system";

const DATA = [
  { time: 1, cpu: 10 },
  { time: 2, cpu: 40 },
  { time: 3, cpu: 25 },
];

let root: Root | undefined;
let host: HTMLElement | undefined;

afterEach(() => {
  root?.unmount();
  root = undefined;
  host?.remove();
  host = undefined;
});

// MetricsChart formats its times with Temporal, which an engine may lack (the
// app installs the same polyfill in src/boot.ts).
beforeAll(ensureTemporal);

const CPU_CHART = (
  <ChartPanel title="CPU Usage" sampleCount={DATA.length}>
    <LineChart responsive width="100%" height="100%" data={DATA}>
      <XAxis dataKey="time" />
      <YAxis />
      <Tooltip defaultIndex={1} />
      <Line dataKey="cpu" stroke={METRIC_COLOR.cpu} isAnimationActive={false} />
    </LineChart>
  </ChartPanel>
);

function mount(chart: React.ReactElement = CPU_CHART): HTMLElement {
  host = document.createElement("div");
  host.style.cssText =
    "position: fixed; inset-block-start: 0; inset-inline-start: 0; inline-size: 480px; block-size: 280px";
  document.body.append(host);
  root = createRoot(host);
  const mounted = root;
  flushSync(() => {
    mounted.render(chart);
  });
  return host;
}

describe("chart mono text", () => {
  it("turns calt off on an axis tick and in the tooltip", async () => {
    const chart = mount();
    await expect
      .poll(() => chart.querySelector(".recharts-cartesian-axis-tick-value"))
      .not.toBeNull();
    const tick = chart.querySelector(".recharts-cartesian-axis-tick-value");
    expect(tick && getComputedStyle(tick).fontFamily).toContain("JetBrains Mono Variable");
    expect(tick && getComputedStyle(tick).fontFeatureSettings).toContain('"calt" 0');

    await expect.poll(() => chart.querySelector(".recharts-default-tooltip")).not.toBeNull();
    const tooltip = chart.querySelector(".recharts-default-tooltip");
    expect(tooltip && getComputedStyle(tooltip).fontFamily).toContain("JetBrains Mono Variable");
    expect(tooltip && getComputedStyle(tooltip).fontFeatureSettings).toContain('"calt" 0');
  });

  it("paints the tick labels in fg-dim, not in the axis line colour", async () => {
    const chart = mount();
    await expect
      .poll(() => chart.querySelectorAll(".recharts-cartesian-axis-tick-value").length)
      .toBeGreaterThan(0);
    const reference = document.createElementNS("http://www.w3.org/2000/svg", "text");
    reference.style.fill = "var(--color-fg-dim)";
    chart.querySelector("svg")?.append(reference);
    const fgDim = getComputedStyle(reference).fill;
    reference.remove();
    const line = chart.querySelector(".recharts-cartesian-axis-line");
    expect(line && getComputedStyle(line).stroke).not.toBe(fgDim);
    for (const tick of chart.querySelectorAll(".recharts-cartesian-axis-tick-value")) {
      expect(getComputedStyle(tick).fill).toBe(fgDim);
    }
  });
});

describe("chart series colour", () => {
  it("resolves a token written into the stroke presentation attribute", async () => {
    const chart = mount();
    await expect.poll(() => chart.querySelector(".recharts-line-curve")).not.toBeNull();
    const line = chart.querySelector(".recharts-line-curve");
    const reference = document.createElementNS("http://www.w3.org/2000/svg", "path");
    reference.style.stroke = "var(--color-plasma)";
    chart.querySelector("svg")?.append(reference);
    const plasma = getComputedStyle(reference).stroke;
    reference.remove();

    expect(line?.getAttribute("stroke")).toBe("var(--color-plasma)");
    expect(plasma).not.toBe("none");
    expect(line && getComputedStyle(line).stroke).toBe(plasma);
  });
});

describe("chart tooltip values", () => {
  it("rounds CPU and memory to one decimal and keeps workers whole", async () => {
    useSystemStore.setState(useSystemStore.getInitialState(), true);
    onTestFinished(() => useSystemStore.setState(useSystemStore.getInitialState(), true));
    for (const time of [1000, 2000, 3000]) {
      useSystemStore.getState().recordSample(
        {
          cpuPercent: Math.fround(12.345678),
          memoryMb: 333,
          memoryTotalMb: 1024,
          workerCount: 3,
          tokensPerSec: 0,
        },
        time,
      );
    }
    const chart = mount(<MetricsChart />);
    await expect.poll(() => chart.querySelector(".recharts-line-curve")).not.toBeNull();

    const surface = chart.querySelector(".recharts-wrapper");
    if (surface === null) throw new Error("no chart to hover");
    await userEvent.hover(surface);

    const values = () =>
      [...chart.querySelectorAll(".recharts-tooltip-item")].map((item) => item.textContent);
    await expect.poll(values).toEqual(["CPU % : 12.3%", "Memory % : 32.5%", "Workers : 3"]);
  });
});
