import { useEffect, useSyncExternalStore } from "react";
import { type FeedState, feedOf, type LogSource, type RecorderFeed } from "#lib/recorder/feed";

const started = new WeakSet<RecorderFeed>();

/**
 * The recording of `source`, kept up to date. Reading starts with the first
 * recorder shown and does not stop when it is hidden: starting again would
 * drop the earlier pages the person asked for and show a loading strip on
 * every return to the page.
 */
export function useRecorderFeed(source: LogSource): {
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
