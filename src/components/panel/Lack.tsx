import { useState } from "react";
import { PassingButton } from "#components/thread/PassingButton";
import type { useRecorderFeed } from "#hooks/useRecorderFeed";

/** The log of all threads, as the list reads it: no thread's own read tells what else was started. */
export type Swarm = ReturnType<typeof useRecorderFeed>;

export interface LackProps {
  readonly words: string;
  /** Whether a read of it failed: that is read out when it comes. */
  readonly failed?: boolean;
  /** Whether it is being read now, with nothing to press for whoever comes to it meanwhile. */
  readonly reading?: boolean;
  /** What brings it here. Null where nothing a person can do does. */
  readonly press?: {
    readonly label: string;
    readonly busy?: boolean;
    readonly onPress: () => void;
  } | null;
}

/** What of the log is not here, and the way to it where there is one. */
export function Lack({
  words,
  failed = false,
  reading = false,
  press = null,
}: LackProps): React.ReactElement {
  /** The button that was pressed here: it stays under the finger, and keeps the focus, while it reads. */
  const [pressed, setPressed] = useState<string | null>(null);
  const label = press?.label ?? (reading ? pressed : null);
  return (
    <div className="acts">
      <p className="said" role={failed ? "alert" : undefined}>
        {words}
      </p>
      {label !== null && (
        <PassingButton
          className="button"
          aria-busy={reading || press?.busy}
          onClick={() => {
            setPressed(label);
            press?.onPress();
          }}
        >
          {label}
        </PassingButton>
      )}
    </div>
  );
}

/** What of the log of all threads is not here, in which `more` may be; null when all of it is. */
export function swarmLack(
  { state, retry, loadEarlier }: Swarm,
  isAway: boolean,
  more: string,
): LackProps | null {
  const { recording, status, earlier, earlierError, loadingEarlier: busy } = state;
  const isWhole =
    status === "ready" && recording !== null && !recording.earlier && recording.tears.length === 0;
  // The threads go on without this page.
  if (isAway) {
    const part = isWhole ? "Nothing Is Heard Now" : "Part Of The Log Is Not Loaded";
    return { words: `${part}, And The Server Is Away.` };
  }
  if (isWhole) return null;
  if (status === "loading") return { words: "The Log Is Being Read.", reading: true };
  const lost = `Part Of The Log Could Not Be Read, And ${more} May Be In It.`;
  if (status === "ready" && earlier !== null) {
    const press = { label: "Load Earlier Events", busy, onPress: loadEarlier };
    return earlierError === null
      ? { words: `Part Of The Log Is Not Loaded, And ${more} May Be In It.`, press }
      : { words: lost, failed: true, press };
  }
  return { words: lost, failed: true, press: { label: "Read It Again", onPress: retry } };
}
