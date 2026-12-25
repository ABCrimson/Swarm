import { RecorderTitle } from "#components/recorder/RecorderHead";
import { Button } from "#components/ui/Button";

/** The strip with nothing on it: it is being read, there is nothing yet, or it could not be read. */
export function BlankStrip({
  title,
  state,
  onSpawn,
  onRetry,
}: {
  readonly title: string;
  readonly state: "loading" | "empty" | "failed";
  readonly onSpawn: () => void;
  readonly onRetry: () => void;
}): React.ReactElement {
  const { range, heading, words } = BLANKS[state];
  return (
    <>
      <RecorderTitle title={title} range={range} />
      <div className="rec-blank" data-state={state} aria-busy={state === "loading"}>
        <div role={state === "failed" ? "alert" : "status"}>
          <h2>{heading}</h2>
          <p>{words}</p>
        </div>
        {state === "empty" && (
          <Button size="sm" onClick={onSpawn}>
            Spawn A Worker
          </Button>
        )}
        {state === "failed" && (
          <Button size="sm" onClick={onRetry}>
            Read It Again
          </Button>
        )}
      </div>
    </>
  );
}

const BLANKS = {
  loading: {
    range: "Reading The Log",
    heading: "Reading The Log",
    words: "The Newest Events Come First. Earlier Ones Stay On Disk Until You Ask For Them.",
  },
  empty: {
    range: "No Events Yet",
    heading: "Nothing Recorded Yet",
    words:
      "Swarm Records What Every Worker Does, Even With This Window Closed. Spawn One And Its Lane Starts Here.",
  },
  failed: {
    range: "The Log Could Not Be Read",
    heading: "The Log Could Not Be Read",
    words: "Your Workers Are Not Affected.",
  },
} as const;
