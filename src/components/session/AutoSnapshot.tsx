import { useAutoSnapshot } from "#hooks/useAutoSnapshot";

/** Runs the auto-snapshot loop and draws nothing. */
export function AutoSnapshot(): null {
  useAutoSnapshot();
  return null;
}
