import { useResizeObserver } from "@crimson_dev/use-resize-observer";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { type IWindowsPty, Terminal } from "@xterm/xterm";
import { useAtomValue } from "jotai";
import type { RefObject } from "react";
import { useEffect, useEffectEvent, useRef } from "react";
import { toast } from "sonner";
import { escapeForDisplay } from "#lib/display-escape";
import { onEvent } from "#lib/event-bus";
import { errorMessage } from "#lib/is-error";
import { syncPtySize } from "#lib/pty-size";
import { openTerminalInput } from "#lib/tauri";
import { appSettingsAtom, reducedMotionAtom } from "#store/ui";
import { useWorkerStore } from "#store/workers";

/**
 * OKLCH terminal theme: background, foreground, cursor, selection and the
 * 16-color ANSI palette (standard 0-7, bright 8-15).
 *
 * Every value must be opaque. xterm parses anything but hex/rgb() by
 * painting it on a canvas, rejects the result unless alpha is 255, and
 * then silently uses its default color — so the selection is the plasma
 * accent pre-blended at 25% over the background, not a translucent color.
 */
const TERMINAL_THEME = {
  background: "oklch(0.06 0.02 220)",
  foreground: "oklch(0.82 0.04 220)",
  cursor: "oklch(0.78 0.18 205)",
  cursorAccent: "oklch(0.06 0.02 220)",
  selectionBackground: "oklch(0.25 0.06 208)",
  selectionForeground: "oklch(0.92 0.02 220)",
  black: "oklch(0.15 0.02 220)",
  red: "oklch(0.60 0.20 15)",
  green: "oklch(0.68 0.18 145)",
  yellow: "oklch(0.75 0.16 80)",
  blue: "oklch(0.62 0.18 250)",
  magenta: "oklch(0.62 0.20 320)",
  cyan: "oklch(0.72 0.12 195)",
  white: "oklch(0.82 0.04 220)",
  brightBlack: "oklch(0.38 0.02 220)",
  brightRed: "oklch(0.72 0.22 15)",
  brightGreen: "oklch(0.78 0.20 145)",
  brightYellow: "oklch(0.85 0.18 80)",
  brightBlue: "oklch(0.72 0.20 250)",
  brightMagenta: "oklch(0.72 0.22 320)",
  brightCyan: "oklch(0.82 0.14 195)",
  brightWhite: "oklch(0.92 0.02 220)",
} as const;

/**
 * Per worker, the stream position (`Worker.outputReceived`) up to which a
 * terminal has parsed the output, and so answered the queries in it.
 */
const parsedUpTo = new Map<string, number>();

/**
 * Whether `data` has the shape of what xterm.js sends for a program and not
 * for a person: a cursor or status report, device attributes, a mode, colour or
 * string report. Read letter by letter; what a program sends back can be long.
 */
function isAnswer(data: string): boolean {
  if (data.charCodeAt(0) !== 0x1b) return false;
  const kind = data[1];
  // OSC and DCS. Alt+] and Alt+Shift+P send these two letters alone; an answer has a body.
  if (kind === "]" || kind === "P") return data.length > 2;
  if (kind !== "[" || data.length < 4 || data.length > 64) return false;
  for (let at = 2; at < data.length - 1; at += 1) {
    const code = data.charCodeAt(at);
    // Intermediates and parameters of a control sequence, from the space to "?".
    if (code < 0x20 || code > 0x3f) return false;
  }
  return "Rcntuy".includes(data.slice(-1)) && data[2] !== "<";
}

/** What xterm.js must know of a PTY on Windows build `buildNumber`, all of which are ConPTY. */
const conPty = (buildNumber: number): IWindowsPty => ({ backend: "conpty", buildNumber });

interface UseTerminalOptions {
  /** Worker whose PTY this terminal shows and types into. */
  readonly workerId: string;
  /** Element the terminal mounts into; must be rendered on the first commit. */
  readonly containerRef: RefObject<HTMLElement | null>;
}

/**
 * Mounts an xterm.js terminal for a worker's PTY into `containerRef`.
 *
 * - Output: on mount the worker store's buffered history (at most its last
 *   10,000 code units, cut so a dropped escape sequence leaves no tail, and
 *   starting with the opener of a sequence the cut fell inside while it is
 *   still arriving, so xterm.js reads the live chunks that continue it as
 *   that sequence: `keepOutputTail` in `#store/workers`) is written first,
 *   then every `worker_output` chunk for this worker is written straight
 *   from the ordered event bus. The live
 *   path never diffs the store's capped string (`OUTPUT_BUFFER_CHARS` in
 *   `#store/workers`): once it is full, old and new strings have equal
 *   length, so a diff would always be empty.
 * - Queries: xterm.js answers a query in the output (ConPTY opens with a
 *   cursor position request) through `onData`, like typed text. A program
 *   reads a second answer as keystrokes, so while the replay repeats output
 *   that an earlier mount has parsed, nothing is sent; output that arrived
 *   with no terminal mounted is still answered. Every other window that shows
 *   the worker answers too, and none knows of the others, so an answer names
 *   its question: the `seq` of the output it stood in, which is the same for
 *   all of them, and its place there. The backend writes the first answer to
 *   each. Output is therefore written in the pieces it came in
 *   (`Worker.outputChunks`). A person's key is sent without a question. Only
 *   F3 with a modifier, which has the shape of a cursor report, is taken for
 *   an answer when it is pressed while output waits to be parsed.
 * - Input: keystrokes go through the worker's terminal input lane
 *   (`openTerminalInput`: human input, no provenance, never persisted;
 *   one `worker_input` in flight per worker, later keystrokes coalesced
 *   into the next write, so they reach the PTY in order on both the Tauri
 *   and the daemon transport). Nothing is sent once the worker is in the
 *   `error` state (its shell has exited and the backend refuses input).
 *   A failed write drops it and everything queued behind it, all rejected
 *   with that write's error, so one error toast per failed write (id
 *   `terminal-input-<workerId>`, a later failure replacing it) says the
 *   input was not sent, with the escaped error, never one per keystroke.
 *   Unmount closes the lane: input still queued is discarded, never
 *   written late, and toasts nothing.
 * - Size: the worker's PTY follows the terminal's grid (`syncPtySize`),
 *   so full-screen programs lay out for the box the user sees.
 * - ConPTY: a worker on a Windows host names its build (`windowsBuild`),
 *   and only then is xterm told (`windowsPty`). ConPTY reprints its screen
 *   after a resize, over any scrollback lines xterm had pulled into a taller
 *   viewport; told, xterm adds blank rows instead. Below build 21376, whose
 *   ConPTY does not reflow, it also stops rewrapping lines when the width
 *   changes. The worker's host decides, never the client's own system: a
 *   browser can be attached to a daemon on another one.
 * - Rendering: the WebGL renderer when the context is available (it
 *   disposes itself on context loss and xterm falls back to the DOM
 *   renderer); the grid is refit whenever the container resizes.
 * - Cursor: it blinks unless the user prefers reduced motion, which is read
 *   here because the CSS rule for it cannot reach a script-driven blink. A
 *   program can still request a blinking cursor by escape sequence.
 * - Screen readers: the WebGL renderer paints to a canvas, so with the
 *   Terminal Screen Reader Support setting on, xterm also mirrors its text
 *   into the DOM (`screenReaderMode`). Off by default.
 *
 * Everything is disposed on unmount or when `workerId` changes.
 */
export function useTerminal({ workerId, containerRef }: UseTerminalOptions): void {
  const reducedMotion = useAtomValue(reducedMotionAtom);
  const { terminalScreenReader } = useAtomValue(appSettingsAtom);
  const windowsBuild = useWorkerStore((s) => s.workers.get(workerId)?.windowsBuild);
  const termRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  // Read at construction without being dependencies of the mount effect:
  // a change must not replace the terminal.
  const cursorBlinks = useEffectEvent(() => !reducedMotion);
  const screenReaderMode = useEffectEvent(() => terminalScreenReader);
  const windowsPty = useEffectEvent(() =>
    windowsBuild === undefined ? {} : { windowsPty: conPty(windowsBuild) },
  );

  useResizeObserver({
    ref: containerRef,
    onResize() {
      fitAddonRef.current?.fit();
    },
  });

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const term = new Terminal({
      fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', monospace",
      fontSize: 13,
      lineHeight: 1.5,
      cursorBlink: cursorBlinks(),
      cursorStyle: "bar",
      screenReaderMode: screenReaderMode(),
      theme: TERMINAL_THEME,
      scrollback: 10_000,
      ...windowsPty(),
    });
    termRef.current = term;

    // Load order: FitAddon -> open -> WebglAddon (it needs the DOM).
    const fitAddon = new FitAddon();
    fitAddonRef.current = fitAddon;
    term.loadAddon(fitAddon);
    term.open(container);

    const webglAddon = new WebglAddon();
    webglAddon.onContextLoss(() => webglAddon.dispose());
    try {
      term.loadAddon(webglAddon);
    } catch (err) {
      // No WebGL2 context: xterm keeps its DOM renderer.
      console.warn("[terminal] WebGL renderer unavailable:", err);
    }
    fitAddon.fit();
    const ptySize = syncPtySize(term, workerId);

    // History first, then the live stream. Both happen in this one
    // synchronous block, so no chunk can land in between and be lost
    // or written twice.
    const { workers } = useWorkerStore.getState();
    for (const id of parsedUpTo.keys()) if (!workers.has(id)) parsedUpTo.delete(id);
    const { output: history = "", outputReceived, outputChunks = [] } = workers.get(workerId) ?? {};
    let position = outputReceived ?? history.length;
    /**
     * The writes that xterm.js has not parsed to their end, oldest first: the
     * output each holds and how many of its questions are answered, or null
     * where that output is not known.
     */
    const unread: ({ readonly seq: number; index: number } | null)[] = [];
    /** Writes `data`, which ends at position `end`, and records it once it is parsed. */
    const write = (data: string, end: number, seq?: number): void => {
      // Listed first: the first write after a key is parsed before `term.write` returns.
      unread.push(seq === undefined ? null : { seq, index: 0 });
      term.write(data, () => {
        unread.shift();
        parsedUpTo.set(workerId, end);
      });
    };
    const unparsed = Math.max(0, position - (parsedUpTo.get(workerId) ?? 0));
    const split = Math.max(0, history.length - unparsed);
    let replaying = split > 0;
    if (replaying) {
      term.write(history.slice(0, split), () => {
        replaying = false;
      });
    }
    const historyStart = position - history.length;
    let writtenTo = historyStart + split;
    const writeHistory = (to: number, seq?: number): void => {
      if (to <= writtenTo) return;
      write(history.slice(writtenTo - historyStart, to - historyStart), to, seq);
      writtenTo = to;
    };
    for (const { seq, start, end } of outputChunks) {
      writeHistory(start);
      writeHistory(end, seq);
    }
    writeHistory(position);
    const offOutput = onEvent("worker_output", ({ seq, payload }) => {
      if (payload.workerId !== workerId) return;
      position += payload.data.length;
      write(payload.data, position, seq);
    });

    const inputLane = openTerminalInput(workerId);
    let disposed = false;
    /** The error the last toast reported: every keystroke a failed write dropped rejects with it. */
    let reportedFailure: unknown;
    const input = term.onData((data) => {
      if (replaying || useWorkerStore.getState().workers.get(workerId)?.state === "error") return;
      const asked = isAnswer(data) ? unread[0] : undefined;
      const sent = asked
        ? inputLane.write(data, { seq: asked.seq, index: asked.index++ })
        : inputLane.write(data);
      sent.catch((err: unknown) => {
        if (disposed || err === reportedFailure) return;
        reportedFailure = err;
        toast.error("Terminal Input Not Sent", {
          id: `terminal-input-${workerId}`,
          description: escapeForDisplay(errorMessage(err)),
        });
      });
    });

    return () => {
      disposed = true;
      offOutput();
      input.dispose();
      inputLane.close();
      ptySize.dispose();
      term.dispose();
      termRef.current = null;
      fitAddonRef.current = null;
    };
  }, [workerId, containerRef]);

  useEffect(() => {
    if (termRef.current) termRef.current.options.cursorBlink = !reducedMotion;
  }, [reducedMotion]);

  useEffect(() => {
    if (termRef.current) termRef.current.options.screenReaderMode = terminalScreenReader;
  }, [terminalScreenReader]);

  // A worker this client spawned is stored before `worker_spawned` brings its build.
  useEffect(() => {
    if (termRef.current && windowsBuild !== undefined) {
      termRef.current.options.windowsPty = conPty(windowsBuild);
    }
  }, [windowsBuild]);
}
