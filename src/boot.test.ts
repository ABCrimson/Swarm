import { expect, it, vi } from "vitest";
import * as z from "zod";

// zod's `allowsEval` probe runs `new Function("")`, which a CSP without
// `unsafe-eval` reports as a violation, and it runs while the first object
// schema is built. `boot.ts` therefore sets `jitless` before the app module loads.
const seen = vi.hoisted(() => ({ jitlessAtAppLoad: undefined as boolean | undefined }));

vi.mock(import("./main.tsx"), async () => {
  const zod = await import("zod");
  seen.jitlessAtAppLoad = zod.core.globalConfig.jitless;
  return {};
});

it("sets zod to jitless before the app module evaluates", async () => {
  expect(z.core.globalConfig.jitless).toBeFalsy();
  await import("./boot.ts");
  expect(seen.jitlessAtAppLoad).toBe(true);
});
