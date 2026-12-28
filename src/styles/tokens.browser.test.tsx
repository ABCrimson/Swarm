// The app's colours in Chromium and WebKit: each has a day side, the names of
// the classic frame lead to the new ones, and everything that may stand on
// something else can be told from it, in both themes. A ratio is WCAG 2's.

import "#test/browser-styles";
import { afterEach, describe, expect, it } from "vitest";
import { ratio, token } from "#test/contrast";

const { documentElement: html } = document;
const value = (name: string): string => getComputedStyle(html).getPropertyValue(name).trim();

/** Every declaration of a colour under a selector, in whatever layer it stands. */
function declared(selector: string): Map<string, string> {
  const found = new Map<string, string>();
  const read = (rules: CSSRuleList): void => {
    for (const rule of rules) {
      if (rule instanceof CSSStyleRule && rule.selectorText === selector) {
        for (const name of rule.style) {
          if (name.startsWith("--color-"))
            found.set(name, rule.style.getPropertyValue(name).trim());
        }
      } else if (rule instanceof CSSGroupingRule && !(rule instanceof CSSMediaRule)) {
        read(rule.cssRules);
      }
    }
  };
  for (const sheet of document.styleSheets) read(sheet.cssRules);
  return found;
}

afterEach(() => html.removeAttribute("data-theme"));

/** The names that only the classic frame still says, and what they are now. Plan 10 takes them away. */
const OLD_NAMES = [
  ["fg-dim", "fg-muted"],
  ["border-2", "border"],
  ["border-3", "border-control"],
  ["surface-3", "surface-2"],
  ["plasma-bright", "plasma"],
  ["plasma-dim", "plasma"],
  ["rose-bright", "rose"],
  ["lime", "fg-bright"],
] as const;

describe("one set of values", () => {
  it("is dark without a theme, which is how the classic frame stays", () => {
    expect(getComputedStyle(html).colorScheme).toBe("dark");
    const bare = value("--color-void");
    html.setAttribute("data-theme", "dark");
    expect(value("--color-void")).toBe(bare);
    html.setAttribute("data-theme", "light");
    expect(getComputedStyle(html).colorScheme).toBe("light");
    expect(value("--color-void")).not.toBe(bare);
  });

  it("gives every colour that is made of no other a day side, but the particle field's", () => {
    const dark = declared(":root, :host");
    const light = declared(':root[data-theme="light"]');
    expect(dark.size).toBeGreaterThan(20);
    const without = [...dark].filter(([name, of]) => !of.includes("var(") && !light.has(name));
    expect(without.map(([name]) => name)).toEqual(["--color-plasma"]);
  });

  it.each(OLD_NAMES)("%s is %s", (old, now) => {
    for (const theme of ["dark", "light"]) {
      html.setAttribute("data-theme", theme);
      expect(token(old)).toBe(token(now));
    }
  });
});

const GROUNDS = ["void", "surface-0", "surface-1", "surface-2"] as const;
const mix = (ink: string, share: number, ground: string) =>
  `color-mix(in oklab, var(--color-${ink}) ${share}%, var(--color-${ground}))`;

/** What stands on what, as CSS writes it, and the least it may differ. */
const PAIRS: readonly (readonly [string, string, number])[] = [
  ...["fg-bright", "fg", "fg-muted", "live", "amber", "rose"].flatMap((ink) =>
    GROUNDS.map((on) => [`var(--color-${ink})`, `var(--color-${on})`, 4.5] as const),
  ),
  // A hovered or chosen row, a button at rest and hovered: only the two stronger inks may lie on a tint.
  ...["fg-bright", "fg"].flatMap((ink) =>
    GROUNDS.flatMap((on) =>
      [6, 9, 15].map((share) => [`var(--color-${ink})`, mix("fg-bright", share, on), 4.5] as const),
    ),
  ),
  // What cannot be pressed. It stands on the page or on what floats, never in a well.
  ...["void", "surface-2"].map(
    (on) => ["var(--color-fg-muted)", mix("fg-bright", 3, on), 4.5] as const,
  ),
  // Filled buttons, at rest and hovered.
  ["var(--color-void)", "var(--color-fg-bright)", 4.5],
  ["var(--color-void)", mix("fg-bright", 86, "void"), 4.5],
  ["var(--color-void)", "var(--color-rose)", 4.5],
  ["var(--color-void)", "color-mix(in oklab, var(--color-rose) 88%, var(--color-fg-bright))", 4.5],
  // The words that a search found.
  ...["fg-bright", "fg"].map(
    (ink) => [`var(--color-${ink})`, mix("amber", 24, "surface-2"), 4.5] as const,
  ),
  // The bounds of a control, the thumb of a scrollbar and the ring of the focus.
  ...GROUNDS.flatMap((on) =>
    ["border-control", "fg-bright"].map(
      (ink) => [`var(--color-${ink})`, `var(--color-${on})`, 3] as const,
    ),
  ),
  // The strip of the Recorder: words and marks on both of its grounds.
  ...["strip", "strip-lit"].flatMap((on) => [
    ...["fg-bright", "fg", "fg-muted", "amber", "rose", "work", "thread"].map(
      (ink) => [`var(--color-${ink})`, `var(--color-${on})`, 4.5] as const,
    ),
    ["var(--color-still)", `var(--color-${on})`, 3] as const,
  ]),
  // What is drawn on a mark, and the marks on the soft tone that backs them.
  ...["work", "amber", "rose", "still"].map(
    (on) => ["var(--color-void)", `var(--color-${on})`, 3] as const,
  ),
  ["var(--color-amber)", "var(--color-wait-soft)", 3],
  ["var(--color-rose)", "var(--color-fail-soft)", 3],
  ["var(--color-work)", "var(--color-work-soft)", 3],
  ["var(--color-still)", "var(--color-still-soft)", 3],
];

describe.for(["dark", "light"] as const)("the %s theme", (theme) => {
  it("keeps every pair apart", () => {
    html.setAttribute("data-theme", theme);
    const probe = document.createElement("i");
    // Under reduced motion a transition of 0.01 ms would give the colour before.
    probe.style.transitionProperty = "none";
    document.body.append(probe);
    const resolve = (css: string): string => {
      probe.style.color = css;
      return getComputedStyle(probe).color;
    };
    const low = PAIRS.map(([ink, on, least]) => ({
      pair: `${ink} on ${on}`,
      is: Number(ratio(resolve(ink), [resolve(on)]).toFixed(2)),
      least,
    })).filter(({ is, least }) => !(is >= least));
    probe.remove();
    expect(low).toEqual([]);
  });
});
