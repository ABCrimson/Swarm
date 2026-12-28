import { act, render } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { WorkerTerminal } from "#components/worker/WorkerTerminal";
import type { DomainEvent } from "#lib/event-bus";
import { openTerminalInput, resizeWorker } from "#lib/tauri";
import type { Worker } from "#store/types";
import { appSettingsAtom, DEFAULT_APP_SETTINGS, reducedMotionAtom } from "#store/ui";
import { useWorkerStore } from "#store/workers";

const bus = vi.hoisted(() => ({
  handlers: new Map<string, Set<(e: DomainEvent) => void>>(),
}));
const terminals = vi.hoisted(() => [] as FakeTerminal[]);

interface FakeTerminal {
  readonly write: ReturnType<typeof vi.fn>;
  readonly dispose: ReturnType<typeof vi.fn>;
  /** Live options, which the hook may assign after construction. */
  readonly options: Record<string, unknown>;
  /** What the constructor was given. */
  readonly initialOptions: Record<string, unknown>;
  typed: (data: string) => void;
  resized: (size: { rows: number; cols: number }) => void;
}

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    readonly write = vi.fn();
    readonly dispose = vi.fn();
    readonly open = vi.fn();
    readonly loadAddon = vi.fn();
    typed: (data: string) => void = () => {};
    resized: (size: { rows: number; cols: number }) => void = () => {};
    // xterm defaults; read by a PTY-size sync (rows/cols + onResize).
    rows = 24;
    cols = 80;
    readonly options: Record<string, unknown>;
    readonly initialOptions: Record<string, unknown>;
    constructor(options: Record<string, unknown>) {
      this.options = options;
      this.initialOptions = { ...options };
      terminals.push(this);
    }
    onData(listener: (data: string) => void) {
      this.typed = listener;
      return { dispose: vi.fn() };
    }
    onResize(listener: (size: { rows: number; cols: number }) => void) {
      this.resized = listener;
      return { dispose: vi.fn() };
    }
  },
}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit = vi.fn();
  },
}));
vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: class {
    onContextLoss = vi.fn();
  },
}));
vi.mock("@xterm/xterm/css/xterm.css", () => ({}));
/** The input lanes the terminals opened, newest last. */
const inputs = vi.hoisted(
  () =>
    [] as {
      readonly workerId: string;
      readonly write: ReturnType<typeof vi.fn>;
      readonly close: ReturnType<typeof vi.fn>;
    }[],
);
vi.mock(import("#lib/tauri"), () => ({
  isTauri: () => false,
  openTerminalInput: vi.fn((workerId: string) => {
    const input = {
      workerId,
      write: vi.fn().mockResolvedValue(undefined),
      close: vi.fn(),
    };
    inputs.push(input);
    return input;
  }),
  resizeWorker: vi.fn().mockResolvedValue(undefined),
}));

/** The input lane of the newest terminal. */
function lastInput(): (typeof inputs)[number] {
  const input = inputs.at(-1);
  if (input === undefined) throw new Error("the terminal opened no input lane");
  return input;
}
vi.mock(import("#lib/event-bus"), () => ({
  onEvent: (type: string, handler: (e: DomainEvent) => void) => {
    const set = bus.handlers.get(type) ?? new Set();
    bus.handlers.set(type, set);
    set.add(handler);
    return () => set.delete(handler);
  },
}));

/** What a terminal was given to write, in order. */
function written(term: FakeTerminal | undefined): unknown[] {
  return term?.write.mock.calls.map(([data]) => data) ?? [];
}

const CURSOR_QUERY = `${String.fromCodePoint(0x1b)}[6n`;
const CURSOR_REPLY = `${String.fromCodePoint(0x1b)}[1;1R`;

/** Parses everything written so far as xterm.js does: it answers each query through `onData`, then calls the write's callback. */
function parse(term: FakeTerminal | undefined): void {
  for (const [data, parsed] of term?.write.mock.calls ?? []) {
    for (const _ of data.matchAll(/\[6n/g)) term?.typed(CURSOR_REPLY);
    parsed?.();
  }
  term?.write.mockClear();
}

let seq = 0;
function emitOutput(workerId: string, data: string): void {
  const event: DomainEvent = {
    seq: ++seq,
    ts: Date.now(),
    type: "worker_output",
    payload: { workerId, data },
  };
  for (const handler of bus.handlers.get("worker_output") ?? []) handler(event);
  useWorkerStore.getState().appendOutput(workerId, data, event.seq);
}

function addWorker(
  id: string,
  output: string,
  state: Worker["state"] = "running",
  windowsBuild?: number,
): void {
  useWorkerStore.getState().addWorker({
    id,
    name: id,
    state,
    output,
    startedAt: new Date().toISOString(),
    windowsBuild,
  } as Worker);
}

beforeEach(() => {
  terminals.length = 0;
  inputs.length = 0;
  bus.handlers.clear();
  useWorkerStore.setState({ workers: new Map() });
  // jsdom has no ResizeObserver; the fit-on-resize path is not under test.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    },
  );
});

describe("useTerminal (via WorkerTerminal)", () => {
  it("uses only opaque theme colors (xterm drops translucent CSS colors)", () => {
    render(<WorkerTerminal workerId="w1" />);

    const options = terminals.at(-1)?.options;
    if (options === undefined) throw new Error("WorkerTerminal created no terminal");
    const { theme } = options as { theme: Record<string, string> };
    expect(Object.keys(theme)).toContain("selectionBackground");
    for (const [key, color] of Object.entries(theme)) {
      expect(color, key).toMatch(/^oklch\([\d.]+ [\d.]+ [\d.]+\)$/);
    }
  });

  // The PTY's termios translates \n to \r\n; a raw-mode program (vim, htop)
  // sends a bare \n as cursor-down, which convertEol would also return to column 0.
  it("leaves line-feed translation to the PTY (no convertEol)", () => {
    render(<WorkerTerminal workerId="w1" />);

    const options = terminals.at(-1)?.options;
    if (options === undefined) throw new Error("WorkerTerminal created no terminal");
    expect(options).not.toHaveProperty("convertEol");
  });

  // A terminal opened on a worker that has already printed shows the store's
  // buffered history at once, not a blank screen until the next chunk.
  it("replays the buffered history on mount", () => {
    addWorker("w1", "$ npm install\nadded 1 package\n");
    render(<WorkerTerminal workerId="w1" />);

    expect(terminals[0]?.write).toHaveBeenCalledWith(
      "$ npm install\nadded 1 package\n",
      expect.any(Function),
    );
  });

  // Output is written per worker_output event, never diffed from the
  // store's 10k-capped string, so streaming continues once it is full.
  it("keeps streaming after the 10k output buffer is full", () => {
    addWorker("w1", "x".repeat(10_000));
    render(<WorkerTerminal workerId="w1" />);
    const term = terminals[0];
    term?.write.mockClear();

    emitOutput("w1", "build step 1\n");
    emitOutput("w1", "build step 2\n");

    expect(written(term)).toEqual(["build step 1\n", "build step 2\n"]);
    expect(useWorkerStore.getState().workers.get("w1")?.output).toHaveLength(10_000);
  });

  // The live chunks that continue a sequence the buffer cut must not print its body.
  it("replays the opener of a sequence still arriving that the buffer cut, before its live continuation", () => {
    const ESC = String.fromCodePoint(0x1b);
    addWorker("w1", "");
    emitOutput("w1", `ok${ESC}]52;c;${"A".repeat(12_000)}`);
    render(<WorkerTerminal workerId="w1" />);

    emitOutput("w1", "AAAA");

    expect(written(terminals[0])).toEqual([`${ESC}]`, "AAAA"]);
  });

  // A shell reads a second cursor report as keystrokes (on Windows, F3).
  it("answers a query once, though a remount replays it, and still answers one that came in between", () => {
    addWorker("once", "");
    emitOutput("once", `${CURSOR_QUERY}$ `);
    const first = render(<WorkerTerminal workerId="once" />);
    parse(terminals[0]);
    expect(lastInput().write.mock.calls).toEqual([[CURSOR_REPLY, { seq, index: 0 }]]);
    emitOutput("once", CURSOR_QUERY);
    parse(terminals[0]);
    expect(lastInput().write).toHaveBeenCalledTimes(2);
    first.unmount();

    const second = render(<WorkerTerminal workerId="once" />);
    expect(written(terminals[1])).toEqual([`${CURSOR_QUERY}$ ${CURSOR_QUERY}`]);
    parse(terminals[1]);
    expect(lastInput().write).not.toHaveBeenCalled();
    terminals[1]?.typed("l");
    expect(lastInput().write.mock.calls).toEqual([["l"]]);
    second.unmount();

    emitOutput("once", CURSOR_QUERY);
    render(<WorkerTerminal workerId="once" />);
    parse(terminals[2]);
    expect(lastInput().write.mock.calls).toEqual([[CURSOR_REPLY, { seq, index: 0 }]]);
  });

  it("says which output an answer belongs to, and says nothing of the kind for a key", () => {
    addWorker("who", "");
    render(<WorkerTerminal workerId="who" />);
    emitOutput("who", `${CURSOR_QUERY}${CURSOR_QUERY}`);
    const at = seq;
    parse(terminals[0]);
    terminals[0]?.typed("l");
    expect(lastInput().write.mock.calls).toEqual([
      [CURSOR_REPLY, { seq: at, index: 0 }],
      [CURSOR_REPLY, { seq: at, index: 1 }],
      ["l"],
    ]);
  });

  it("answers what arrived before it was opened by the output it stood in", () => {
    addWorker("late", "");
    emitOutput("late", "$ ");
    emitOutput("late", CURSOR_QUERY);
    const asked = seq;
    emitOutput("late", "more");
    render(<WorkerTerminal workerId="late" />);
    parse(terminals[0]);
    expect(lastInput().write.mock.calls).toEqual([[CURSOR_REPLY, { seq: asked, index: 0 }]]);
  });

  // ConPTY asks first of all, and a program can go on in many small steps.
  it("knows the place of the first question however many outputs came after it", () => {
    addWorker("many", "");
    emitOutput("many", CURSOR_QUERY);
    const asked = seq;
    for (let more = 0; more < 300; more += 1) emitOutput("many", ".");
    render(<WorkerTerminal workerId="many" />);
    parse(terminals[0]);
    expect(lastInput().write.mock.calls).toEqual([[CURSOR_REPLY, { seq: asked, index: 0 }]]);
  });

  it("names the same question from every terminal, whether it was open or came later", () => {
    addWorker("two", "");
    render(<WorkerTerminal workerId="two" />);
    emitOutput("two", `$ ${CURSOR_QUERY}`);
    emitOutput("two", `${CURSOR_QUERY}${CURSOR_QUERY}`);
    // Nothing is parsed yet, so the second one has all of it to parse too.
    render(<WorkerTerminal workerId="two" />);
    parse(terminals[0]);
    parse(terminals[1]);

    expect(inputs[1]?.write.mock.calls).toEqual(inputs[0]?.write.mock.calls);
    expect(inputs[0]?.write.mock.calls.map(([, answers]) => answers)).toEqual([
      { seq: seq - 1, index: 0 },
      { seq, index: 0 },
      { seq, index: 1 },
    ]);
  });

  // The question began in one output and ended in the next, which is where it is asked.
  it("goes on with a sequence that two outputs share", () => {
    addWorker("split", "");
    emitOutput("split", CURSOR_QUERY.slice(0, 2));
    emitOutput("split", CURSOR_QUERY.slice(2));
    render(<WorkerTerminal workerId="split" />);

    expect(written(terminals[0])).toEqual([CURSOR_QUERY.slice(0, 2), CURSOR_QUERY.slice(2)]);
  });

  it("answers output whose place is not known as it always did, and never names another's", () => {
    // Kept from before the first event that carried a place.
    addWorker("old", `old ${CURSOR_QUERY}`);
    emitOutput("old", CURSOR_QUERY);
    render(<WorkerTerminal workerId="old" />);

    expect(written(terminals[0])).toEqual([`old ${CURSOR_QUERY}`, CURSOR_QUERY]);
    parse(terminals[0]);
    expect(lastInput().write.mock.calls).toEqual([
      [CURSOR_REPLY],
      [CURSOR_REPLY, { seq, index: 0 }],
    ]);
  });

  it("a key pressed while output is read stays a key", () => {
    addWorker("busy", "");
    render(<WorkerTerminal workerId="busy" />);
    emitOutput("busy", "building\n");
    // Two of them are Alt+] and Alt+Shift+P, which begin like an OSC and a DCS.
    const keys = [
      "\u001b[A",
      "\u001b[15~",
      "\u001b[I",
      "\u001b[<0;4;4M",
      // The old report of a mouse ends in the letters of its place, and one is an R.
      "\u001b[M !R",
      "\u001b",
      "\u001b]",
      "\u001bP",
      "ls\r",
    ];
    for (const key of keys) {
      terminals[0]?.typed(key);
    }
    expect(lastInput().write.mock.calls.every((call) => call.length === 1)).toBe(true);
    expect(lastInput().write).toHaveBeenCalledTimes(keys.length);
  });

  // Shift+F3 has the shape of a cursor report.
  it("takes nothing for an answer while no output waits to be read", () => {
    addWorker("idle", "");
    render(<WorkerTerminal workerId="idle" />);
    emitOutput("idle", CURSOR_QUERY);
    parse(terminals[0]);
    lastInput().write.mockClear();

    terminals[0]?.typed("\u001b[1;2R");

    expect(lastInput().write.mock.calls).toEqual([["\u001b[1;2R"]]);
  });

  // After a key xterm.js parses the next output inside the call that writes it.
  it("names the output that is parsed while it is written", () => {
    addWorker("typing", "");
    render(<WorkerTerminal workerId="typing" />);
    const term = terminals[0];
    term?.write.mockImplementation((_data: string, parsed?: () => void) => {
      term.typed(CURSOR_REPLY);
      parsed?.();
    });

    emitOutput("typing", CURSOR_QUERY);
    emitOutput("typing", CURSOR_QUERY);

    expect(lastInput().write.mock.calls).toEqual([
      [CURSOR_REPLY, { seq: seq - 1, index: 0 }],
      [CURSOR_REPLY, { seq, index: 0 }],
    ]);
  });

  it("answers a query on the next mount when the terminal closed before parsing it", () => {
    addWorker("unparsed", "");
    emitOutput("unparsed", CURSOR_QUERY);
    render(<WorkerTerminal workerId="unparsed" />).unmount();

    render(<WorkerTerminal workerId="unparsed" />);
    parse(terminals[1]);

    expect(lastInput().write.mock.calls).toEqual([[CURSOR_REPLY, { seq, index: 0 }]]);
  });

  it("answers a query that arrived between mounts once the buffer has dropped its head", () => {
    addWorker("capped", "");
    emitOutput("capped", "x".repeat(10_000));
    const first = render(<WorkerTerminal workerId="capped" />);
    parse(terminals[0]);
    first.unmount();

    emitOutput("capped", CURSOR_QUERY);
    render(<WorkerTerminal workerId="capped" />);
    parse(terminals[1]);

    expect(lastInput().write.mock.calls).toEqual([[CURSOR_REPLY, { seq, index: 0 }]]);
  });

  it("writes only its own worker's output", () => {
    addWorker("w1", "");
    addWorker("w2", "");
    render(<WorkerTerminal workerId="w1" />);

    emitOutput("w2", "not mine");
    emitOutput("w1", "mine");

    expect(written(terminals[0])).toEqual(["mine"]);
  });

  it("sends each keystroke chunk through the worker's ordered input lane", () => {
    addWorker("w1", "");
    render(<WorkerTerminal workerId="w1" />);

    terminals[0]?.typed("l");
    terminals[0]?.typed("s\r");

    expect(openTerminalInput).toHaveBeenCalledExactlyOnceWith("w1");
    expect(lastInput().write.mock.calls).toEqual([["l"], ["s\r"]]);
  });

  it("sends nothing once the worker is in the error state", () => {
    addWorker("w1", "", "error");
    render(<WorkerTerminal workerId="w1" />);

    terminals[0]?.typed("ls\r");

    expect(lastInput().write).not.toHaveBeenCalled();
  });

  it("stops sending when the worker errors while the terminal is open", () => {
    addWorker("w1", "");
    render(<WorkerTerminal workerId="w1" />);
    terminals[0]?.typed("a");
    useWorkerStore.getState().updateState("w1", "error");

    terminals[0]?.typed("b");

    expect(lastInput().write.mock.calls).toEqual([["a"]]);
  });

  // One failed write rejects every keystroke queued behind it with the same
  // error, so the user sees one toast per failure, not one per keystroke,
  // and never an unhandled rejection.
  it("toasts once that input was not sent when a write fails, with the escaped error", async () => {
    addWorker("w1", "");
    const refused = new Error("Worker\u202E Is Not Running");
    render(<WorkerTerminal workerId="w1" />);
    lastInput().write.mockRejectedValue(refused);

    terminals[0]?.typed("a");
    terminals[0]?.typed("b");
    terminals[0]?.typed("c");

    await vi.waitFor(() => expect(toast.error).toHaveBeenCalled());
    await Promise.resolve();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith("Terminal Input Not Sent", {
      id: "terminal-input-w1",
      description: String.raw`Worker\u202E Is Not Running`,
    });
  });

  // A later failure toasts again, replacing the earlier toast (same id)
  // rather than stacking a second one.
  it("toasts again for a later failed write, in place of the earlier toast", async () => {
    addWorker("w1", "");
    render(<WorkerTerminal workerId="w1" />);
    const input = lastInput();
    input.write.mockRejectedValueOnce(new Error("first"));
    terminals[0]?.typed("a");
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledOnce());

    input.write.mockRejectedValueOnce(new Error("second"));
    terminals[0]?.typed("b");

    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledTimes(2));
    expect(vi.mocked(toast.error).mock.calls.map(([, options]) => options)).toEqual([
      { id: "terminal-input-w1", description: "first" },
      { id: "terminal-input-w1", description: "second" },
    ]);
  });

  it("closes its input lane on unmount and toasts nothing for the input it discards", async () => {
    addWorker("w1", "");
    const { unmount } = render(<WorkerTerminal workerId="w1" />);
    const input = lastInput();
    const discarded = Promise.withResolvers<void>();
    input.write.mockReturnValue(discarded.promise);
    terminals[0]?.typed("queued");

    unmount();
    discarded.reject(new DOMException("The Terminal Is Closed.", "AbortError"));
    await Promise.resolve();
    await Promise.resolve();

    expect(input.close).toHaveBeenCalledOnce();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("opens a new input lane when it switches to another worker", () => {
    addWorker("w1", "");
    addWorker("w2", "");
    const { rerender } = render(<WorkerTerminal workerId="w1" />);
    const first = lastInput();

    rerender(<WorkerTerminal workerId="w2" />);

    expect(first.close).toHaveBeenCalledOnce();
    expect(lastInput().workerId).toBe("w2");
  });

  it("keeps the worker's PTY the size of the terminal", () => {
    addWorker("w1", "");
    render(<WorkerTerminal workerId="w1" />);

    terminals[0]?.resized({ rows: 40, cols: 120 });

    expect(vi.mocked(resizeWorker).mock.calls).toEqual([
      ["w1", 24, 80],
      ["w1", 40, 120],
    ]);
  });

  it("disposes the terminal and stops listening on unmount", () => {
    addWorker("w1", "");
    const { unmount } = render(<WorkerTerminal workerId="w1" />);

    unmount();
    emitOutput("w1", "late chunk");

    expect(terminals[0]?.dispose).toHaveBeenCalledOnce();
    expect(terminals[0]?.write).not.toHaveBeenCalled();
  });

  it("labels the terminal region for assistive technology", () => {
    addWorker("0123456789abcdef", "");
    const { getByRole } = render(<WorkerTerminal workerId="0123456789abcdef" />);

    expect(getByRole("region", { name: "Worker 01234567 Terminal" })).toBeInTheDocument();
  });

  it("blinks the cursor unless the user prefers reduced motion, and follows a change in place", () => {
    addWorker("w1", "");
    const store = createStore();
    render(
      <Provider store={store}>
        <WorkerTerminal workerId="w1" />
      </Provider>,
    );
    expect(terminals[0]?.options).toMatchObject({ cursorBlink: true });

    act(() => store.set(reducedMotionAtom, true));
    expect(terminals[0]?.options).toMatchObject({ cursorBlink: false });

    act(() => store.set(reducedMotionAtom, false));
    expect(terminals[0]?.options).toMatchObject({ cursorBlink: true });
    expect(terminals).toHaveLength(1);
  });

  it("opens with a steady cursor when the user prefers reduced motion", () => {
    addWorker("w1", "");
    const store = createStore();
    store.set(reducedMotionAtom, true);
    render(
      <Provider store={store}>
        <WorkerTerminal workerId="w1" />
      </Provider>,
    );

    expect(terminals[0]?.initialOptions).toMatchObject({ cursorBlink: false });
  });

  it("declares ConPTY only for a worker on a Windows host, whatever system the client runs on", () => {
    addWorker("linux", "");
    addWorker("windows", "", "running", 26_300);
    vi.stubGlobal("navigator", { platform: "Win32", userAgent: "Windows NT 10.0" });
    const { rerender } = render(<WorkerTerminal workerId="linux" />);
    expect(terminals[0]?.options).not.toHaveProperty("windowsPty");

    vi.stubGlobal("navigator", { platform: "MacIntel", userAgent: "Macintosh" });
    rerender(<WorkerTerminal workerId="windows" />);
    expect(terminals[1]?.initialOptions).toHaveProperty("windowsPty", {
      backend: "conpty",
      buildNumber: 26_300,
    });
  });

  // `spawnWorkerFromSpec` stores a worker before `worker_spawned` brings its build.
  it("declares ConPTY in place when the build arrives after the terminal opened", () => {
    addWorker("w1", "");
    render(<WorkerTerminal workerId="w1" />);

    act(() => addWorker("w1", "", "running", 26_300));

    expect(terminals).toHaveLength(1);
    expect(terminals[0]?.options).toHaveProperty("windowsPty", {
      backend: "conpty",
      buildNumber: 26_300,
    });
  });

  it("exposes output to screen readers only with the setting on, and follows a change in place", () => {
    addWorker("w1", "");
    const store = createStore();
    render(
      <Provider store={store}>
        <WorkerTerminal workerId="w1" />
      </Provider>,
    );
    expect(terminals[0]?.options).toMatchObject({ screenReaderMode: false });

    act(() => store.set(appSettingsAtom, { ...DEFAULT_APP_SETTINGS, terminalScreenReader: true }));
    expect(terminals[0]?.options).toMatchObject({ screenReaderMode: true });
    expect(terminals).toHaveLength(1);
  });

  it("opens in screen reader mode when the setting is on", () => {
    addWorker("w1", "");
    const store = createStore();
    store.set(appSettingsAtom, { ...DEFAULT_APP_SETTINGS, terminalScreenReader: true });
    render(
      <Provider store={store}>
        <WorkerTerminal workerId="w1" />
      </Provider>,
    );

    expect(terminals[0]?.initialOptions).toMatchObject({ screenReaderMode: true });
  });

  it("does not opt into xterm's proposed API", () => {
    addWorker("w1", "");
    render(<WorkerTerminal workerId="w1" />);

    expect(terminals[0]?.options).not.toHaveProperty("allowProposedApi");
  });
});
