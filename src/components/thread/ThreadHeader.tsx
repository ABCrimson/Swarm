import { escapeForDisplay } from "#lib/display-escape";
import { titled } from "#lib/recorder/marks";
import { providerName } from "#lib/recorder/words";
import type { ThreadRow } from "#lib/thread/threads";
import { modelName } from "#lib/thread/words";

/** How a branch ends: the last eight of its thread's id and the dash before them. */
const BRANCH_END = 9;
/** A branch of so many letters is never cut. */
const BRANCH_LEAST = 12;
/** Letters that are all one `ch` wide: the cut then falls between two of them (shell.css). */
const EVEN = /^[ -~]*$/;

/**
 * What a tile is known by. How it fits is shell.css's: the branch gives its
 * letters first, then what stands beside the title leaves, and the title last.
 */
export function ThreadHeader({
  thread,
  waiting = 0,
  onBack,
}: {
  readonly thread: ThreadRow;
  /** How many other threads need you: where one column hides the rail, the way back to it says so. */
  readonly waiting?: number;
  readonly onBack: () => void;
}): React.ReactElement {
  const title = escapeForDisplay(thread.title);
  const { provider, model, tier } = thread;
  const runs = [
    provider === null ? null : providerName(provider),
    model === null ? null : escapeForDisplay(modelName(model)),
  ].filter((one) => one !== null);
  const back = `Back To Threads${waiting === 0 ? "" : `, ${waiting} ${waiting === 1 ? "Needs" : "Need"} You`}`;
  const branch = thread.branch === null ? null : escapeForDisplay(thread.branch);
  const cut = branch === null || branch.length <= BRANCH_LEAST ? 0 : branch.length - BRANCH_END;
  return (
    <header className="tile-head">
      <button type="button" className="quiet back" aria-label={back} onClick={onBack}>
        <svg className="icon" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M10 3 5 8l5 5" />
        </svg>
        {waiting > 0 && <span className="back-count">{waiting}</span>}
      </button>
      <div className="tile-line">
        <h1 dir="auto" title={title}>
          {title}
        </h1>
        {runs.length > 0 && (
          <span className="tile-runs" title={model === null ? undefined : escapeForDisplay(model)}>
            {runs.join(" ")}
          </span>
        )}
        {tier !== null && <span className="tile-tier">{titled(tier)}</span>}
        {branch !== null && (
          <span className="tile-branch">
            {/* Cut once, in its middle: the first part gives letters, the end stands. */}
            <code title={branch} dir="ltr">
              <span className={EVEN.test(branch) ? "even" : undefined}>{branch.slice(0, cut)}</span>
              <span>{branch.slice(cut)}</span>
            </code>
          </span>
        )}
      </div>
    </header>
  );
}
