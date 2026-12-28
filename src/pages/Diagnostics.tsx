import { PageHeader } from "#components/layout/PageHeader";
import { LogViewer } from "#components/logs/LogViewer";
import { MetricCards } from "#components/metrics/MetricsOverview";

/** What this computer and the app do now, and what the app said about it. */
export function Diagnostics(): React.ReactElement {
  return (
    <div className="flex h-full flex-col overflow-hidden">
      <PageHeader title="Diagnostics" />
      <div className="page-body flex flex-col gap-6">
        <MetricCards />
        <div className="relative min-h-80 flex-1">
          <LogViewer />
        </div>
      </div>
    </div>
  );
}
