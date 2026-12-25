// Making the terminal taller on a Windows host must not erase its scrollback.
// Without `windowsPty`, xterm.js pulls scrollback lines back into the taller
// viewport, and the screen ConPTY reprints after the resize overwrites them.

import "#test/browser-styles";
import type { Terminal } from "@xterm/xterm";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { WorkerTerminal } from "#components/worker/WorkerTerminal";
import { openTerminalInput, resizeWorker } from "#lib/tauri";
import { useWorkerStore } from "#store/workers";

const terminals = vi.hoisted(() => [] as Terminal[]);

vi.mock(import("#lib/tauri"), { spy: true });
vi.mock(import("@xterm/xterm"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    Terminal: class extends actual.Terminal {
      constructor(options?: ConstructorParameters<typeof actual.Terminal>[0]) {
        super(options);
        terminals.push(this);
      }
    },
  };
});

const ID = "0f5b8f5e-7a41-4a8e-9a53-1c1f7e0d9a12";
const BUILD = 26_300;
const ESC = "\u001b";

const lines = (from: number, to: number): string[] =>
  Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}`);

const PRINTED = lines(1, 30)
  .map((line) => `${line}\r\n`)
  .join("");

/**
 * What ConPTY sent when its 80-column console grew from 10 to 20 rows after
 * `cmd.exe` had printed {@link PRINTED}: captured on 2026-12-25 on Windows
 * 10.0.26300.10253 through portable-pty 0.9.0 (`openpty`, then
 * `MasterPty::resize`), the crate and calls a worker's PTY uses. It homes the
 * cursor and reprints its own 10 rows, then 10 blank ones.
 */
const REPRINT = `${ESC}[?25l${ESC}[8;20;80t${ESC}[H${[
  ...lines(22, 30),
  ...Array.from({ length: 11 }, () => ""),
]
  .map((line) => `${line}${ESC}[K`)
  .join("\r\n")}${ESC}[10;1H${ESC}[?25h`;

interface Mounted {
  readonly term: Terminal;
  /** Sizes the container so that the terminal fits itself to this grid. */
  readonly resizeTo: (cols: number, rows: number) => Promise<void>;
  readonly unmount: () => void;
}

async function mount(cols: number, rows: number): Promise<Mounted> {
  const host = document.createElement("div");
  host.style.cssText = "width: 900px; height: 600px";
  document.body.append(host);
  const root = createRoot(host);
  flushSync(() => root.render(<WorkerTerminal workerId={ID} />));
  const unmount = (): void => {
    root.unmount();
    host.remove();
  };
  onTestFinished(unmount);
  const term = terminals.at(-1);
  const screen = host.querySelector(".xterm-screen");
  if (term === undefined || screen === null) throw new Error("no terminal was mounted");
  const resizeTo = async (toCols: number, toRows: number): Promise<void> => {
    await expect
      .poll(() => {
        // Measured on every try: the cell changes size when the font loads.
        const { width, height } = screen.getBoundingClientRect();
        // Half a cell spare, and the strip the fit addon keeps for the scrollbar.
        host.style.width = `${((toCols + 0.5) * width) / term.cols + 14}px`;
        host.style.height = `${((toRows + 0.5) * height) / term.rows}px`;
        return [term.cols, term.rows];
      })
      .toEqual([toCols, toRows]);
  };
  await resizeTo(cols, rows);
  return { term, resizeTo, unmount };
}

/** Writes PTY output and waits until xterm.js has parsed it. */
async function output(term: Terminal, data: string): Promise<void> {
  await new Promise<void>((parsed) => term.write(data, parsed));
}

/** Every row of the buffer, scrollback first; `+` marks a row wrapped from the one above. */
function rows({ buffer: { active } }: Terminal): string[] {
  return Array.from({ length: active.length }, (_, y) => {
    const line = active.getLine(y);
    return `${line?.isWrapped ? "+" : ""}${line?.translateToString(true)}`;
  });
}

const cursor = ({ buffer: { active } }: Terminal): number[] => [
  active.baseY + active.cursorY,
  active.cursorX,
];

function addWorker(windowsBuild: number | undefined): void {
  useWorkerStore.getState().addWorker({
    id: ID,
    name: "W",
    state: "running",
    startedAt: "2026-12-25T00:00:00Z",
    ...(windowsBuild === undefined ? {} : { windowsBuild }),
  });
}

beforeEach(() => {
  terminals.length = 0;
  vi.mocked(openTerminalInput).mockReturnValue({ write: async () => {}, close: () => {} });
  vi.mocked(resizeWorker).mockResolvedValue(undefined);
  return () => useWorkerStore.getState().removeWorker(ID);
});

describe("a terminal made taller on ConPTY", () => {
  async function grow(windowsBuild: number | undefined): Promise<Terminal> {
    addWorker(windowsBuild);
    const { term, resizeTo } = await mount(80, 10);
    await output(term, PRINTED);
    await resizeTo(80, 20);
    await output(term, REPRINT);
    return term;
  }

  it("keeps every line in scrollback when the worker names its Windows build", async () => {
    const term = await grow(BUILD);

    expect(rows(term).filter(Boolean)).toEqual(lines(1, 30));
    // The cursor is where ConPTY put it: under the last line.
    expect(cursor(term)).toEqual([30, 0]);
  });

  // What the option prevents: the 10 rows pulled into view are overwritten.
  it("loses the lines above ConPTY's screen when the build is unknown", async () => {
    const term = await grow(undefined);

    expect(rows(term).filter(Boolean)).toEqual([...lines(1, 11), ...lines(22, 30)]);
  });
});

describe("what declaring ConPTY leaves alone", () => {
  const LONG = `${"abcdefghij".repeat(6)}\r\n$ `;

  it("reflows a wrapped line and keeps the cursor when only the width changes", async () => {
    const seen = [];
    for (const build of [undefined, BUILD]) {
      addWorker(build);
      const { term, resizeTo, unmount } = await mount(80, 10);
      await output(term, LONG);
      await resizeTo(40, 10);
      const narrow = { rows: rows(term), cursor: cursor(term) };
      await resizeTo(80, 10);
      seen.push({ narrow, wide: { rows: rows(term), cursor: cursor(term) } });
      unmount();
    }

    const [plain, conpty] = seen;
    expect(plain?.narrow.rows.slice(0, 3)).toEqual([
      "abcdefghij".repeat(4),
      `+${"abcdefghij".repeat(2)}`,
      "$ ",
    ]);
    expect(conpty).toEqual(plain);
  });

  it("replays the same screen on a remount", async () => {
    const seen = [];
    for (const build of [undefined, BUILD]) {
      addWorker(build);
      useWorkerStore.getState().appendOutput(ID, PRINTED + LONG);
      (await mount(80, 10)).unmount();
      const { term } = await mount(80, 10);
      await output(term, "");
      seen.push({ rows: rows(term), cursor: cursor(term) });
    }

    const [plain, conpty] = seen;
    expect(plain?.rows.slice(0, 30)).toEqual(lines(1, 30));
    expect(conpty).toEqual(plain);
  });
});
