// What this browser keeps for the app beside its settings. Every read and write
// is tried: storage may be full, blocked, or hold what another version wrote.

/** Whether the last write was taken. */
let takes = true;

export const pageStoreTakes = (): boolean => takes;

/** `value` under `key`; null removes it. */
export function pageWrite(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    takes = true;
  } catch {
    takes = false;
  }
}

/** The text under `key`; null when there is none, or none can be read. */
export function pageRead(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** The keys that begin with `prefix`. */
export function pageKeys(prefix: string): readonly string[] {
  try {
    return Object.keys(localStorage).filter((key) => key.startsWith(prefix));
  } catch {
    return [];
  }
}
