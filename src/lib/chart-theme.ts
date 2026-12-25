/**
 * Shared Recharts 3 theme and value formatters for the metrics charts.
 *
 * `CHART_THEME` is handed to Recharts' `RechartsThemeProvider` once, by
 * `ChartPanel`, so grid, axes, tick text, cursor, tooltip and legend are
 * styled in one place instead of per-component prop spreads. Series
 * colours stay explicit on each `<Line>`/`<Area>`/`<Bar>`, because they
 * carry meaning (a model, a priority) that a positional palette would not.
 * The one exception is the tick labels' colour: Recharts paints a tick in
 * its axis stroke, so tokens.css sets it (fg-dim) for every chart.
 *
 * Colours are the theme's tokens (`var(--color-…)`, which resolves in the SVG
 * presentation attributes Recharts writes too); an OKLCH literal stays only
 * where no token matches.
 *
 * @module chart-theme
 */

import type { RechartsTheme } from "recharts";

/** Default series colour (plasma) — Recharts' fallback for a series with no explicit colour. */
const SERIES_DEFAULT = "var(--color-plasma)";

/** Neutral grey series colour (free memory, the "other" model bucket, the low queue priority). */
export const SERIES_NEUTRAL = "oklch(0.6 0.03 220)";

/** AI queue priority colours: the theme's rose, amber and plasma, plus neutral grey. */
export const PRIORITY_COLOR = {
  critical: "var(--color-rose)",
  high: "var(--color-amber)",
  normal: SERIES_DEFAULT,
  low: SERIES_NEUTRAL,
} as const;

/** The gap stroke between stacked bar segments: the theme's surface-0. */
export const BAR_SEGMENT_STROKE = "var(--color-surface-0)";

/**
 * One colour per system/AI metric, the same on every chart it appears
 * in, with hues far enough apart (205 / 290 / 140 / 70) to tell the
 * lines of a shared chart apart.
 */
export const METRIC_COLOR = {
  cpu: SERIES_DEFAULT,
  memory: "oklch(0.72 0.2 290)",
  workers: "var(--color-lime)",
  queueDepth: "var(--color-amber)",
  activeStreams: SERIES_DEFAULT,
  tokensPerMin: "oklch(0.72 0.2 290)",
  reqPerMin: "var(--color-lime)",
} as const;

/**
 * Theme for every metrics chart. Recharts marks the theme API experimental;
 * it is pinned with the rest of the stack and covered by the chart tests.
 */
export const CHART_THEME: RechartsTheme = {
  typography: {
    color: "oklch(0.6 0.05 220)",
    fontSize: 11,
    fontFamily: "var(--font-mono)",
  },
  graphicalItems: [{ stroke: SERIES_DEFAULT, fill: SERIES_DEFAULT }],
  grid: { stroke: "oklch(0.3 0.05 220 / 0.3)", strokeDasharray: "3 3" },
  axis: { stroke: "var(--color-border)" },
  cursor: { stroke: "var(--color-border-3)", fill: "oklch(0.35 0.06 220 / 0.15)" },
  tooltip: {
    contentStyle: {
      background: "oklch(0.1 0.02 220)",
      border: "1px solid var(--color-border)",
      borderRadius: 6,
      color: "var(--color-fg)",
      fontSize: 12,
      fontFamily: "var(--font-mono)",
      backdropFilter: "blur(8px)",
    },
  },
  legend: {
    wrapperStyle: {
      color: "oklch(0.6 0.05 220)",
      fontSize: 11,
      fontFamily: "var(--font-body)",
    },
  },
};

/**
 * Formats a Unix timestamp (ms) as local `MM:SS` for chart axis labels.
 *
 * @param time - Unix timestamp in milliseconds.
 */
export function formatTime(time: number): string {
  const { minute, second } = Temporal.Instant.fromEpochMilliseconds(time).toZonedDateTimeISO(
    Temporal.Now.timeZoneId(),
  );
  return `${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}`;
}

/**
 * Formats a memory value in MB, switching to GB at 1024 MB.
 *
 * @param v - Value in megabytes.
 * @returns e.g. `"512 MB"` or `"1.5 GB"`.
 */
export function formatMb(v: number): string {
  if (v >= 1024) return `${(v / 1024).toFixed(1)} GB`;
  return `${v.toFixed(0)} MB`;
}

/**
 * Formats a percentage to one decimal: the measured values are raw floats.
 *
 * @param v - Percentage, 0-100.
 * @returns e.g. `"12.3%"`.
 */
export function formatPercent(v: number): string {
  return `${v.toFixed(1)}%`;
}

/**
 * Formats a token count with a `k` suffix from 1000 up.
 *
 * @param v - Raw token count.
 * @returns e.g. `"450"` or `"2.3k"`.
 */
export function formatTokens(v: number): string {
  if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return v.toFixed(0);
}
