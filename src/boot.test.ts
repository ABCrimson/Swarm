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

// A failed load (here the Temporal polyfill's) names a URL or a path, which
// can hold markup or a bidi control; the failure screen shows it as text with
// every invisible character spelled out.
it("shows a boot failure's message escaped, as text, then rethrows", async () => {
  const rlo = String.fromCodePoint(0x202e);
  const failure = new Error(`Failed to fetch /assets/<b>main${rlo}sj.js`);
  vi.resetModules();
  vi.doMock(import("#lib/polyfills"), () => ({ ensureTemporal: () => Promise.reject(failure) }));
  document.body.innerHTML = '<div id="root"></div>';

  await expect(import("./boot.ts")).rejects.toBe(failure);

  const root = document.getElementById("root");
  expect(root?.querySelector("h1")).toHaveTextContent("SWARM Could Not Start");
  expect(root?.querySelector("b")).toBeNull();
  expect(root?.querySelector("p")?.textContent).toBe(
    String.raw`Failed to fetch /assets/<b>main\u202Esj.js`,
  );
  expect(root?.querySelector("button")).toHaveTextContent("Reload");
});
