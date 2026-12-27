import { useId, useState } from "react";
import { showModalOnMount } from "#components/ui/dialog";
import { useNow } from "#hooks/useNow";
import { escapeForDisplay, escapePathForDisplay } from "#lib/display-escape";
import { elapsed } from "#lib/recorder/clock";
import type { ThreadRow } from "#lib/thread/threads";
import { useLostAt } from "#store/link";
import { useNotices } from "#store/notices";
import { useWorkerStore } from "#store/workers";

/** One thing that is known of a thread, or that nobody recorded. */
function Fact({
  name,
  value,
}: {
  readonly name: string;
  /** Safe to draw. */
  readonly value: string | null;
}): React.ReactElement {
  return (
    <div>
      <dt>{name}</dt>
      <dd>{value === null ? "Not Recorded" : <bdi>{value}</bdi>}</dd>
    </div>
  );
}

/** The particulars of a thread, for whoever looks for it outside of Swarm. */
export function ThreadDetails({
  thread,
  onClose,
}: {
  readonly thread: ThreadRow;
  readonly onClose: () => void;
}): React.ReactElement {
  const { id, title, repoRoot, worktreePath, branch, baseCommit } = thread;
  const titleId = useId();
  const worker = useWorkerStore((s) => s.workers.get(id));
  const listed = useWorkerStore((s) => s.listed);
  const now = useNow(1000);
  const heardAt = useLostAt();
  const [refused, setRefused] = useState(false);
  const began = Date.parse(worker?.startedAt ?? "");
  // The number of a process that is gone may be another one's by now.
  const ended = listed && worker === undefined ? "It Has Ended" : null;
  const copy = async (dialog: HTMLDialogElement | null, folder: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(folder);
    } catch {
      // Here, where the folder can still be selected by hand.
      setRefused(true);
      return;
    }
    // Nobody hears a notice that is said under a dialog.
    dialog?.close();
    useNotices.getState().say("Folder Copied");
  };
  return (
    <dialog
      ref={showModalOnMount}
      closedby="any"
      aria-labelledby={titleId}
      className="details"
      onClose={onClose}
    >
      <h2 id={titleId} dir="auto">
        {escapeForDisplay(title)}
      </h2>
      <dl>
        <Fact name="Thread" value={id} />
        <Fact name="Process" value={worker?.pid === undefined ? ended : `${worker.pid}`} />
        {ended === null && (
          <Fact
            name={heardAt === null ? "Running For" : "Was Running For"}
            value={Number.isNaN(began) ? null : elapsed((heardAt ?? now) - began)}
          />
        )}
        <Fact
          name="Folder"
          value={worktreePath === null ? null : escapePathForDisplay(worktreePath)}
        />
        <Fact name="Repository" value={repoRoot === null ? null : escapePathForDisplay(repoRoot)} />
        <Fact name="Branch" value={branch === null ? null : escapeForDisplay(branch)} />
        <Fact name="Begun From" value={baseCommit === null ? null : escapeForDisplay(baseCommit)} />
      </dl>
      {refused && <p role="alert">The Clipboard Refused. The Folder Was Not Copied</p>}
      <div className="details-acts">
        {worktreePath !== null && (
          <button
            type="button"
            className="button plain"
            onClick={({ currentTarget }) =>
              void copy(currentTarget.closest("dialog"), worktreePath)
            }
          >
            Copy Folder
          </button>
        )}
        <button
          type="button"
          className="button"
          onClick={({ currentTarget }) => currentTarget.closest("dialog")?.close()}
        >
          Close
        </button>
      </div>
    </dialog>
  );
}
