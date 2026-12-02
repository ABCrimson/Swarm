import { enableMapSet } from "immer";
import { create } from "zustand";
import { subscribeWithSelector } from "zustand/middleware";
import { immer } from "zustand/middleware/immer";
import { escapeSequenceEnd, openEscapeSequence } from "#lib/ansi";
import type { Worker, WorkerState } from "#store/types";

// Required for immer producers that mutate native Map instances (below).
enableMapSet();

/** The most code units of PTY output kept per worker; older output is dropped first. */
export const OUTPUT_BUFFER_CHARS = 10_000;

/**
 * How far past the cut a line break moves it, so the kept output starts on a
 * line: a tenth of the buffer at most is given up for that. Shell, compiler
 * and log lines, colour codes included, are shorter; a full-screen program
 * redrawing with cursor moves can write thousands of code units without a
 * line break, and there the cut stays put instead of dropping more history.
 */
const LINE_START_LOOKAHEAD = 1_000;

/**
 * The opener of the escape sequence each worker's buffer dropped from its
 * middle while the sequence was still arriving (`openEscapeSequence`), such
 * as ESC `]` for a long OSC 52 clipboard write. The chunks that continue the
 * sequence are read behind it and dropped up to its terminator, so the buffer
 * resumes after the sequence instead of starting with its body. Kept beside
 * the store, not on `Worker`, which is rendered and persisted.
 */
const droppedSequenceOpeners = new Map<string, string>();

/**
 * The last {@link OUTPUT_BUFFER_CHARS} code units of `output` or fewer, cut so
 * they start on a line when one starts within {@link LINE_START_LOOKAHEAD}
 * code units of the plain cut, never inside an escape sequence that began
 * before the cut, however far before (`escapeSequenceEnd`), and never on the
 * second half of a surrogate pair, so neither the terminal replay nor the
 * detail preview begins with the tail of a sequence whose ESC was dropped,
 * such as `31m` or half an OSC 8 link. The scan back for that sequence stops
 * at the last ESC or C1 control before the cut, so it reads at most the
 * dropped head. When the sequence runs to the end of `output`, nothing is
 * kept, and `open` is its opener.
 */
function keepOutputTail(output: string): { kept: string; open: string | undefined } {
  const cut = output.length - OUTPUT_BUFFER_CHARS;
  if (cut <= 0) return { kept: output, open: undefined };
  const lineBreak = output.indexOf("\n", cut);
  let start = escapeSequenceEnd(
    output,
    lineBreak !== -1 && lineBreak < cut + LINE_START_LOOKAHEAD ? lineBreak + 1 : cut,
  );
  if (start === output.length) return { kept: "", open: openEscapeSequence(output) };
  const first = output.charCodeAt(start);
  const previous = output.charCodeAt(start - 1);
  if (first >= 0xdc00 && first <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff) start += 1;
  return { kept: output.slice(start), open: undefined };
}

/**
 * What of `data` reaches worker `id`'s buffer: all of it, or, while the
 * buffer has dropped the head of a sequence still arriving, what follows that
 * sequence's end (nothing while it continues).
 */
function afterDroppedSequence(id: string, data: string): string {
  const opener = droppedSequenceOpeners.get(id);
  if (opener === undefined) return data;
  const joined = `${opener}${data}`;
  const end = escapeSequenceEnd(joined, opener.length);
  const stillOpen = end === joined.length ? openEscapeSequence(joined) : undefined;
  if (stillOpen !== undefined) {
    droppedSequenceOpeners.set(id, stillOpen);
    return "";
  }
  droppedSequenceOpeners.delete(id);
  return joined.slice(end);
}

/** Reactive state slice for the worker registry. */
interface WorkerStoreState {
  readonly workers: Map<string, Worker>;
}

/** Mutation actions for managing workers in the store. */
interface WorkerStoreActions {
  readonly addWorker: (worker: Worker) => void;
  /**
   * Adds each worker the store does not hold yet and leaves the others
   * untouched. For records older than the live events: the
   * `list_workers` snapshot taken at startup, and the placeholder
   * `spawnWorkerFromSpec` adds once `spawn_worker` returns (by then
   * `worker_spawned`/`worktree_created` may already have stored the
   * real record).
   */
  readonly addMissingWorkers: (workers: readonly Worker[]) => void;
  readonly updateState: (id: string, state: WorkerState) => void;
  readonly removeWorker: (id: string) => void;
  readonly appendOutput: (id: string, data: string) => void;
  /**
   * Mirrors a worker's `worktreePath`/`branch` from the backend
   * `worktree_created` event (see `#hooks/useWorkerEvents`). A no-op
   * if the worker isn't (yet) in the store; `worker_spawned` is
   * emitted before `worktree_created`, so it normally is.
   */
  readonly setWorktreeInfo: (id: string, worktreePath: string, branch: string) => void;
}

/**
 * Zustand store for SWARM worker processes.
 *
 * Uses immer for immutable updates and `subscribeWithSelector` for
 * fine-grained subscriptions. Output is ring-buffered to at most
 * {@link OUTPUT_BUFFER_CHARS} code units per worker (`keepOutputTail`). Selection lives in
 * `selectedWorkerIdAtom` (`#store/ui`), not here.
 */
export const useWorkerStore = create<WorkerStoreState & WorkerStoreActions>()(
  subscribeWithSelector(
    immer((set) => ({
      workers: new Map(),

      addWorker(worker) {
        droppedSequenceOpeners.delete(worker.id);
        set((s) => {
          s.workers.set(worker.id, worker);
        });
      },

      addMissingWorkers(workers) {
        set((s) => {
          for (const worker of workers) {
            if (!s.workers.has(worker.id)) s.workers.set(worker.id, worker);
          }
        });
      },

      updateState(id, state) {
        set((s) => {
          const w = s.workers.get(id);
          if (w) w.state = state;
        });
      },

      removeWorker(id) {
        droppedSequenceOpeners.delete(id);
        set((s) => {
          s.workers.delete(id);
        });
      },

      appendOutput(id, data) {
        set((s) => {
          const w = s.workers.get(id);
          if (!w) return;
          const { kept, open } = keepOutputTail(
            `${w.output ?? ""}${afterDroppedSequence(id, data)}`,
          );
          w.output = kept;
          if (open !== undefined) droppedSequenceOpeners.set(id, open);
        });
      },

      setWorktreeInfo(id, worktreePath, branch) {
        set((s) => {
          const w = s.workers.get(id);
          if (w) {
            w.worktreePath = worktreePath;
            w.branch = branch;
          }
        });
      },
    })),
  ),
);
