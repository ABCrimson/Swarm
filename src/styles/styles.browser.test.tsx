// The app's own style rules in real Chromium and WebKit (vitest.config.ts,
// project `browser`), through `#test/browser-styles`, which loads the
// stylesheets src/main.tsx loads, compiled by the Tailwind Vite plugin. The
// logs and graph sheets are component imports, so this suite imports the
// modules that own them (`LogViewer`, `WorkerDetail`) for their side effect.
// Each block probes computed styles on plain elements that carry the app's
// classes, or on the shared Button and Pill, so the assertions hold the
// stylesheets, not a feature component's markup.

import "#test/browser-styles";
import "#components/logs/LogViewer";
import "#components/graph/WorkerDetail";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { userEvent } from "vitest/browser";
import { Button } from "#components/ui/Button";
import { Pill, type PillTone } from "#components/ui/Pill";

/** The calt-off value the `--font-mono--font-feature-settings` token holds, as both engines serialize it. */
const CALT_OFF = '"calt" 0';

let host: HTMLElement | undefined;
let root: Root | undefined;

afterEach(() => {
  root?.unmount();
  root = undefined;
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

/** Renders `ui` into the test's host. */
function render(ui: React.ReactElement): HTMLElement {
  const target = mountHost();
  root = createRoot(target);
  const mounted = root;
  flushSync(() => mounted.render(ui));
  return target;
}

/** The first family in a computed `font-family`, unquoted (Chromium quotes it, WebKit does not). */
function firstFamily(el: Element): string | undefined {
  return getComputedStyle(el).fontFamily.split(",")[0]?.trim().replaceAll('"', "");
}

/** The engine's computed serialization of a colour token, read through `color` on a scratch element. */
function tokenColor(token: string): string {
  const reference = document.createElement("span");
  reference.style.color = `var(${token})`;
  mountHost().append(reference);
  const color = getComputedStyle(reference).color;
  reference.remove();
  return color;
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

describe("button face", () => {
  it("draws every Button variant and size in DM Sans inside a mono or display container", () => {
    const variants = ["primary", "secondary", "ghost", "danger"] as const;
    const sizes = ["sm", "md"] as const;
    const target = render(
      <>
        {["font-mono", "font-display"].map((face) => (
          <div key={face} className={face}>
            {variants.flatMap((variant) =>
              sizes.map((size) => (
                <Button key={`${variant}-${size}`} variant={variant} size={size}>
                  Show All
                </Button>
              )),
            )}
          </div>
        ))}
      </>,
    );
    const buttons = target.querySelectorAll(".swarm-btn");
    expect(buttons).toHaveLength(16);
    for (const button of buttons) expect(firstFamily(button)).toBe("DM Sans Variable");
  });
});

describe("interactive pill focus ring", () => {
  async function focusedPill(tone: PillTone): Promise<Element> {
    const target = render(
      <Pill interactive tone={tone} size="sm">
        Commit Only
      </Pill>,
    );
    await userEvent.tab();
    const pill = target.querySelector(".swarm-pill");
    expect(pill).not.toBeNull();
    expect(pill?.matches(":focus-visible")).toBe(true);
    return pill ?? target;
  }

  it("draws the house plasma ring on a neutral pill", async () => {
    const pill = await focusedPill("neutral");
    expect(getComputedStyle(pill).outlineColor).toBe(tokenColor("--color-plasma"));
    expect(getComputedStyle(pill).outlineColor).not.toBe(tokenColor("--color-fg-dim"));
  });

  it("keeps a toned pill's own ring", async () => {
    expect(getComputedStyle(await focusedPill("danger")).outlineColor).toBe(
      tokenColor("--color-rose"),
    );
  });

  it("keeps the info tone's plasma ring", async () => {
    expect(getComputedStyle(await focusedPill("info")).outlineColor).toBe(
      tokenColor("--color-plasma"),
    );
  });
});
