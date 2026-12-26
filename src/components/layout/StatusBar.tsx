import { useAtom, useAtomValue } from "jotai";
import { alertThresholdsAtom } from "#lib/alerts";
import { pluralizeWorkers } from "#lib/format";
import { type Severity, severityFor } from "#lib/severity";
import { useAiStore } from "#store/ai";
import { useSystemStore } from "#store/system";
import { gpuFrameTimeAtom, themeAtom } from "#store/ui";

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

/** Health label and dot color per CPU severity. */
const HEALTH: Readonly<Record<Severity, { readonly label: string; readonly dot: string }>> = {
  good: { label: "Nominal", dot: "bg-lime" },
  warning: { label: "Moderate", dot: "bg-amber" },
  critical: { label: "High Load", dot: "bg-rose" },
};

/**
 * Status bar, the last row of the main column: system health, worker
 * count, what the Anthropic API chat has cost since the app started (once it
 * has used tokens), and (toggleable) the particle background's GPU frame time.
 * The agents are not in that figure: Claude Code reports a cost turn by turn,
 * Codex none.
 *
 * Only the health label is a live region (`role="status"`): it changes
 * rarely and is worth announcing. The fast-changing numbers and the
 * toggle stay out of it so screen readers are not flooded.
 */
export function StatusBar(): React.ReactElement {
  const workerCount = useSystemStore((s) => s.metrics.workerCount) ?? 0;
  const cpuPercent = useSystemStore((s) => s.metrics.cpuPercent) ?? 0;
  const spentUsd = useAiStore(({ cumulativeUsage: usage }) =>
    usage.totalInputTokens + usage.totalOutputTokens > 0 ? usage.totalCostUsd : null,
  );
  const gpuFrameTime = useAtomValue(gpuFrameTimeAtom);
  // Shared with Settings' "GPU Frame Time Overlay" toggle: one persisted setting.
  const [theme, setTheme] = useAtom(themeAtom);
  const showGpu = theme.gpuOverlay;
  const thresholds = useAtomValue(alertThresholdsAtom);
  const { label, dot } =
    HEALTH[
      severityFor(cpuPercent, {
        warning: thresholds.cpuWarning,
        critical: thresholds.cpuCritical,
      })
    ];

  return (
    <footer className="glass-panel flex h-7 shrink-0 items-center justify-between border-border border-t px-4 text-fg-muted text-xs">
      <div className="flex items-center gap-4">
        <span role="status" className="flex items-center gap-1.5">
          <span aria-hidden="true" className={`size-1.5 rounded-full ${dot}`} />
          {label}
        </span>
        <span aria-hidden="true" className="h-3 w-px bg-border-2" />
        <span className="tabular-nums">{pluralizeWorkers(workerCount)}</span>
      </div>

      <div className="flex items-center gap-4">
        {spentUsd !== null && (
          <span title="What The Anthropic API Chat Has Cost Since The App Started, Without Claude Code And Codex">
            API Chat Spend <span className="font-mono tabular-nums">{usd.format(spentUsd)}</span>
          </span>
        )}
        {showGpu && (
          <>
            {spentUsd !== null && <span aria-hidden="true" className="h-3 w-px bg-border-2" />}
            <span title="Time The GPU Took To Finish The Last Particle Frames">
              GPU <span className="font-mono tabular-nums">{gpuFrameTime.toFixed(1)}ms</span>
            </span>
          </>
        )}
        <button
          type="button"
          onClick={() => setTheme((prev) => ({ ...prev, gpuOverlay: !prev.gpuOverlay }))}
          aria-label={showGpu ? "Hide GPU Frame Time" : "Show GPU Frame Time"}
          className="cursor-pointer rounded px-1.5 py-0.5 text-xs transition-colors duration-150 hover:bg-surface-2 hover:text-plasma"
        >
          {showGpu ? "Hide GPU" : "Show GPU"}
        </button>
      </div>
    </footer>
  );
}
