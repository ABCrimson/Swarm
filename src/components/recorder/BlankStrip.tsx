import { useLayoutEffect, useRef } from "react";
import { PageHeader } from "#components/layout/PageHeader";
import { Button } from "#components/ui/Button";
import { isNowhere } from "#hooks/usePageKeys";

/** The strip with nothing on it: it is being read, there is nothing yet, or what there may be is not loaded or could not be read. */
export function BlankStrip({
  title,
  state,
  note = null,
  shownRef,
  retriedRef,
  onSpawn,
  onRetry,
}: {
  readonly title: string;
  readonly state: keyof typeof BLANKS;
  /** The way to what is not loaded. */
  readonly note?: React.ReactNode;
  /** Whether the recorder was on screen before this. */
  readonly shownRef: React.RefObject<boolean>;
  /** Whether the log is being read again because the button here was pressed. */
  readonly retriedRef: React.RefObject<boolean>;
  readonly onSpawn: () => void;
  readonly onRetry: () => void;
}): React.ReactElement {
  const { heading, words } = BLANKS[state];
  const failed = state === "failed" || state === "torn";
  const buttonRef = useRef<HTMLButtonElement>(null);
  // The pressed button went with the state it stood in; the one that follows it takes the focus on.
  useLayoutEffect(() => {
    if (state === "loading" || !retriedRef.current) return;
    retriedRef.current = false;
    if (isNowhere(document.activeElement)) buttonRef.current?.focus();
  }, [state, retriedRef]);
  return (
    <>
      <PageHeader
        title={title}
        subtitle="What Every Thread Did, As One Strip Of Time"
        shownRef={shownRef}
      />
      <div className="rec-blank" data-state={state} aria-busy={state === "loading"}>
        <div role={failed ? "alert" : "status"}>
          <h2>{heading}</h2>
          <p>{words}</p>
          {note !== null && <p>{note}</p>}
        </div>
        {state === "empty" && (
          <Button ref={buttonRef} size="sm" onClick={onSpawn}>
            New Thread
          </Button>
        )}
        {failed && (
          <Button ref={buttonRef} size="sm" onClick={onRetry}>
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
      "Swarm Records What Every Thread Does, Even With This Window Closed. Start One And Its Lane Begins Here.",
  },
  unread: {
    heading: "No Thread Is Loaded Yet",
    words: "What Is Loaded Of The Log Names None That Belongs Here. Earlier Events May.",
  },
  torn: {
    heading: "No Thread Is Loaded",
    words: "Part Of The Log Could Not Be Read. Your Threads Are Not Affected.",
  },
  failed: {
    heading: "The Log Could Not Be Read",
    words: "Your Threads Are Not Affected.",
  },
} as const;
