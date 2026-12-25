import { useEffect, useState } from "react";

const TICK_MS = 5000;

/**
 * The present time, no older than `known` and moved on every few seconds, so
 * waits grow and the strip reaches the present while nothing is recorded. It
 * rests with the component's effects while its page is hidden.
 */
export function usePresent(known: number): number {
  const [clock, setClock] = useState(Date.now);
  useEffect(() => {
    const read = () => setClock(Date.now());
    read();
    const timer = setInterval(read, TICK_MS);
    return () => clearInterval(timer);
  }, []);
  return Math.max(known, clock);
}
