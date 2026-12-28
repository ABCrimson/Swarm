import { PageHeader } from "#components/layout/PageHeader";
import { LogViewer } from "#components/logs/LogViewer";

/** What the app and its threads wrote down. */
export function Logs(): React.ReactElement {
  return (
    <div className="flex h-full flex-col overflow-hidden">
      <PageHeader title="Logs" />
      <div className="page-body">
        <LogViewer />
      </div>
    </div>
  );
}
