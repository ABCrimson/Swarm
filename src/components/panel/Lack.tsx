import { PassingButton } from "#components/thread/PassingButton";

export interface LackProps {
  readonly words: string;
  /** Whether a read of it failed: that is read out when it comes. */
  readonly failed?: boolean;
  /** What brings it here. Null where nothing a person can do does. */
  readonly press?: {
    readonly label: string;
    readonly busy?: boolean;
    readonly onPress: () => void;
  } | null;
}

/** What of the log is not here, and the way to it where there is one. */
export function Lack({ words, failed = false, press = null }: LackProps): React.ReactElement {
  return (
    <div className="acts">
      <p className="said" role={failed ? "alert" : undefined}>
        {words}
      </p>
      {press !== null && (
        <PassingButton className="button" aria-busy={press.busy} onClick={() => press.onPress()}>
          {press.label}
        </PassingButton>
      )}
    </div>
  );
}
