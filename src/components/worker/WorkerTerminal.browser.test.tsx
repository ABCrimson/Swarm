// The real xterm.js answers a cursor position request in the output through
// the same `onData` that carries typed text. A remount replays the output, and
// a shell reads a second answer as keystrokes, so each query is answered once.

import "#test/browser-styles";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { WorkerTerminal } from "#components/worker/WorkerTerminal";
import { openTerminalInput, resizeWorker } from "#lib/tauri";
import { useWorkerStore } from "#store/workers";

vi.mock(import("#lib/tauri"), { spy: true });

const ID = "0f5b8f5e-7a41-4a8e-9a53-1c1f7e0d9a11";
const CURSOR_QUERY = "\u001b[6n";

/** Mounts the worker's terminal and returns its unmount. */
function mount(): () => void {
  const host = document.createElement("div");
  host.style.cssText = "width: 600px; height: 300px";
  document.body.append(host);
  const root = createRoot(host);
  flushSync(() => root.render(<WorkerTerminal workerId={ID} />));
  return () => {
    root.unmount();
    host.remove();
  };
}

it("answers a cursor query once across a remount", async () => {
  const sent: string[] = [];
  vi.mocked(openTerminalInput).mockReturnValue({
    write: async (data) => void sent.push(data),
    close: () => {},
  });
  vi.mocked(resizeWorker).mockResolvedValue(undefined);
  const { addWorker, appendOutput, removeWorker } = useWorkerStore.getState();
  onTestFinished(() => removeWorker(ID));
  addWorker({ id: ID, name: "W", state: "running", startedAt: "2026-12-25T00:00:00Z" });
  appendOutput(ID, CURSOR_QUERY);

  const unmount = mount();
  await expect.poll(() => sent).toEqual(["\u001b[1;1R"]);
  unmount();

  // The second query, asked with no terminal mounted, proves the replay before it was parsed.
  appendOutput(ID, `ab${CURSOR_QUERY}`);
  onTestFinished(mount());

  await expect.poll(() => sent).toEqual(["\u001b[1;1R", "\u001b[1;3R"]);
});
