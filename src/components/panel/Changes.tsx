import { Activity, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Counts, countWords, NUMBER } from "#components/panel/Counts";
import { DiffLines, FileDiff } from "#components/panel/FileDiff";
import { Path, spokenPath } from "#components/panel/Path";
import { ShipFoot } from "#components/panel/ShipFoot";
import { keepInTab } from "#hooks/keepInTab";
import type { OpenFile, Changes as ThreadChanges } from "#hooks/useChanges";
import { escapeForDisplay, escapePathForDisplay } from "#lib/display-escape";
import { clock, day } from "#lib/recorder/clock";
import { gitPath } from "#lib/recorder/payload";
import { type FileWrite, partlyLoaded, type Recording } from "#lib/recorder/recording";
import { type ChangedFile, linesOf, type WorkerChanges } from "#lib/thread/changes";
import { type CallEdit, editsIn, hunksIn, type TurnFile } from "#lib/thread/edits";
import { commitPaths, type LogLack, type ShipStand } from "#lib/thread/ship";
import type { ThreadRow } from "#lib/thread/threads";
import type { ThreadTurn } from "#lib/thread/turns";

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

/** Which of the two the tab shows: what git says of the whole thread, or what the calls of one turn say. */
function View({
  isOne,
  onOne,
}: {
  readonly isOne: boolean;
  readonly onOne: (isOne: boolean) => void;
}): React.ReactElement {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset would be drawn as one, and has nothing to send
    <div role="group" aria-label="What Is Shown" className="changed-view">
      {[false, true].map((one) => (
        <button
          key={one ? "turn" : "thread"}
          type="button"
          className="changed-by"
          aria-pressed={one === isOne}
          onClick={() => onOne(one)}
        >
          {one ? "This Turn" : "Whole Thread"}
        </button>
      ))}
    </div>
  );
}

/** What stands over the files: what they are of, how many they are, and their lines. */
function Sum({
  view,
  files,
  isPart = false,
  reading = false,
}: {
  /** The way to the other view; null where there is none. */
  readonly view: React.ReactElement | null;
  /** None where their number says nothing. */
  readonly files: Parameters<typeof linesOf>[0];
  /** There may be more of them, or more lines in them. */
  readonly isPart?: boolean;
  readonly reading?: boolean;
}): React.ReactElement {
  const { known, ...sum } = linesOf(files);
  const hasSum = files.length > 0;
  const isWhole = known === files.length && !isPart;
  return (
    <div className="changed-head">
      {view ?? <h3 tabIndex={-1}>Whole Thread</h3>}
      <p>
        {hasSum && (
          <>
            {`${NUMBER.format(files.length)} ${files.length === 1 ? "File" : "Files"}`}
            {known === 0 ? ", " : isWhole ? " " : ", At Least "}
            {known === 0 ? "Not Counted" : <Counts {...sum} />}
          </>
        )}
        {reading && (hasSum ? ", Reading Again" : "Reading Again")}
      </p>
    </div>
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
  isSought,
  onSought,
  onToggle,
  children,
}: {
  readonly file: ChangedFile;
  /** It is listed, and what would be committed now does not hold it. */
  readonly isOut: boolean;
  /** Somebody asked for it elsewhere; `onSought` once it is in sight. */
  readonly isSought: boolean;
  readonly onSought: () => void;
  /** Null while it is closed. */
  readonly open: OpenFile | null;
  readonly wide: boolean;
  readonly onToggle: (path: string) => void;
  /** Who wrote it. */
  readonly children: React.ReactNode;
}): React.ReactElement {
  const { path, status, withheld, insertions, deletions } = file;
  const shown = escapePathForDisplay(path);
  const word = WORDS[status];
  const rowRef = useRef<HTMLLIElement>(null);
  const bring = useEffectEvent(() => {
    rowRef.current?.scrollIntoView({ block: "start" });
    onSought();
  });
  useLayoutEffect(() => {
    if (isSought) bring();
  }, [isSought]);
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
      <li ref={rowRef}>
        <div className="changed" title={shown}>
          {inside}
        </div>
        <p className="changed-edits">{`Not Shown: ${escapeForDisplay(withheld)}`}</p>
      </li>
    );
  }
  const label = [spokenPath(shown), word, isOut ? OUT : null, countWords(file)].filter(
    (one) => one !== null,
  );
  return (
    <li ref={rowRef}>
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
      <button type="button" className="button" aria-busy={reading} onClick={onRead}>
        Read Again
      </button>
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

/** What is to be said of the lines of one call beside them, or in their place. */
function saidOf({ added, removed, lines }: CallEdit): string | null {
  if (lines !== null) {
    return added === null ? "Not Counted: It Was Changed In Every Place Where It Stood." : null;
  }
  if (added === null) return "Not Counted, Not Kept";
  if (removed !== null) return "Counted, Not Kept";
  const count = `${NUMBER.format(added)} ${added === 1 ? "Line" : "Lines"}`;
  return `Written Whole, ${count}. What Stood There Before Is Not Recorded.`;
}

/** One file as the calls of a turn say it. */
function TurnFileRow({
  file: { path, added, removed, calls },
  wasOpen,
  wide,
  onStep,
}: {
  readonly file: TurnFile;
  readonly wasOpen: boolean;
  readonly wide: boolean;
  readonly onStep: (seq: number) => void;
}): React.ReactElement {
  const [open, setOpen] = useState(wasOpen);
  const shown = escapePathForDisplay(path);
  const counts = { insertions: added, deletions: removed };
  return (
    <li>
      <button
        type="button"
        className="changed"
        aria-expanded={open}
        aria-label={`${spokenPath(shown)}, ${countWords(counts)}`}
        title={shown}
        onClick={({ currentTarget }) => {
          flushSync(() => setOpen(!open));
          if (open) currentTarget.scrollIntoView({ block: "nearest" });
        }}
      >
        <Path shown={shown} />
        <Counts {...counts} />
      </button>
      {open &&
        calls.map((one) => {
          const said = saidOf(one);
          return (
            <section key={one.seq} aria-label={`Edited At ${clock(one.at)}`}>
              <p className="changed-edits">
                <button type="button" onClick={() => onStep(one.seq)}>
                  {`Edited At ${clock(one.at)}`}
                </button>
              </p>
              {said !== null && <p className="changed-edits">{said}</p>}
              {one.lines !== null && (
                <div className="file-diff">
                  <DiffLines hunks={hunksIn(one.lines)} wide={wide} cut={null} />
                </div>
              )}
            </section>
          );
        })}
    </li>
  );
}

/** What one turn changed, by its calls. Git was not asked: it knows the thread, and no turn. */
function OneTurn({
  view,
  turn,
  recording,
  selected,
  wide,
  onStep,
}: {
  readonly view: React.ReactElement;
  readonly turn: ThreadTurn;
  readonly recording: Recording | null;
  readonly selected: number | null;
  readonly wide: boolean;
  readonly onStep: (seq: number) => void;
}): React.ReactElement {
  const root = recording?.lanes.get(turn.turn.worker)?.root ?? null;
  const { edits } = editsIn(
    turn.items.filter((item) => item.kind === "step"),
    root,
  );
  const isPart = recording === null || partlyLoaded(recording, turn.turn);
  // The one that the selected step wrote is what is asked for, and one alone is.
  const first =
    edits.find(({ calls }) => calls.some(({ seq }) => seq === selected)) ??
    (edits.length === 1 ? edits[0] : undefined);
  const files = edits.map(({ added, removed }) => ({ insertions: added, deletions: removed }));
  return (
    <>
      <Sum {...{ view, files, isPart }} />
      {edits.length === 0 ? (
        <p className="hollow">
          {isPart
            ? "No File Edit Of This Turn Is In What Is Loaded Of The Log"
            : "No File Edits Were Recorded In This Turn"}
        </p>
      ) : (
        <>
          <p className="changed-edits">
            As The Calls Say It. Later Turns May Have Changed It Again.
          </p>
          <ul className="changed-list">
            {edits.map((file) => (
              <TurnFileRow
                key={file.path}
                {...{ file, wide, onStep }}
                wasOpen={file.path === first?.path}
              />
            ))}
          </ul>
        </>
      )}
    </>
  );
}

/** What the thread changed, by file, with the lines of those that are open, and under it the way out. */
export function Changes(props: React.ComponentProps<typeof Tab>): React.ReactElement {
  return (
    <div ref={keepInTab}>
      <Tab {...props} />
    </div>
  );
}

function Tab({
  thread,
  changes,
  recording,
  isPart,
  wide,
  onStep,
  stand,
  lack,
  onReadLog,
  busy,
  onDraft,
  toShip,
  onShip,
  toFile,
  onFile,
  turn,
  selected,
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
  /** Why the log cannot say that no ship runs, null when it can; and the way to read what is missing. */
  readonly lack: LogLack | null;
  readonly onReadLog: () => void;
  /** What it is at, which no ship may cut into. */
  readonly busy: "turn" | "question" | null;
  /** To its message box. */
  readonly onDraft: () => void;
  /** Somebody asked for its foot, and has not been brought there. */
  readonly toShip: boolean;
  readonly onShip: () => void;
  /** The file that somebody asked for, by its path in git; `onFile` once it is in sight. */
  readonly toFile: string | null;
  readonly onFile: () => void;
  /** The turn of the selected event, which can be shown alone; and that event. */
  readonly turn: ThreadTurn | null;
  readonly selected: number | null;
}): React.ReactElement {
  /** The thread of which one turn is wanted. */
  const [oneOf, setOneOf] = useState<string | null>(null);
  // Both are of the whole thread, and so is what another thread begins with.
  if (oneOf !== null && (oneOf !== thread.id || toShip || toFile !== null)) setOneOf(null);
  const one = oneOf === null ? null : turn;
  const view = turn !== null && (
    <View isOne={one !== null} onOne={(isOne) => setOneOf(isOne ? thread.id : null)} />
  );
  const { list, open, toggle, reading, error, offered, read } = changes;
  const failure = error !== null && (
    <Failure {...{ error, thread, reading }} onRead={() => void read()} />
  );
  // One element in all, so that a ship outlives the first reading. It sends what git says, so it is not
  // under what only the calls say.
  const foot = thread.worktreePath !== null && offered && (
    <Activity key={thread.id} mode={one === null ? "visible" : "hidden"}>
      <ShipFoot {...{ thread, changes, stand, lack, onReadLog, busy, onDraft, toShip, onShip }} />
    </Activity>
  );
  if (one !== null && view) {
    return (
      <>
        <OneTurn key={one.id} {...{ view, recording, selected, wide, onStep }} turn={one} />
        {foot}
      </>
    );
  }
  if (!offered || list === null) {
    return (
      <>
        {view}
        {offered ? (
          failure || <p className="hollow">Reading The Changes</p>
        ) : (
          <p className="hollow">This Server Does Not Show Changes Yet</p>
        )}
        {foot}
      </>
    );
  }
  const { files, notCompared, truncated, whyTruncated } = list;
  const root = recording?.lanes.get(thread.id)?.root ?? null;
  const writes = Map.groupBy(
    recording?.files.filter(({ worker }) => worker === thread.id) ?? [],
    ({ path }) => gitPath(path, root),
  );
  const writesOf = ({ path, previousPath }: ChangedFile): readonly FileWrite[] =>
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
      <Sum view={view || null} files={truncated ? [] : files} reading={reading} />
      {truncated && (
        <p className="said">
          {`Not Every File Could Be Listed.${whyTruncated === null ? "" : ` ${reason(whyTruncated)}`}`}
        </p>
      )}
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
              // With nothing staged there is no commit that it could be missing from.
              isOut={staged !== null && staged.size > 0 && !staged.has(file.path)}
              isSought={file.path === toFile}
              onSought={onFile}
              open={open.get(file.path) ?? null}
              onToggle={toggle}
            >
              {recording !== null && open.has(file.path) && (
                <Edits writes={writesOf(file)} {...{ recording, isPart, onStep }} />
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
