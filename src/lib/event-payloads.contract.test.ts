// The Rust ↔ TypeScript domain-event contract, checked against the Rust
// source itself: `SwarmEvent`'s variants are exactly the keys of
// `EVENT_PAYLOAD_SCHEMAS`, and every payload struct's serde field names
// (rename_all camelCase, read from the source) equal its Zod schema's
// keys, and the closed enums' snake_case variants equal their Zod enums'
// options. A Rust `Option<…>` field accepts both undefined and null here
// (replayed rows may predate the field); every other field, bar
// `serde_json::Value`, is required. The agent payloads' types and enums
// are pinned in `#lib/agent-events.contract.test.ts`.

import { describe, expect, it } from "vitest";
import type * as z from "zod";
import {
  EVENT_PAYLOAD_SCHEMAS,
  ShipStepStatusSchema,
  WorkerInputSourceSchema,
} from "#lib/event-payloads";
import {
  enumVariants,
  eventPayloadStructs,
  renameAll,
  source,
  structFields,
} from "#test/rust-source";

const emitter = source("events/emitter.rs");
const structs = eventPayloadStructs(emitter);
const schemas: Record<string, z.ZodObject | undefined> = EVENT_PAYLOAD_SCHEMAS;

describe("event payload contract (Rust source ↔ Zod)", () => {
  it("covers every SwarmEvent variant and nothing else", () => {
    expect([...structs.keys()].toSorted()).toEqual(Object.keys(schemas).toSorted());
  });

  it.each([...structs])("%s: %s fields match", (type, name) => {
    const schema = schemas[type];
    if (!schema) throw new Error(`no schema for ${type}`);
    expect(renameAll(emitter, "struct", name), `${name} rename_all`).toBe("camelCase");
    const fields = structFields(emitter, name);
    expect([...fields.keys()].toSorted()).toEqual(Object.keys(schema.shape).toSorted());
    for (const [field, rustType] of fields) {
      const accepts = (value: unknown) => schema.shape[field]?.safeParse(value).success;
      if (rustType.startsWith("Option<")) {
        expect(accepts(undefined), `${field} undefined`).toBe(true);
        expect(accepts(null), `${field} null`).toBe(true);
      } else if (rustType !== "serde_json::Value") {
        expect(accepts(undefined), `${field} required`).toBe(false);
      }
    }
  });

  it.each([
    ["InputSource", WorkerInputSourceSchema],
    ["ShipStepStatus", ShipStepStatusSchema],
  ] as const)("%s variants match", (name, schema) => {
    expect(renameAll(emitter, "enum", name)).toBe("snake_case");
    expect(enumVariants(emitter, name)).toEqual(schema.options);
  });
});
