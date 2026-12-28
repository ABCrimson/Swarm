import { enableMapSet, original } from "immer";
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
 * The last {@link OUTPUT_BUFFER_CHARS} code units of `output` or fewer, cut so
 * they start on a line when one starts within {@link LINE_START_LOOKAHEAD}
 * code units of the plain cut, never inside an escape sequence that began
 * before the cut, however far before (`escapeSequenceEnd`), and never on the
 * second half of a surrogate pair, so neither the terminal replay nor the
 * detail preview begins with the tail of a sequence whose ESC was dropped,
 * such as `31m` or half an OSC 8 link. The scan back for that sequence stops
 * at the last ESC or C1 control before the cut, so it reads at most the
 * dropped head. When the sequence runs to the end of `output` (a long OSC 52
 * clipboard write still arriving), only its opener is kept
 * (`openEscapeSequence`, such as ESC `]`): the chunks that continue it are
 * appended behind the opener, so the replay hands xterm.js the opener before
 * them and the preview strips them, as it strips the whole sequence once its
 * terminator has arrived and until a later cut drops it.
 */
function keepOutputTail(output: string): string {
  const cut = output.length - OUTPUT_BUFFER_CHARS;
  if (cut <= 0) return output;
  const lineBreak = output.indexOf("\n", cut);
  let start = escapeSequenceEnd(
    output,
    lineBreak !== -1 && lineBreak < cut + LINE_START_LOOKAHEAD ? lineBreak + 1 : cut,
  );
  if (start === output.length) return openEscapeSequence(output) ?? "";
  const first = output.charCodeAt(start);
  const previous = output.charCodeAt(start - 1);
  if (first >= 0xdc00 && first <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff) start += 1;
  return output.slice(start);
}

/** Reactive state slice for the worker registry. */
interface WorkerStoreState {
  readonly workers: Map<string, Worker>;
  /** Whether the backend's own list is in: before it is, an id that is missing here may still be alive. */
  readonly listed: boolean;
}

/** Mutation actions for managing workers in the store. */
interface WorkerStoreActions {
  readonly addWorker: (worker: Worker) => void;
  /**
   * Adds each worker the store does not hold yet and leaves the others
   * untouched. For records older than the live events: the
   * `list_workers` snapshot (`#hooks/useWorkerEvents`), and the placeholder
   * `spawnWorkerFromSpec` adds once `spawn_worker` returns (by then
   * `worker_spawned`/`worktree_created` may already have stored the
   * real record).
   */
  readonly addMissingWorkers: (workers: readonly Worker[]) => void;
  readonly updateState: (id: string, state: WorkerState) => void;
  readonly removeWorker: (id: string) => void;
  /** Appends `data`, which the `worker_output` event `seq` carried. */
  readonly appendOutput: (id: string, data: string, seq?: number) => void;
  /**
   * Mirrors a worker's `worktreePath`/`branch`, and in `from` where the
   * tree came from, from the backend `worktree_created` event (see
   * `#hooks/useWorkerEvents`). A no-op if the worker isn't (yet) in the store; `worker_spawned` is
   * emitted before `worktree_created`, so it normally is.
   */
  readonly setWorktreeInfo: (
    id: string,
    worktreePath: string,
    branch: string,
    from?: Pick<Worker, "repoRoot" | "baseCommit">,
  ) => void;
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
      listed: false,

      addWorker(worker) {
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
        set((s) => {
          s.workers.delete(id);
        });
      },

      appendOutput(id, data, seq) {
        set((s) => {
          const w = s.workers.get(id);
          if (!w) return;
          // Read past the draft, which would wrap every entry for each event.
          const chunks = original(w)?.outputChunks;
          const start = w.outputReceived ?? w.output?.length ?? 0;
          const end = start + data.length;
          const output = keepOutputTail(`${w.output ?? ""}${data}`);
          w.outputReceived = end;
          w.output = output;
          if (chunks === undefined && seq === undefined) return;
          // Each holds at least one code unit, so there are never more than the text has.
          const first = chunks?.findIndex((chunk) => chunk.end > end - output.length) ?? -1;
          const kept = first < 0 ? [] : (chunks?.slice(first) ?? []);
          if (seq !== undefined && end > start) kept.push({ seq, start, end });
          w.outputChunks = kept;
        });
      },

      setWorktreeInfo(id, worktreePath, branch, from = {}) {
        set((s) => {
          const w = s.workers.get(id);
          if (w) {
            w.worktreePath = worktreePath;
            w.branch = branch;
            Object.assign(w, from);
          }
        });
      },
    })),
  ),
);
