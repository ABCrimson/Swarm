import { useEffect, useState } from "react";
import { type CausalityWalkResult, walkCausalityChain } from "#lib/causality-walk";
import type { DomainEvent } from "#lib/event-bus";
import type { LogSource } from "#lib/recorder/feed";

const NOTHING_CACHED: ReadonlyMap<number, DomainEvent> = new Map();

/**
 * The recorded causes back from the event at `seq`, that event last, read from
 * the log one by one: they lie before what is loaded. Null until they are in.
 * Another `attempt` reads them again, and so does a `seq` that was null meanwhile.
 */
export function useCauses(
  source: LogSource,
  seq: number | null,
  attempt = 0,
): CausalityWalkResult | null {
  const [found, setFound] = useState<{ seq: number; result: CausalityWalkResult } | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: another attempt is the wish to read again
  useEffect(() => {
    if (seq === null) return;
    const walk = new AbortController();
    const readNext = async (after: number) => (await source.read(after, 1)).events[0];
    walkCausalityChain(seq, NOTHING_CACHED, walk.signal, readNext).then(
      (result) => {
        if (!walk.signal.aborted) setFound({ seq, result });
      },
      () => {
        // Only an abort rejects: another moment is selected.
      },
    );
    return () => {
      walk.abort();
      setFound(null);
    };
  }, [source, seq, attempt]);
  return found !== null && found.seq === seq ? found.result : null;
}
