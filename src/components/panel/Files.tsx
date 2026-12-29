import { useRef, useState } from "react";
import { NUMBER } from "#components/panel/Counts";
import { Path, spokenPath } from "#components/panel/Path";
import { type Earlier, OnlyPart, useRows } from "#components/panel/Rest";
import { useHandOff } from "#hooks/useHandOff";
import { escapePathForDisplay } from "#lib/display-escape";
import { clock, clockSeconds, day } from "#lib/recorder/clock";
import { gitPath } from "#lib/recorder/payload";
import type { Recording } from "#lib/recorder/recording";
import type { WorkerChanges } from "#lib/thread/changes";
import { readTarget, type ThreadTurn } from "#lib/thread/turns";

/** The most touches that an open file lists. */
const TOUCHES = 50;

interface Touch {
  readonly seq: number;
  readonly at: number;
  readonly edited: boolean;
}

/** The files that a reading step names, one that did read. Its input is another object only for another call. */
const targets = new WeakMap<object, string | null>();
function targetOf(call: Parameters<typeof readTarget>[0]): string | null {
  const { input } = call;
  if (typeof input !== "object" || input === null) return null;
  const known = targets.get(input);
  if (known !== undefined) return known;
  const target = readTarget(call);
  // A call that names no file is told by all that it was given, which is no path.
  const path = target === JSON.stringify(input) ? null : target;
  targets.set(input, path);
  return path;
}

/** Each file that a call of `thread` wrote or read, the last touched first, with its touches, the newest first. */
function touchedIn(
  recording: Recording,
  turns: readonly ThreadTurn[],
  thread: string,
): readonly { readonly path: string; readonly touches: readonly Touch[] }[] {
  const root = recording.lanes.get(thread)?.root ?? null;
  const files = new Map<string, Touch[]>();
  const add = (path: string, touch: Touch): void => {
    const name = gitPath(path, root);
    const touches = files.get(name);
    if (touches === undefined) files.set(name, [touch]);
    else touches.push(touch);
  };
  for (const { worker, path, seq, at } of recording.files) {
    if (worker === thread) add(path, { seq, at, edited: true });
  }
  for (const item of turns.flatMap(({ items, later }) => [...items, ...later])) {
    if (item.kind !== "step" || item.step !== "read" || item.ran !== true) continue;
    const { call, seq, at } = item;
    const path = call.end === null || call.failed ? null : targetOf(call);
    if (path !== null) add(path, { seq, at, edited: false });
  }
  return [...files]
    .map(([path, touches]) => ({ path, touches: touches.sort((a, b) => b.seq - a.seq) }))
    .sort((a, b) => (b.touches[0]?.seq ?? 0) - (a.touches[0]?.seq ?? 0));
}

const times = (count: number): string => (count === 1 ? "Once" : `${NUMBER.format(count)} Times`);

/** "Edited 5 Times, Read 2". */
function touchWords(touches: readonly Touch[]): string {
  const edits = touches.filter(({ edited }) => edited).length;
  const reads = touches.length - edits;
  if (edits === 0) return `Read ${times(reads)}`;
  if (reads === 0) return `Edited ${times(edits)}`;
  const last = edits > 1 && reads > 1 ? NUMBER.format(reads) : times(reads);
  return `Edited ${times(edits)}, Read ${last}`;
}

function TouchedFile({
  path,
  touches,
  today,
  onChanges,
  onStep,
}: {
  readonly path: string;
  readonly touches: readonly Touch[];
  /** The day on which a time stands alone. */
  readonly today: string;
  /** To its lines in Changes; null where git finds no difference in it. */
  readonly onChanges: (() => void) | null;
  readonly onStep: (seq: number) => void;
}): React.ReactElement {
  const [open, setOpen] = useState(false);
  const shown = escapePathForDisplay(path);
  const words = touchWords(touches);
  const rest = touches.length - TOUCHES;
  // Two of one minute are told apart by their seconds.
  const minutes = Map.groupBy(touches, ({ at }) => Math.floor(at / 60_000));
  return (
    <li>
      <div className="touched-line">
        <button
          type="button"
          className="changed touched"
          aria-expanded={open}
          aria-label={`${spokenPath(shown)}, ${words}`}
          title={shown}
          onClick={() => setOpen(!open)}
        >
          <Path shown={shown} />
          <span className="changed-word">{words}</span>
        </button>
        {onChanges !== null && (
          <button
            type="button"
            className="touched-way"
            aria-label={`Changes Of ${shown}`}
            onClick={onChanges}
          >
            Changes
          </button>
        )}
      </div>
      {open && (
        // biome-ignore lint/a11y/useSemanticElements: a fieldset would be drawn as one, and has nothing to send
        <div role="group" aria-label={`Touches Of ${shown}`} className="changed-edits touches">
          {touches.slice(0, TOUCHES).map(({ seq, at, edited }) => {
            const isAlone = minutes.get(Math.floor(at / 60_000))?.length === 1;
            const hour = isAlone ? clock(at) : clockSeconds(at);
            const time = day(at) === today ? hour : `${day(at)}, ${hour}`;
            return (
              <button key={seq} type="button" onClick={() => onStep(seq)}>
                {`${edited ? "Edited" : "Read"} ${time}`}
              </button>
            );
          })}
          {rest > 0 && <span>{`${NUMBER.format(rest)} Earlier`}</span>}
        </div>
      )}
    </li>
  );
}

/** Which files the calls of the thread wrote and read. What a command did to a file is in no record. */
export function Files({
  thread,
  recording,
  turns,
  list,
  isPart,
  earlier = null,
  onStep,
  onFile,
}: {
  readonly thread: string;
  readonly recording: Recording;
  readonly turns: readonly ThreadTurn[];
  /** What git lists of the thread; null while that is not known. */
  readonly list: WorkerChanges | null;
  /** Whether a part of the thread's log is not here. */
  readonly isPart: boolean;
  readonly earlier?: Earlier | null;
  /** To the step at `seq`. */
  readonly onStep: (seq: number) => void;
  /** To the lines of a file, by its path in git. */
  readonly onFile: (path: string) => void;
}): React.ReactElement {
  const listRef = useRef<HTMLUListElement>(null);
  // The way to Changes leaves with its tab.
  useHandOff(listRef);
  const files = touchedIn(recording, turns, thread);
  const [rows, more] = useRows(files.length);
  const today = day(recording.to);
  const inGit = new Map(
    list?.files.flatMap(({ path, previousPath }) => [
      ...(previousPath === null ? [] : [[previousPath, path] as const]),
      [path, path] as const,
    ]),
  );
  return (
    <>
      <h3>Files Touched In This Thread</h3>
      {files.length === 0 && !isPart && <p className="hollow">No Files Were Touched</p>}
      <ul ref={listRef} className="told-list">
        {files.slice(0, rows).map(({ path, touches }) => {
          const name = inGit.get(path);
          return (
            <TouchedFile
              key={path}
              {...{ path, touches, today, onStep }}
              onChanges={name === undefined ? null : () => onFile(name)}
            />
          );
        })}
      </ul>
      {more}
      {isPart && <OnlyPart isEmpty={files.length === 0} earlier={earlier} />}
      <p className="changed-foot said">Files That Only A Command Touched Are Not Here.</p>
    </>
  );
}
