// The SDK is a large chunk, so #lib/anthropic loads it with the first
// request that has a key. A load can fail (a dropped connection, an asset
// replaced by an update); that must surface as a request error and be
// tried again by the next request.

import { expect, it, vi } from "vitest";
import { streamMessage } from "#lib/anthropic";
import { CLAUDE_MODELS } from "#lib/models";
import { readConfig } from "#lib/tauri";

const load = vi.hoisted(() => vi.fn());

vi.mock(import("#lib/tauri"), () => ({ readConfig: vi.fn() }));
vi.mock(import("@anthropic-ai/sdk"), async (importOriginal) => {
  load();
  return importOriginal();
});

const request = () =>
  streamMessage({
    model: CLAUDE_MODELS.haiku.id,
    maxTokens: 1024,
    messages: [{ role: "user", content: "Hello" }],
  }).next();

it("loads the SDK with the first request that has a key, and again after a failed load", async () => {
  vi.mocked(readConfig).mockResolvedValue(null);
  await expect(request()).rejects.toMatchObject({ kind: "missing_key" });
  expect(load).not.toHaveBeenCalled();

  vi.mocked(readConfig).mockResolvedValue("sk-ant-test");
  load.mockImplementationOnce(() => {
    throw new Error("chunk missing");
  });
  await expect(request()).rejects.toMatchObject({ name: "AiRequestError", kind: "unknown" });

  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("{}", { status: 401 })),
  );
  await expect(request()).rejects.toMatchObject({ kind: "auth" });
  expect(load).toHaveBeenCalledTimes(2);
});
