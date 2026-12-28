import { expect } from "vitest";

/**
 * Milliseconds that this thread has computed. A clock on the wall also counts
 * the time in which a busy machine ran something else.
 */
export function computed(): number {
  const { user, system } = process.threadCpuUsage();
  return (user + system) / 1000;
}

/**
 * What `work` returns, once it has taken less than `limit` milliseconds of
 * computing. It has three tries, because a processor that others share is slower
 * for a while; work that grows too fast with what it is given fails each of them.
 *
 * Leave room in `limit`: CI computes at half the speed of a desk computer, and
 * with coverage on, where work that goes letter by letter takes up to 25 times as
 * long. What grows too fast takes minutes.
 */
export function within<T>(limit: number, work: () => T): T {
  let least = Number.POSITIVE_INFINITY;
  for (let tries = 0; tries < 3; tries += 1) {
    const began = computed();
    const done = work();
    least = Math.min(least, computed() - began);
    if (least < limit) return done;
  }
  expect.fail(`took ${Math.round(least)} ms of computing at best, and may take ${limit}`);
}
