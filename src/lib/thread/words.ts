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

const THOUSANDS = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 0 });
/** "24k" */
const short = (tokens: number): string => THOUSANDS.format(tokens).replace("K", "k");

/**
 * The line under the message box. A price is said only as far as the provider
 * reported one; `reports` is the lane's `priced`: false when it never does.
 */
export function costLine(
  turns: readonly ThreadTurn[],
  context: { readonly used: number; readonly window: number } | null,
  reports: boolean | null = null,
): string {
  const settled = turns.filter(({ turn }) => turn.end !== null);
  const priced = settled.flatMap(({ receipt }) => receipt.dollars ?? []);
  const window = context && `${short(context.used)} Of ${short(context.window)}`;
  const whole = turns.every(({ number }) => number !== null);
  const price =
    priced.length > 0
      ? `${dollars(priced.reduce((sum, one) => sum + one, 0))} ${whole ? "So Far" : "In What Is Loaded"}`
      : settled.length > 0 || reports === false
        ? "No Price Reported"
        : "Priced At The End";
  return [window, price].filter((part) => part !== null).join(", ");
}
