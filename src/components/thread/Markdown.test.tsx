import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Markdown } from "#components/thread/Markdown";
import { MAX_MARKED_RUNS } from "#components/ui/CodeText";
import { isTauri } from "#lib/tauri";

vi.mock(import("#lib/tauri"), { spy: true });

const draw = (text: string) => render(<Markdown text={text} />).container;

describe("Markdown", () => {
  beforeEach(() => {
    vi.mocked(isTauri).mockReturnValue(false);
  });

  it("gives an answer its own shape", () => {
    const page = draw(
      [
        "Two **changes** in `src/a.ts`:",
        "",
        "1. First",
        "2. Second",
        "",
        "- [x] Done",
        "",
        "```ts",
        "const a = 1;",
        "```",
        "",
        "| File | Lines |",
        "| --- | --- |",
        "| a.ts | 3 |",
        "",
        "> Quoted",
      ].join("\n"),
    );
    expect(page.querySelector("p strong")).toHaveTextContent("changes");
    expect(page.querySelector("p code")).toHaveTextContent("src/a.ts");
    expect(page.querySelectorAll("ol > li")).toHaveLength(2);
    expect(page.querySelector("pre code")).toHaveTextContent("const a = 1;");
    expect(screen.getByRole("table")).toHaveTextContent("a.ts");
    expect(page.querySelector("blockquote")).toHaveTextContent("Quoted");
  });

  it("makes no heading: an answer is no section of the page", () => {
    draw("# Summary\n\nText");
    expect(screen.queryByRole("heading")).toBeNull();
    expect(screen.getByText("Summary")).toBeVisible();
  });

  it("shows HTML as the text it is", () => {
    const page = draw(
      'Before <img src=x onerror="alert(1)"> after\n\n<script>alert(2)</script>\n\n<details open>x</details>',
    );
    expect(page.querySelector("img, script, details")).toBeNull();
    expect(page).toHaveTextContent('<img src=x onerror="alert(1)">');
    expect(page).toHaveTextContent("<script>alert(2)</script>");
  });

  it.each([
    ["[Click](javascript:alert(1))", "Click (javascript:alert(1))"],
    ["[Click](data:text/html,x)", "Click (data:text/html,x)"],
    ["[Click](file:///etc/passwd)", "Click (file:///etc/passwd)"],
    ["[Click](../README.md)", "Click (../README.md)"],
  ])("makes no link of %s", (text, shown) => {
    expect(draw(text)).toHaveTextContent(shown);
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("says where a link leads, and follows it only on a press", async () => {
    const user = userEvent.setup();
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    draw("See [the docs](https://example.com/a) or https://example.com/b");
    const [docs, bare] = screen.getAllByRole("link");
    expect(docs).toHaveTextContent("the docs (https://example.com/a)");
    expect(bare?.textContent).toBe("https://example.com/b");
    expect(open).not.toHaveBeenCalled();
    vi.mocked(isTauri).mockReturnValue(false);
    await user.click(docs ?? document.body);
    expect(open).toHaveBeenCalledWith("https://example.com/a", "_blank", "noopener,noreferrer");

    // The desktop shell may open nothing but a compare page, so the address is copied there.
    vi.mocked(isTauri).mockReturnValue(true);
    await user.click(bare ?? document.body);
    expect(open).toHaveBeenCalledTimes(1);
    expect(await navigator.clipboard.readText()).toBe("https://example.com/b");
  });

  it("opens a page once, and gives it no way back to this one", () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    draw("[Docs](https://example.com/a)");
    const link = screen.getByRole("link");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    // False: the browser does not follow the link by itself as well.
    expect(fireEvent.click(link)).toBe(false);
    expect(open).toHaveBeenCalledOnce();
  });

  it("loads no image: it is a link to one", () => {
    const page = draw("![A chart](https://example.com/chart.png)");
    expect(page.querySelector("img")).toBeNull();
    expect(screen.getByRole("link")).toHaveTextContent("A chart (https://example.com/chart.png)");
  });

  it("spells what hides in prose and in code", () => {
    const page = draw("Safe\u202Etxt and `a\u200Bb`\n\n```\nx\u2066y\n```");
    expect(page).toHaveTextContent("Safe\\u202Etxt");
    expect(page).toHaveTextContent("a\\u200Bb");
    expect(page).toHaveTextContent("x\\u2066y");
  });

  it("draws a half-written answer without throwing", () => {
    const whole =
      "Text with **bold**, a [link](https://example.com) and\n\n```ts\ncode\n```\n\n| a |\n| - |";
    for (let end = 0; end <= whole.length; end++) {
      const { unmount } = render(<Markdown text={whole.slice(0, end)} />);
      unmount();
    }
  });

  it("in the desktop app gives the webview no address to go to", async () => {
    vi.mocked(isTauri).mockReturnValue(true);
    const user = userEvent.setup();
    draw("[Docs](https://example.com/a)");
    const link = screen.getByRole("link");
    expect(link).not.toHaveAttribute("href");
    await user.tab();
    expect(link).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(await navigator.clipboard.readText()).toBe("https://example.com/a");
  });

  it.each([
    ["https://example.com", "https://example.com"],
    ["www.example.com", "http://www.example.com"],
    ["a@example.com", "mailto:a@example.com"],
    // The first letter of the host is Cyrillic, and the host of the other is behind the `@`.
    ["[Sign In](https://\u0430pple.com)", "Sign In (https://xn--pple-43d.com/)"],
    ["[Sign In](https:\\\\\\\\example.com)", "Sign In (https://example.com/)"],
    ["[https://a.com](https://b.com)", "https://a.com (https://b.com)"],
    ["[](https://b.com)", "https://b.com"],
  ])("shows of %s where it leads", (text, shown) => {
    draw(text);
    expect(screen.getByRole("link").textContent).toBe(shown);
  });

  it("shows what stands too deep in a line as it was written", () => {
    const page = draw(`${"*a _b ".repeat(20)}c${"_*".repeat(20)}`);
    const deepest = Math.max(
      ...[...page.querySelectorAll("em, strong")].map((one) => {
        let depth = 0;
        for (let at: Element | null = one; at !== null; at = at.parentElement) {
          if (at.matches("em, strong")) depth += 1;
        }
        return depth;
      }),
    );
    expect(deepest).toBeGreaterThan(1);
    expect(deepest).toBeLessThanOrEqual(16);
  });

  it("wraps a block that nobody called code, and no other", () => {
    draw("```\nplain words\n```\n\n```ts\nconst a = 1;\n```");
    const [plain, code] = screen.getAllByRole("group", { name: "Code" });
    expect(plain).toHaveAttribute("data-wraps");
    expect(code).not.toHaveAttribute("data-wraps");
  });

  it("finds the address that another block names", () => {
    draw("See [the docs][1].\n\n[1]: https://example.com/a");
    expect(screen.getByRole("link").textContent).toBe("the docs (https://example.com/a)");
  });

  it("puts no link into a link", () => {
    draw("[![Build](https://example.com/b.svg)](https://example.com/ci)");
    expect(screen.getByRole("link").textContent).toBe(
      "Build (https://example.com/b.svg) (https://example.com/ci)",
    );
  });

  it("leaves nothing out that has no place of its own", () => {
    const page = draw("- [x] Done\n- [ ] Not yet\n\n[note]: https://example.com");
    expect(screen.getAllByRole("img").map((box) => box.getAttribute("aria-label"))).toEqual([
      "Done",
      "Open",
    ]);
    expect(page).toHaveTextContent("[note]: https://example.com");
  });

  it("counts a list from where it begins, and sets a column as it was asked to", () => {
    const drawn = draw("3. Three\n4. Four\n\n| a | b |\n| --- | ---: |\n| 1 | 2 |");
    expect(drawn.querySelector("ol")).toHaveAttribute("start", "3");
    expect(drawn.querySelectorAll("[data-align='right']")).toHaveLength(2);
  });

  it.each([
    ["quote signs", "> ".repeat(20_000)],
    ["lists", "- ".repeat(20_000)],
    ["stars", `${"**a ".repeat(8000)}${"b**".repeat(8000)}`],
    ["brackets", `${"[".repeat(20_000)}x${"](y)".repeat(20_000)}`],
  ])("is not stalled by thousands of nested %s", (_, nested) => {
    const start = performance.now();
    const page = draw(`${nested}\n\nThe end`);
    expect(performance.now() - start).toBeLessThan(2000);
    expect(page).toHaveTextContent("The end");
    let depth = 0;
    for (let at = page.querySelector("p, li"); at !== null; at = at.firstElementChild) depth += 1;
    expect(depth).toBeLessThan(100);
  });

  /** Small texts that ask for much, and how many cells they would make. */
  const table = (columns: number, rows: number, row = "|x") =>
    `|${"a|".repeat(columns)}\n|${"-|".repeat(columns)}\n${`${row}\n`.repeat(rows)}`;

  it("shows a table as it was written when its cells are more than its letters", () => {
    const start = performance.now();
    const page = draw(`${table(2000, 2000)}\nThe end`);
    expect(performance.now() - start).toBeLessThan(1000);
    expect(page.querySelector("table")).toBeNull();
    // Not `toHaveTextContent`: it would print all of it when it fails.
    expect(page.querySelector(".raw")?.textContent?.match(/\|x/g)).toHaveLength(2000);
    expect(page.lastElementChild?.textContent).toMatch(/The end$/);
  });

  it("is not stalled by many small tables that are padded", () => {
    const start = performance.now();
    const page = draw(`${table(60, 60)}\n\n`.repeat(100));
    expect(performance.now() - start).toBeLessThan(2000);
    expect(page.querySelectorAll("td").length).toBeLessThan(60_000);
  });

  it("draws a table whose rows leave a few cells out, and a long one that is full", () => {
    expect(draw(table(20, 15)).querySelectorAll("td")).toHaveLength(300);
    expect(draw(table(4, 500, "| a | b | c | d |")).querySelectorAll("tr")).toHaveLength(501);
  });

  it("reads thousands of addresses in time that grows as they do", () => {
    const named = (count: number, line: (index: number) => string) =>
      Array.from({ length: count }, (_, index) => line(index)).join("");
    const start = performance.now();
    draw(named(4000, (index) => `[a${index}]: https://x.example/${index}\n`));
    // Each paragraph names one, and all of them stand below.
    const page = draw(
      named(1000, (index) => `See [a${index}].\n\n`) +
        named(1000, (index) => `[a${index}]: https://x.example/${index}\n`),
    );
    expect(performance.now() - start).toBeLessThan(3000);
    expect(page.querySelectorAll("a")).toHaveLength(1000);
  });

  it("does not write a long address out for each place that leads to it", () => {
    const page = draw(`${"[a] ".repeat(3000)}\n\n[a]: https://x.example/${"y".repeat(20_000)}`);
    expect(page.textContent.length).toBeLessThan(200_000);
    expect(page).toHaveTextContent("[a]");
  });

  it("finds an address by its name as Markdown reads names", () => {
    draw(
      "[One  Two], [text][One two], ![pic][ONE TWO] and [x][]\n\n[one two]: https://a.example\n[X]: https://b.example",
    );
    expect(screen.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual([
      "https://a.example",
      "https://a.example",
      "https://a.example",
      "https://b.example",
    ]);
  });

  it("does not draw a block again for an address that it does not name", () => {
    const text = "See [the docs][1].\n\nText with [another][2].\n\n[1]: https://example.com/a";
    const { container, rerender } = render(<Markdown text={text} />);
    const first = container.querySelector("a");
    act(() => rerender(<Markdown text={`${text}\n[2]: https://example.com/b`} />));
    expect(container.querySelectorAll("a")).toHaveLength(2);
    expect(container.querySelector("a")).toBe(first);
  });

  it("marks no more invisible characters in many pieces than in one", () => {
    const page = draw("- \u200B\u200B`\u200B`\n".repeat(600));
    expect(page.querySelectorAll("[data-escape]")).toHaveLength(MAX_MARKED_RUNS);
    expect(page.textContent).not.toContain("\u200B");
  });
});
