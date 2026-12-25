// Times and lengths as the recorder writes them. The ruler asks for dozens of
// these per frame, so they read `Date`'s local getters: Temporal is a polyfill
// in WebKit, and a zoned conversion per tick would cost the frame.

const DAY = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const MINUTE = 60_000;
export const DAY_MS = 1440 * MINUTE;

const two = (n: number): string => String(n).padStart(2, "0");

/** The local date, "Dec 24". */
export function day(at: number): string {
  return DAY.format(at);
}

/** The local time to the minute, always on 24 hours. */
export function clock(at: number): string {
  const date = new Date(at);
  return `${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** The local time to the second. */
export function clockSeconds(at: number): string {
  return `${clock(at)}:${two(new Date(at).getSeconds())}`;
}

/** A length of time, floored: a wait of 19.5 minutes has not lasted 20. */
export function elapsed(ms: number): string {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  if (seconds < 1) return "Under 1 s";
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`;
  const days = Math.floor(hours / 24);
  return hours % 24 === 0 ? `${days} d` : `${days} d ${hours % 24} h`;
}

/** What to add to an epoch time so that whole local days are whole multiples of {@link DAY_MS}. */
function localOffset(at: number): number {
  return -new Date(at).getTimezoneOffset() * MINUTE;
}

/** Whether `at` lies on a whole local multiple of `step`: a full hour, a midnight. */
export function onStep(at: number, step: number): boolean {
  return (at + localOffset(at)) % step === 0;
}

/** The first whole local multiple of `step` at or after `at`. */
export function nextStep(at: number, step: number): number {
  const offset = localOffset(at);
  const next = Math.ceil((at + offset) / step) * step - offset;
  if (onStep(next, step)) return next;
  // The clocks change on the way there: the step is whole by the offset it lands on.
  const moved = next - (localOffset(next) - offset);
  return moved >= at ? moved : next;
}
