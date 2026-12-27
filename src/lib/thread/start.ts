// What the threads' frame needs for as long as the window lives, also while the
// classic view is on screen. It loads with the shell's chunk.

import { onAttached } from "#lib/event-bus";
import { announcePage } from "#lib/page-lock";
import { keepLeavers } from "#store/beginnings";
import { runQueues } from "#store/compose";
import { watchLink } from "#store/link";
import { recallStarts } from "#store/starts";
import { loadThreadFacts } from "#store/thread-facts";

let started = false;

/** Hears of the server, reads what was put away, sends what waits, and says of a start that nobody heard the end of. Once for a window, however often the frame is shown. */
export function startThreads(): void {
  if (started) return;
  started = true;
  announcePage();
  watchLink();
  keepLeavers();
  runQueues();
  void recallStarts();
  void loadThreadFacts();
  // What could not be saved while the server was away is saved now.
  onAttached(() => void loadThreadFacts());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void loadThreadFacts();
  });
}
