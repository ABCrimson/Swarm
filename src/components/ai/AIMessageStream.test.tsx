import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AIMessageStream, parseContent } from "#components/ai/AIMessageStream";
import { MAX_MARKED_RUNS } from "#components/ui/CodeText";

/** Invisible characters built from code points, so no line of this file holds one raw. */
const RLO = String.fromCodePoint(0x202e);
const ZWSP = String.fromCodePoint(0x200b);
const BACKSLASH = String.fromCodePoint(0x5c);
/** The six characters that spell U+202E. */
const SPELLED_RLO = `${BACKSLASH}u202E`;
/** The six characters that spell U+200B. */
const SPELLED_ZWSP = `${BACKSLASH}u200B`;

describe("parseContent", () => {
  it("splits text, inline code and fenced blocks with any info string and CRLF", () => {
    const raw = "Run `pnpm test`:\r\n```ts title=x.ts\r\nconst a = 1;\r\n```\r\nDone.";
    expect(
      parseContent(raw).map(({ type, content, language }) => ({ type, content, language })),
    ).toEqual([
      { type: "text", content: "Run ", language: undefined },
      { type: "inline_code", content: "pnpm test", language: undefined },
      { type: "text", content: ":\r\n", language: undefined },
      { type: "code_block", content: "const a = 1;", language: "ts" },
      { type: "text", content: "Done.", language: undefined },
    ]);
  });

  it("takes the line break that ends a closing fence, so a block sits evenly between two paragraphs", () => {
    const raw = "Before.\n\n```\nx\n```\n\nAfter.";
    expect(parseContent(raw).map(({ type, content }) => ({ type, content }))).toEqual([
      { type: "text", content: "Before.\n\n" },
      { type: "code_block", content: "x" },
      { type: "text", content: "\nAfter." },
    ]);
  });

  it("renders a still-open trailing fence as code while streaming", () => {
    const segments = parseContent("Here:\n```rust\nfn main() {");
    expect(segments.at(-1)).toMatchObject({
      type: "code_block",
      language: "rust",
      content: "fn main() {",
    });
  });

  it.each([
    [
      "three backticks inside a prose line",
      "Use ```npm i``` here\nThen more.",
      [
        ["text", "Use "],
        ["inline_code", "npm i"],
        ["text", " here\nThen more."],
      ],
    ],
    [
      "a shorter fence inside a longer one",
      "````md\n# Doc\n```ts\nconst a = 1;\n```\n````\nEnd",
      [
        ["code_block", "# Doc\n```ts\nconst a = 1;\n```"],
        ["text", "End"],
      ],
    ],
    [
      "a fence inside a code line",
      '```js\nconst a = "```";\nb();\n```\nEnd',
      [
        ["code_block", 'const a = "```";\nb();'],
        ["text", "End"],
      ],
    ],
  ])("ends no block and opens none at %s", (_case, raw, expected) => {
    expect(parseContent(raw).map(({ type, content }) => [type, content])).toEqual(expected);
  });

  it.each([
    ["list item", "1. ```js\n   a\n   ```\nafter"],
    ["quote", "> ```js\n> a\n> ```\nafter"],
  ])("reads a fence that opens and closes inside a %s", (_case, raw) => {
    const segments = parseContent(raw);
    const blocks = segments.filter(({ type }) => type === "code_block");

    expect(blocks.map(({ language }) => language)).toEqual(["js"]);
    expect(segments.at(-1)).toMatchObject({ type: "text", content: "after" });
  });

  it("gives every segment a distinct key offset", () => {
    const starts = parseContent("`a` b `c`\n```\nx\n```\nd").map((s) => s.start);
    expect(new Set(starts).size).toBe(starts.length);
  });
});

describe("AIMessageStream", () => {
  it("keeps every character of a line with an unterminated quote", () => {
    const { container } = render(
      <AIMessageStream content={"```js\nconst s = 'oops\n```"} isStreaming={false} />,
    );
    expect(container.querySelector("code")?.textContent).toBe("const s = 'oops\n");
  });

  it("highlights a long line of escaped quotes with no closing quote in linear time", () => {
    const line = `"${'\\"'.repeat(100_000)}`;
    const started = performance.now();
    const { container } = render(
      <AIMessageStream content={`\`\`\`js\n${line}\n\`\`\``} isStreaming={false} />,
    );
    const elapsed = performance.now() - started;
    expect(container.querySelector("code")?.textContent).toBe(`${line}\n`);
    expect(elapsed).toBeLessThan(1000);
  });

  it("marks a code block as a house scroller that the keyboard can reach", () => {
    const { container } = render(<AIMessageStream content={"```\nx\n```"} isStreaming={false} />);
    const block = container.querySelector("pre");

    expect(block).toHaveClass("scroll-area", "overflow-x-auto");
    expect(block).toHaveAttribute("tabindex", "0");
  });

  it("treats # as a comment only in hash-comment languages", () => {
    const { container } = render(
      <AIMessageStream
        content={"```rust\n#[derive(Debug)]\n```\n```sh\n# note\n```"}
        isStreaming={false}
      />,
    );
    const [rust, sh] = container.querySelectorAll("pre code");
    expect(rust?.querySelector(".italic")).toBeNull();
    expect(sh?.querySelector(".italic")).toHaveTextContent("# note");
  });

  /** Renders one fenced `code` line in `language`. */
  function renderCode(language: string, code: string): HTMLElement {
    return render(
      <AIMessageStream content={`\`\`\`${language}\n${code}\n\`\`\``} isStreaming={false} />,
    ).container;
  }

  /** The text of each element of `container` that matches `selector`. */
  function texts(container: HTMLElement, selector: string): (string | null)[] {
    return [...container.querySelectorAll(selector)].map((element) => element.textContent);
  }

  it("draws a single-quoted string as one string, whatever it holds", () => {
    expect(texts(renderCode("js", "import x from 'react-dom/client'"), ".text-lime")).toEqual([
      "'react-dom/client'",
    ]);
    const python = renderCode("python", "print('this is not new')");
    expect(texts(python, ".text-lime")).toEqual(["'this is not new'"]);
    // `print` is no keyword and `new` is inside the string, so the string is the only span.
    expect(texts(python, "pre code > span > span")).toEqual(["'this is not new'"]);
  });

  it("opens no string at a contraction's apostrophe or a Rust lifetime", () => {
    expect(texts(renderCode("tsx", "<p>Don't do it</p>"), ".text-lime")).toEqual([]);
    expect(texts(renderCode("rust", "fn f<'a>(x: &'a str) {}"), ".text-lime")).toEqual([]);
  });

  it("starts a comment at // after punctuation, but not in a hash-comment language or a URL", () => {
    expect(texts(renderCode("js", "foo();// note"), ".italic")).toEqual(["// note"]);
    expect(texts(renderCode("python", "a = b // 2 + c"), ".italic")).toEqual([]);
    expect(texts(renderCode("js", "http://a.b file:///x"), ".italic")).toEqual([]);
  });

  it("draws a decimal as one number", () => {
    expect(texts(renderCode("js", "x = 3.14;"), ".text-amber")).toEqual(["3.14"]);
  });

  it("marks a spelled character in a code line as a sibling of its tokens", () => {
    const content = `\`\`\`ts\nconst n = 42${RLO};\nconst s = "x${RLO}y";\n\`\`\``;
    const { container } = render(<AIMessageStream content={content} isStreaming={false} />);
    const [numberLine, stringLine] = container.querySelectorAll("pre code > span");
    const runs = [...container.querySelectorAll("pre code [data-escape]")];

    expect(runs.map((span) => [span.textContent, span.getAttribute("title")])).toEqual([
      [SPELLED_RLO, "Invisible Character U+202E"],
      [SPELLED_RLO, "Invisible Character U+202E"],
    ]);
    // Never inside a token's span: each run is a child of its line.
    expect(runs.map((span) => span.parentElement)).toEqual([numberLine, stringLine]);
    // The number token keeps its own span and colour.
    const [numberRun, stringRun] = runs;
    expect(numberRun?.previousElementSibling).toHaveTextContent(/^42$/);
    expect(numberRun?.previousElementSibling).toHaveClass("text-amber");
    // The string stays lime on both sides of the run.
    expect(stringRun?.previousElementSibling).toHaveTextContent(/^"x$/);
    expect(stringRun?.previousElementSibling).toHaveClass("text-lime");
    expect(stringRun?.nextElementSibling).toHaveTextContent(/^y"$/);
    expect(stringRun?.nextElementSibling).toHaveClass("text-lime");
    expect(container.querySelector("pre code")?.textContent).toBe(
      `const n = 42${SPELLED_RLO};\nconst s = "x${SPELLED_RLO}y";\n`,
    );
  });

  it("marks a spelled character in prose and in inline code", () => {
    const { container } = render(
      <AIMessageStream content={`Run ${RLO}it \`a${ZWSP}b\` now`} isStreaming={false} />,
    );
    const inline = container.querySelector("code");

    expect(
      [...container.querySelectorAll("[data-escape]")].map((span) => span.getAttribute("title")),
    ).toEqual(["Invisible Character U+202E", "Invisible Character U+200B"]);
    expect(inline?.querySelector("[data-escape]")).toHaveTextContent(`${BACKSLASH}u200B`);
    expect(inline).toHaveTextContent(`a${BACKSLASH}u200Bb`);
  });

  it("marks at most MAX_MARKED_RUNS runs across all of a reply's prose and inline code, which share one line", () => {
    // 1,001 pairs of prose and inline code, one spelled run in each segment.
    const content = `${ZWSP}\`${ZWSP}\``.repeat(MAX_MARKED_RUNS + 1);
    const { container } = render(<AIMessageStream content={content} isStreaming={false} />);
    const inline = [...container.querySelectorAll("code")];

    expect(container.querySelectorAll("[data-escape]")).toHaveLength(MAX_MARKED_RUNS);
    expect(container.firstElementChild?.textContent).toBe(
      `${SPELLED_ZWSP}${SPELLED_ZWSP}`.repeat(MAX_MARKED_RUNS + 1),
    );
    // The budget is spent in reading order: the 500th inline code holds the last mark.
    expect(inline).toHaveLength(MAX_MARKED_RUNS + 1);
    expect(inline[MAX_MARKED_RUNS / 2 - 1]?.querySelector("[data-escape]")).not.toBeNull();
    expect(inline[MAX_MARKED_RUNS / 2]?.querySelector("[data-escape]")).toBeNull();
  });

  it("gives each code-block line its own MAX_MARKED_RUNS budget", () => {
    const line = RLO.repeat(MAX_MARKED_RUNS + 1);
    const { container } = render(
      <AIMessageStream content={`\`\`\`\n${line}\n${line}\n\`\`\``} isStreaming={false} />,
    );
    const lines = [...container.querySelectorAll("pre code > span")];

    expect(container.querySelectorAll("pre code [data-escape]")).toHaveLength(2 * MAX_MARKED_RUNS);
    expect(lines.map((span) => span.querySelectorAll("[data-escape]").length)).toEqual([
      MAX_MARKED_RUNS,
      MAX_MARKED_RUNS,
    ]);
    const spelledLine = SPELLED_RLO.repeat(MAX_MARKED_RUNS + 1);
    expect(container.querySelector("pre code")?.textContent).toBe(
      `${spelledLine}\n${spelledLine}\n`,
    );
  });

  it("draws a run past the cap that the code tokenizer split as its spelled text, unmarked", () => {
    const { container } = render(
      <AIMessageStream
        content={`\`\`\`\n${RLO.repeat(MAX_MARKED_RUNS + 1)}\n\`\`\``}
        isStreaming={false}
      />,
    );
    const lineSpan = container.querySelector("pre code > span");
    const nodes = [...(lineSpan?.childNodes ?? [])];
    const lastMark = nodes.findLastIndex(
      (node) => node instanceof HTMLElement && node.hasAttribute("data-escape"),
    );
    // After the last mark: the backslash and `u202E` as the tokenizer cut them, then the newline.
    const after = nodes.slice(lastMark + 1);

    expect(lastMark).toBe(MAX_MARKED_RUNS - 1);
    expect(after.map((node) => [node.nodeType, node.textContent])).toEqual([
      [Node.TEXT_NODE, BACKSLASH],
      [Node.TEXT_NODE, "u202E"],
      [Node.TEXT_NODE, "\n"],
    ]);
  });

  it("spells invisible characters in prose, inline code, a code block and its language label", () => {
    const content =
      'Run \u202Eit\u200B `rm\u2066 -rf` now\n```sh\u202E\nexport A="x\u202E\u2066y"\r\ndone\r\n```\nend \u2764\uFE0F';
    const { container } = render(<AIMessageStream content={content} isStreaming={false} />);
    const shown = container.textContent ?? "";

    expect(shown).toContain(String.raw`Run \u202Eit\u200B `);
    expect(container.querySelector("code:not(pre code)")?.textContent).toBe(
      String.raw`rm\u2066 -rf`,
    );
    expect(container.querySelector("pre span")?.textContent).toBe(String.raw`sh\u202E`);
    expect(container.querySelector("pre code")?.textContent).toBe(
      'export A="x\\u202E\\u2066y"\ndone\n',
    );
    expect(shown).toContain("end \u2764\uFE0F");
    for (const raw of ["\u202E", "\u2066", "\u200B"]) expect(shown).not.toContain(raw);
  });

  it("holds back an emoji a chunk cut after its joiner until the stream completes it, instead of flashing an escape", () => {
    const { container, rerender } = render(
      <AIMessageStream content={"end \u{1F468}\u200D"} isStreaming />,
    );
    const shown = (): string => container.firstElementChild?.textContent ?? "";
    expect(shown()).toBe("end ");

    rerender(<AIMessageStream content={"end \u{1F468}\u200D\u{1F4BB}"} isStreaming />);
    expect(shown()).toBe("end \u{1F468}\u200D\u{1F4BB}");

    // A stream that ends on the joiner shows it escaped.
    rerender(<AIMessageStream content={"end \u{1F468}\u200D"} isStreaming={false} />);
    expect(shown()).toBe("end \u{1F468}\\u200D");
  });

  it("marks a streaming block busy and shows the cursor", () => {
    const { container } = render(<AIMessageStream content="Hi" isStreaming />);
    expect(container.firstElementChild).toHaveAttribute("aria-busy", "true");
    expect(container.querySelector("[aria-hidden='true']")).not.toBeNull();
  });
});
