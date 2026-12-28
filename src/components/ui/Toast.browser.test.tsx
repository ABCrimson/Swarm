// The app's toaster in real Chromium and WebKit (vitest.config.ts, project
// `browser`), with the app's stylesheets: Sonner injects its own unlayered
// CSS, so only a computed size says which of the two rules won.

import "#test/browser-styles";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { toast } from "sonner";
import { afterEach, describe, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { SwarmToaster } from "#components/ui/Toast";
import { groundsOf, ratio, token } from "#test/contrast";

let root: Root | undefined;
let host: HTMLElement | undefined;

afterEach(() => {
  toast.dismiss();
  root?.unmount();
  root = undefined;
  host?.remove();
  host = undefined;
  document.documentElement.removeAttribute("data-theme");
});

describe("SwarmToaster", () => {
  it.each([
    [759, 44],
    [760, 28],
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
    // What is drawn of it is as high at every width.
    expect(retry.element().clientHeight).toBe(28);
    expect(getComputedStyle(retry.element()).backgroundClip).toBe(
      height === 28 ? "border-box" : "padding-box",
    );
  });

  it.each(["dark", "light"])("can be read in the %s theme, the second line too", async (theme) => {
    document.documentElement.setAttribute("data-theme", theme);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const mounted = root;
    flushSync(() => mounted.render(<SwarmToaster />));
    toast.error("Said", { description: "And Why" });
    const why = page.getByText("And Why");
    await expect.element(why).toBeInTheDocument();
    for (const el of [page.getByText("Said").element(), why.element()]) {
      expect(ratio(getComputedStyle(el).color, groundsOf(el))).toBeGreaterThanOrEqual(4.5);
    }
    expect(getComputedStyle(why.element()).color).toBe(token("fg"));
  });

  it("draws the ring of the focus on a toast and on its button", async () => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const mounted = root;
    flushSync(() => mounted.render(<SwarmToaster />));
    toast.error("Not Read", { action: { label: "Retry", onClick: () => {} } });
    const retry = page.getByRole("button", { name: "Retry" });
    await expect.element(retry).toBeInTheDocument();
    const ring = (el: Element | null) => {
      if (el === null) return null;
      const { outlineColor, outlineStyle, outlineWidth } = getComputedStyle(el);
      return [outlineColor, outlineStyle, outlineWidth];
    };
    for (const el of [retry.element().closest("[data-sonner-toast]"), retry.element()]) {
      await userEvent.tab();
      expect(document.activeElement).toBe(el);
      expect(ring(el)).toEqual([token("fg-bright"), "solid", "2px"]);
    }
  });
});
