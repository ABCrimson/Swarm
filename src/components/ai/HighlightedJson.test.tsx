import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { HighlightedJson } from "#components/ai/HighlightedJson";

/** Invisible characters built from code points, so no line of this file holds one raw. */
const RLO = String.fromCodePoint(0x202e);
const ZWSP = String.fromCodePoint(0x200b);
const BACKSLASH = String.fromCodePoint(0x5c);
/** The six characters that spell U+202E. */
const SPELLED_RLO = `${BACKSLASH}u202E`;

/** An element's text and the token colour its style sets. */
function painted(element: Element | null | undefined): [string | null, string] | undefined {
  return element instanceof HTMLElement
    ? [element.textContent, element.style.getPropertyValue("--token-color")]
    : undefined;
}

function shown(data: unknown): string | null | undefined {
  const { container } = render(<HighlightedJson data={data} />);
  return container.querySelector("pre")?.textContent;
}

describe("HighlightedJson", () => {
  it("shows a right-to-left override inside a string as a visible escape", () => {
    expect(shown({ path: "invoice\u202Etxt.exe" })).toBe(String.raw`{
  "path": "invoice\u202Etxt.exe"
}`);
  });

  it("keeps a literal backslash-u in a string distinct from an escaped character", () => {
    expect(shown(["\\u202E", "\u202E"])).toBe(String.raw`[
  "\\u202E",
  "\u202E"
]`);
  });

  it("shows a line separator and a lone surrogate as escapes", () => {
    // JSON.stringify itself spells a lone surrogate (lowercase hex); the
    // line separator passes through it and is escaped for display.
    expect(shown("a\u2028b\uD800")).toBe(String.raw`"a\u2028b\ud800"`);
  });

  it("colors each token of the escaped text", () => {
    const { container } = render(<HighlightedJson data={{ k: `v${ZWSP}`, n: 42 }} />);
    const colors = [...container.querySelectorAll<HTMLElement>("span:not([data-escape])")].map(
      (span) => [span.textContent, span.style.getPropertyValue("--token-color")],
    );

    expect(colors).toContainEqual(['"k"', "var(--color-plasma)"]);
    expect(colors).toContainEqual(['"v', "var(--color-lime)"]);
    expect(colors).toContainEqual(['"', "var(--color-lime)"]);
    // A number keeps its own span and colour.
    expect(colors).toContainEqual(["42", "var(--color-amber)"]);
  });

  it("marks each spelled character as an escape beside the string's colour, never inside it", () => {
    const { container } = render(<HighlightedJson data={{ path: `invoice${RLO}txt.exe` }} />);
    const pre = container.querySelector("pre");
    const marked = [...container.querySelectorAll<HTMLElement>("[data-escape]")];

    expect(marked.map((span) => [span.textContent, span.title])).toEqual([
      [SPELLED_RLO, "Invisible Character U+202E"],
    ]);
    const [run] = marked;
    // A sibling of the token spans, with the lime string on both sides of it.
    expect(run?.parentElement).toBe(pre);
    expect(run?.style.getPropertyValue("--token-color")).toBe("");
    expect(painted(run?.previousElementSibling)).toEqual(['"invoice', "var(--color-lime)"]);
    expect(painted(run?.nextElementSibling)).toEqual(['txt.exe"', "var(--color-lime)"]);
  });

  it("leaves a literal backslash-u in a string unmarked", () => {
    const { container } = render(<HighlightedJson data={[`${BACKSLASH}u202E`, RLO]} />);

    expect(container.querySelectorAll("[data-escape]")).toHaveLength(1);
  });
});
