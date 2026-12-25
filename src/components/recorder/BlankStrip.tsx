import { useLayoutEffect, useRef } from "react";
import { RecorderTitle } from "#components/recorder/RecorderHead";
import { Button } from "#components/ui/Button";

/** The strip with nothing on it: it is being read, there is nothing yet, or it could not be read. */
export function BlankStrip({
  title,
  state,
  retriedRef,
  onSpawn,
  onRetry,
}: {
  readonly title: string;
  readonly state: "loading" | "empty" | "failed";
  /** Whether the log is being read again because the button here was pressed. */
  readonly retriedRef: React.RefObject<boolean>;
  readonly onSpawn: () => void;
  readonly onRetry: () => void;
}): React.ReactElement {
  const { heading, words } = BLANKS[state];
  const buttonRef = useRef<HTMLButtonElement>(null);
  // The pressed button went with the state it stood in; the one that follows it takes the focus on.
  useLayoutEffect(() => {
    if (state === "loading" || !retriedRef.current) return;
    retriedRef.current = false;
    if (document.activeElement === document.body) buttonRef.current?.focus();
  }, [state, retriedRef]);
  return (
    <>
      <RecorderTitle title={title} range="What Every Worker Did, As One Strip Of Time" />
      <div className="rec-blank" data-state={state} aria-busy={state === "loading"}>
        <div role={state === "failed" ? "alert" : "status"}>
          <h2>{heading}</h2>
          <p>{words}</p>
        </div>
        {state === "empty" && (
          <Button ref={buttonRef} size="sm" onClick={onSpawn}>
            Spawn A Worker
          </Button>
        )}
        {state === "failed" && (
          <Button
            ref={buttonRef}
            size="sm"
            onClick={() => {
              retriedRef.current = true;
              onRetry();
            }}
          >
            Read It Again
          </Button>
        )}
      </div>
    </>
  );
}

const BLANKS = {
  loading: {
    heading: "Reading The Log",
    words: "The Newest Events Come First. Earlier Ones Stay On Disk Until You Ask For Them.",
  },
  empty: {
    heading: "Nothing Recorded Yet",
    words:
      "Swarm Records What Every Worker Does, Even With This Window Closed. Spawn One And Its Lane Starts Here.",
  },
  failed: {
    heading: "The Log Could Not Be Read",
    words: "Your Workers Are Not Affected.",
  },
} as const;
