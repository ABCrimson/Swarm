import { describe, expect, it } from "vitest";
import { type TokenType, tokenizeJson } from "#lib/syntax-highlight";

const typesAndValues = (input: string): [string, string][] =>
  tokenizeJson(input).map((t) => [t.type, t.value]);

describe("tokenizeJson", () => {
  it("classifies keys, strings, numbers, booleans, null and structure", () => {
    expect(typesAndValues('{"a": "x", "b": -1.5e3, "c": [true, false, null]}')).toStrictEqual([
      ["brace", "{"],
      ["key", '"a"'],
      ["colon", ":"],
      ["whitespace", " "],
      ["string", '"x"'],
      ["comma", ","],
      ["whitespace", " "],
      ["key", '"b"'],
      ["colon", ":"],
      ["whitespace", " "],
      ["number", "-1.5e3"],
      ["comma", ","],
      ["whitespace", " "],
      ["key", '"c"'],
      ["colon", ":"],
      ["whitespace", " "],
      ["brace", "["],
      ["boolean", "true"],
      ["comma", ","],
      ["whitespace", " "],
      ["boolean", "false"],
      ["comma", ","],
      ["whitespace", " "],
      ["null", "null"],
      ["brace", "]"],
      ["brace", "}"],
    ]);
  });

  it("keeps escaped quotes inside a string", () => {
    expect(typesAndValues(String.raw`["a\"b"]`)).toStrictEqual([
      ["brace", "["],
      ["string", String.raw`"a\"b"`],
      ["brace", "]"],
    ]);
  });

  it("highlights JSONC line and block comments as comments", () => {
    const input = '{\n  // compiler options\n  "strict": true /* for now */\n}';
    expect(
      tokenizeJson(input)
        .filter((t) => t.type === "comment")
        .map((t) => t.value),
    ).toStrictEqual(["// compiler options", "/* for now */"]);
  });

  it("does not color literals or digits inside a comment", () => {
    expect(typesAndValues("// true 42 null")).toStrictEqual([["comment", "// true 42 null"]]);
  });

  it("shows text that is not JSON as plain instead of dropping it", () => {
    expect(typesAndValues("[NaN, trueish] #")).toStrictEqual([
      ["brace", "["],
      ["plain", "NaN"],
      ["comma", ","],
      ["whitespace", " "],
      ["plain", "trueish"],
      ["brace", "]"],
      ["whitespace", " "],
      ["plain", "#"],
    ]);
  });

  it.each([
    ['{"a":1}'],
    ['{\n  "compact":1,"spaced" :  2\n}\n'],
    ['{\n  // comment\n  "a": [1, 2], /* block\n spanning lines */ "b": "c"\n}'],
    ['{"unterminated": "abc\n}'],
    ["/* unterminated block"],
    ["garbage ~ @ / \\ 'single' -"],
    [JSON.stringify({ nested: { list: [1, "two", null, { deep: true }] } }, null, 2)],
  ])("is lossless: the tokens join back into the input (%#)", (input) => {
    expect(
      tokenizeJson(input)
        .map((t) => t.value)
        .join(""),
    ).toBe(input);
  });

  it("gives every token its type's color", () => {
    const expected: Record<TokenType, string> = {
      key: "var(--color-fg-bright)",
      string: "var(--color-fg)",
      number: "var(--color-fg-bright)",
      boolean: "var(--color-fg-bright)",
      null: "var(--color-fg-bright)",
      brace: "var(--color-fg-muted)",
      colon: "var(--color-fg-muted)",
      comma: "var(--color-fg-muted)",
      comment: "var(--color-fg-muted)",
      whitespace: "transparent",
      plain: "var(--color-fg)",
    };
    const tokens = tokenizeJson('{"a": [1, true, null, "s"], "b": NaN} // c');

    expect(new Set(tokens.map((t) => t.type))).toStrictEqual(new Set(Object.keys(expected)));
    for (const token of tokens) {
      expect(token.color, token.type).toBe(expected[token.type]);
    }
  });

  it("colours with the three inks only, so it follows the theme", () => {
    const text = '{"a": [1, true, null, "s"], // why\n NaN}';
    const inks = new Set(tokenizeJson(text).map(({ color }) => color));
    expect([...inks].toSorted()).toEqual([
      "transparent",
      "var(--color-fg)",
      "var(--color-fg-bright)",
      "var(--color-fg-muted)",
    ]);
  });
});
