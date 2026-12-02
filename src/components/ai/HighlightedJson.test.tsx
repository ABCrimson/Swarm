import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { HighlightedJson } from "#components/ai/HighlightedJson";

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
    const { container } = render(<HighlightedJson data={{ k: "v\u200B" }} />);
    const colors = [...container.querySelectorAll("span")].map((span) => [
      span.textContent,
      span.style.getPropertyValue("--token-color"),
    ]);

    expect(colors).toContainEqual(['"k"', "var(--color-plasma)"]);
    expect(colors).toContainEqual([String.raw`"v\u200B"`, "var(--color-lime)"]);
  });
});
