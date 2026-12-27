// Web Locks for jsdom, which has none: one holder at a time for each name, in
// the order they asked.

import { onTestFinished } from "vitest";

/** Installs them for the running test. */
export function installPageLocks(): {
  /** Takes `name` as another window would. The returned function gives it back. */
  readonly hold: (name: string) => Promise<() => void>;
} {
  const tails = new Map<string, Promise<void>>();
  const held = new Set<string>();
  const hold = async (name: string, signal?: AbortSignal): Promise<() => void> => {
    const before = tails.get(name) ?? Promise.resolve();
    const mine = Promise.withResolvers<void>();
    tails.set(
      name,
      before.then(() => mine.promise),
    );
    const late = Promise.withResolvers<never>();
    const leave = (): void => {
      mine.resolve();
      late.reject(signal?.reason);
    };
    if (signal?.aborted === true) leave();
    signal?.addEventListener("abort", leave);
    await Promise.race([before, late.promise]);
    held.add(name);
    return () => {
      held.delete(name);
      mine.resolve();
    };
  };
  const request = async (
    name: string,
    ...[options, run]: readonly [{ readonly signal?: AbortSignal }, () => Promise<unknown>]
  ): Promise<unknown> => {
    const giveBack = await hold(name, options.signal);
    try {
      return await run();
    } finally {
      giveBack();
    }
  };
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: { request, query: async () => ({ held: [...held].map((name) => ({ name })) }) },
  });
  onTestFinished(() => {
    Reflect.deleteProperty(navigator, "locks");
  });
  return { hold };
}
