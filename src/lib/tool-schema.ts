/**
 * Zod to Anthropic tool-definition conversion, apart from `#lib/anthropic`
 * so that listing the tools does not load the API client.
 *
 * @module tool-schema
 */

import * as z from "zod";
import type { ChatTool } from "#lib/anthropic";

/**
 * Converts a Zod schema into an Anthropic tool definition via
 * `z.toJSONSchema()`. The JSON Schema `$schema` dialect marker is
 * dropped: the API assumes draft 2020-12 and it would only add request
 * bytes to every call.
 */
export function zodToTool(name: string, description: string, schema: z.ZodType): ChatTool {
  const { $schema: _dialect, ...inputSchema } = z.toJSONSchema(schema);
  return {
    name,
    description,
    input_schema: { ...inputSchema, type: "object" },
  };
}
