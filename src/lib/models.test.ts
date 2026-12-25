import { toast } from "sonner";
import { describe, expect, it } from "vitest";
import {
  CLAUDE_MODELS,
  estimateCostUsd,
  formatContextLabel,
  formatMaxOutputLabel,
  getModelById,
  hasPricing,
  MODEL_KEYS,
  warnIfModelGated,
} from "#lib/models";

describe("model catalog", () => {
  it("keeps the persisted keys stable and points each at the current model", () => {
    expect(MODEL_KEYS).toEqual(["fable", "mythos", "opus", "sonnet", "haiku"]);
    expect(MODEL_KEYS.map((key) => CLAUDE_MODELS[key].id)).toEqual([
      "claude-fable-5-2",
      "claude-mythos-5-2",
      "claude-opus-5-6",
      "claude-sonnet-5-6",
      "claude-haiku-5-5",
    ]);
  });

  it("carries the current per-MTok prices", () => {
    expect(
      MODEL_KEYS.map((key) => [
        key,
        CLAUDE_MODELS[key].inputPerMTok,
        CLAUDE_MODELS[key].outputPerMTok,
      ]),
    ).toEqual([
      ["fable", 8, 40],
      ["mythos", 8, 40],
      ["opus", 4, 20],
      ["sonnet", 2, 10],
      ["haiku", 0.1, 0.5],
    ]);
  });

  it("gates only Mythos 5.2 (verification programs; persisted legacy key `glasswing`)", () => {
    expect(MODEL_KEYS.filter((key) => CLAUDE_MODELS[key].gated === "glasswing")).toEqual([
      "mythos",
    ]);
  });

  it("looks models up by API id", () => {
    expect(getModelById("claude-opus-5-6")).toBe(CLAUDE_MODELS.opus);
    expect(getModelById("claude-opus-4-8")).toBeUndefined();
  });
});

describe("estimateCostUsd", () => {
  it("prices uncached input, cache writes, cache reads and output at the model's rates", () => {
    const cost = estimateCostUsd("claude-opus-5-6", {
      input_tokens: 1_000_000,
      cache_creation_input_tokens: 1_000_000,
      cache_read_input_tokens: 1_000_000,
      output_tokens: 1_000_000,
    });
    // $4 input + $5 cache write (1.25x) + $0.20 cache read + $20 output.
    expect(cost).toBeCloseTo(29.2, 10);
  });

  it("treats absent cache fields as zero and unknown models as free rather than guessing", () => {
    expect(
      estimateCostUsd("claude-sonnet-5-6", {
        input_tokens: 500_000,
        output_tokens: 100_000,
        cache_creation_input_tokens: null,
        cache_read_input_tokens: null,
      }),
    ).toBeCloseTo(2, 10);
    expect(estimateCostUsd("claude-unknown", { input_tokens: 1, output_tokens: 1 })).toBe(0);
  });
});

describe("fallback-target pricing", () => {
  it("prices claude-sonnet-5, a Sonnet 5.6 fallback target, without listing it in the catalog", () => {
    expect(hasPricing("claude-sonnet-5")).toBe(true);
    expect(getModelById("claude-sonnet-5")).toBeUndefined();
    expect(
      estimateCostUsd("claude-sonnet-5", {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 1_000_000,
      }),
    ).toBeCloseTo(0.2, 10);
  });
});

describe("superseded Opus and Sonnet 5.5 pricing", () => {
  it.each([
    ["claude-opus-5-5", 24.2],
    ["claude-sonnet-5-5", 12.1],
  ])("still prices %s usage records outside the catalog", (id, cost) => {
    expect(getModelById(id)).toBeUndefined();
    // One MTok each of input, cache reads and output.
    expect(
      estimateCostUsd(id, {
        input_tokens: 1_000_000,
        cache_read_input_tokens: 1_000_000,
        output_tokens: 1_000_000,
      }),
    ).toBeCloseTo(cost, 10);
  });
});

describe("superseded Fable and Mythos 5.1 pricing", () => {
  it.each(["claude-fable-5-1", "claude-mythos-5-1"])(
    "still prices %s usage records at 10 / 0.25 / 50 USD per MTok outside the catalog",
    (id) => {
      expect(getModelById(id)).toBeUndefined();
      expect(
        estimateCostUsd(id, { input_tokens: 1_000_000, output_tokens: 1_000_000 }),
      ).toBeCloseTo(60, 10);
    },
  );
});

describe("Opus fallback-target pricing", () => {
  it.each(["claude-opus-5", "claude-opus-4-8"])(
    "prices %s, a Fable 5.2 and Opus 5.6 fallback target, at 5 / 0.5 / 25 USD per MTok outside the catalog",
    (id) => {
      expect(hasPricing(id)).toBe(true);
      expect(getModelById(id)).toBeUndefined();
      expect(estimateCostUsd(id, { input_tokens: 1_000_000, output_tokens: 0 })).toBeCloseTo(5, 10);
      expect(
        estimateCostUsd(id, {
          input_tokens: 0,
          output_tokens: 0,
          cache_read_input_tokens: 1_000_000,
        }),
      ).toBeCloseTo(0.5, 10);
      expect(estimateCostUsd(id, { input_tokens: 0, output_tokens: 1_000_000 })).toBeCloseTo(
        25,
        10,
      );
    },
  );
});

describe("Haiku 5.5 long-prompt tier", () => {
  const HAIKU = "claude-haiku-5-5";

  it("prices a prompt at or under 100k tokens at the base rates", () => {
    const cost = estimateCostUsd(HAIKU, {
      input_tokens: 100_000,
      output_tokens: 1_000_000,
    });
    // $0.10 * 0.1M input + $0.50 * 1M output.
    expect(cost).toBeCloseTo(0.01 + 0.5, 10);
  });

  it("counts cache reads toward the threshold: 90k read + 20k fresh prices at the >100k rates", () => {
    const cost = estimateCostUsd(HAIKU, {
      input_tokens: 20_000,
      cache_read_input_tokens: 90_000,
      output_tokens: 10_000,
    });
    // $0.50 * 0.02M + $0.05 * 0.09M + $2.50 * 0.01M.
    expect(cost).toBeCloseTo(0.01 + 0.0045 + 0.025, 10);
  });

  it("counts cache writes toward the threshold and bills them at 1.25x the long input rate", () => {
    const cost = estimateCostUsd(HAIKU, {
      input_tokens: 1,
      cache_creation_input_tokens: 100_000,
      output_tokens: 0,
    });
    // 100,001 prompt tokens: $0.50 * 1e-6 + $0.625 * 0.1M.
    expect(cost).toBeCloseTo(0.0000005 + 0.0625, 10);
  });

  it("leaves models without a tier flat at any prompt length", () => {
    const cost = estimateCostUsd("claude-sonnet-5-6", {
      input_tokens: 900_000,
      cache_read_input_tokens: 90_000,
      output_tokens: 0,
    });
    // $2 * 0.9M + $0.10 * 0.09M.
    expect(cost).toBeCloseTo(1.8 + 0.009, 10);
  });
});

describe("labels and gating", () => {
  it("formats compact Title Case limit labels", () => {
    expect(formatContextLabel(1_000_000)).toBe("1M Context");
    expect(formatContextLabel(200_000)).toBe("200K Context");
    expect(formatMaxOutputLabel(128_000)).toBe("128K Max Output");
  });

  it("warns once for a gated model and stays silent otherwise", () => {
    expect(warnIfModelGated(CLAUDE_MODELS.mythos)).toBe(true);
    expect(warnIfModelGated(CLAUDE_MODELS.sonnet)).toBe(false);

    expect(toast.warning).toHaveBeenCalledExactlyOnceWith(
      "Claude Mythos 5.2 Requires Project Glasswing Access",
    );
  });
});
