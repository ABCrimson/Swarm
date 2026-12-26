// The shell's words for time and money. The Recorder's `elapsed` floors to one
// unit; a deadline and a receipt need the seconds.

/** "4 min 09 s": the seconds keep two digits, so a running count does not jump. */
export function remaining(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  return minutes === 0
    ? `${seconds} s`
    : `${minutes} min ${String(seconds % 60).padStart(2, "0")} s`;
}
