// The model refuses and the CLI retries on a fallback model. Frame shape:
// `SDKModelRefusalFallbackMessage` of @anthropic-ai/claude-agent-sdk 0.3.358.
// First a subagent's fallback (`scope: "local"`, the session keeps its model),
// then the main thread's, then one from an older CLI (no scope, no category).
import { randomUUID } from "node:crypto";

export default async function modelRefusalFallback(cli) {
  const f = cli.frames;
  const turn = await cli.nextUser();
  const fallback = (from, to, extra = {}) => ({
    type: "system",
    subtype: "model_refusal_fallback",
    trigger: "refusal",
    direction: "retry",
    original_model: from,
    fallback_model: to,
    request_id: null,
    content: "Retried On A Fallback Model",
    uuid: randomUUID(),
    session_id: randomUUID(),
    ...extra,
  });
  cli.emit(
    f.init(),
    f.messageStart({ turn }),
    fallback("model-a", "model-local", { scope: "local", api_refusal_category: "cyber" }),
    fallback("model-a", "model-b", { scope: "session", api_refusal_category: "cyber" }),
    fallback("model-b", "model-c"),
    f.textBlock(0, "OK", { turn }),
    f.messageDelta("end_turn"),
    f.messageStop(),
    f.result({ turn, result: "OK", costUsd: 0.01, durationMs: 5 }),
  );
  cli.lifecycle(turn, "completed");
}
