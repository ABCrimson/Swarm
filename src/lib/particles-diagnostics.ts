// ── "Pipeline can't start" diagnostics ──
//
// Module-level (not component state) so the guard survives re-renders and
// remounts (StrictMode). It fires once per change of reason: the same
// reason recurring (re-renders, remounts, retries after a device loss)
// stays silent, while a retry that surfaces a different reason reports it
// once. Only the last reported reason is remembered.

import { toast } from "sonner";
import type { WebGPUUnavailableReason } from "#lib/webgpu";
import { useLogStore } from "#store/logs";

let lastWarnedReason: WebGPUUnavailableReason | null = null;

/** Resets the one-time-per-reason guard. Test-only — production code never calls this. */
export function resetParticlesUnavailableWarning(): void {
  lastWarnedReason = null;
}

/**
 * Writes to the app's log why the particle background cannot start, unless that
 * reason was the last one reported. It also briefly toasts the reasons a user can
 * act on or would not expect; a WebView that does not expose WebGPU at all (every
 * launch on WebKitGTK) is logged only, because the user did not ask for the
 * background and cannot enable it. Returns what takes the toast away again: it
 * is about the view that has the background, and leaves with it.
 */
export function warnParticlesUnavailable(
  reason: WebGPUUnavailableReason,
): (() => void) | undefined {
  if (lastWarnedReason === reason) return;
  lastWarnedReason = reason;

  useLogStore.getState().addEntry({
    timestamp: Date.now(),
    level: "warn",
    source: "particles",
    message: `Particle Background Unavailable: ${reason}`,
  });
  if (reason === "WebGPU Is Not Exposed By This WebView") return;
  const shown = toast("Particle Background Off", { description: reason, duration: 3000 });
  return () => toast.dismiss(shown);
}
