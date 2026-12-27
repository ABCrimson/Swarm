import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { CodeText, MAX_MARKED_RUNS, paintSpelled } from "#components/ui/CodeText";
import { spellInvisibleInCode, spellInvisibleInRow } from "#lib/display-escape";

/** Text built from code points, so no line of this file holds an invisible character raw. */
const char = (...codes: number[]): string => String.fromCodePoint(...codes);
const RLO = char(0x202e);
/** The six characters that spell U+202E, its backslash built from a code point too. */
const SPELLED_RLO = `${String.fromCodePoint(0x5c)}u202E`;

const ESCAPE_CLASSES = [
  "whitespace-nowrap",
  "font-mono",
  "leading-0",
  "text-amber",
  "underline",
  "decoration-amber",
  "decoration-dotted",
  "decoration-1",
  "underline-offset-3",
];

function escapes(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>("[data-escape]")];
}

describe("CodeText", () => {
  it("draws each spelled run as one marked span and the rest as plain text", () => {
    const { container } = render(
      <pre>
        <CodeText text={spellInvisibleInCode(`a${RLO}b\rc\r\nd`)} />
      </pre>,
    );
    const pre = container.firstElementChild;

    expect(pre?.textContent).toBe(`${String.raw`a${SPELLED_RLO}b\rc`}\r\nd`);
    const marked = escapes(container);
    expect(marked.map((span) => span.textContent)).toStrictEqual([SPELLED_RLO, String.raw`\r`]);
    for (const span of marked) {
      expect(span.parentElement).toBe(pre);
      expect(span.className.split(" ")).toStrictEqual(ESCAPE_CLASSES);
    }
    // Only the runs are elements: the stretches between them are text nodes.
    expect(pre?.children).toHaveLength(2);
  });

  it("titles each run with the character it spells", () => {
    const { container } = render(
      <pre>
        <CodeText
          text={spellInvisibleInRow(
            `\n\r\ta${char(0x0310, 0x0310, 0x0310, 0x0310)}${RLO}${char(0x00ad)}${char(0x0000)}${char(0x2028)}${char(0xe0001)}${char(0xfeff)}`,
          )}
        />
      </pre>,
    );

    expect(escapes(container).map((span) => span.title)).toStrictEqual([
      "Line Feed U+000A",
      "Carriage Return U+000D",
      "Tab U+0009",
      "Combining Mark U+0310",
      "Invisible Character U+202E",
      "Invisible Character U+00AD",
      "Invisible Character U+0000",
      "Invisible Character U+2028",
      "Invisible Character U+E0001",
      "Invisible Character U+FEFF",
    ]);
  });

  it("draws text with nothing spelled as one text node", () => {
    const { container } = render(
      <pre>
        <CodeText text={spellInvisibleInCode(`return "${SPELLED_RLO}";`)} />
      </pre>,
    );

    expect(escapes(container)).toHaveLength(0);
    expect(container.firstElementChild?.childNodes).toHaveLength(1);
    expect(container.textContent).toBe(`return "${SPELLED_RLO}";`);
  });

  it("counts the runs of one paint across its lines, not per line", () => {
    const spelled = spellInvisibleInCode(`${RLO}\n`.repeat(MAX_MARKED_RUNS + 1));
    const { container } = render(
      <pre>
        <CodeText text={spelled} />
      </pre>,
    );

    expect(escapes(container)).toHaveLength(MAX_MARKED_RUNS);
    expect(container.firstElementChild?.textContent).toBe(
      `${SPELLED_RLO}\n`.repeat(MAX_MARKED_RUNS + 1),
    );
    // The last line's run is spelled, unmarked.
    expect(container.firstElementChild?.lastChild?.textContent).toBe(`\n${SPELLED_RLO}\n`);
  });

  it("leaves a kept joiner raw and unmarked", () => {
    const family = char(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467);
    const { container } = render(
      <pre>
        <CodeText text={spellInvisibleInCode(family)} />
      </pre>,
    );

    expect(escapes(container)).toHaveLength(0);
    expect(container.textContent).toBe(family);
  });
});

describe("paintSpelled", () => {
  it("cuts the runs out first: each run is a sibling of the token spans, never inside one", () => {
    // A lime string token holding a bidi control, then a number token.
    const spelled = spellInvisibleInCode(`"a${RLO}b": 42`);
    const { container } = render(
      <pre>
        {paintSpelled(spelled, [
          { value: `"a${SPELLED_RLO}b"`, className: "text-lime" },
          { value: ": " },
          { value: "42", className: "text-amber" },
        ])}
      </pre>,
    );
    const pre = container.firstElementChild;

    expect(pre?.textContent).toBe(spelled.text);
    const parts = [...(pre?.childNodes ?? [])].map((node) =>
      node instanceof HTMLElement
        ? [node.hasAttribute("data-escape") ? "escape" : node.className, node.textContent]
        : ["text", node.textContent],
    );
    expect(parts).toStrictEqual([
      ["text-lime", '"a'],
      ["escape", SPELLED_RLO],
      ["text-lime", 'b"'],
      ["text", ": "],
      ["text-amber", "42"],
    ]);
  });

  it("draws a run the tokenizer split across tokens as one escape span", () => {
    // Outside a string, `\u{E0001}` tokenizes as plain `\u`, brace `{`, plain `E0001`, brace `}`.
    const spelled = spellInvisibleInCode(`x${char(0xe0001)}`);
    const { container } = render(
      <pre>
        {paintSpelled(spelled, [
          { value: String.raw`x\u`, className: "text-fg" },
          { value: "{", className: "text-fg-dim" },
          { value: "E0001", className: "text-fg" },
          { value: "}", className: "text-fg-dim" },
        ])}
      </pre>,
    );
    const pre = container.firstElementChild;

    expect(pre?.textContent).toBe(spelled.text);
    expect(escapes(container).map((span) => [span.textContent, span.title])).toStrictEqual([
      [String.raw`\u{E0001}`, "Invisible Character U+E0001"],
    ]);
    expect(pre?.children).toHaveLength(2);
    expect(pre?.firstElementChild?.className).toBe("text-fg");
    expect(pre?.firstElementChild?.textContent).toBe("x");
  });

  it("gives a token with a colour the text-(--token-color) class and the colour on that property", () => {
    const spelled = spellInvisibleInCode(`"k${RLO}"`);
    const { container } = render(
      <pre>{paintSpelled(spelled, [{ value: spelled.text, color: "var(--color-plasma)" }])}</pre>,
    );
    const pieces = [...(container.firstElementChild?.children ?? [])].filter(
      (node) => !node.hasAttribute("data-escape"),
    );

    expect(pieces.map((node) => node.textContent)).toStrictEqual(['"k', '"']);
    for (const piece of pieces) {
      expect(piece.className).toBe("text-(--token-color)");
      expect(piece instanceof HTMLElement && piece.style.getPropertyValue("--token-color")).toBe(
        "var(--color-plasma)",
      );
    }
  });

  it("marks the runs and drops the token styles when the tokens do not spell the text", () => {
    const spelled = spellInvisibleInCode(`a${RLO}b`);
    const { container } = render(
      <pre>{paintSpelled(spelled, [{ value: "a", className: "text-lime" }])}</pre>,
    );

    expect(container.textContent).toBe(spelled.text);
    expect(escapes(container)).toHaveLength(1);
    expect(container.querySelector(".text-lime")).toBeNull();
  });

  it("marks the first MAX_MARKED_RUNS runs and leaves the rest spelled in their token's piece", () => {
    const spelled = spellInvisibleInCode(`a${RLO}`.repeat(MAX_MARKED_RUNS + 2));
    const { container } = render(
      <pre>{paintSpelled(spelled, [{ value: spelled.text, className: "text-lime" }])}</pre>,
    );
    const pre = container.firstElementChild;

    expect(pre?.textContent).toBe(spelled.text);
    expect(escapes(container)).toHaveLength(MAX_MARKED_RUNS);
    // Past the cap the text is one lime piece: still spelled, only unmarked.
    expect(pre?.lastElementChild?.className).toBe("text-lime");
    expect(pre?.lastElementChild?.textContent).toBe(`a${SPELLED_RLO}a${SPELLED_RLO}`);
  });
});
