// What the machine and this app's own chat did in the last twenty seconds, one
// sample a second for everything, so that one moment can be read across all of
// it. Null is what nobody measured, and never a nought.

import { lastN, MAX_CHART_POINTS } from "#lib/chart-window";
import { tokensPerSecond } from "#lib/metrics-aggregation";
import { MODEL_KEYS, type ModelKey } from "#lib/models";
import type { AiQueueItem, SystemMetrics, TokenUsageRecord } from "#store/types";

export const SAMPLE_EVERY_MS = 1000;
/** The backend measures twice a second: after this long without a figure the last one is no news. */
const STALE_AFTER_MS = 5000;
/** A longer pause between two samples (the page was hidden) begins the trace anew. */
const GAP_MS = 3 * SAMPLE_EVERY_MS;
const MINUTE = 60_000;

/** What is measured: this computer, then the app's own chat. */
export type Measure = "cpu" | "memory" | "threads" | "tokens" | "requests" | "streams" | "queue";

export type Sample = { readonly at: number } & Readonly<Record<Measure, number | null>>;

export interface ChatActivity {
  readonly queue: readonly AiQueueItem[];
  readonly activeStreams: number;
  readonly usage: readonly TokenUsageRecord[];
}

export function sampleOf(now: number, system: SystemMetrics, chat: ChatActivity): Sample {
  const heard = system.history.at(-1)?.time;
  const fresh = heard !== undefined && now - heard <= STALE_AFTER_MS;
  return {
    at: now,
    cpu: fresh ? system.cpuPercent : null,
    memory: fresh ? system.memoryMb : null,
    threads: fresh ? system.workerCount : null,
    tokens: tokensPerSecond(chat.usage, now),
    requests: chat.usage.filter(({ timestamp }) => timestamp > now - MINUTE).length,
    streams: chat.activeStreams,
    queue: chat.queue.filter(({ status }) => status === "pending").length,
  };
}

/** A family of the catalogue, or every other model. */
type Series = ModelKey | "other";

/**
 * The family a model's id names (`claude-sonnet-5-6`, a dated id of it and a
 * `…-latest` alias are all `sonnet`); a model outside the catalogue is "other",
 * never dropped.
 */
export function seriesOf(model: string): Series {
  const id = model.toLowerCase();
  return MODEL_KEYS.find((key) => id.includes(key)) ?? "other";
}

/** The tokens a second of each family that had any, in the catalogue's order. */
export function ratesByModel(
  usage: readonly TokenUsageRecord[],
  now: number,
): readonly (readonly [Series, number])[] {
  return [...MODEL_KEYS, "other" as const]
    .map(
      (series) =>
        [
          series,
          tokensPerSecond(usage, now, undefined, ({ model }) => seriesOf(model) === series),
        ] as const,
    )
    .filter(([, rate]) => rate > 0);
}

/** How many requests wait, by what they are worth: every priority is there, most urgent first. */
export function pendingByPriority(
  queue: readonly AiQueueItem[],
): Readonly<Record<AiQueueItem["priority"], number>> {
  const counts = { critical: 0, high: 0, normal: 0, low: 0 };
  for (const { priority, status } of queue) if (status === "pending") counts[priority] += 1;
  return counts;
}

/** The samples with `next` behind them, at most twenty and without a gap. */
export function follow<S extends Sample>(samples: readonly S[], next: S): readonly S[] {
  const last = samples.at(-1);
  return last !== undefined && next.at - last.at > GAP_MS ? [next] : lastN([...samples, next]);
}

/** A trace is this wide, a unit for each second, and this high. */
export const TRACE = { width: MAX_CHART_POINTS - 1, height: 24 } as const;

/**
 * The line of `measure`, its newest sample at the right end, as path data. `top`
 * is the value at its upper edge. What was not measured breaks the line, and a
 * sample between two breaks is a line of no length, which round caps show.
 */
export function traceOf(samples: readonly Sample[], measure: Measure, top: number): string {
  let path = "";
  let on = false;
  for (const [i, sample] of samples.entries()) {
    const value = sample[measure];
    if (value === null) {
      on = false;
      continue;
    }
    const x = TRACE.width - (samples.length - 1 - i);
    const share = top > 0 ? Math.min(1, Math.max(0, value / top)) : 0;
    const y = Number((TRACE.height * (1 - share)).toFixed(2));
    const alone = !on && (samples[i + 1]?.[measure] ?? null) === null;
    path += `${on ? "L" : "M"}${x} ${y}${alone ? "h0" : ""}`;
    on = true;
  }
  return path;
}

/** The most that `measure` was in these samples; null when it was never measured. */
export function peakOf(samples: readonly Sample[], measure: Measure): number | null {
  const known = samples.flatMap((sample) => sample[measure] ?? []);
  return known.length === 0 ? null : Math.max(...known);
}
