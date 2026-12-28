import { PageHeader } from "#components/layout/PageHeader";
import { Measures } from "#components/metrics/Measures";

/** The first page of the classic frame: the measures. */
export function Dashboard(): React.ReactElement {
  return (
    <div className="page">
      <PageHeader title="Dashboard" />
      <div className="page-body">
        <Measures />
      </div>
    </div>
  );
}
