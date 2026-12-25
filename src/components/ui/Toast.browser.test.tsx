// The app's toaster in real Chromium and WebKit (vitest.config.ts, project
// `browser`), with the app's stylesheets: Sonner injects its own unlayered
// CSS, so only a computed size says which of the two rules won.

import "#test/browser-styles";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { toast } from "sonner";
import { afterEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import { SwarmToaster } from "#components/ui/Toast";

let root: Root | undefined;
let host: HTMLElement | undefined;

afterEach(() => {
  toast.dismiss();
  root?.unmount();
  root = undefined;
  host?.remove();
  host = undefined;
});

describe("SwarmToaster", () => {
  it.each([
    [759, 44],
    [760, 24],
  ])("in a window %i px wide makes a toast's button %i px high", async (width, height) => {
    await page.viewport(width, 800);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const mounted = root;
    flushSync(() => mounted.render(<SwarmToaster />));
    toast.error("Not Read", { action: { label: "Retry", onClick: () => {} } });
    const retry = page.getByRole("button", { name: "Retry" });
    await expect.element(retry).toBeInTheDocument();
    // Its layout height: the toast scales in, and a rect would read that.
    expect((retry.element() as HTMLElement).offsetHeight).toBe(height);
  });
});
