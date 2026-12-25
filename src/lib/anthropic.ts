/**
 * The webview's Anthropic Messages API client — the only place the app
 * talks to Claude directly (the provider-adapter sessions in
 * `crates/swarm-core/src/agent/` drive their own CLIs instead).
 *
 * - The API key is read from the backend config (`anthropic_api_key`,
 *   written by Settings) before every request and handed to the SDK as
 *   a plain string, which it sends as `Authorization: Bearer <key>`.
 *   The key is read here rather than through the SDK's `apiKey`
 *   function form (`ApiKeySetter`), so a missing key fails as
 *   `missing_key` before the SDK is involved instead of as the SDK's
 *   generic "must return a non-empty string" error.
 * - {@link streamMessage} streams through the SDK's `BetaMessageStream`
 *   and returns `stream.finalMessage()` — the complete assistant turn
 *   (thinking blocks with signatures, text and `tool_use` blocks in model
 *   order) plus `stop_reason`, `stop_details` and `usage` — so a tool
 *   loop can replay the turn verbatim, as the API requires.
 * - Requests go through the beta surface so models with safety
 *   classifiers can opt into server-side refusal fallbacks
 *   (`fallbacks: "default"`, beta `server-side-fallback-2026-07-01`): a
 *   declined request is re-run on the model Anthropic recommends for
 *   that refusal category inside the same call. Models without the
 *   capability get a plain request, with no beta header unless the
 *   history holds a `fallback` marker, which the API accepts only with it.
 * - Failures surface as {@link AiRequestError} with a Title Case message
 *   and a `kind` derived from the SDK's typed error classes (never from
 *   message substrings); the SDK error stays on `cause`.
 *
 * The SDK loads with the first request, not with this module, so a page
 * that only shows the chat (and the browser build, which cannot call the
 * API) never downloads it.
 *
 * Requests carry no `temperature`/`top_p`/`top_k`: API version
 * 2026-10-21 removed the sampling parameters, and SDK 1.x has no field
 * for them, so neither does {@link StreamParams}.
 *
 * @module anthropic
 */

import type Anthropic from "@anthropic-ai/sdk";
import type {
  BetaContentBlock,
  BetaContentBlockParam,
  BetaFallbackBlock,
  BetaMessage,
  BetaMessageParam,
  BetaMessageStreamParams,
  BetaRedactedThinkingBlock,
  BetaRefusalStopDetails,
  BetaSystemMessageParam,
  BetaTextBlock,
  BetaThinkingBlock,
  BetaTool,
  BetaToolUseBlock,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import * as z from "zod";
import { ANTHROPIC_API_KEY_CONFIG_KEY } from "#lib/anthropic-config";
import { isError } from "#lib/is-error";
import { estimateCostUsd, getModelById, hasPricing, type UsageTokens } from "#lib/models";
import { readConfig } from "#lib/tauri";
import { useAiStore } from "#store/ai";

/** The SDK, once a request has loaded it; until then nothing can have thrown one of its errors. */
let sdk: typeof Anthropic | undefined;

/** Loads the SDK. Only a successful load is kept, so a failed one is tried again. */
async function loadSdk(): Promise<typeof Anthropic> {
  sdk ??= (await import("@anthropic-ai/sdk")).default;
  return sdk;
}

/** Beta header for the scalar `fallbacks: "default"` form of server-side refusal fallbacks. */
const REFUSAL_FALLBACK_BETA = "server-side-fallback-2026-07-01";

// ── Request / response types ─────────────────────────

/**
 * A conversation message as sent to (and replayed back into) the Messages
 * API: a user, assistant or mid-conversation system turn. Narrow on `role`
 * before reading `content` — only user and assistant turns carry content
 * blocks of every kind.
 */
export type ChatMessageParam = BetaMessageParam;
/**
 * A mid-conversation `role: "system"` message. Its `content` is optional
 * and limited to text, `tool_addition` and `tool_removal` blocks.
 */
export type SystemMessageParam = BetaSystemMessageParam;
/** A client tool definition. */
export type ChatTool = BetaTool;
/** A complete assistant response. */
export type ChatResponse = BetaMessage;

/** `output_config.effort` levels. */
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/** Parameters for one streamed Messages API request. */
export interface StreamParams {
  readonly model: string;
  /**
   * `max_tokens`. Thinking tokens count against it, so keep it generous;
   * it is clamped to the model's catalog output limit.
   */
  readonly maxTokens: number;
  /**
   * The conversation, replayed verbatim: plain turns use string content,
   * tool-loop turns carry full content blocks (the assistant's
   * `thinking`/`text`/`tool_use` blocks, the user's `tool_result` blocks).
   */
  readonly messages: readonly ChatMessageParam[];
  readonly system?: string | undefined;
  readonly tools?: readonly ChatTool[];
  /**
   * `output_config.effort`. Dropped for models whose catalog entry
   * reports no effort support (none of today's catalog), so callers can set it per
   * route without checking the model.
   */
  readonly effort?: Effort;
  /**
   * Adds top-level `cache_control: { type: "ephemeral" }` so the whole
   * prefix is cached. Worth it for multi-round conversations that resend
   * their history; a single-shot request would only pay the cache-write
   * premium.
   */
  readonly cache?: boolean;
}

/**
 * A `tool_use` block the model has begun. Its input arrives whole, in the
 * final message ({@link toolUseBlocks}), once the API has buffered it.
 */
interface ToolUseDelta {
  /** The API's `tool_use` block id — echoed back as `tool_use_id` in the `tool_result`. */
  readonly id: string;
  readonly toolName: string;
}

/**
 * One streaming delta. `content` is always the visible-text fragment
 * (empty for every other kind), so a text-only consumer can concatenate
 * `content` and ignore the rest.
 */
export type StreamDelta =
  | { readonly type: "text"; readonly content: string; readonly toolUse?: undefined }
  | {
      readonly type: "thinking";
      readonly content: "";
      /** A fragment of the model's summarized thinking. */
      readonly thinking: string;
      readonly toolUse?: undefined;
    }
  | { readonly type: "tool_use"; readonly content: ""; readonly toolUse: ToolUseDelta }
  | {
      readonly type: "fallback";
      readonly content: "";
      /** The model that declined. */
      readonly from: string;
      /** The model that continues the response. */
      readonly to: string;
      readonly toolUse?: undefined;
    };

// ── Errors ───────────────────────────────────────────

/** What went wrong with a request, derived from the SDK's typed errors. */
export type AiErrorKind =
  | "missing_key"
  | "auth"
  | "permission"
  | "not_found"
  | "bad_request"
  | "rate_limit"
  | "billing"
  | "overloaded"
  | "server"
  | "timeout"
  | "connection"
  | "stream"
  | "aborted"
  | "refusal"
  | "unknown";

/** A failed AI request with a Title Case, user-facing `message`; the SDK error is its `cause`. */
export class AiRequestError extends Error {
  override readonly name: string = "AiRequestError";
  readonly kind: AiErrorKind;
  /** Whether re-sending the same request can succeed (rate limits, overload, network). */
  readonly retryable: boolean;
  /** The API's `request-id`, when the failure came from an HTTP response. */
  readonly requestId: string | undefined;

  constructor(
    kind: AiErrorKind,
    message: string,
    options?: ErrorOptions & {
      readonly retryable?: boolean;
      readonly requestId?: string | undefined;
    },
  ) {
    super(message, options);
    this.kind = kind;
    this.retryable = options?.retryable ?? false;
    this.requestId = options?.requestId;
  }
}

/** Refusal categories the API reports in `stop_details.category`. */
type RefusalCategory = NonNullable<BetaRefusalStopDetails["category"]>;

/** Title Case display name per refusal category. */
const REFUSAL_CATEGORY_LABELS: Record<RefusalCategory, string> = {
  cyber: "Cybersecurity",
  bio: "Biology",
  frontier_llm: "Frontier AI Development",
  reasoning_extraction: "Reasoning Extraction",
  general_harms: "General Harms",
  cryptanalysis: "Cryptanalysis",
};

/**
 * The model declined the request (`stop_reason: "refusal"`, HTTP 200) —
 * after any server-side fallback also declined. Carries `stop_details`
 * so the UI can say why; `declined` holds the whole response, whose
 * partial output must never be treated as a finished reply.
 */
export class AiRefusalError extends AiRequestError {
  override readonly name: string = "AiRefusalError";
  /** The policy category, or `null` when the API names none (a permanent, valid state). */
  readonly category: RefusalCategory | null;
  readonly explanation: string | null;
  readonly declined: ChatResponse;

  constructor(declined: ChatResponse) {
    const details = declined.stop_details?.type === "refusal" ? declined.stop_details : null;
    const category = details?.category ?? null;
    const label = category ? REFUSAL_CATEGORY_LABELS[category] : null;
    super("refusal", `Request Declined${label ? ` (${label})` : ""}`);
    this.category = category;
    this.explanation = details?.explanation ?? null;
    this.declined = declined;
  }
}

/** Seconds to wait before retrying, from a 429 response's `retry-after` header. */
function retryAfterSeconds(err: InstanceType<typeof Anthropic.APIError>): number | undefined {
  const seconds = Number(err.headers?.get("retry-after") ?? Number.NaN);
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : undefined;
}

/** An error no SDK class describes, such as a failed load of the SDK itself. */
function unknownError(err: unknown): AiRequestError {
  return new AiRequestError(
    "unknown",
    isError(err) ? err.message : "Unexpected AI Request Failure",
    { cause: err },
  );
}

/**
 * Normalizes anything a request can throw into an {@link AiRequestError}.
 * Classification goes by SDK error class, most specific first; the
 * original error is kept as `cause`.
 */
export function toAiRequestError(err: unknown): AiRequestError {
  if (err instanceof AiRequestError) return err;
  const Sdk = sdk;
  if (Sdk === undefined) return unknownError(err);
  const requestId = err instanceof Sdk.APIError ? (err.requestID ?? undefined) : undefined;
  const opts = { cause: err, requestId };

  if (err instanceof Sdk.APIUserAbortError) {
    return new AiRequestError("aborted", "Request Cancelled", opts);
  }
  if (err instanceof Sdk.APIConnectionTimeoutError) {
    return new AiRequestError("timeout", "Request Timed Out — Check Your Connection", {
      ...opts,
      retryable: true,
    });
  }
  if (err instanceof Sdk.APIConnectionError) {
    return new AiRequestError("connection", "Network Connection Failed — Check Your Connection", {
      ...opts,
      retryable: true,
    });
  }
  if (err instanceof Sdk.AuthenticationError) {
    return new AiRequestError("auth", "API Key Rejected (401) — Update It In Settings", opts);
  }
  if (err instanceof Sdk.PermissionDeniedError) {
    return new AiRequestError(
      "permission",
      "Permission Denied (403) — This API Key Cannot Use This Model",
      opts,
    );
  }
  if (err instanceof Sdk.NotFoundError) {
    return new AiRequestError("not_found", "Model Not Found (404) — Pick Another Model", opts);
  }
  // Spend limits and payment failures are not transient: the SDK types the
  // first two as RateLimitError subclasses (429) and the last is HTTP 402, and
  // re-sending cannot succeed until the plan or credit changes. They must be
  // matched before RateLimitError. RampLimitExceededError (429; its docs say to
  // retry after the `retry-after` header) stays an ordinary retryable rate limit.
  if (
    err instanceof Sdk.ContractSpendLimitReachedError ||
    err instanceof Sdk.EnforcedSpendLimitReachedError ||
    err instanceof Sdk.PaymentRequiredError
  ) {
    return new AiRequestError(
      "billing",
      "Spend Limit Reached Or Payment Required — Check Your Plan In The Console",
      opts,
    );
  }
  if (err instanceof Sdk.RateLimitError) {
    const wait = retryAfterSeconds(err);
    return new AiRequestError(
      "rate_limit",
      `Rate Limited (429)${wait ? ` — Retry In ${wait}s` : " — Retry Shortly"}`,
      { ...opts, retryable: true },
    );
  }
  if (err instanceof Sdk.APIError && err.type === "overloaded_error") {
    return new AiRequestError("overloaded", "Anthropic API Overloaded — Try Again Shortly", {
      ...opts,
      retryable: true,
    });
  }
  if (err instanceof Sdk.InternalServerError) {
    return new AiRequestError("server", `Anthropic API Error (${err.status}) — Try Again Shortly`, {
      ...opts,
      retryable: true,
    });
  }
  if (err instanceof Sdk.APIError && err.status !== undefined && err.status < 500) {
    const detail = err.apiMessage;
    return new AiRequestError(
      "bad_request",
      `Request Rejected (${err.status})${detail ? `: ${detail}` : ""}`,
      opts,
    );
  }
  if (err instanceof Sdk.APIError) {
    return new AiRequestError("server", "Anthropic API Error — Try Again Shortly", {
      ...opts,
      retryable: true,
    });
  }
  // Every other SDK error is raised client-side while reading the event
  // stream (e.g. tool-input JSON it could not parse at
  // `content_block_stop`): nothing was committed, so a re-send can work.
  if (err instanceof Sdk.AnthropicError) {
    return new AiRequestError("stream", "The Response Stream Broke Off — Try Again", {
      ...opts,
      retryable: true,
    });
  }
  return unknownError(err);
}

// ── Client ───────────────────────────────────────────

let cached: { readonly key: string; readonly client: Anthropic } | undefined;

/**
 * Returns an SDK client for the currently configured API key. The key is
 * re-read from the backend config on every call (one IPC round-trip), so
 * a key saved in Settings applies to the very next request; the client
 * itself is rebuilt only when the key changes.
 */
async function getClient(): Promise<Anthropic> {
  const raw = await readConfig(ANTHROPIC_API_KEY_CONFIG_KEY, z.string());
  const key = raw?.trim() ?? "";
  if (!key) {
    throw new AiRequestError("missing_key", "API Key Not Configured — Add It In Settings");
  }
  if (cached?.key !== key) {
    const Sdk = await loadSdk();
    cached = { key, client: new Sdk({ apiKey: key, dangerouslyAllowBrowser: true }) };
  }
  return cached.client;
}

/**
 * Models whose `fallbacks` opt-in the API rejected this session (see
 * {@link streamMessage}); later requests for them go out without it.
 */
const fallbackRejected = new Set<string>();

/** Builds the request body; capability-gated fields are dropped for models that reject them. */
function buildRequest(params: StreamParams, withFallbacks: boolean): BetaMessageStreamParams {
  const model = getModelById(params.model);
  // A replayed `fallback` marker is accepted only under its beta header,
  // even on a request that does not opt into fallbacks itself.
  const hasMarker = params.messages.some(
    (message) =>
      message.role === "assistant" &&
      Array.isArray(message.content) &&
      message.content.some((block) => block.type === "fallback"),
  );
  return {
    model: params.model,
    max_tokens: Math.min(params.maxTokens, model?.maxOutputTokens ?? params.maxTokens),
    messages: [...params.messages],
    ...(params.system ? { system: params.system } : {}),
    // The request does not set `strict`, so the API does not guarantee that
    // a tool input matches its schema: the tool runtime validates every
    // input before running it.
    ...(params.tools?.length ? { tools: [...params.tools] } : {}),
    // Summarized thinking returns readable reasoning — and, on Fable 5.2,
    // Mythos 5.2, Opus 5.6 and Sonnet 5.6, the progress notes written between
    // tool calls (the default display is "omitted"). Opus 5.6 and Sonnet 5.6
    // send a block's summary only once its reasoning ends, so a pause before
    // the first delta is normal there.
    // Unknown models get the API's own default rather than a guess.
    ...(model?.adaptiveThinking
      ? { thinking: { type: "adaptive", display: "summarized" } as const }
      : {}),
    ...(params.effort && model?.effort ? { output_config: { effort: params.effort } } : {}),
    ...(params.cache ? { cache_control: { type: "ephemeral" } as const } : {}),
    ...(withFallbacks || hasMarker ? { betas: [REFUSAL_FALLBACK_BETA] } : {}),
    ...(withFallbacks ? { fallbacks: "default" as const } : {}),
  };
}

/** Prices one usage record by the model that served it (falling back to the requested one). */
function priceUsage(
  model: string | null | undefined,
  fallback: string,
  usage: UsageTokens,
): number {
  return estimateCostUsd(model && hasPricing(model) ? model : fallback, usage);
}

/**
 * Adds a response's token usage and estimated cost to the AI store's
 * running totals. With server-side fallbacks, `usage.iterations` is the
 * per-attempt source of truth (a declined partial bills at the declining
 * model's rates, the rescue at the fallback's); top-level `usage` then
 * covers only the attempt that produced the message.
 */
function recordUsage(requestedModel: string, message: ChatResponse): void {
  const attempts = (message.usage.iterations ?? []).filter(
    (entry) => entry.type === "message" || entry.type === "fallback_message",
  );
  const billed: readonly { readonly model: string | null; readonly usage: UsageTokens }[] =
    attempts.length > 0
      ? attempts.map((entry) => ({ model: entry.model, usage: entry }))
      : [{ model: message.model, usage: message.usage }];
  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  for (const { model, usage } of billed) {
    inputTokens +=
      usage.input_tokens +
      (usage.cache_creation_input_tokens ?? 0) +
      (usage.cache_read_input_tokens ?? 0);
    outputTokens += usage.output_tokens;
    costUsd += priceUsage(model, requestedModel, usage);
  }
  useAiStore.getState().addTokenUsage({
    inputTokens,
    outputTokens,
    model: message.model,
    provider: "anthropic",
    costUsd,
    timestamp: Date.now(),
  });
}

// ── Replay ───────────────────────────────────────────

type ReplayableBlock =
  | BetaTextBlock
  | BetaThinkingBlock
  | BetaRedactedThinkingBlock
  | BetaToolUseBlock
  | BetaFallbackBlock;

const REPLAYABLE_TYPES: ReadonlySet<BetaContentBlock["type"]> = new Set([
  "text",
  "thinking",
  "redacted_thinking",
  "tool_use",
  "fallback",
]);

function isReplayable(block: BetaContentBlock): block is ReplayableBlock {
  return REPLAYABLE_TYPES.has(block.type);
}

/** Whether `content` holds nothing but `fallback` markers (or nothing at all). */
function onlyMarkers(content: readonly { readonly type: string }[]): boolean {
  return content.every((block) => block.type === "fallback");
}

/**
 * The part of a response to replay as the next request's assistant turn
 * — the blocks exactly as received, never rebuilt. After a mid-output
 * refusal fallback only the declined partial's `text` blocks may be
 * echoed (its `thinking`/`tool_use` blocks belong to a model that did
 * not finish the turn) and everything after the last `fallback` marker
 * echoes normally. The markers stay in place: the API validates thinking
 * against that boundary and rejects a turn whose thinking runs merged
 * across it. Markers alone are no turn, so they replay as nothing.
 */
export function replayableContent(message: ChatResponse): ReplayableBlock[] {
  const boundary = message.content.findLastIndex((block) => block.type === "fallback");
  const content = message.content.filter(
    (block, index): block is ReplayableBlock =>
      isReplayable(block) &&
      (index > boundary || block.type === "text" || block.type === "fallback"),
  );
  return onlyMarkers(content) ? [] : content;
}

/**
 * The `tool_use` blocks a response asks the client to run — those in
 * {@link replayableContent}, so a call begun by a model that was then
 * replaced by a refusal fallback is never executed.
 */
export function toolUseBlocks(message: ChatResponse): BetaToolUseBlock[] {
  return replayableContent(message).filter(
    (block): block is BetaToolUseBlock => block.type === "tool_use",
  );
}

/**
 * Content blocks stripped of `thinking`/`redacted_thinking` — for replaying
 * a history that no longer matches the prefix those blocks were bound to.
 * Returns nothing when only `fallback` markers would be left.
 */
export function withoutThinking(
  content: string | readonly BetaContentBlockParam[],
): string | BetaContentBlockParam[] {
  if (typeof content === "string") return content;
  const kept = content.filter(
    (block) => block.type !== "thinking" && block.type !== "redacted_thinking",
  );
  return onlyMarkers(kept) ? [] : kept;
}

// ── Streaming ────────────────────────────────────────

/**
 * Streams one Messages API request.
 *
 * Yields {@link StreamDelta}s as the model writes (summarized thinking,
 * text, the start of each `tool_use` block, and a `fallback` marker when a
 * declined request continues on another model), then **returns** the
 * SDK's `finalMessage()` — iterate with `for await` when only the deltas
 * matter, or drive the generator manually to receive the final message.
 * Token usage and cost are recorded in `useAiStore`.
 *
 * `stop_reason` is left to the caller (`max_tokens`, `pause_turn`,
 * `tool_use`, `model_context_window_exceeded`, …) except `refusal`,
 * which throws {@link AiRefusalError}: a declined turn must never read
 * as a normal reply. Every other failure — no key, HTTP/network errors,
 * abort via `signal`, a broken event stream — throws
 * {@link AiRequestError}.
 *
 * The refusal-fallback opt-in is a beta feature; should the API reject
 * a request carrying it (HTTP 400, decided before any output and not
 * billed), the request is sent once more without it; only if that retry
 * succeeds is the model remembered for the rest of the session.
 */
export async function* streamMessage(
  params: StreamParams,
  signal?: AbortSignal,
): AsyncGenerator<StreamDelta, ChatResponse, undefined> {
  let message: ChatResponse | undefined;
  let withFallbacks =
    getModelById(params.model)?.refusalFallback === true && !fallbackRejected.has(params.model);
  let retriedWithoutFallbacks = false;

  while (message === undefined) {
    let yielded = false;
    // `currentMessage` is the SDK's snapshot of the response so far. It
    // survives an abort or a failure and carries the usage reported up to then.
    let stream: { abort(): void; readonly currentMessage: ChatResponse | undefined } | undefined;
    try {
      signal?.throwIfAborted();
      const client = await getClient();
      signal?.throwIfAborted();
      const request = client.beta.messages.stream(buildRequest(params, withFallbacks), { signal });
      stream = request;

      for await (const event of request) {
        switch (event.type) {
          case "content_block_start": {
            const block = event.content_block;
            if (block.type === "tool_use") {
              yielded = true;
              yield {
                type: "tool_use",
                content: "",
                toolUse: { id: block.id, toolName: block.name },
              };
            } else if (block.type === "fallback") {
              yielded = true;
              yield { type: "fallback", content: "", from: block.from.model, to: block.to.model };
            }
            break;
          }
          case "content_block_delta": {
            const { delta } = event;
            if (delta.type === "text_delta") {
              yielded = true;
              yield { type: "text", content: delta.text };
            } else if (delta.type === "thinking_delta" && delta.thinking) {
              yielded = true;
              yield { type: "thinking", content: "", thinking: delta.thinking };
            }
            // input_json_delta, signature_delta, citations_delta and the
            // rest are accumulated by the SDK into finalMessage().
            break;
          }
          default:
            break;
        }
      }
      message = await request.finalMessage();
    } catch (err) {
      // The DOMException from `throwIfAborted` and the SDK's
      // APIUserAbortError both mean "cancelled by the caller".
      if (signal?.aborted) {
        throw new AiRequestError("aborted", "Request Cancelled", { cause: err });
      }
      if (withFallbacks && !yielded && sdk !== undefined && err instanceof sdk.BadRequestError) {
        withFallbacks = false;
        retriedWithoutFallbacks = true;
        continue;
      }
      throw toAiRequestError(err);
    } finally {
      // The request ended without a final message: the consumer stopped
      // iterating (`break`/`return`), the signal aborted, or the stream
      // failed. Abort the HTTP stream and record the usage the snapshot
      // holds: message_start's input and cache tokens, and the output count
      // of the last message_delta, which usually arrives only at the end,
      // so a mid-stream abort undercounts the output. A request that failed
      // before `message_start` has no snapshot and records nothing.
      if (message === undefined) {
        stream?.abort();
        const partial = stream?.currentMessage;
        if (partial) recordUsage(params.model, partial);
      }
    }
  }

  // Only a retry that succeeded without the opt-in proves the opt-in was
  // what the API rejected; an unrelated 400 (bad transcript, prompt too
  // long, bad tool schema) fails the retry too and leaves fallbacks on.
  if (retriedWithoutFallbacks) fallbackRejected.add(params.model);
  recordUsage(params.model, message);
  if (message.stop_reason === "refusal") throw new AiRefusalError(message);
  return message;
}
