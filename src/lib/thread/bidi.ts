// The parts of an exact text that are written from right to left. The bidi
// algorithm lays two such words, and what stands between them, from right to
// left as one: `/srv/A/../B`, with Hebrew names, then reads as `/srv/B/../A`.
// Whoever draws a command or a path isolates each run, and the runs keep the
// order in which they are run.

/** The blocks of Hebrew, Arabic and the other scripts of that direction, with their marks and joiners. */
const RIGHT_TO_LEFT =
  /(?:[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}](?:\p{M}|\u200C|\u200D)*)+/gu;

export interface Run {
  readonly start: number;
  readonly end: number;
  readonly rightToLeft: boolean;
}

/** `text` cut where its direction changes; one run when it has none that goes from right to left. */
export function directionRuns(text: string): readonly Run[] {
  const runs: Run[] = [];
  let at = 0;
  for (const { 0: word, index } of text.matchAll(RIGHT_TO_LEFT)) {
    if (index > at) runs.push({ start: at, end: index, rightToLeft: false });
    at = index + word.length;
    runs.push({ start: index, end: at, rightToLeft: true });
  }
  if (at < text.length) runs.push({ start: at, end: text.length, rightToLeft: false });
  return runs;
}
