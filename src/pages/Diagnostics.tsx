import { useId, useState } from "react";
import { toast } from "sonner";
import { PageHeader } from "#components/layout/PageHeader";
import { LogViewer } from "#components/logs/LogViewer";
import { Measures } from "#components/metrics/Measures";
import { Button } from "#components/ui/Button";
import { escapeForDisplay, escapePathForDisplay } from "#lib/display-escape";
import { exportMetricsCSV, saveToFile } from "#lib/export";
import { errorMessage } from "#lib/is-error";
import { clockSeconds } from "#lib/recorder/clock";
import { DESKTOP_ONLY_REASON, hasCapability } from "#lib/tauri";
import { useSystemStore } from "#store/system";

async function exportMetrics(): Promise<void> {
  try {
    // Read when it is pressed: a subscription would draw this page again at every figure.
    const csv = exportMetricsCSV(useSystemStore.getState().metrics.history);
    const path = await saveToFile(csv, "swarm-metrics.csv", "CSV", "csv");
    if (path != null) toast.success(`Metrics Exported To ${escapePathForDisplay(path)}`);
  } catch (err) {
    toast.error(`Metrics Export Failed: ${escapeForDisplay(errorMessage(err))}`);
  }
}

/** Whether this computer is in trouble and since when, and what the app said about it. */
export function Diagnostics(): React.ReactElement {
  const reasonId = useId();
  const [moment, setMoment] = useState<number | null>(null);
  // It goes through a save dialog, which only the desktop has.
  const canExport = hasCapability("workspaceBrowsing");
  return (
    <div className="flex h-full flex-col overflow-hidden">
      <PageHeader
        title="Diagnostics"
        subtitle={moment === null ? "Now" : clockSeconds(moment)}
        actions={
          <>
            {!canExport && (
              <span id={reasonId} className="line-note self-center">
                {DESKTOP_ONLY_REASON}
              </span>
            )}
            <Button
              variant="ghost"
              size="sm"
              disabled={!canExport}
              title="Every Sample Since The App Started, At Most 30 Minutes"
              aria-describedby={canExport ? undefined : reasonId}
              onClick={() => void exportMetrics()}
            >
              Export Metrics
            </Button>
          </>
        }
      />
      <div className="page-body diagnostics">
        <Measures onMoment={setMoment} />
        <section className="part log-part">
          <h2>Log</h2>
          <LogViewer />
        </section>
      </div>
    </div>
  );
}
