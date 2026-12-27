import { describe, expect, it, vi } from "vitest";
import { newId } from "#lib/new-id";
import { announcePage, PAGE_ID, pageLives, withPageLock } from "#lib/page-lock";
import { installPageLocks } from "#test/page-locks";

describe("withPageLock", () => {
  it.each([
    ["with Web Locks", true],
    ["without them, in this window", false],
  ])("runs one at a time %s, also after one that failed", async (_, locks) => {
    if (locks) installPageLocks();
    const ran: string[] = [];
    const first = Promise.withResolvers<void>();
    const one = withPageLock("a", async () => {
      ran.push("one");
      await first.promise;
      throw new Error("One Failed");
    });
    const two = withPageLock("a", async () => ran.push("two"));
    const other = withPageLock("b", async () => ran.push("other"));
    await other;
    expect(ran).toEqual(["one", "other"]);
    first.resolve();
    await expect(one).rejects.toThrow("One Failed");
    await two;
    expect(ran).toEqual(["one", "other", "two"]);
  });

  it("gives up on a lock that nobody gives back, and runs nothing", async () => {
    const { hold } = installPageLocks();
    await hold("a");
    const run = vi.fn(async () => {});
    await expect(withPageLock("a", run, 20)).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
  });
});

describe("newId", () => {
  it("makes a UUID in a page that is no secure context", () => {
    vi.stubGlobal("crypto", {
      getRandomValues: (into: Uint8Array) => globalThis.structuredClone(into).fill(255),
    });
    expect(newId()).toBe("ffffffff-ffff-4fff-bfff-ffffffffffff");
    vi.unstubAllGlobals();
    expect(newId()).toMatch(/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/);
    expect(newId()).not.toBe(newId());
  });
});

describe("pageLives", () => {
  it("knows a window by the lock it holds, and nobody's without Web Locks", async () => {
    expect(await pageLives(PAGE_ID)).toBe(true);
    expect(await pageLives("other")).toBe(false);
    const { hold } = installPageLocks();
    announcePage();
    const leave = await hold("swarm-page-other");
    expect(await pageLives("other")).toBe(true);
    leave();
    expect(await pageLives("other")).toBe(false);
  });
});
