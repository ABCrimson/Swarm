// The real xterm.js answers a cursor position request in the output through
// the same `onData` that carries typed text. A remount replays the output, and
// a shell reads a second answer as keystrokes, so each query is answered once.

import "#test/browser-styles";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { WorkerTerminal } from "#components/worker/WorkerTerminal";
import { openTerminalInput, resizeWorker, type TerminalInput } from "#lib/tauri";
import { useWorkerStore } from "#store/workers";

vi.mock(import("#lib/tauri"), { spy: true });

const ID = "0f5b8f5e-7a41-4a8e-9a53-1c1f7e0d9a11";
const OTHER = "0f5b8f5e-7a41-4a8e-9a53-1c1f7e0d9a12";
const CURSOR_QUERY = "\u001b[6n";

/** Mounts the worker's terminal and returns its unmount. */
function mount(id: string): () => void {
  const host = document.createElement("div");
  host.style.cssText = "width: 600px; height: 300px";
  document.body.append(host);
  const root = createRoot(host);
  flushSync(() => root.render(<WorkerTerminal workerId={id} />));
  return () => {
    root.unmount();
    host.remove();
  };
}

type Sent = Parameters<TerminalInput["write"]>;

/** Adds the worker and returns what its terminals send to its PTY. */
function record(id: string): Sent[] {
  const sent: Sent[] = [];
  vi.mocked(openTerminalInput).mockReturnValue({
    write: async (...args) => void sent.push(args),
    close: () => {},
  });
  vi.mocked(resizeWorker).mockResolvedValue(undefined);
  const { addWorker, removeWorker } = useWorkerStore.getState();
  onTestFinished(() => removeWorker(id));
  addWorker({ id, name: "W", state: "running", startedAt: "2026-12-25T00:00:00Z" });
  return sent;
}

it("answers a cursor query once across a remount", async () => {
  const sent = record(ID);
  const { appendOutput } = useWorkerStore.getState();
  appendOutput(ID, CURSOR_QUERY, 4);

  const unmount = mount(ID);
  await expect.poll(() => sent).toEqual([["\u001b[1;1R", { seq: 4, index: 0 }]]);
  unmount();

  // The second query, asked with no terminal mounted, proves the replay before it was parsed.
  appendOutput(ID, `ab${CURSOR_QUERY}`, 9);
  onTestFinished(mount(ID));

  await expect
    .poll(() => sent)
    .toEqual([
      ["\u001b[1;1R", { seq: 4, index: 0 }],
      ["\u001b[1;3R", { seq: 9, index: 0 }],
    ]);
});

// Every kind of answer that the installed xterm.js gives without an option turned on.
it("names the question of every kind of answer", async () => {
  const sent = record(OTHER);
  const questions = [
    ["\u001b[5n", "\u001b[0n"],
    [CURSOR_QUERY, "\u001b[1;1R"],
    ["\u001b[?6n", "\u001b[?1;1R"],
    ["\u001b[c", "\u001b[?"],
    ["\u001b[>c", "\u001b[>"],
    ["\u001b[>q", "\u001bP>|xterm.js("],
    ["\u001b[4$p", "\u001b[4;"],
    ["\u001b[?2004$p", "\u001b[?2004;2$y"],
    ["\u001bP$qm\u001b\\", "\u001bP1$r0m"],
    ["\u001b]10;?\u0007", "\u001b]10;rgb:"],
    ["\u001b]11;?\u0007", "\u001b]11;rgb:"],
    ["\u001b]4;1;?\u0007", "\u001b]4;1;rgb:"],
  ] as const;
  useWorkerStore
    .getState()
    .appendOutput(OTHER, questions.map(([question]) => question).join(""), 7);
  onTestFinished(mount(OTHER));

  await expect.poll(() => sent).toHaveLength(questions.length);
  for (const [index, [question, answer]] of questions.entries()) {
    expect(
      sent[index]?.[0].startsWith(answer),
      `${JSON.stringify(question)}: ${sent[index]?.[0]}`,
    ).toBe(true);
    expect(sent[index]?.[1]).toEqual({ seq: 7, index });
  }
});
