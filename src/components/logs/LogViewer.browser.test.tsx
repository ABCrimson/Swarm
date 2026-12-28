// LogViewer's rows in real Chromium and WebKit (vitest.config.ts, project
// `browser`), with the app's stylesheets from `#test/browser-styles`: a row
// that holds a marked escape and a search match whose bounds cut it keeps its
// fixed height, and the message's clip box (`overflow: hidden`, one line)
// still holds the whole line, the dotted underline under each marked piece
// included. jsdom has no layout, so it cannot see either.

import "#test/browser-styles";
import "#styles/view.css";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { LOG_ROW_HEIGHT, LogViewer } from "#components/logs/LogViewer";
import { ensureTemporal } from "#lib/polyfills";
import { useLogStore } from "#store/logs";

/** A backslash, built from its code point. */
const BS = String.fromCodePoint(0x5c);
/** U+202E built from its code point, so no line of this file holds it raw. */
const RLO = String.fromCodePoint(0x202e);

let host: HTMLElement | undefined;
let root: Root | undefined;

beforeAll(async () => {
  // The rows' timestamps use Temporal, which older WebKit lacks; the app loads the polyfill in boot.ts.
  await ensureTemporal();
});

beforeEach(() => {
  useLogStore.setState(useLogStore.getInitialState(), true);
});

afterEach(() => {
  root?.unmount();
  root = undefined;
  host?.remove();
  host = undefined;
});

function add(message: string): void {
  useLogStore
    .getState()
    .addEntry({ timestamp: 1_700_000_000_000, level: "error", source: "backend", message });
}

/** Renders the viewer in an 800 by 300 px pane with one entry and returns its message. */
async function renderRow(message: string): Promise<HTMLElement> {
  add(message);
  host = document.createElement("div");
  host.style.cssText =
    "position: fixed; inset-block-start: 0; inset-inline-start: 0; inline-size: 800px; block-size: 300px";
  document.body.append(host);
  root = createRoot(host);
  const mounted = root;
  flushSync(() => mounted.render(<LogViewer />));
  await document.fonts.load('13px "IBM Plex Mono"', "fatalx");
  const shown = host.querySelector<HTMLElement>(".log-row__message");
  if (shown === null) throw new Error("The viewer rendered no row");
  return shown;
}

/** The y of the message's baseline, read from a zero-size inline-block aligned to it. */
function baseline(message: HTMLElement): number {
  const probe = document.createElement("span");
  probe.style.cssText = "display: inline-block; inline-size: 0; block-size: 0";
  message.append(probe);
  const y = probe.getBoundingClientRect().bottom;
  probe.remove();
  return y;
}

describe("LogViewer in a real engine", () => {
  it("begins its filter on the axis, with fields as high as every other", async () => {
    await page.viewport(1024, 768);
    await renderRow("one");
    const box = (selector: string) => {
      const element = host?.querySelector(selector);
      if (element == null) throw new Error(`No ${selector}`);
      return element.getBoundingClientRect();
    };
    expect(box(".segment").left).toBe(box(".log-filter").left);
    expect([box(".log-filter__source").height, box(".log-filter__search").height]).toEqual([
      32, 32,
    ]);
  });

  // Under reduced motion animations.css gives every element a transition of 10 µs, and a track
  // whose height is on its way is not yet as high as its rows when the viewer jumps to its end.
  it("follows a burst of entries to the last one under reduced motion", async () => {
    const reduced = document.createElement("style");
    reduced.textContent = "* { transition-duration: 0.01ms !important }";
    document.head.append(reduced);
    try {
      await renderRow("first");
      const log = page.getByRole("log", { name: "Log Entries" }).element();
      for (let burst = 0; burst < 4; burst++) {
        flushSync(() => {
          for (let i = 0; i < 100; i++) add(`${burst} of ${i}`);
        });
        await expect
          .poll(() => log.scrollHeight - log.scrollTop - log.clientHeight)
          .toBeLessThan(1);
      }
      await expect.element(page.getByText("3 of 99")).toBeInTheDocument();
      await expect
        .element(page.getByRole("button", { name: "Resume Auto-Scroll" }))
        .not.toBeInTheDocument();
    } finally {
      reduced.remove();
    }
  });

  it("keeps a row's height and the whole marked underline inside the message when a match cuts a run", async () => {
    const message = await renderRow(`fatal${RLO}x`);

    await userEvent.fill(page.getByRole("searchbox", { name: "Search Log Messages" }), `l${BS}u20`);
    await expect.poll(() => message.querySelector("mark")?.textContent).toBe(`l${BS}u20`);

    const row = message.closest(".log-row");
    expect(row?.getBoundingClientRect().height).toBe(LOG_ROW_HEIGHT);
    expect(message.scrollHeight).toBe(message.clientHeight);

    const escapes = [...message.querySelectorAll<HTMLElement>("[data-escape]")];
    expect(escapes.map((span) => span.textContent)).toStrictEqual([`${BS}u20`, "2E"]);
    const inside = message.querySelector<HTMLElement>("mark [data-escape]");
    expect(inside?.textContent).toBe(`${BS}u20`);
    expect(inside && getComputedStyle(inside).textDecorationStyle).toBe("dotted");

    // The underline's lowest pixel is the baseline plus its offset plus its
    // thickness; the message clips anything below its own bottom edge.
    const bottom = message.getBoundingClientRect().bottom;
    const base = baseline(message);
    for (const span of escapes) {
      const style = getComputedStyle(span);
      expect(style.textDecorationLine).toBe("underline");
      const underline =
        base +
        Number.parseFloat(style.textUnderlineOffset) +
        Number.parseFloat(style.textDecorationThickness);
      expect(underline).toBeLessThanOrEqual(bottom);
      expect(span.getBoundingClientRect().bottom).toBeLessThanOrEqual(bottom);
    }
  });
});
