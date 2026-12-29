import { errorMessage } from "#lib/is-error";
import { ShipCommandError } from "#lib/tauri";
import type { ShipError } from "#store/types";

/**
 * Extracts the typed `ShipError` from a thrown `ShipCommandError`. Anything
 * else (a task panic, a network hiccup) is an `"unknown"` failure whose lead
 * says Ship cannot tell whether git ran, with the error's own text as its
 * `output` (`null` when that text is blank).
 */
export function toShipError(err: unknown): ShipError {
  if (err instanceof ShipCommandError) return err.shipError;
  const text = errorMessage(err);
  return {
    kind: "unknown",
    message:
      "The Ship Request Failed, And Ship Cannot Tell Whether Git Ran — Refresh Preflight To See What Landed, Then Ship Again.",
    remedy: null,
    output: text.trim() === "" ? null : text,
  };
}
