// The Rust ↔ TypeScript agent-event contract, checked against the Rust
// source itself: every payload struct's serde field names (rename_all
// camelCase, read from the source) must equal its Zod schema's keys, with
// Rust `Option<…>` fields accepting both undefined and null on this side
// and every other field (bar `serde_json::Value`) required, and every
// closed enum's snake_case variants (rename_all read from the source)
// must equal its Zod enum's options.

import { describe, expect, it } from "vitest";
import type * as z from "zod";
import {
  AgentBlockPayloadSchema,
  AgentModelChangedPayloadSchema,
  AgentPermissionRequestPayloadSchema,
  AgentPermissionResolvedPayloadSchema,
  AgentSessionExitedPayloadSchema,
  AgentSessionListSchema,
  AgentSessionSnapshotSchema,
  AgentSessionStartedPayloadSchema,
  AgentToolCallPayloadSchema,
  AgentToolResultPayloadSchema,
  AgentTurnDeltaPayloadSchema,
  AgentTurnDispatchedPayloadSchema,
  AgentTurnRequestedPayloadSchema,
  AgentTurnSettledPayloadSchema,
  AgentTurnStatusSchema,
  CancelGranularitySchema,
  CapabilitiesSchema,
  ModelChangeScopeSchema,
  OpenPermissionSchema,
  OpenTurnSchema,
  PermissionDecisionSchema,
  ProbeReportSchema,
  ProviderIdSchema,
  ResolvedBySchema,
  TrustTierSchema,
  TurnSlotsSchema,
} from "#lib/agent-events";
import { enumVariants, renameAll, source, structFields } from "#test/rust-source";

const emitter = source("events/emitter.rs");
const adapter = source("agent/adapter.rs");

const STRUCTS: readonly [string, string, z.ZodObject][] = [
  [emitter, "AgentSessionStartedPayload", AgentSessionStartedPayloadSchema],
  [emitter, "AgentTurnRequestedPayload", AgentTurnRequestedPayloadSchema],
  [emitter, "AgentTurnDispatchedPayload", AgentTurnDispatchedPayloadSchema],
  [emitter, "AgentTurnDeltaPayload", AgentTurnDeltaPayloadSchema],
  [emitter, "AgentBlockPayload", AgentBlockPayloadSchema],
  [emitter, "AgentToolCallPayload", AgentToolCallPayloadSchema],
  [emitter, "AgentToolResultPayload", AgentToolResultPayloadSchema],
  [emitter, "AgentPermissionRequestPayload", AgentPermissionRequestPayloadSchema],
  [emitter, "AgentPermissionResolvedPayload", AgentPermissionResolvedPayloadSchema],
  [emitter, "AgentTurnSettledPayload", AgentTurnSettledPayloadSchema],
  [emitter, "AgentModelChangedPayload", AgentModelChangedPayloadSchema],
  [emitter, "AgentSessionExitedPayload", AgentSessionExitedPayloadSchema],
  [adapter, "Capabilities", CapabilitiesSchema],
  [adapter, "ProbeReport", ProbeReportSchema],
  [adapter, "OpenTurn", OpenTurnSchema],
  [adapter, "OpenPermission", OpenPermissionSchema],
  [adapter, "AgentSessionSnapshot", AgentSessionSnapshotSchema],
  [source("agent/scheduler.rs"), "TurnSlots", TurnSlotsSchema],
  [source("commands/agent.rs"), "AgentSessionList", AgentSessionListSchema],
];

const ENUMS: readonly [string, string, z.ZodEnum][] = [
  [adapter, "ProviderId", ProviderIdSchema],
  [adapter, "CancelGranularity", CancelGranularitySchema],
  [adapter, "PermissionDecision", PermissionDecisionSchema],
  [adapter, "AgentTurnStatus", AgentTurnStatusSchema],
  [emitter, "ResolvedBy", ResolvedBySchema],
  [emitter, "ModelChangeScope", ModelChangeScopeSchema],
  [adapter, "TrustTier", TrustTierSchema],
];

describe("agent event contract (Rust source ↔ Zod)", () => {
  it.each(STRUCTS)("%#: $1 fields match", (src, name, schema) => {
    expect(renameAll(src, "struct", name), `${name} rename_all`).toBe("camelCase");
    const fields = structFields(src, name);
    expect([...fields.keys()].toSorted()).toEqual(Object.keys(schema.shape).toSorted());
    for (const [field, type] of fields) {
      const accepts = (value: unknown) => schema.shape[field]?.safeParse(value).success;
      if (type.startsWith("Option<")) {
        // Without `skip_serializing_if`, serde writes `None` as `null`.
        expect(accepts(undefined), `${field} undefined`).toBe(true);
        expect(accepts(null), `${field} null`).toBe(true);
      } else if (type !== "serde_json::Value") {
        // A `serde_json::Value` is any JSON, mirrored as `z.unknown()`.
        expect(accepts(undefined), `${field} required`).toBe(false);
      }
    }
  });

  it.each(ENUMS)("%#: $1 variants match", (src, name, schema) => {
    expect(renameAll(src, "enum", name), `${name} rename_all`).toBe("snake_case");
    expect(enumVariants(src, name)).toEqual(schema.options);
  });
});
