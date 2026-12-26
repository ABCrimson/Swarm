// The shell's words for time and money. The Recorder's `elapsed` floors to one
// unit; a deadline and a receipt need the seconds.

import { dollars } from "#lib/recorder/words";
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

/** "2 Threads Need You" */
export const needYou = (count: number, other = ""): string =>
  `${count} ${other}${count === 1 ? "Thread Needs" : "Threads Need"} You`;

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
 * `ended`: no turn follows, and none that is open will report a price.
 */
export function costLine(
  turns: readonly ThreadTurn[],
  context: { readonly used: number; readonly window: number } | null,
  reports: boolean | null = null,
  ended = false,
): string {
  const settled = turns.filter(({ turn }) => turn.end !== null);
  const priced = settled.flatMap(({ receipt }) => receipt.dollars ?? []);
  const window = context && `${short(context.used)} Of ${short(context.window)} Tokens`;
  const whole = turns.every(({ number }) => number !== null);
  const price =
    priced.length > 0
      ? `${dollars(priced.reduce((sum, one) => sum + one, 0))} ${!whole ? "In What Is Loaded" : ended ? "In Total" : "So Far"}`
      : settled.length > 0 || reports === false || ended
        ? "No Price Reported"
        : "The Price Shows When The Turn Ends";
  return [window, price].filter((part) => part !== null).join(", ");
}
