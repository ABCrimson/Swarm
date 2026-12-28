import { describe, expect, it } from "vitest";
import { TOKEN_RATE_WINDOW_MS } from "#lib/metrics-aggregation";
import { CLAUDE_MODELS } from "#lib/models";
import {
  follow,
  peakOf,
  pendingByPriority,
  ratesByModel,
  type Sample,
  sampleOf,
  seriesOf,
  traceOf,
} from "#lib/samples";
import type { AiQueueItem, SystemMetrics, TokenUsageRecord } from "#store/types";

const system = (over: Partial<SystemMetrics> = {}): SystemMetrics => ({
  cpuPercent: 50,
  memoryMb: 8000,
  memoryTotalMb: 16_000,
  workerCount: 2,
  tokensPerSec: 0,
  history: [{ time: 1000, cpu: 50, memory: 8000, workerCount: 2 }],
  ...over,
});
const QUIET = { queue: [], activeStreams: 0, usage: [] };
const at = (time: number, cpu: number | null): Sample => ({
  at: time,
  cpu,
  memory: null,
  threads: 0,
  tokens: 0,
  requests: 0,
  streams: 0,
  queue: 0,
});

describe("sampleOf", () => {
  it("knows no figure of the machine before the first came, nor five seconds after the last", () => {
    expect(sampleOf(1500, system(), QUIET)).toMatchObject({ cpu: 50, memory: 8000, threads: 2 });
    const unknown = { cpu: null, memory: null, threads: null };
    expect(sampleOf(1500, system({ history: [] }), QUIET)).toMatchObject(unknown);
    expect(sampleOf(6001, system(), QUIET)).toMatchObject(unknown);
  });
});

const usage = (model: string, tokens: number, timestamp: number): TokenUsageRecord => ({
  model,
  inputTokens: tokens,
  outputTokens: 0,
  provider: "anthropic",
  costUsd: 0,
  timestamp,
});
const item = (priority: AiQueueItem["priority"], status: AiQueueItem["status"]): AiQueueItem =>
  ({ priority, status }) as AiQueueItem;

it("counts the requests of the last minute, and those that wait", () => {
  const now = 200_000;
  const chat = {
    queue: [item("high", "pending"), item("low", "streaming")],
    activeStreams: 2,
    usage: [now - 1000, now - 30_000, now - 61_000].map((at) => usage("claude-opus-5-6", 300, at)),
  };
  expect(sampleOf(now, system(), chat)).toMatchObject({
    tokens: 300 / (TOKEN_RATE_WINDOW_MS / 1000),
    requests: 2,
    streams: 2,
    queue: 1,
  });
});

describe("seriesOf", () => {
  it("gives every catalogued model its own family", () => {
    for (const model of Object.values(CLAUDE_MODELS)) {
      expect(seriesOf(model.id)).not.toBe("other");
    }
    expect(seriesOf("claude-fable-5")).toBe("fable");
    expect(seriesOf("claude-mythos-5")).toBe("mythos");
  });

  it("resolves dated ids and aliases to their family", () => {
    expect(seriesOf("claude-sonnet-5-20260101")).toBe("sonnet");
    expect(seriesOf("Claude-Haiku-Latest")).toBe("haiku");
  });

  it("puts unknown models in 'other' instead of dropping them", () => {
    expect(seriesOf("some-future-model")).toBe("other");
  });
});

it("splits the trailing rate by model, and leaves out those that did nothing", () => {
  const now = 50_000;
  const perSecond = TOKEN_RATE_WINDOW_MS / 1000;
  const records = [usage("mystery", 50, now - 1), usage("claude-fable-5", 100, now - 1)];
  expect(ratesByModel(records, now)).toEqual([
    ["fable", 100 / perSecond],
    ["other", 50 / perSecond],
  ]);
});

describe("pendingByPriority", () => {
  it("counts only pending items, with every priority present", () => {
    expect(
      pendingByPriority([
        item("high", "pending"),
        item("high", "pending"),
        item("low", "streaming"),
        item("critical", "pending"),
      ]),
    ).toEqual({ critical: 1, high: 2, normal: 0, low: 0 });
  });
});

describe("follow", () => {
  it("keeps twenty and lets the oldest go", () => {
    let samples: readonly Sample[] = [];
    for (let i = 0; i < 25; i++) samples = follow(samples, at(i * 1000, i));
    expect(samples.map(({ cpu }) => cpu)).toEqual(Array.from({ length: 20 }, (_, i) => i + 5));
  });

  it("begins anew after a pause, and draws no line across it", () => {
    const samples = [at(0, 1), at(1000, 2)];
    expect(follow(samples, at(30_000, 3))).toEqual([at(30_000, 3)]);
  });
});

describe("traceOf", () => {
  it("ends at the right, whatever number there are", () => {
    expect(traceOf([at(0, 0), at(1, 50), at(2, 100)], "cpu", 100)).toBe("M17 24L18 12L19 0");
  });

  it("breaks where nobody measured, and shows a sample that stands alone", () => {
    const samples = [at(0, 50), at(1, null), at(2, 25), at(3, null), at(4, 0), at(5, 100)];
    expect(traceOf(samples, "cpu", 100)).toBe("M14 12h0M16 18h0M18 24L19 0");
  });

  it("draws nothing of nothing, and no peak", () => {
    expect(traceOf([at(0, null)], "cpu", 100)).toBe("");
    expect(peakOf([at(0, null)], "cpu")).toBeNull();
  });
});
