// WorkerDetail in real Chromium and WebKit (vitest.config.ts, project
// `browser`), with the app's styles: a worker name with no space or hyphen to
// break at wraps inside the panel at its narrowest, 320 px, instead of making
// the panel scroll sideways. `#lib/tauri` is mocked in spy mode, as in
// WorkerGraph's suite.

import "#test/browser-styles";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { WorkerDetail } from "#components/graph/WorkerDetail";
import { ensureTemporal } from "#lib/polyfills";

vi.mock(import("#lib/tauri"), { spy: true });

let root: Root | undefined;
let host: HTMLElement | undefined;

beforeAll(ensureTemporal);

afterEach(() => {
  root?.unmount();
  host?.remove();
  root = undefined;
  host = undefined;
});

it("wraps a long unbroken worker name instead of scrolling sideways", async () => {
  host = document.createElement("div");
  host.style.cssText = "position: fixed; inset: 0; inline-size: 320px; block-size: 600px";
  document.body.append(host);
  root = createRoot(host);
  const mounted = root;
  flushSync(() =>
    mounted.render(
      <WorkerDetail
        worker={{
          id: "w-a",
          name: "refactor_the_authentication_module_v2",
          state: "running",
          startedAt: new Date().toISOString(),
        }}
      />,
    ),
  );

  const content = document.querySelector("[data-worker-detail] .scroll-area");
  if (content === null) throw new Error("No Panel Content");
  // The fallback face is narrow enough to fit; the app's own is what overflows.
  await document.fonts.load('600 16px "Hanken Grotesk Variable"');
  expect(content.clientWidth).toBeGreaterThan(0);
  expect(content.scrollWidth).toBeLessThanOrEqual(content.clientWidth);
});
