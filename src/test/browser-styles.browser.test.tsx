// The app's stylesheets in real Chromium and WebKit (vitest.config.ts,
// project `browser`). `#test/browser-styles` imports what src/main.tsx
// imports, in the same order, and the browser project compiles it with the
// Tailwind Vite plugin, so a suite that imports it first sees the tokens,
// the utilities and the bundled variable fonts as the app does. This suite
// proves that once per engine: a `bg-surface-1` element computes the colour
// the `--color-surface-1` token holds, and a `font-mono` element computes the
// JetBrains Mono family, whose face loads.

import "#test/browser-styles";
import { afterEach, describe, expect, it } from "vitest";

let host: HTMLElement | undefined;

afterEach(() => {
  host?.remove();
  host = undefined;
});

function mount(className: string): HTMLElement {
  host = document.createElement("div");
  host.className = className;
  host.textContent = "Probe";
  document.body.append(host);
  return host;
}

describe("browser styles", () => {
  it("resolves a colour token and computes its background utility", () => {
    const token = getComputedStyle(document.documentElement)
      .getPropertyValue("--color-surface-1")
      .trim();
    expect(token).not.toBe("");

    const probe = mount("bg-surface-1");
    // The engine's own serialization of the token's value, so the comparison
    // holds whatever form each engine computes an OKLCH colour to.
    const reference = document.createElement("div");
    reference.style.backgroundColor = token;
    document.body.append(reference);
    const expected = getComputedStyle(reference).backgroundColor;
    reference.remove();

    expect(expected).not.toBe("rgba(0, 0, 0, 0)");
    expect(getComputedStyle(probe).backgroundColor).toBe(expected);
  });

  it("computes the mono font utility to JetBrains Mono and loads its face", async () => {
    const probe = mount("font-mono");
    // Chromium serializes the family name quoted, WebKit bare.
    const family = getComputedStyle(probe).fontFamily;
    expect(family.split(",")[0]?.trim().replaceAll('"', "")).toBe("JetBrains Mono Variable");

    const faces = await document.fonts.load('16px "JetBrains Mono Variable"', "Probe");
    expect(faces.length).toBeGreaterThan(0);
  });
});
