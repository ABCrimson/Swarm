import { describe, expect, it } from "vitest";
import * as z from "zod";
import { zodToTool } from "#lib/tool-schema";

describe("zodToTool", () => {
  it("emits an object input schema without the $schema dialect marker", () => {
    const tool = zodToTool("echo", "Echo text.", z.object({ text: z.string() }));

    expect(tool).toEqual({
      name: "echo",
      description: "Echo text.",
      input_schema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false,
      },
    });
  });
});
