import { type RefObject, useEffect, useRef } from "react";
import type { ThreadRow } from "#lib/thread/threads";

/** Asks for the name of the thread `id` once its row `line` is in view, until the answer is called. */
function askForName(id: string, line: Element, lastSeq: number): () => void {
  const named = new AbortController();
  import("#lib/thread/names").then(
    ({ lookForName }) => lookForName(id, line, lastSeq, named.signal),
    (error: unknown) => console.error("could not load what names a thread", error),
  );
  return () => named.abort();
}

/**
 * For the line of a thread, in the list or in its family. A thread that began before the loaded log
 * has no name there: it is asked for once the line is in view.
 */
export function useAskedName<T extends Element>({
  id,
  titleFrom,
  lastSeq,
}: Pick<ThreadRow, "id" | "titleFrom" | "lastSeq">): RefObject<T | null> {
  const lineRef = useRef<T>(null);
  const isInLog = titleFrom === "log";
  useEffect(() => {
    if (isInLog && lineRef.current !== null) return askForName(id, lineRef.current, lastSeq);
    return undefined;
  }, [id, isInLog, lastSeq]);
  return lineRef;
}
