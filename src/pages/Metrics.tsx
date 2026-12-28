import { PageHeader } from "#components/layout/PageHeader";
import { Measures } from "#components/metrics/Measures";

/** The measures of this computer and of the app's own chat. */
export function Metrics(): React.ReactElement {
  return (
    <div className="flex h-full flex-col overflow-hidden">
      <PageHeader title="Metrics" />
      <div className="page-body">
        <Measures />
      </div>
    </div>
  );
}
