// One at a time across the windows of this browser. An engine or a page without
// Web Locks (they need a secure context) has only its own window's order.

const tails = new Map<string, Promise<unknown>>();

/** Runs `run` when nobody else holds `name`. A Web Lock that took longer than `waitMs` to get rejects. */
export async function withPageLock<T>(
  name: string,
  run: () => Promise<T>,
  waitMs = 10_000,
): Promise<T> {
  if ("locks" in navigator) {
    return await navigator.locks.request(name, { signal: AbortSignal.timeout(waitMs) }, run);
  }
  const turn = (tails.get(name) ?? Promise.resolve()).then(run, run);
  tails.set(name, turn);
  return await turn;
}

/** A new v4 UUID, also in a page that is no secure context and has no `crypto.randomUUID`. */
export function newId(): string {
  const page: Partial<Crypto> = crypto;
  if (page.randomUUID !== undefined) return page.randomUUID();
  const digits = crypto.getRandomValues(new Uint8Array(32)).values();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (place) => {
    const digit = (digits.next().value ?? 0) % 16;
    return (place === "x" ? digit : 8 + (digit % 4)).toString(16);
  });
}

/** What this window is called among the others of this browser. */
export const PAGE_ID: string = newId();
const alive = (id: string): string => `swarm-page-${id}`;

/** Holds this window's own lock for as long as it lives, so that the others can tell. */
export function announcePage(): void {
  if (!("locks" in navigator)) return;
  void navigator.locks.request(alive(PAGE_ID), {}, () => new Promise<never>(() => {}));
}

/** Whether this page can tell which windows run. */
export const tellsWindows = (): boolean => "locks" in navigator;

/** Whether the window `id` still runs. Without Web Locks nobody can say, and the answer is no. */
export async function pageLives(id: string): Promise<boolean> {
  if (id === PAGE_ID) return true;
  if (!tellsWindows()) return false;
  const { held = [] } = await navigator.locks.query();
  return held.some(({ name }) => name === alive(id));
}
