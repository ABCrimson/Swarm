import { beforeEach, describe, expect, it } from "vitest";
import { stripAnsi } from "#lib/ansi";
import type { Worker } from "#store/types";
import { OUTPUT_BUFFER_CHARS, useWorkerStore } from "#store/workers";

function createWorker(overrides?: Partial<Worker>): Worker {
  return {
    id: crypto.randomUUID(),
    state: "idle",
    name: "test-worker",
    startedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("WorkerStore", () => {
  beforeEach(() => {
    useWorkerStore.setState({ workers: new Map() });
  });

  describe("addWorker", () => {
    it("adds a worker to the store", () => {
      const worker = createWorker({ name: "alpha" });
      useWorkerStore.getState().addWorker(worker);

      const stored = useWorkerStore.getState().workers.get(worker.id);
      expect(stored).toBeDefined();
      expect(stored?.name).toBe("alpha");
      expect(stored?.state).toBe("idle");
    });

    it("adds multiple workers", () => {
      const w1 = createWorker({ name: "w1" });
      const w2 = createWorker({ name: "w2" });

      const { addWorker } = useWorkerStore.getState();
      addWorker(w1);
      addWorker(w2);

      expect(useWorkerStore.getState().workers.size).toBe(2);
    });
  });

  describe("removeWorker", () => {
    it("removes an existing worker", () => {
      const worker = createWorker();
      const { addWorker, removeWorker } = useWorkerStore.getState();
      addWorker(worker);

      removeWorker(worker.id);

      expect(useWorkerStore.getState().workers.has(worker.id)).toBe(false);
    });
  });

  describe("addMissingWorkers", () => {
    it("adds listed workers the store does not know", () => {
      const w1 = createWorker({ name: "w1" });
      const w2 = createWorker({ name: "w2" });

      useWorkerStore.getState().addMissingWorkers([w1, w2]);

      expect([...useWorkerStore.getState().workers.values()]).toStrictEqual([w1, w2]);
    });

    it("keeps a worker that live events already put in the store", () => {
      const live = createWorker({ state: "paused", output: "hello" });
      useWorkerStore.getState().addWorker(live);

      useWorkerStore
        .getState()
        .addMissingWorkers([{ ...live, state: "running", output: undefined }]);

      expect(useWorkerStore.getState().workers.get(live.id)).toStrictEqual(live);
    });
  });

  describe("updateState", () => {
    it("updates a worker state to running", () => {
      const worker = createWorker({ state: "idle" });
      const { addWorker, updateState } = useWorkerStore.getState();
      addWorker(worker);

      updateState(worker.id, "running");

      expect(useWorkerStore.getState().workers.get(worker.id)?.state).toBe("running");
    });

    it("updates a worker state to paused", () => {
      const worker = createWorker({ state: "running" });
      const { addWorker, updateState } = useWorkerStore.getState();
      addWorker(worker);

      updateState(worker.id, "paused");

      expect(useWorkerStore.getState().workers.get(worker.id)?.state).toBe("paused");
    });

    it("updates a worker state to error", () => {
      const worker = createWorker({ state: "running" });
      const { addWorker, updateState } = useWorkerStore.getState();
      addWorker(worker);

      updateState(worker.id, "error");

      expect(useWorkerStore.getState().workers.get(worker.id)?.state).toBe("error");
    });

    it("does nothing for a non-existent worker id", () => {
      const { updateState } = useWorkerStore.getState();
      // Should not throw
      updateState("non-existent-id", "running");
      expect(useWorkerStore.getState().workers.size).toBe(0);
    });
  });

  describe("appendOutput (ring buffer)", () => {
    it("appends output to a worker", () => {
      const worker = createWorker();
      const { addWorker, appendOutput } = useWorkerStore.getState();
      addWorker(worker);

      appendOutput(worker.id, "hello ");
      appendOutput(worker.id, "world");

      expect(useWorkerStore.getState().workers.get(worker.id)?.output).toBe("hello world");
    });

    it("ring-buffers output to OUTPUT_BUFFER_CHARS characters", () => {
      const worker = createWorker();
      const { addWorker, appendOutput } = useWorkerStore.getState();
      addWorker(worker);

      appendOutput(worker.id, "x".repeat(OUTPUT_BUFFER_CHARS + 2_000));

      const output = useWorkerStore.getState().workers.get(worker.id)?.output;
      expect(output?.length).toBe(OUTPUT_BUFFER_CHARS);
    });

    it("preserves the most recent data when ring-buffering", () => {
      const worker = createWorker();
      const { addWorker, appendOutput } = useWorkerStore.getState();
      addWorker(worker);

      // Fill to near capacity
      appendOutput(worker.id, "a".repeat(OUTPUT_BUFFER_CHARS - 10));
      // Append data that pushes past the limit
      appendOutput(worker.id, "RECENT_DATA_END");

      const output = useWorkerStore.getState().workers.get(worker.id)?.output ?? "";
      expect(output.endsWith("RECENT_DATA_END")).toBe(true);
      expect(output.length).toBe(OUTPUT_BUFFER_CHARS);
    });

    /** The output kept after appending `text` to an empty buffer in one chunk. */
    function keptAfter(text: string): string | undefined {
      const worker = createWorker();
      const { addWorker, appendOutput } = useWorkerStore.getState();
      addWorker(worker);
      appendOutput(worker.id, text);
      return useWorkerStore.getState().workers.get(worker.id)?.output;
    }

    /**
     * 100 `x`, then `head`, then `y` up to the length at which the plain cut
     * (10,000 code units from the end) falls `offset` code units into `head`.
     */
    function cutInto(head: string, offset: number): string {
      return `${"x".repeat(100)}${head}${"y".repeat(OUTPUT_BUFFER_CHARS + offset - head.length)}`;
    }

    /** What `cutInto` puts after `head`. */
    function fillAfter(head: string, offset: number): string {
      return "y".repeat(OUTPUT_BUFFER_CHARS + offset - head.length);
    }

    it("starts the kept output past a CSI the cut falls inside", () => {
      // The cut falls between the `3` and the `1`.
      const head = "\u001b[31m";

      expect(keptAfter(cutInto(head, 3))).toBe(fillAfter(head, 3));
    });

    it("starts the kept output past an OSC 8 link opener the cut falls inside", () => {
      // The cut falls inside the URL; the link text and the closing OSC 8 are kept.
      const head = "\u001b]8;;https://example.com/a\u001b\\docs\u001b]8;;\u001b\\";

      expect(keptAfter(cutInto(head, 10))).toBe(`docs\u001b]8;;\u001b\\${fillAfter(head, 10)}`);
    });

    it("never starts the kept output on the second half of a surrogate pair", () => {
      // The cut falls between the halves of the emoji.
      const head = String.fromCodePoint(0x1f600);

      expect(keptAfter(cutInto(head, 1))).toBe(fillAfter(head, 1));
    });

    it("starts the kept output on the line after the cut when one begins shortly after it", () => {
      // The cut falls inside the CSI; without the line break the kept output would start at `red`.
      const head = "\u001b[31mred\n";

      expect(keptAfter(cutInto(head, 3))).toBe(fillAfter(head, 3));
    });

    it("ignores a line break further past the cut than it looks, and still steps past the sequence", () => {
      const line = `${"y".repeat(5_000)}\n`;
      const head = `\u001b[31m${line}`;

      expect(keptAfter(cutInto(head, 3))).toBe(`${line}${fillAfter(head, 3)}`);
    });

    it("steps past the end of a sequence a line break shortly after the cut falls inside", () => {
      // The cut falls inside the OSC's title, before the line break in it.
      const head = "\u001b]0;ti\nle\u0007";

      expect(keptAfter(cutInto(head, 5))).toBe(fillAfter(head, 5));
    });

    it("keeps the cut where it is when the sequences before it are complete", () => {
      // The cut falls 6 code units into the `z`s after a complete SGR reset.
      const head = `\u001b[0m${"z".repeat(20)}`;

      expect(keptAfter(cutInto(head, 10))).toBe(`${"z".repeat(14)}${fillAfter(head, 10)}`);
    });

    it("keeps only the opener of a sequence that runs from before the cut to the end of the output", () => {
      // An OSC 52 clipboard write longer than the buffer, still arriving.
      expect(keptAfter(`ok\u001b]52;c;${"A".repeat(OUTPUT_BUFFER_CHARS)}`)).toBe("\u001b]");
    });

    const ESC = String.fromCodePoint(0x1b);
    const BEL = String.fromCodePoint(0x07);
    const CSI_8BIT = String.fromCodePoint(0x9b);

    /** The output after each of `chunks` is appended in turn to an empty buffer. */
    function outputsAfter(chunks: readonly string[]): (string | undefined)[] {
      const worker = createWorker();
      const { addWorker, appendOutput } = useWorkerStore.getState();
      addWorker(worker);
      return chunks.map((chunk) => {
        appendOutput(worker.id, chunk);
        return useWorkerStore.getState().workers.get(worker.id)?.output;
      });
    }

    /** `text` in chunks of `size` code units. */
    function chunked(text: string, size: number): string[] {
      return Array.from({ length: Math.ceil(text.length / size) }, (_, i) =>
        text.slice(i * size, (i + 1) * size),
      );
    }

    it("starts the kept output past an 8-bit CSI the cut falls inside", () => {
      const head = `${CSI_8BIT}31m`;

      expect(keptAfter(cutInto(head, 2))).toBe(fillAfter(head, 2));
    });

    it("starts the kept output past a sequence that opened anywhere before the cut", () => {
      // A 16,000 code unit OSC 52 clipboard write: its ESC is 6,000 code units before the cut.
      expect(keptAfter(`${ESC}]52;c;${"A".repeat(16_000)}${BEL}done`)).toBe("done");
    });

    it("keeps a sequence the cut falls inside behind its opener while it arrives, and resumes after it", () => {
      // A clipboard write of 40,000 code units of base64, in 4,096 code unit chunks.
      const text = `prompt$ ${ESC}]52;c;${"DQUJ".repeat(10_000)}${BEL}`;
      const outputs = outputsAfter([...chunked(text, 4_096), "after\n"]);

      for (const output of outputs) {
        expect(output?.length).toBeLessThanOrEqual(OUTPUT_BUFFER_CHARS);
      }
      for (const output of outputs.slice(0, -1)) {
        expect(["", "prompt$ "]).toContain(stripAnsi(output ?? ""));
      }
      const last = outputs.at(-1) ?? "";
      expect(last.startsWith(`${ESC}]`)).toBe(true);
      expect(stripAnsi(last)).toBe("after\n");
    });

    it("keeps what follows the terminator in the chunk that ends a sequence the buffer cut", () => {
      const outputs = outputsAfter([
        `ok${ESC}]52;c;${"A".repeat(12_000)}`,
        "A".repeat(100),
        `AAA${BEL}visible`,
      ]);

      expect(outputs).toEqual([
        `${ESC}]`,
        `${ESC}]${"A".repeat(100)}`,
        `${ESC}]${"A".repeat(103)}${BEL}visible`,
      ]);
      expect(outputs.map((output) => stripAnsi(output ?? ""))).toEqual(["", "", "visible"]);
    });

    it("keeps the lines after a stray control string opener that a non-ASCII character ended", () => {
      // `cat` of a binary: ESC P then U+FFFD, which xterm.js drops along with the opener.
      const worker = createWorker();
      const { addWorker, appendOutput } = useWorkerStore.getState();
      addWorker(worker);
      const line = `compiling crate ${"x".repeat(80)}\n`;
      appendOutput(worker.id, `${ESC}P${String.fromCodePoint(0xfffd)}`);
      for (let i = 0; i < 200; i += 1) appendOutput(worker.id, line);

      const output = useWorkerStore.getState().workers.get(worker.id)?.output ?? "";
      expect(output.endsWith(line)).toBe(true);
      expect(output.length).toBeGreaterThan(OUTPUT_BUFFER_CHARS - line.length);
      expect(output.length).toBeLessThanOrEqual(OUTPUT_BUFFER_CHARS);
    });

    it("keeps what follows a non-ASCII character that ended a PM the buffer cut", () => {
      const outputs = outputsAfter([
        `ok${ESC}^${"A".repeat(12_000)}`,
        `${String.fromCodePoint(0xe9)} visible text\n`,
        "line two\n",
      ]);

      expect(outputs[0]).toBe(`${ESC}^`);
      expect(outputs.map((output) => stripAnsi(output ?? ""))).toEqual([
        "",
        " visible text\n",
        " visible text\nline two\n",
      ]);
    });

    it("starts a worker removed and added again with empty output, not the opener its old buffer kept", () => {
      const worker = createWorker();
      const { addWorker, appendOutput, removeWorker } = useWorkerStore.getState();
      addWorker(worker);
      appendOutput(worker.id, `${ESC}]52;c;${"A".repeat(12_000)}`);
      removeWorker(worker.id);
      addWorker(worker);
      appendOutput(worker.id, "hi");

      expect(useWorkerStore.getState().workers.get(worker.id)?.output).toBe("hi");
    });

    it("starts a worker added again with empty output, not the opener its old buffer kept", () => {
      // A replayed worker_spawned for a worker the store holds.
      const worker = createWorker();
      const { addWorker, appendOutput } = useWorkerStore.getState();
      addWorker(worker);
      appendOutput(worker.id, `${ESC}]52;c;${"A".repeat(12_000)}`);
      addWorker(worker);
      appendOutput(worker.id, "hi");

      expect(useWorkerStore.getState().workers.get(worker.id)?.output).toBe("hi");
    });

    it("starts a removed worker that comes back as a missing one with empty output, not the opener its old buffer kept", () => {
      // A list_workers snapshot or the spawn placeholder re-adds it.
      const worker = createWorker();
      const { addWorker, addMissingWorkers, appendOutput, removeWorker } =
        useWorkerStore.getState();
      addWorker(worker);
      appendOutput(worker.id, `${ESC}]52;c;${"A".repeat(12_000)}`);
      removeWorker(worker.id);
      addMissingWorkers([worker]);
      appendOutput(worker.id, "hi");

      expect(useWorkerStore.getState().workers.get(worker.id)?.output).toBe("hi");
    });

    it("knows where each kept output came from, and forgets what left the buffer", () => {
      const worker = createWorker();
      const { addWorker, appendOutput } = useWorkerStore.getState();
      const chunks = () => useWorkerStore.getState().workers.get(worker.id)?.outputChunks;
      addWorker(worker);
      appendOutput(worker.id, "nobody said where");
      expect(chunks()).toBeUndefined();

      appendOutput(worker.id, "ab", 4);
      appendOutput(worker.id, "c", 9);
      expect(chunks()).toEqual([
        { seq: 4, start: 17, end: 19 },
        { seq: 9, start: 19, end: 20 },
      ]);

      // Room for all but the first 20 code units: both are gone, and the cut one stays.
      appendOutput(worker.id, "x".repeat(10), 12);
      appendOutput(worker.id, "y".repeat(OUTPUT_BUFFER_CHARS - 5), 15);
      expect(chunks()).toEqual([
        { seq: 12, start: 20, end: 30 },
        { seq: 15, start: 30, end: 30 + OUTPUT_BUFFER_CHARS - 5 },
      ]);

      // Output without a place still pushes older output out.
      appendOutput(worker.id, "z".repeat(OUTPUT_BUFFER_CHARS));
      expect(chunks()).toEqual([]);
    });

    it("remembers as many as the kept text has, however small they are", () => {
      const letter = (seq: number) => ({ seq, start: seq - 1, end: seq });
      const full = OUTPUT_BUFFER_CHARS;
      const worker: Worker = {
        ...createWorker(),
        output: "x".repeat(full),
        outputReceived: full,
        outputChunks: Array.from({ length: full }, (_, at) => letter(at + 1)),
      };
      const { addWorker, appendOutput } = useWorkerStore.getState();
      addWorker(worker);
      for (let seq = full + 1; seq <= full + 3; seq += 1) {
        appendOutput(worker.id, "x", seq);
        // Nothing arrived, so nothing was asked.
        appendOutput(worker.id, "", seq);
      }

      const chunks = useWorkerStore.getState().workers.get(worker.id)?.outputChunks;
      expect(chunks).toHaveLength(full);
      expect(chunks?.at(0)).toEqual(letter(4));
      expect(chunks?.at(-1)).toEqual(letter(full + 3));
    });

    it("does nothing for a non-existent worker", () => {
      useWorkerStore.getState().appendOutput("non-existent", "data");

      expect(useWorkerStore.getState().workers.size).toBe(0);
    });
  });

  describe("setWorktreeInfo", () => {
    it("sets worktreePath and branch on an existing worker", () => {
      const worker = createWorker();
      const { addWorker, setWorktreeInfo } = useWorkerStore.getState();
      addWorker(worker);

      setWorktreeInfo(
        worker.id,
        "/home/user/.swarm/worktrees/repo-abcd1234/w-11112222",
        "swarm/agent-11112222",
      );

      const stored = useWorkerStore.getState().workers.get(worker.id);
      expect(stored?.worktreePath).toBe("/home/user/.swarm/worktrees/repo-abcd1234/w-11112222");
      expect(stored?.branch).toBe("swarm/agent-11112222");
    });

    it("keeps where the tree came from when the event says it", () => {
      const worker = createWorker();
      const { addWorker, setWorktreeInfo } = useWorkerStore.getState();
      addWorker(worker);
      setWorktreeInfo(worker.id, "/wt", "swarm/x-1", { repoRoot: "/repo", baseCommit: "abc" });
      expect(useWorkerStore.getState().workers.get(worker.id)).toMatchObject({
        worktreePath: "/wt",
        branch: "swarm/x-1",
        repoRoot: "/repo",
        baseCommit: "abc",
      });
    });

    it("does nothing for a non-existent worker id", () => {
      const { setWorktreeInfo } = useWorkerStore.getState();
      expect(() => setWorktreeInfo("non-existent", "/wt", "swarm/x-1")).not.toThrow();
      expect(useWorkerStore.getState().workers.size).toBe(0);
    });

    it("leaves worktreePath/branch undefined for a worker spawned without isolation", () => {
      const isolated = createWorker();
      const plain = createWorker();
      const { addWorker, setWorktreeInfo } = useWorkerStore.getState();
      addWorker(isolated);
      addWorker(plain);

      setWorktreeInfo(isolated.id, "/wt", "swarm/x-1");

      const stored = useWorkerStore.getState().workers.get(plain.id);
      expect(stored?.worktreePath).toBeUndefined();
      expect(stored?.branch).toBeUndefined();
    });
  });
});
