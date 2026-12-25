import { useEffect, useSyncExternalStore } from "react";
import { appLog, type FeedState, type LogSource, RecorderFeed } from "#lib/recorder/feed";

/** One reader per log, for as many recorders as are mounted on it. */
const feeds = new WeakMap<LogSource, RecorderFeed>();
const started = new WeakSet<RecorderFeed>();

function feedOf(source: LogSource): RecorderFeed {
  const known = feeds.get(source);
  if (known !== undefined) return known;
  const feed = new RecorderFeed(source);
  feeds.set(source, feed);
  return feed;
}

/**
 * The recording of `source`, kept up to date. Reading starts with the first
 * recorder shown and does not stop when it is hidden: starting again would
 * drop the earlier pages the person asked for and show a loading strip on
 * every return to the page.
 */
export function useRecorderFeed(source: LogSource = appLog): {
  readonly state: FeedState;
  readonly retry: () => void;
  readonly loadEarlier: () => void;
} {
  const feed = feedOf(source);
  const state = useSyncExternalStore(feed.subscribe, feed.getState);
  useEffect(() => {
    if (started.has(feed)) return;
    started.add(feed);
    feed.start();
  }, [feed]);
  return { state, retry: feed.retry, loadEarlier: () => feed.loadEarlier() };
}
