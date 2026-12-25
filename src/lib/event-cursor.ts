let lastSeq = 0;

/**
 * The highest seq dispatched so far: the cursor `#lib/event-bus`'s
 * `dispatch()` dedups against, including after an ephemeral-gap skip-ahead
 * or the end of a daemon replay (whose seq can pass the last event).
 * `wsTransport` (`#lib/transport`) sends it as `hello{lastSeq}` on every
 * reconnect, so the daemon replays exactly what this tab has not processed.
 */
export function getLastSeq(): number {
  return lastSeq;
}

/** Moves the cursor; only `#lib/event-bus` calls it. */
export function setLastSeq(seq: number): void {
  lastSeq = seq;
}
