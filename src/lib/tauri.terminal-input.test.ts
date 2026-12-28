// #lib/tauri's terminal input lane (`openTerminalInput`) against a
// deferred fake of Tauri's `invoke`: one `worker_input` in flight per
// worker, input typed meanwhile coalesced into the next write, large
// input chunked, a failed write surfaced without wedging the lane, and a
// closed terminal never writing late.

import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openTerminalInput, TERMINAL_INPUT_CHUNK } from "#lib/tauri";

interface SentWrite {
  readonly cmd: string;
  readonly args: {
    id: string;
    data: string;
    source: string;
    answers?: { seq: number; index: number };
  };
  readonly reply: PromiseWithResolvers<unknown>;
}

let sent: SentWrite[] = [];
let inFlight = 0;
let maxInFlight = 0;
/** A distinct worker per test: a lane left busy by one test never meets the next. */
let workerCount = 0;
let worker = "";

beforeEach(() => {
  vi.stubGlobal("isTauri", true);
  sent = [];
  inFlight = 0;
  maxInFlight = 0;
  worker = `worker-${++workerCount}`;
  vi.mocked(tauriInvoke).mockReset();
  vi.mocked(tauriInvoke).mockImplementation((cmd, args) => {
    const reply = Promise.withResolvers<unknown>();
    sent.push({ cmd, args: args as SentWrite["args"], reply });
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    return reply.promise.finally(() => {
      inFlight--;
    });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** The `index`th write sent, or a failure naming how many went out. */
function write(index: number): SentWrite {
  const found = sent[index];
  if (found === undefined) throw new Error(`write ${index} not sent; ${sent.length} sent`);
  return found;
}

/** Every pending promise reaction runs before a task. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** Settles the `index`th write and lets the lane send its next one. */
async function acknowledge(index: number): Promise<void> {
  write(index).reply.resolve(null);
  await settle();
}

describe("openTerminalInput", () => {
  it("sends input at once, as terminal-source worker_input, when nothing is in flight", async () => {
    const input = openTerminalInput(worker);

    const done = input.write("ls\r");

    // Synchronously: no batching delay for a lone keystroke.
    expect(sent).toHaveLength(1);
    expect(write(0).cmd).toBe("worker_input");
    expect(write(0).args).toStrictEqual({ id: worker, data: "ls\r", source: "terminal" });
    write(0).reply.resolve(null);
    await expect(done).resolves.toBeUndefined();
  });

  it("keeps one write in flight and coalesces a 50-key burst into the next, in order", async () => {
    const input = openTerminalInput(worker);
    const keys = Array.from({ length: 50 }, (_, i) => `k${i};`);

    const outcomes = keys.map((key) => input.write(key));
    expect(sent).toHaveLength(1);
    await acknowledge(0);
    expect(sent).toHaveLength(2);
    await acknowledge(1);

    await Promise.all(outcomes);
    expect(maxInFlight).toBe(1);
    expect(sent.map((s) => s.args.data)).toStrictEqual(["k0;", keys.slice(1).join("")]);
    expect(sent.map((s) => s.args.data).join("")).toBe(keys.join(""));
  });

  it("sends input typed during a write as the next write, after the first is acknowledged", async () => {
    const input = openTerminalInput(worker);
    void input.write("a");
    void input.write("b");
    void input.write("c");
    await Promise.resolve();
    expect(sent).toHaveLength(1);

    await acknowledge(0);

    expect(sent.map((s) => s.args.data)).toStrictEqual(["a", "bc"]);
  });

  it("on a failed write rejects it and everything queued behind it, sends none of that, and keeps the lane usable", async () => {
    const input = openTerminalInput(worker);
    const refused = new Error("Worker Is Not Running");
    const first = input.write("a");
    const queued = [input.write("b"), input.write("c")];

    write(0).reply.reject(refused);

    await expect(first).rejects.toBe(refused);
    for (const outcome of queued) await expect(outcome).rejects.toBe(refused);
    expect(sent).toHaveLength(1);

    const next = input.write("d");
    expect(sent).toHaveLength(2);
    expect(write(1).args.data).toBe("d");
    write(1).reply.resolve(null);
    await expect(next).resolves.toBeUndefined();
  });

  it("a failure in the middle of a burst loses only the input of that flight and its queue", async () => {
    const input = openTerminalInput(worker);
    const refused = new Error("IPC Error: write failed");
    const delivered = input.write("1");
    const lost = input.write("2");
    await acknowledge(0);
    await expect(delivered).resolves.toBeUndefined();
    const doomed = input.write("3");
    write(1).reply.reject(refused);
    await expect(lost).rejects.toBe(refused);
    await expect(doomed).rejects.toBe(refused);

    const later = input.write("4");
    write(2).reply.resolve(null);
    await later;

    // "3" was queued behind the failed "2": discarded, never sent.
    expect(sent.map((s) => s.args.data)).toStrictEqual(["1", "2", "4"]);
  });

  it("close discards the queue while a write is in flight and never writes late", async () => {
    const input = openTerminalInput(worker);
    const inFlightWrite = input.write("a");
    const queued = input.write("b");

    input.close();
    await expect(queued).rejects.toMatchObject({ name: "AbortError" });
    await acknowledge(0);

    await expect(inFlightWrite).resolves.toBeUndefined();
    await expect(input.write("c")).rejects.toMatchObject({ name: "AbortError" });
    expect(sent.map((s) => s.args.data)).toStrictEqual(["a"]);
  });

  it("a terminal reopened for the same worker waits for the closed one's write, then sends", async () => {
    const first = openTerminalInput(worker);
    void first.write("a");
    first.close();

    const second = openTerminalInput(worker);
    const typed = second.write("b");
    expect(sent).toHaveLength(1);

    await acknowledge(0);
    write(1).reply.resolve(null);
    await typed;
    expect(sent.map((s) => s.args.data)).toStrictEqual(["a", "b"]);
  });

  it("closing one terminal keeps another terminal's queued input for the same worker", async () => {
    const left = openTerminalInput(worker);
    const right = openTerminalInput(worker);
    void left.write("a");
    const dropped = left.write("x");
    const kept = right.write("b");

    left.close();
    await expect(dropped).rejects.toMatchObject({ name: "AbortError" });
    await acknowledge(0);
    write(1).reply.resolve(null);
    await kept;

    expect(sent.map((s) => s.args.data)).toStrictEqual(["a", "b"]);
  });

  it("does not hold one worker's input behind another worker's write", () => {
    void openTerminalInput(worker).write("a");
    void openTerminalInput(`${worker}-other`).write("b");

    expect(sent.map((s) => [s.args.id, s.args.data])).toStrictEqual([
      [worker, "a"],
      [`${worker}-other`, "b"],
    ]);
  });

  it("chunks a large paste into ordered writes of at most TERMINAL_INPUT_CHUNK code units", async () => {
    const input = openTerminalInput(worker);
    const paste = "0123456789".repeat(20_000);

    const done = input.write(paste);
    for (let i = 0; i < 4; i++) await acknowledge(i);
    await done;

    expect(sent.map((s) => s.args.data.length)).toStrictEqual([
      TERMINAL_INPUT_CHUNK,
      TERMINAL_INPUT_CHUNK,
      TERMINAL_INPUT_CHUNK,
      paste.length - 3 * TERMINAL_INPUT_CHUNK,
    ]);
    expect(sent.map((s) => s.args.data).join("")).toBe(paste);
  });

  // The server lets one answer to a question through, so an answer must be a write of its own.
  it("an answer goes out alone and in its order, between the keys around it", async () => {
    const input = openTerminalInput(worker);
    const outcomes = [
      input.write("a"),
      input.write("b"),
      input.write("c"),
      input.write("[1]", { seq: 7, index: 0 }),
      input.write("[2]", { seq: 7, index: 1 }),
      input.write("d"),
      input.write("e"),
    ];
    for (let i = 0; i < 5; i++) await acknowledge(i);
    await Promise.all(outcomes);

    const key = (data: string) => ({ id: worker, data, source: "terminal" });
    expect(sent.map((s) => s.args)).toStrictEqual([
      key("a"),
      key("bc"),
      { ...key("[1]"), answers: { seq: 7, index: 0 } },
      { ...key("[2]"), answers: { seq: 7, index: 1 } },
      key("de"),
    ]);
  });

  it("an answer does not go out with the end of a paste", async () => {
    const input = openTerminalInput(worker);
    const outcomes = [
      input.write("p".repeat(TERMINAL_INPUT_CHUNK + 1)),
      input.write("[1]", { seq: 7, index: 0 }),
    ];
    for (let i = 0; i < 3; i++) await acknowledge(i);
    await Promise.all(outcomes);

    expect(sent.map((s) => [s.args.data.length, s.args.answers])).toStrictEqual([
      [TERMINAL_INPUT_CHUNK, undefined],
      [1, undefined],
      [3, { seq: 7, index: 0 }],
    ]);
  });

  // Its second part would be taken for a repeat of the first.
  it("an answer longer than one write goes out as text", async () => {
    const input = openTerminalInput(worker);
    const done = input.write("r".repeat(TERMINAL_INPUT_CHUNK + 1), { seq: 7, index: 0 });
    await acknowledge(0);
    await acknowledge(1);
    await done;

    expect(sent.map((s) => [s.args.data.length, "answers" in s.args])).toStrictEqual([
      [TERMINAL_INPUT_CHUNK, false],
      [1, false],
    ]);
  });

  it("never splits a surrogate pair across two writes", async () => {
    const input = openTerminalInput(worker);
    const paste = `${"a".repeat(TERMINAL_INPUT_CHUNK - 1)}😀tail`;

    const done = input.write(paste);
    await acknowledge(0);
    await acknowledge(1);
    await done;

    expect(write(0).args.data).toBe("a".repeat(TERMINAL_INPUT_CHUNK - 1));
    expect(write(1).args.data).toBe("😀tail");
  });

  it("rejects a paste whose remaining chunks are discarded by a failed chunk", async () => {
    const input = openTerminalInput(worker);
    const refused = new Error("Worker Is Not Running");
    const done = input.write("x".repeat(TERMINAL_INPUT_CHUNK * 2));

    write(0).reply.reject(refused);

    await expect(done).rejects.toBe(refused);
    expect(sent).toHaveLength(1);
  });
});
