/** The first `Worker N` no current worker is named, so a live worker's name is never reused after a kill. */
export function nextWorkerName(names: Iterable<string | undefined>): string {
  const taken = new Set(names);
  let n = 1;
  while (taken.has(`Worker ${n}`)) n++;
  return `Worker ${n}`;
}
