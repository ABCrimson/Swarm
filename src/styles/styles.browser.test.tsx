// The app's own style rules in real Chromium and WebKit (vitest.config.ts,
// project `browser`), through `#test/browser-styles`, which loads the
// stylesheets src/main.tsx loads, compiled by the Tailwind Vite plugin. The
// logs and graph sheets are component imports, so this suite imports the
// modules that own them (`LogViewer`, `WorkerDetail`) for their side effect.
// Each block probes computed styles on plain elements that carry the app's
// classes, or on the shared Button and Pill, so the assertions hold the
// stylesheets, not a feature component's markup. The WebKit scrollbar
// fallback has no computed box, so its cases read a screenshot's pixels.

import "#test/browser-styles";
import "#styles/menu.css";
import "#styles/view.css";
import "#components/logs/LogViewer";
import "#components/graph/WorkerDetail";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { Button } from "#components/ui/Button";
import { Input } from "#components/ui/Input";
import { Pill, type PillTone } from "#components/ui/Pill";
import { SEGMENT_LIST_CLASS, SEGMENT_TAB_CLASS } from "#components/ui/Tabs";
import { groundsOf, ratio, token } from "#test/contrast";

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
function render(ui: React.ReactNode): HTMLElement {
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

describe("the faces of the first screen", () => {
  it.for([
    ["Hanken Grotesk Variable", "font-sans"],
    ["Hanken Grotesk Variable", "font-display"],
    ["IBM Plex Mono", "font-mono"],
  ] as const)("%s is what .%s asks for, and it loads", async ([family, utility]) => {
    render(<p className={utility}>Threads -&gt; 0 != 1</p>);
    const p = document.querySelector(`p.${utility}`);
    if (p === null) throw new Error("Not drawn");
    expect(getComputedStyle(p).fontFamily).toContain(family);
    expect(getComputedStyle(p).fontVariantLigatures).toBe("none");
    const faces = await document.fonts.load(`500 13px "${family}"`, "Threads");
    expect(faces.map(({ status }) => status)).toContain("loaded");
  });

  it("leaves no face of the old look behind", () => {
    const families = new Set([...document.fonts].map(({ family }) => family.replaceAll('"', "")));
    expect([...families].filter((name) => /DM Sans|Syne|JetBrains/.test(name))).toEqual([]);
  });
});

describe("button face", () => {
  it("draws every Button variant and size in the face of the controls inside a mono or display container", () => {
    const variants = ["primary", "secondary", "ghost", "danger"] as const;
    const sizes = ["sm", "md"] as const;
    const target = render(
      ["font-mono", "font-display"].map((face) => (
        <div key={face} className={face}>
          {variants.flatMap((variant) =>
            sizes.map((size) => (
              <Button key={`${variant}-${size}`} variant={variant} size={size}>
                Show All
              </Button>
            )),
          )}
        </div>
      )),
    );
    const buttons = target.querySelectorAll(".swarm-btn");
    expect(buttons).toHaveLength(16);
    for (const button of buttons) expect(firstFamily(button)).toBe("Hanken Grotesk Variable");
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

  it("paints a focused pill above the caption that follows it", async () => {
    // Under forced colours a caption's text backplate covered the lower half
    // of the ring wherever the caption ran (ShipPreview's Will Run lines sit
    // 2 px under their pill and the ring reaches 4 px below it).
    const style = getComputedStyle(await focusedPill("neutral"));
    expect(style.position).toBe("relative");
    expect(style.zIndex).toBe("1");
  });

  it("leaves an unfocused pill in the normal flow's paint order", () => {
    const pill = render(
      <Pill interactive tone="neutral" size="sm">
        Commit Only
      </Pill>,
    ).querySelector(".swarm-pill");
    expect(pill && getComputedStyle(pill).zIndex).toBe("auto");
  });
});

describe.for(["dark", "light"] as const)("the controls in the %s theme", (theme) => {
  beforeEach(() => document.documentElement.setAttribute("data-theme", theme));
  afterEach(() => document.documentElement.removeAttribute("data-theme"));

  it("can be read on every ground they stand on, at rest and held", () => {
    render(
      <>
        {["void", "surface-2"].map((ground) => (
          <div key={ground} data-ground={ground} style={{ background: `var(--color-${ground})` }}>
            {(["primary", "secondary", "ghost", "danger"] as const).map((variant) => (
              <span key={variant}>
                <Button variant={variant}>Press</Button>
                <Button variant={variant} disabled>
                  Held
                </Button>
                <Button variant={variant} loading>
                  Busy
                </Button>
              </span>
            ))}
            {(["neutral", "info", "success", "warning", "danger"] as const).map((tone) => (
              <span key={tone}>
                <Pill tone={tone}>Says</Pill>
                <Pill tone={tone} interactive onClick={() => {}}>
                  Acts
                </Pill>
                <Pill tone={tone} interactive disabled>
                  Held
                </Pill>
              </span>
            ))}
            <Input aria-label="Held" disabled defaultValue="1" />
          </div>
        ))}
      </>,
    );
    const low = [...document.querySelectorAll(".swarm-btn, .swarm-pill, .swarm-input")].flatMap(
      (el) => {
        const { color, opacity } = getComputedStyle(el);
        const is = ratio(color, groundsOf(el));
        return is >= 4.5 && opacity === "1"
          ? []
          : [
              `${el.outerHTML} on ${el.closest("[data-ground]")?.getAttribute("data-ground")}: ${is}`,
            ];
      },
    );
    expect(low).toEqual([]);
  });

  it("keeps the key and the reason of a menu's row readable on its tint", () => {
    render(
      <div className="menu">
        <button type="button" className="menu-item">
          Settings<span className="menu-key">Ctrl+,</span>
        </button>
        <button type="button" className="menu-item" aria-disabled="true">
          <span>
            Export As JSON<span className="menu-why">Available In The Desktop App Only</span>
          </span>
        </button>
      </div>,
    );
    for (const item of document.querySelectorAll<HTMLElement>(".menu-item")) {
      item.focus();
      for (const el of [item, ...item.querySelectorAll("*")]) {
        const is = ratio(getComputedStyle(el).color, groundsOf(el));
        expect(is, el.outerHTML).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("keeps every word of a line readable where the line has a tint", () => {
    render(
      <ul className="lines">
        {[undefined, "true" as const].map((current) => (
          <li key={String(current)} aria-current={current}>
            <button type="button" className="line-title">
              Dock
            </button>
            <span className="line-note">3 Threads</span>
            <time className="line-end">14:02</time>
          </li>
        ))}
      </ul>,
    );
    for (const line of document.querySelectorAll(".lines > li")) {
      line.querySelector("button")?.focus();
      expect(getComputedStyle(line).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
      for (const el of line.children) {
        const is = ratio(getComputedStyle(el).color, groundsOf(el));
        expect(is, el.outerHTML).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("draws the ring of the focus in ink, whatever has it", async () => {
    render(
      <>
        <Button variant="danger">Delete</Button>
        <Pill interactive tone="info" onClick={() => {}}>
          Edit
        </Pill>
        <Input aria-label="Name" />
      </>,
    );
    for (const el of document.querySelectorAll("button, input")) {
      await userEvent.tab();
      expect(document.activeElement).toBe(el);
      const { outlineColor, outlineStyle, outlineWidth } = getComputedStyle(el);
      expect([outlineColor, outlineStyle, outlineWidth]).toEqual([
        token("fg-bright"),
        "solid",
        "2px",
      ]);
    }
  });

  it("has no blur, no glow and no gradient in a floating thing", () => {
    render(
      <div className="swarm-cmdk-overlay">
        <div className="swarm-cmdk-content">Commands</div>
      </div>,
    );
    for (const el of document.querySelectorAll('[class^="swarm-cmdk"]')) {
      const { backdropFilter, backgroundImage } = getComputedStyle(el);
      expect([backdropFilter, backgroundImage]).toEqual(["none", "none"]);
    }
  });
});

describe("a button under a mouse and under a finger", () => {
  afterEach(() => page.viewport(1280, 800));

  it("is drawn whole, and under a finger is 44 px of which no more is drawn", async () => {
    render(
      (["primary", "secondary", "ghost", "danger"] as const).flatMap((variant) => [
        <Button key={variant} variant={variant} size="sm">
          Press
        </Button>,
        <Button key={`${variant}-held`} variant={variant} size="sm" disabled>
          Held
        </Button>,
      ]),
    );
    const buttons = [...document.querySelectorAll(".swarm-btn")];
    const drawn = () =>
      buttons.map((el) => {
        const { backgroundClip, height } = getComputedStyle(el);
        return `${backgroundClip} ${height}`;
      });
    await page.viewport(1280, 800);
    expect(drawn()).toEqual(buttons.map(() => "border-box 28px"));
    await page.viewport(390, 844);
    expect(drawn()).toEqual(buttons.map(() => "padding-box 44px"));
  });
});

it("keeps a held pill of danger as it is under the pointer", async () => {
  render(
    <Pill tone="danger" interactive disabled>
      Discard
    </Pill>,
  );
  const pill = document.querySelector("[data-interactive]");
  if (!(pill instanceof HTMLElement)) throw new Error("Not drawn");
  const { backgroundColor } = getComputedStyle(pill);
  await userEvent.hover(pill, { force: true });
  expect(pill.matches(":hover")).toBe(true);
  expect(getComputedStyle(pill).backgroundColor).toBe(backgroundColor);
  expect(getComputedStyle(pill).color).toBe(token("fg-muted"));
});

describe("a segment", () => {
  it.for(["selected", "pressed"] as const)(
    "is chosen by a weight and a foot, and moves no neighbour: %s",
    (state) => {
      render(
        <div className={SEGMENT_LIST_CLASS}>
          {["Graph", "List"].map((label, index) => (
            <button
              key={label}
              type="button"
              className={SEGMENT_TAB_CLASS}
              data-label={label}
              {...{ [`aria-${state}`]: index === 0 }}
            >
              {label}
            </button>
          ))}
        </div>,
      );
      const [graph, list] = [...document.querySelectorAll<HTMLElement>(`.${SEGMENT_TAB_CLASS}`)];
      if (!graph || !list) throw new Error("Not drawn");
      const chosen = getComputedStyle(graph);
      expect([chosen.fontWeight, chosen.color]).toEqual(["500", token("fg-bright")]);
      expect(chosen.boxShadow).toMatch(/0px -2px 0px 0px inset|inset .*-2px/);
      expect(getComputedStyle(list).fontWeight).toBe("400");
      const { left } = list.getBoundingClientRect();
      graph.setAttribute(`aria-${state}`, "false");
      expect(list.getBoundingClientRect().left).toBe(left);
    },
  );
});

describe("approval argument fade", () => {
  /** The fade's computed mask at the top: the last line (`1lh`, 18 px at 12px/1.5) fades out. */
  const FADE = "calc(100% - 18px)";

  /**
   * An `.approval-args` scroller as the approval prompt draws it: 12px/1.5
   * text, three lines tall, holding `lines` lines with a button on the first,
   * so focusing the button leaves more below, as Show All partway down the
   * real list does.
   *
   * It resolves after one animation frame, as the prompt requests frames on
   * mount (its arming waits two). The fade's animation starts pending, with
   * no mask, and only a rendering update resolves its scroll timeline. WebKit
   * on Linux (Playwright's WebKit 27.2 in ubuntu:26.10) does not always
   * schedule that update itself: after the pill and keyboard-focus cases it
   * kept a new scroller pending, its mask `none`, for 800 ms of timers, and
   * the next frame resolved it. `getAnimations()` flushes style first, so the
   * animation exists before that frame.
   */
  async function scroller(lines: number): Promise<HTMLElement> {
    const el = document.createElement("div");
    el.className = "approval-args";
    el.tabIndex = 0;
    el.style.cssText =
      "block-size: 54px; overflow-y: auto; font-size: 12px; line-height: 1.5; inline-size: 300px";
    for (let i = 1; i < lines; i++) {
      const line = document.createElement("div");
      line.textContent = `Line ${i}`;
      el.append(line);
    }
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "Show All";
    el.prepend(button);
    mountHost().append(el);
    el.getAnimations();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    return el;
  }

  const mask = (el: Element): string => getComputedStyle(el).maskImage;

  /**
   * Applies the stylesheets' unlayered `prefers-reduced-motion: reduce`
   * blocks unconditionally, as an engine with that preference does: the
   * browser project has no media emulation, so the rules are lifted out of the
   * loaded sheets rather than restated here. Returns the rule count copied.
   */
  function forceReducedMotion(): number {
    const style = document.createElement("style");
    let copied = 0;
    for (const sheet of document.styleSheets) {
      for (const rule of sheet.cssRules) {
        if (rule instanceof CSSMediaRule && rule.media.mediaText.includes("reduce")) {
          for (const inner of rule.cssRules) {
            style.append(`${inner.cssText}\n`);
            copied++;
          }
        }
      }
    }
    mountHost().append(style);
    return copied;
  }

  it("fades the last line at the top and in the middle, and not at the end", async () => {
    const el = await scroller(10);
    expect(el.scrollHeight).toBeGreaterThan(el.clientHeight);
    await expect.poll(() => mask(el)).toContain(FADE);

    el.scrollTop = (el.scrollHeight - el.clientHeight) / 2;
    await expect.poll(() => el.scrollTop).toBeGreaterThan(0);
    await expect.poll(() => mask(el)).toContain(FADE);

    el.scrollTop = el.scrollHeight;
    await expect.poll(() => mask(el)).toBe("none");
  });

  it("keeps the fade until the last pixel of a long scroll range", async () => {
    // About 3,600 px of range: half a percent of it is 18 px.
    const el = await scroller(200);
    const max = el.scrollHeight - el.clientHeight;
    expect(max).toBeGreaterThan(3000);
    await expect.poll(() => mask(el)).toContain(FADE);

    for (const short of [30, 10, 1]) {
      el.scrollTop = max - short;
      await expect.poll(() => Math.round(el.scrollTop)).toBe(max - short);
      for (let frame = 0; frame < 2; frame++) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
      expect(mask(el)).toContain(FADE);
    }

    el.scrollTop = max;
    await expect.poll(() => mask(el)).toBe("none");
  });

  it("draws no fade when the arguments fit", async () => {
    const el = await scroller(2);
    expect(el.scrollHeight).toBe(el.clientHeight);
    // `scroller` waited the frame in which a scroll timeline would resolve.
    expect(mask(el)).toBe("none");
  });

  it("drops the fade while the scroller or a control inside it has keyboard focus", async () => {
    const el = await scroller(10);
    await expect.poll(() => mask(el)).toContain(FADE);

    await userEvent.tab();
    expect(el.matches(":focus-visible")).toBe(true);
    await expect.poll(() => mask(el)).toBe("none");

    await userEvent.tab();
    expect(el.querySelector("button")?.matches(":focus-visible")).toBe(true);
    // More lies below, so only the focus rule can drop the fade here.
    expect(el.scrollTop + el.clientHeight).toBeLessThan(el.scrollHeight);
    for (let frame = 0; frame < 3; frame++) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    expect(mask(el)).toBe("none");
  });

  it("keeps the fade at the top under the reduced-motion rules", async () => {
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
      expect(forceReducedMotion()).toBeGreaterThan(0);
    }
    const el = await scroller(10);
    // 0.01ms, serialized in seconds ("1e-05s" in Chromium, "0.00001s" in WebKit).
    expect(Number.parseFloat(getComputedStyle(el).animationDuration)).toBe(0.00001);
    await expect.poll(() => mask(el)).toContain(FADE);

    el.scrollTop = el.scrollHeight;
    await expect.poll(() => mask(el)).toBe("none");
  });
});

describe("command palette list", () => {
  it("draws only the app's bottom mask, not modern-cmdk's fading-edge blocks", () => {
    const palette = probe("div", "swarm-cmdk");
    palette.textContent = "";
    const list = document.createElement("div");
    list.setAttribute("data-command-list", "");
    list.textContent = "Go To Workspace";
    palette.append(list);
    // The library's sticky 16 px blocks lightened the list above the mask
    // (a band with a hard lower edge) and pushed the first heading down.
    expect(getComputedStyle(list, "::before").content).toBe("none");
    expect(getComputedStyle(list, "::after").content).toBe("none");
    expect(getComputedStyle(list).maskImage).toContain("linear-gradient");
  });

  it("scrolls the active item clear of the bottom fade", () => {
    const palette = probe("div", "swarm-cmdk");
    palette.textContent = "";
    const list = document.createElement("div");
    list.setAttribute("data-command-list", "");
    palette.append(list);
    for (let i = 1; i <= 20; i++) {
      const item = document.createElement("div");
      item.setAttribute("data-command-item", "");
      // The library skips rendering rows off screen and reserves a height its
      // root sets; there is no root here, so every row is laid out.
      item.style.contentVisibility = "visible";
      item.textContent = `Command ${i}`;
      list.append(item);
    }
    expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
    const active = list.children.item(14);
    expect(active).not.toBeNull();

    active?.scrollIntoView({ block: "nearest" });

    const itemBottom = active?.getBoundingClientRect().bottom ?? Number.POSITIVE_INFINITY;
    expect(list.getBoundingClientRect().bottom - itemBottom).toBeGreaterThanOrEqual(24);
  });
});

describe("house scrollbar", () => {
  /** Chromium has the standard properties and draws the thin bar; Playwright's WebKit on Windows reports none and draws the `::-webkit-scrollbar` fallback. */
  const STANDARD = CSS.supports("scrollbar-color", "red transparent");

  /** Every style rule in the loaded sheets, layer and media blocks included. */
  function styleRules(): CSSStyleRule[] {
    const found: CSSStyleRule[] = [];
    const walk = (list: CSSRuleList) => {
      for (const rule of list) {
        if (rule instanceof CSSStyleRule) found.push(rule);
        if (rule instanceof CSSGroupingRule) walk(rule.cssRules);
      }
    };
    for (const sheet of document.styleSheets) walk(sheet.cssRules);
    return found;
  }

  it("makes every element's scrollbar thin where scrollbar-color exists, and draws the 6 px fallback track where it does not", () => {
    if (STANDARD) {
      expect(getComputedStyle(probe("div")).scrollbarWidth).toBe("thin");
      expect(getComputedStyle(probe("pre", "scroll-area")).scrollbarWidth).toBe("thin");
      return;
    }
    // In WebKit a non-auto scrollbar-width switches ::-webkit-scrollbar off,
    // so the fallback is proven by the track it reserves, not its rule text.
    const el = document.createElement("div");
    el.style.cssText = "inline-size: 200px; block-size: 100px; overflow: scroll";
    const content = document.createElement("div");
    content.style.cssText = "inline-size: 400px; block-size: 400px";
    el.append(content);
    mountHost().append(el);
    expect(el.offsetWidth - el.clientWidth).toBe(6);
  });

  it.runIf(STANDARD)(
    "colours the thumb with the form-control boundary token where scrollbar-color exists",
    () => {
      const thumb = tokenColor("--color-border-control");
      expect(getComputedStyle(document.documentElement).scrollbarColor.startsWith(thumb)).toBe(
        true,
      );
      // It inherits, so any element draws the same thumb.
      expect(getComputedStyle(probe("div")).scrollbarColor.startsWith(thumb)).toBe(true);
    },
  );

  it("keeps the WebKit fallback on every scroller with the same thumb", () => {
    const thumbs = styleRules().filter((rule) => rule.selectorText === "::-webkit-scrollbar-thumb");
    expect(thumbs).toHaveLength(1);
    expect(thumbs[0]?.style.getPropertyValue("background")).toContain("--color-border-control");
    const hovers = styleRules().filter(
      (rule) => rule.selectorText === "::-webkit-scrollbar-thumb:hover",
    );
    expect(hovers).toHaveLength(1);
    expect(hovers[0]?.style.getPropertyValue("background")).toContain("--color-fg-muted");
    const bars = styleRules().filter((rule) => rule.selectorText === "::-webkit-scrollbar");
    expect(bars).toHaveLength(1);
    expect(bars[0]?.style.getPropertyValue("width")).toBe("6px");
  });

  /** A pixel of a screenshot as "r,g,b". */
  type PixelAt = (x: number, y: number) => string;

  /** A scroller's box, its content's size and its overflow, in CSS text. */
  interface Scroller {
    box: string;
    content: string;
    overflow: string;
  }

  /** A 300 x 200 scroller whose content overflows it 100 times both ways. */
  const LONG_BOTH_WAYS: Scroller = {
    box: "inline-size: 300px; block-size: 200px",
    content: "inline-size: 30000px; block-size: 20000px",
    overflow: "overflow: scroll",
  };

  /**
   * `scroller` on the void ground, scrolled to its start or its end, read back
   * from a screenshot at device scale 1, so the fallback bars are measured as
   * WebKit paints them (no style API reports a scrollbar part's box).
   */
  async function fallbackBars(
    edge: "start" | "end",
    scroller: Scroller = LONG_BOTH_WAYS,
  ): Promise<{ at: PixelAt; w: number; h: number }> {
    const el = document.createElement("div");
    el.style.cssText = `${scroller.box}; ${scroller.overflow}; background: var(--color-void)`;
    const content = document.createElement("div");
    content.style.cssText = scroller.content;
    el.append(content);
    mountHost().append(el);
    el.scrollTop = edge === "start" ? 0 : el.scrollHeight;
    el.scrollLeft = edge === "start" ? 0 : el.scrollWidth;
    for (let frame = 0; frame < 2; frame++) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    const image = new Image();
    image.src = `data:image/png;base64,${await page.screenshot({ element: el, save: false })}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext("2d");
    expect(context).not.toBeNull();
    context?.drawImage(image, 0, 0);
    const data = context?.getImageData(0, 0, image.width, image.height).data;
    const w = image.width;
    const at: PixelAt = (x, y) => {
      const i = (y * w + x) * 4;
      return `${data?.[i]},${data?.[i + 1]},${data?.[i + 2]}`;
    };
    return { at, w, h: image.height };
  }

  /** The positions along a bar's centre line, short of the corner, that paint something other than the ground. */
  function thumbRun(at: PixelAt, length: number, point: (i: number) => [number, number]): number[] {
    const ground = at(10, 10);
    const run: number[] = [];
    for (let i = 0; i < length - 6; i++) {
      const [x, y] = point(i);
      if (at(x, y) !== ground) run.push(i);
    }
    return run;
  }

  it.skipIf(STANDARD)("floors the fallback thumb at 1rem at the end of long content", async () => {
    const { at, w, h } = await fallbackBars("end");
    expect(thumbRun(at, h, (y) => [w - 3, y])).toHaveLength(16);
    expect(thumbRun(at, w, (x) => [x, h - 3])).toHaveLength(16);
  });

  it.skipIf(STANDARD)(
    "draws the floored fallback thumb in a scroller at the approval arguments' 26 px floor",
    async () => {
      // ToolApprovalPrompt's argument scroller bottoms out at one 18 px line
      // plus 0.5rem: its track is 20 px between the 3 px margins, and WebKit
      // draws no thumb at all when the floor is longer than the track.
      const { at, w, h } = await fallbackBars("start", {
        box: "inline-size: 300px; block-size: 26px",
        content: "block-size: 60px",
        overflow: "overflow-x: hidden; overflow-y: auto",
      });
      expect(h).toBe(26);
      const run = thumbRun(at, h, (y) => [w - 3, y]);
      expect(run[0]).toBe(3);
      expect(run).toHaveLength(16);
    },
  );

  it.skipIf(STANDARD)("stops the fallback thumb 3 px short of the box's edges", async () => {
    const { at, w, h } = await fallbackBars("start");
    expect(thumbRun(at, h, (y) => [w - 3, y])[0]).toBe(3);
    expect(thumbRun(at, w, (x) => [x, h - 3])[0]).toBe(3);
  });

  it.skipIf(STANDARD)(
    "paints the corner between the two fallback bars in the scroller's ground",
    async () => {
      const { at, w, h } = await fallbackBars("start");
      expect(at(w - 3, h - 3)).toBe(at(10, 10));
    },
  );
});

describe("the parts that an engine draws into a field", () => {
  /**
   * How far the bluest place of `el` is from grey, as the page shows it. A place is three by three
   * pixels: the edge of a letter has a blue one and, beside it, a red one.
   */
  async function bluest(el: HTMLElement): Promise<number> {
    const image = new Image();
    image.src = `data:image/png;base64,${await page.screenshot({ element: el, save: false })}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext("2d");
    if (context === null) throw new Error("No 2D context");
    context.drawImage(image, 0, 0);
    const { data } = context.getImageData(0, 0, image.width, image.height);
    let most = 0;
    for (let y = 1; y < image.height - 1; y++) {
      for (let x = 1; x < image.width - 1; x++) {
        let blue = 0;
        for (let k = 0; k < 9; k++) {
          const i = ((y + Math.floor(k / 3) - 1) * image.width + x + (k % 3) - 1) * 4;
          blue += (data[i + 2] ?? 0) - (data[i] ?? 0);
        }
        most = Math.max(most, blue / 9);
      }
    }
    return most;
  }

  afterEach(() => document.documentElement.removeAttribute("data-theme"));

  it.each(["light", "dark"])(
    "are in the ink of the page, not in the engine's blue: %s",
    async (theme) => {
      document.documentElement.setAttribute("data-theme", theme);
      const at = render(
        <div style={{ padding: 8, background: "var(--color-void)" }}>
          <input type="search" className="swarm-input" aria-label="Search" defaultValue="tide" />
          <input type="date" className="swarm-input" aria-label="From" defaultValue="2026-12-28" />
        </div>,
      );
      const [search, date] = [
        page.getByRole("searchbox", { name: "Search" }),
        page.getByLabelText("From"),
      ];
      // It shows its cross under the pointer, the date its chosen part with the focus.
      await userEvent.hover(search);
      expect(await bluest(at)).toBeLessThan(80);
      (date.element() as HTMLElement).focus();
      await userEvent.keyboard("{ArrowUp}");
      expect(await bluest(at)).toBeLessThan(80);
    },
  );
});
