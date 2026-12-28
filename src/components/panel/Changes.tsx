import { flushSync } from "react-dom";
import { type Counted, Counts, NUMBER } from "#components/panel/Counts";
import { FileDiff } from "#components/panel/FileDiff";
import { ShipFoot } from "#components/panel/ShipFoot";
import { PassingButton } from "#components/thread/PassingButton";
import type { OpenFile, Changes as ThreadChanges } from "#hooks/useChanges";
import { escapeForDisplay, escapePathForDisplay } from "#lib/display-escape";
import { clock, day } from "#lib/recorder/clock";
import type { FileWrite, Recording } from "#lib/recorder/recording";
import type { ChangedFile, WorkerChanges } from "#lib/thread/changes";
import { commitPaths, type ShipStand } from "#lib/thread/ship";
import type { ThreadRow } from "#lib/thread/threads";

/** The most paths that are named of what was not compared. */
const NAMED = 20;

const WORDS: Readonly<Record<ChangedFile["status"], string | null>> = {
  added: "New",
  modified: null,
  deleted: "Deleted",
  renamed: "Renamed",
};

const OUT = "Not In This Commit";

/** A reason of git or of the server, as the end of a sentence. */
const reason = (error: string): string => `${escapeForDisplay(error).replace(/\.$/, "")}.`;

function countWords({ insertions, deletions }: Counted): string {
  if (insertions === null || deletions === null) return "Not Counted";
  const words = [
    insertions > 0 ? `${NUMBER.format(insertions)} Added` : null,
    deletions > 0 ? `${NUMBER.format(deletions)} Removed` : null,
  ].filter((one) => one !== null);
  return words.length === 0 ? "0 Lines" : words.join(", ");
}

/** The folder and the name of a path that is spelled for the page already. */
function partsOf(shown: string): { readonly folder: string; readonly name: string } {
  const cut = shown.lastIndexOf("/") + 1;
  return { folder: shown.slice(0, cut), name: shown.slice(cut) };
}

/** A path that is spelled for the page already, its name in ink. Without room for all of it the folder is cut in its middle, and the name last. */
function Path({ shown }: { readonly shown: string }): React.ReactElement {
  const { folder, name } = partsOf(shown);
  const last = folder.lastIndexOf("/", folder.length - 2) + 1;
  return (
    <span className="changed-path" dir="ltr">
      <span>{folder.slice(0, last)}</span>
      <span>{folder.slice(last)}</span>
      <span>{name}</span>
    </span>
  );
}

/** What stands over the files: how many they are, and what git counted. */
function Sum({
  list: { files, truncated, whyTruncated },
  reading,
}: {
  readonly list: WorkerChanges;
  readonly reading: boolean;
}): React.ReactElement {
  const known = files.filter(
    ({ insertions, deletions }) => insertions !== null && deletions !== null,
  );
  const sum = {
    insertions: known.reduce((all, one) => all + (one.insertions ?? 0), 0),
    deletions: known.reduce((all, one) => all + (one.deletions ?? 0), 0),
  };
  const hasSum = files.length > 0 && !truncated;
  return (
    <>
      <div className="changed-head">
        <h3>Whole Thread</h3>
        <p>
          {hasSum && (
            <>
              {`${NUMBER.format(files.length)} ${files.length === 1 ? "File" : "Files"}`}
              {known.length === files.length ? " " : known.length === 0 ? ", " : ", At Least "}
              {known.length === 0 ? "Not Counted" : <Counts {...sum} />}
            </>
          )}
          {reading && (hasSum ? ", Reading Again" : "Reading Again")}
        </p>
      </div>
      {truncated && (
        <p className="said">
          {`Not Every File Could Be Listed.${whyTruncated === null ? "" : ` ${reason(whyTruncated)}`}`}
        </p>
      )}
    </>
  );
}

/** When one of the thread's edits was made; the day, where it is not that of the last thing recorded. */
const timeOf = (at: number, { to }: Recording): string =>
  day(at) === day(to) ? clock(at) : `${day(at)}, ${clock(at)}`;

/** Who wrote the file, as far as the log says it, and the way to the last of those steps. */
function Edits({
  writes,
  recording,
  isPart,
  onStep,
}: {
  readonly writes: readonly FileWrite[];
  readonly recording: Recording;
  /** Whether a part of the thread's log is not here. */
  readonly isPart: boolean;
  readonly onStep: (seq: number) => void;
}): React.ReactElement {
  const last = writes.at(-1);
  if (last === undefined) {
    return (
      <p className="changed-edits">
        {isPart
          ? "No Edit Of This File Is In What Is Loaded Of The Log."
          : "No Edit Of This File Is Recorded. A Command May Have Changed It."}
      </p>
    );
  }
  const times = writes.length === 1 ? "Once" : `${NUMBER.format(writes.length)} Times`;
  return (
    <p className="changed-edits">
      <button type="button" onClick={() => onStep(last.seq)}>
        {`Edited ${isPart ? "At Least " : ""}${times}, Last At ${timeOf(last.at, recording)}`}
      </button>
    </p>
  );
}

/** Why the lines of an open file are not here, or are old. Some reasons are whole sentences. */
const isWhole = (error: string): boolean => /^(?:Not Shown:|This )/.test(error);

function FileRow({
  file,
  open,
  wide,
  isOut,
  onToggle,
  children,
}: {
  readonly file: ChangedFile;
  /** It is listed, and what would be committed now does not hold it. */
  readonly isOut: boolean;
  /** Null while it is closed. */
  readonly open: OpenFile | null;
  readonly wide: boolean;
  readonly onToggle: (path: string) => void;
  /** Who wrote it. */
  readonly children: React.ReactNode;
}): React.ReactElement {
  const { path, status, withheld, insertions, deletions } = file;
  const shown = escapePathForDisplay(path);
  const { folder, name } = partsOf(shown);
  const word = WORDS[status];
  const inside = (
    <>
      <Path shown={shown} />
      {word !== null && <span className="changed-word">{word}</span>}
      {isOut && <span className="changed-word">{OUT}</span>}
      <Counts {...{ insertions, deletions }} />
    </>
  );
  if (withheld !== null) {
    return (
      <li>
        <div className="changed" title={shown}>
          {inside}
        </div>
        <p className="changed-edits">{`Not Shown: ${escapeForDisplay(withheld)}`}</p>
      </li>
    );
  }
  const label = [
    folder === "" ? name : `${name} In ${folder.slice(0, -1)}`,
    word,
    isOut ? OUT : null,
    countWords(file),
  ].filter((one) => one !== null);
  return (
    <li>
      <button
        type="button"
        className="changed"
        aria-expanded={open !== null}
        aria-label={label.join(", ")}
        title={shown}
        onClick={({ currentTarget }) => {
          flushSync(() => onToggle(path));
          // It stood at the top while its lines went by, and its own place may be far above.
          if (open !== null) currentTarget.scrollIntoView({ block: "nearest" });
        }}
      >
        {inside}
      </button>
      {open !== null && (
        <>
          {children}
          {open.error !== null && (
            <p className="changed-edits" role="alert">
              {isWhole(open.error)
                ? escapeForDisplay(open.error)
                : `This File Could Not Be Read. ${reason(open.error)}`}
            </p>
          )}
          {open.patch !== null ? (
            <FileDiff
              file={file}
              patch={open.patch.text}
              truncated={open.patch.truncated}
              wide={wide}
            />
          ) : (
            open.error === null && <p className="changed-edits">Reading This File</p>
          )}
        </>
      )}
    </li>
  );
}

/** Why there is no list, or why it is old. Where the server says all there is to say, nobody can read it again. */
function Failure({
  error,
  thread,
  reading,
  onRead,
}: {
  readonly error: string;
  readonly thread: ThreadRow;
  readonly reading: boolean;
  readonly onRead: () => void;
}): React.ReactElement {
  if (/, So (?:There Is Nothing To Compare|Its Files Cannot Be Compared)\.$/.test(error)) {
    return (
      <>
        <p className="hollow">{escapeForDisplay(error)}</p>
        {thread.worktreePath === null && (
          <p className="said">Shipping Requires An Isolated Worktree</p>
        )}
      </>
    );
  }
  return (
    <div className="acts">
      <p role="alert">{`The Changes Could Not Be Read. ${reason(error)}`}</p>
      <PassingButton className="button" aria-busy={reading} onClick={onRead}>
        Read Again
      </PassingButton>
    </div>
  );
}

function NotCompared({
  paths,
}: {
  readonly paths: WorkerChanges["notCompared"];
}): React.ReactElement {
  const rest = paths.length - NAMED;
  return (
    <div className="changed-lack">
      <p>Not Compared:</p>
      <ul>
        {paths.slice(0, NAMED).map(({ path, why }) => {
          const shown = escapePathForDisplay(path);
          return (
            <li key={path} title={shown}>
              <Path shown={shown} />
              <span className="said">{escapeForDisplay(why)}</span>
            </li>
          );
        })}
      </ul>
      {rest > 0 && <p>{`${NUMBER.format(rest)} More`}</p>}
    </div>
  );
}

/** What the thread changed, by file, with the lines of those that are open, and under it the way out. */
export function Changes({
  thread,
  changes,
  recording,
  isPart,
  wide,
  onStep,
  stand,
  busy,
  onDraft,
}: {
  readonly thread: ThreadRow;
  readonly changes: ThreadChanges;
  readonly recording: Recording | null;
  /** Whether a part of the thread's log is not here. */
  readonly isPart: boolean;
  readonly wide: boolean;
  /** To the step at `seq` of this thread. */
  readonly onStep: (seq: number) => void;
  /** How its newest ship stands. */
  readonly stand: ShipStand;
  /** What it is at, which no ship may cut into. */
  readonly busy: "turn" | "question" | null;
  /** To its message box. */
  readonly onDraft: () => void;
}): React.ReactElement {
  const { list, open, toggle, reading, error, offered, read } = changes;
  if (!offered) return <p className="hollow">This Server Does Not Show Changes Yet</p>;
  const failure = error !== null && (
    <Failure {...{ error, thread, reading }} onRead={() => void read()} />
  );
  // One element in both, so that a ship outlives the first reading.
  const foot = thread.worktreePath !== null && (
    <ShipFoot key={thread.id} {...{ thread, changes, stand, busy, onDraft }} />
  );
  if (list === null) {
    return (
      <>
        {failure || <p className="hollow">Reading The Changes</p>}
        {foot}
      </>
    );
  }
  const { files, notCompared, truncated } = list;
  const writes = Map.groupBy(
    recording?.files.filter(({ worker }) => worker === thread.id) ?? [],
    ({ path }) => path,
  );
  const editsOf = ({ path, previousPath }: ChangedFile): readonly FileWrite[] =>
    [
      ...(writes.get(path) ?? []),
      ...((previousPath === null ? null : writes.get(previousPath)) ?? []),
    ].sort((a, b) => a.seq - b.seq);
  const staged =
    changes.mode === "staged" && changes.preflight !== null
      ? new Set(commitPaths(changes.preflight, "staged"))
      : null;
  return (
    <>
      {failure}
      <Sum {...{ list, reading }} />
      {files.length === 0 && (
        <p className="hollow">
          {truncated || notCompared.length > 0
            ? "No Difference Was Found In What Was Compared"
            : "Nothing Differs From Where This Thread Began"}
        </p>
      )}
      {files.length > 0 && (
        <ul className="changed-list">
          {files.map((file) => (
            <FileRow
              key={file.path}
              {...{ file, wide }}
              isOut={staged !== null && !staged.has(file.path)}
              open={open.get(file.path) ?? null}
              onToggle={toggle}
            >
              {recording !== null && open.has(file.path) && (
                <Edits writes={editsOf(file)} {...{ recording, isPart, onStep }} />
              )}
            </FileRow>
          ))}
        </ul>
      )}
      {notCompared.length > 0 && <NotCompared paths={notCompared} />}
      {files.length > 0 && (
        <p className="said changed-foot">The Record Ties A File To Its Edits, Not A Line.</p>
      )}
      {foot}
    </>
  );
}
