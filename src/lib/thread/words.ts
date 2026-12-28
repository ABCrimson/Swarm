// The shell's words for time and money. The Recorder's `elapsed` floors to one
// unit; a deadline and a receipt need the seconds.

import { escapeForDisplay, escapeLines } from "#lib/display-escape";
import { clock } from "#lib/recorder/clock";
import type { PermissionRequest } from "#lib/recorder/recording";
import { dollars, providerName } from "#lib/recorder/words";
import type { ThreadTurn } from "#lib/thread/turns";

/** "4 min 09 s": the seconds keep two digits, so a running count does not jump. */
export function remaining(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  return minutes === 0
    ? `${seconds} s`
    : `${minutes} min ${String(seconds % 60).padStart(2, "0")} s`;
}

/** "35 s", "4 min 12 s", "1 h 5 min": how long a turn took. */
export function took(ms: number): string {
  const seconds = Math.round(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  if (minutes === 0) return `${seconds} s`;
  if (minutes < 60)
    return seconds % 60 === 0 ? `${minutes} min` : `${minutes} min ${seconds % 60} s`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`;
}

/**
 * How a question ended, in a line of its turn; null while it is open, and where
 * the log does not say who or what ended it. "You" is whoever answers in this
 * Swarm, in any window; "Swarm" is the app itself, which then says why.
 */
export function endedWords(
  { by, outcome, end, note }: PermissionRequest,
  provider: string | null,
): string | null {
  const at = end === null ? "" : ` At ${clock(end)}`;
  const name = provider === null ? "The Provider" : providerName(provider);
  switch (by) {
    case "user": {
      // The box it is written in takes more than one line.
      const why = note === null ? "" : `: ${escapeLines(note)}`;
      return `${outcome === "allowed" ? "Allowed" : "Denied"} By You${at}${why}`;
    }
    case "timeout":
      return `Nobody Answered. ${name} Denied It${at}`;
    case "provider":
      return note === null
        ? `Withdrawn By ${name}${at}`
        : `Declined By Swarm${at}: ${escapeForDisplay(note)}`;
    case "turn_cancelled":
      return "The Turn Was Stopped Before An Answer";
    case "turn_ended":
      return "The Turn Ended Before An Answer";
    case "session_closed":
      return "The Agent's Process Ended Before An Answer";
    default:
      return null;
  }
}

/** "2 Threads Need You" */
export const needYou = (count: number, other = ""): string =>
  `${count} ${other}${count === 1 ? "Thread Needs" : "Threads Need"} You`;

/** The same after the name of a way back to the list, or after another count: ", 2 Need You". */
export const needs = (count: number): string =>
  count === 0 ? "" : `, ${count} ${count === 1 ? "Needs" : "Need"} You`;

/** A model by the name people know it by, where its id spells one: "Opus 5.6" for `claude-opus-5-6`. */
export function modelName(id: string): string {
  const titled = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1);
  const claude = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id);
  if (claude !== null) {
    const [, family = "", major = "", minor] = claude;
    return `${titled(family)} ${major}${minor === undefined ? "" : `.${minor}`}`;
  }
  const gpt = /^gpt-(\d[\d.]*)((?:-[a-z]+)*)$/.exec(id);
  if (gpt === null) return id;
  const [, version = "", rest = ""] = gpt;
  return [`GPT-${version}`, ...rest.split("-").slice(1).map(titled)].join(" ");
}

const THOUSANDS = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 0 });
/** "24k" */
const short = (tokens: number): string => THOUSANDS.format(tokens).replace("K", "k");

/**
 * The line under the message box. A price is said only as far as the provider
 * reported one; `reports` is the lane's `priced`: false when it never does.
 * `ended`: no turn follows, and none that is open will report a price. Nor does
 * one follow messages that were all withdrawn, until another is sent.
 */
export function costLine(
  turns: readonly ThreadTurn[],
  context: { readonly used: number; readonly window: number } | null,
  reports: boolean | null = null,
  ended = false,
): string {
  const settled = turns.filter(({ turn, unstarted }) => turn.end !== null && unstarted === null);
  const priced = settled.flatMap(({ receipt }) => receipt.dollars ?? []);
  const window = context && `${short(context.used)} Of ${short(context.window)} Tokens`;
  const whole = turns.every(({ number, unstarted }) => number !== null || unstarted !== null);
  const over =
    ended || (turns.length > 0 && turns.every(({ unstarted }) => unstarted === "unsent"));
  const price =
    priced.length > 0
      ? `${dollars(priced.reduce((sum, one) => sum + one, 0))} ${!whole ? "In What Is Loaded" : ended ? "In Total" : "So Far"}`
      : settled.length > 0 || reports === false || over
        ? "No Price Reported"
        : "The Price Shows When The Turn Ends";
  return [window, price].filter((part) => part !== null).join(", ");
}
