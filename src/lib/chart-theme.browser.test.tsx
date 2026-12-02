// The metrics charts' mono text in real Chromium and WebKit (vitest.config.ts,
// project `browser`). CHART_THEME sets `fontFamily: "var(--font-mono)"` inline
// on the tick text and the tooltip, where neither the `font-mono` utility nor
// preflight reaches, so the calt-off token reaches them through the
// `.recharts-wrapper` rule in tokens.css, inherited. This suite renders a real
// chart in ChartPanel (which installs CHART_THEME) with the app's stylesheets
// (`#test/browser-styles`) and reads the computed `font-feature-settings` on an
// axis tick and on the tooltip, which `defaultIndex` keeps open.

import "#test/browser-styles";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { Line, LineChart, Tooltip, XAxis, YAxis } from "recharts";
import { afterEach, describe, expect, it } from "vitest";
import { ChartPanel } from "#components/metrics/ChartPanel";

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

function mount(): HTMLElement {
  host = document.createElement("div");
  host.style.cssText =
    "position: fixed; inset-block-start: 0; inset-inline-start: 0; inline-size: 480px; block-size: 280px";
  document.body.append(host);
  root = createRoot(host);
  const mounted = root;
  flushSync(() => {
    mounted.render(
      <ChartPanel title="CPU Usage" sampleCount={DATA.length}>
        <LineChart responsive width="100%" height="100%" data={DATA}>
          <XAxis dataKey="time" />
          <YAxis />
          <Tooltip defaultIndex={1} />
          <Line dataKey="cpu" isAnimationActive={false} />
        </LineChart>
      </ChartPanel>,
    );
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
});
