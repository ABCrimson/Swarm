import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AIMessageStream, parseContent } from "#components/ai/AIMessageStream";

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
      { type: "text", content: "\r\nDone.", language: undefined },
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

  it("gives every segment a distinct key offset", () => {
    const starts = parseContent("`a` b `c` ```\nx\n``` d").map((s) => s.start);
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
    render(<AIMessageStream content={"```rust\n#[derive(Debug)]\n```"} isStreaming={false} />);
    const hash = screen.getByText("#[");
    expect(hash).not.toHaveClass("italic");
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
