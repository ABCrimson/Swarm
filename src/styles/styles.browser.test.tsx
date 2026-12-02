// The app's own style rules in real Chromium and WebKit (vitest.config.ts,
// project `browser`), through `#test/browser-styles`, which loads the
// stylesheets src/main.tsx loads, compiled by the Tailwind Vite plugin. The
// logs and graph sheets are component imports, so this suite imports the
// modules that own them (`LogViewer`, `WorkerDetail`) for their side effect.
// Each block probes computed styles on plain elements that carry the app's
// classes, so the assertions hold the stylesheets, not a component's markup.

import "#test/browser-styles";
import "#components/logs/LogViewer";
import "#components/graph/WorkerDetail";
import { afterEach, describe, expect, it } from "vitest";

/** The calt-off value the `--font-mono--font-feature-settings` token holds, as both engines serialize it. */
const CALT_OFF = '"calt" 0';

let host: HTMLElement | undefined;

afterEach(() => {
  host?.remove();
  host = undefined;
});

/** The test's fixed-size host, appended to the body on first use and removed after the test. */
function mountHost(): HTMLElement {
  if (host) return host;
  host = document.createElement("div");
  host.style.cssText =
    "position: fixed; inset-block-start: 0; inset-inline-start: 0; inline-size: 600px";
  document.body.append(host);
  return host;
}

/** Appends `tag` with `className` to the test's host and returns it. */
function probe(tag: string, className = ""): HTMLElement {
  const el = document.createElement(tag);
  el.className = className;
  el.textContent = "a -> b != c <= d";
  mountHost().append(el);
  return el;
}

describe("mono ligatures (calt off)", () => {
  it("turns calt off on a font-mono element", () => {
    expect(getComputedStyle(probe("div", "font-mono")).fontFeatureSettings).toContain(CALT_OFF);
  });

  it("turns calt off on a bare pre through preflight", () => {
    expect(getComputedStyle(probe("pre")).fontFeatureSettings).toContain(CALT_OFF);
  });

  it("turns calt off on a log row", () => {
    expect(getComputedStyle(probe("div", "log-row")).fontFeatureSettings).toContain(CALT_OFF);
  });

  it("turns calt off on the graph's mono labels", () => {
    expect(getComputedStyle(probe("span", "provenance-edge__count")).fontFeatureSettings).toContain(
      CALT_OFF,
    );
    expect(
      getComputedStyle(probe("div", "graph-context-menu__title")).fontFeatureSettings,
    ).toContain(CALT_OFF);
  });

  it("turns calt off on the log filter's level buttons", () => {
    expect(getComputedStyle(probe("button", "log-filter__level")).fontFeatureSettings).toContain(
      CALT_OFF,
    );
  });

  it("leaves the sans body text alone", () => {
    expect(getComputedStyle(probe("p")).fontFeatureSettings).toBe("normal");
  });
});
