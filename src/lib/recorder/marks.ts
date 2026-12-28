// What a moment looks like and what it is called. Shape carries the meaning
// and colour repeats it, so every outcome can be told apart in grey. The
// glyphs are path data, drawn by the strip's canvas and by `Glyph` alike.

import { escapeForDisplay } from "#lib/display-escape";
import { elapsed } from "#lib/recorder/clock";
import {
  isUnacknowledged,
  type Moment,
  type Recording,
  type Turn,
  tornAfter,
  waitedUntil,
  wasStopped,
} from "#lib/recorder/recording";
import { isLimit } from "#lib/thread/status";

/** The colour roles of a mark: the strip's inks and the stylesheet's `data-tone`. */
export type Tone = "text" | "work" | "wait" | "fail" | "still";

export interface Glyph {
  readonly body: "disc" | "ring" | "square" | "dot";
  readonly tone: Tone;
  /** Strokes on a 14 by 14 field with its origin in the middle. */
  readonly path: string;
}

const DOT = "h.01";
const CROSS = "M-2.6-2.6 2.6 2.6M2.6-2.6-2.6 2.6";
const PAUSE = "M-1.7-2.4V2.4M1.7-2.4V2.4";
const EXCLAIM = `M0-3.4V.6M0 3.3${DOT}`;
const MINUS = "M-3 0H3";

const glyph = (body: Glyph["body"], tone: Tone, path = ""): Glyph => ({ body, tone, path });

const GLYPHS = {
  spawned: glyph("ring", "text", "M-3 0H3M0-3V3"),
  chat: glyph("ring", "text", `M-2.6 0${DOT}M0 0${DOT}M2.6 0${DOT}`),
  running: glyph("ring", "work", "M-1.6-2.8 2.6 0-1.6 2.8Z"),
  finished: glyph("ring", "work", "M-2.8.2-.8 2.2 2.8-2"),
  failed: glyph("disc", "fail", CROSS),
  // An hourglass: nothing broke, and time mends it.
  limited: glyph("disc", "wait", "M-2.4-3.2H2.4L-2.4 3.2H2.4Z"),
  interrupted: glyph("disc", "still", PAUSE),
  cut: glyph("disc", "still", PAUSE),
  silent: glyph("ring", "work", `M-1.8-1.8C-1.6-3.6 1.9-3.6 1.9-1.6 1.9-.3 0-.3 0 1M0 3.3${DOT}`),
  sent: glyph("ring", "text"),
  unsent: glyph("disc", "fail", CROSS),
  asked: glyph("disc", "wait", EXCLAIM),
  timedOut: glyph("disc", "wait", "M0-3.2V.2L2.3 1.7"),
  denied: glyph("disc", "wait", MINUS),
  refused: glyph("disc", "wait", MINUS),
  subagents: glyph("ring", "text", "M-3 0 2.8-2.7M-3 0H3.2M-3 0 2.8 2.7"),
  commit: glyph("ring", "text", `M-.7 0A.7.7 0 1 0 .7 0 .7.7 0 1 0-.7 0`),
  shipped: glyph("square", "text", "M0 3.6V-3.2M-2.8-.6 0-3.4 2.8-.6"),
  shipFailed: glyph("square", "fail", "M0 3.8V-.6M-3-3.4H3M-2.4 1.4 0-1 2.4 1.4"),
  message: glyph("ring", "text", "M-3-1.4H3M-3 1.4H.8"),
  model: glyph("ring", "text", "M-3-1.5H3L1.2-3.3M3 1.5H-3L-1.2 3.3"),
  killed: glyph("disc", "fail", CROSS),
  exited: glyph("disc", "fail", CROSS),
  input: glyph("ring", "text", "M-2.6-2-.4 0-2.6 2M.6 2.2H3"),
  file: glyph("ring", "text", "M-2-3V3H2.2V-1L.4-3Z"),
  state: glyph("dot", "still"),
  other: glyph("dot", "still"),
} as const satisfies Record<string, Glyph>;

/** How much a mark matters where only one of several can be shown. */
const WEIGHTS: Readonly<Record<keyof typeof GLYPHS | "waiting" | "waited", number>> = {
  waiting: 100,
  silent: 92,
  shipFailed: 90,
  killed: 88,
  exited: 87,
  failed: 86,
  limited: 85,
  unsent: 85,
  timedOut: 84,
  waited: 72,
  denied: 68,
  refused: 66,
  asked: 64,
  interrupted: 62,
  cut: 61,
  shipped: 60,
  commit: 40,
  model: 38,
  subagents: 35,
  message: 30,
  chat: 20,
  spawned: 15,
  input: 12,
  file: 10,
  state: 9,
  running: 8,
  sent: 8,
  other: 8,
  finished: 0,
};
/** From this weight on a mark is a thing to look at, not context. */
export const NOTABLE = 60;

export interface Mark {
  readonly glyph: Glyph;
  readonly weight: number;
  /** One to four words. */
  readonly label: string;
}

/** The identity of a moment across recordings: an open turn's silence shares its seq with the turn's last event. */
export function keyOf({ kind, seq }: Moment): string {
  return `${kind}:${seq}`;
}

/** A log identifier such as `worker_paused` or `webSearch` as a label. */
export function titled(name: string): string {
  return escapeForDisplay(name)
    .replaceAll(/([a-z])([A-Z])/g, "$1 $2")
    .split(/[_\s-]+/)
    .filter((word) => word !== "")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

const LONG_WAIT_MS = 60_000;

/** The mark for `moment`; `waiting` holds the seqs of the requests that wait at `now`. */
export function markOf(
  recording: Recording,
  moment: Moment,
  { now, waiting }: { readonly now: number; readonly waiting: ReadonlySet<number> },
): Mark {
  const plain = (kind: keyof typeof GLYPHS, label: string): Mark => ({
    glyph: GLYPHS[kind],
    weight: WEIGHTS[kind],
    label,
  });
  switch (moment.kind) {
    case "asked": {
      const request = recording.requests.get(moment.seq);
      const lasted = ((request && waitedUntil(request)) ?? moment.at) - moment.at;
      if (waiting.has(moment.seq)) {
        const label = tornAfter(recording, moment.seq)
          ? "Asked You"
          : `Waiting On You ${elapsed(now - moment.at)}`;
        return { glyph: GLYPHS.asked, weight: WEIGHTS.waiting, label };
      }
      if (request?.outcome === "timedOut") {
        return plain("timedOut", `Auto-Denied After ${elapsed(lasted)}`);
      }
      if (request?.outcome === "denied") return plain("denied", "Denied By You");
      return lasted > LONG_WAIT_MS
        ? { glyph: GLYPHS.asked, weight: WEIGHTS.waited, label: `Waited ${elapsed(lasted)}` }
        : plain("asked", "Asked You");
    }
    case "subagents": {
      const { length } = moment.calls;
      return plain("subagents", length === 1 ? "1 Subagent" : `${length} Subagents`);
    }
    case "message":
      return plain("message", moment.to === null ? "Message To All" : "Message");
    case "state":
      return plain("state", titled(moment.state));
    case "other":
      return plain("other", titled(moment.type));
    case "exited": {
      const lane = moment.worker === null ? undefined : recording.lanes.get(moment.worker);
      if (lane !== undefined && wasStopped(lane, moment.seq)) return plain("interrupted", STOPPED);
      const ended = lane?.kind !== "unknown" && lane?.ends.some(({ seq }) => seq === moment.seq);
      return plain("exited", ended || lane?.kind === "chat" ? LABELS.exited : "Shell Exited");
    }
    case "failed":
      return isLimit(recording.turns.get(moment.turn)?.error ?? null)
        ? plain("limited", LIMITED)
        : plain("failed", LABELS.failed);
    case "interrupted":
    case "cut": {
      const { cancelled = false } = recording.turns.get(moment.turn) ?? {};
      return plain(moment.kind, endLabel({ outcome: moment.kind, cancelled }));
    }
    case "unsent": {
      const { cancelled = false, error = null } = recording.prompts.get(moment.prompt) ?? {};
      if (isUnacknowledged(error)) return plain("interrupted", "Message Outcome Unknown");
      // One that a person took back is no failure to send it.
      return plain(cancelled ? "interrupted" : "unsent", LABELS.unsent);
    }
    case "called":
      return plain("other", "Tool Call");
    case "result":
      return plain("other", "Tool Result");
    case "shipStarted":
      return plain("other", "Ship Started");
    default:
      return plain(moment.kind, LABELS[moment.kind]);
  }
}

/** What a person ended. */
const STOPPED = "Stopped";
/** What the provider's limit ended. */
const LIMITED = "Limit Reached";

/** How a turn ended that neither finished nor failed. */
const endLabel = ({
  outcome,
  cancelled,
}: {
  readonly outcome: "interrupted" | "cut";
  readonly cancelled: boolean;
}): string => (cancelled ? STOPPED : LABELS[outcome]);

/**
 * What a turn that only spoke came to, for the thread and its row in the list. A turn that did not finish
 * has the word of its mark here: its words may be a part of an answer, or the error itself. Null where the
 * log says no end.
 */
export function spokenLabel({
  outcome,
  cancelled,
  error,
}: Pick<Turn, "outcome" | "cancelled" | "error">): string | null {
  switch (outcome) {
    case "finished":
      return "Answered";
    case "failed":
      return isLimit(error) ? LIMITED : LABELS.failed;
    case "interrupted":
    case "cut":
      return endLabel({ outcome, cancelled });
    default:
      return null;
  }
}

const LABELS = {
  spawned: "Started",
  chat: "Chat Turn",
  running: "Turn Started",
  finished: "Turn Finished",
  failed: "Turn Failed",
  interrupted: "Interrupted",
  cut: "Cut Off",
  silent: "Went Silent",
  sent: "Message",
  unsent: "Message Not Sent",
  refused: "Refused",
  commit: "Commit",
  shipped: "Shipped",
  shipFailed: "Ship Failed",
  killed: "Killed",
  exited: "Exited",
  input: "Typed Input",
  file: "File Written",
  model: "Model Changed",
} as const;
