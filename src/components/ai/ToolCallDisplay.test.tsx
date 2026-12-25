import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { ToolCallDisplay } from "#components/ai/ToolCallDisplay";

describe("ToolCallDisplay", () => {
  it.each([
    ["complete", "Complete", "text-lime"],
    ["error", "Error", "text-rose"],
  ] as const)("draws the %s status as a line icon, not a text glyph", (status, label, tone) => {
    render(<ToolCallDisplay name="read_file" input={{ path: "a.ts" }} status={status} />);

    const header = screen.getByLabelText(`Tool Call: read_file, ${label}`);
    const icon = header.querySelector("svg");
    expect(icon).toHaveAttribute("stroke", "currentColor");
    expect(icon).toHaveAttribute("aria-hidden", "true");
    expect(icon).toHaveClass(tone);
    expect(header).not.toHaveTextContent(/[✓✗]/);
  });

  it("draws its focus ring inside the card, which clips overflow", () => {
    render(<ToolCallDisplay name="read_file" input={{}} status="executing" />);

    expect(screen.getByLabelText(/^Tool Call: read_file/)).toHaveClass("-outline-offset-2");
  });

  it("tints the summary and borders the card on hover, and draws the open card with a border only", () => {
    const { container } = render(<ToolCallDisplay name="read_file" input={{}} status="complete" />);
    const details = container.querySelector("details");
    const summary = screen.getByLabelText(/^Tool Call: read_file/);
    const chevron = summary.lastElementChild;

    expect(details).toHaveClass(
      "transition-[border-color]",
      "duration-150",
      "ease-(--ease-out)",
      "open:border-border-2",
      "has-[>summary:hover]:border-border-3",
    );
    expect(summary).toHaveClass(
      "group/summary",
      "bg-transparent",
      "hover:bg-surface-2",
      "active:bg-surface-3",
      "active:duration-50",
    );
    expect(chevron).toHaveAttribute("aria-hidden", "true");
    expect(chevron).toHaveClass(
      "ml-auto",
      "transition-[color]",
      "duration-150",
      "ease-(--ease-out)",
      "group-hover/summary:text-fg-muted",
    );
    // The open tint drew nothing (1.01:1 on the card), so the card has none.
    for (const element of container.querySelectorAll("*")) {
      expect(element.getAttribute("class") ?? "").not.toMatch(/group-open:bg-/);
    }
  });

  it("fades the body in with the open state", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <ToolCallDisplay name="read_file" input={{ path: "a.ts" }} result="{}" status="complete" />,
    );
    const details = container.querySelector("details");
    const body = details?.querySelector(":scope > div");
    expect(details).toHaveClass("group");
    expect(body).toHaveClass("opacity-0", "group-open:opacity-100", "transition-opacity");
    expect(details).not.toHaveAttribute("open");

    await user.click(screen.getByLabelText(/^Tool Call: read_file/));

    expect(details).toHaveAttribute("open");
    expect(body).toHaveTextContent("Input");
  });

  it("closes on the first click when the browser opened it (find-in-page)", async () => {
    const user = userEvent.setup();
    const { container } = render(<ToolCallDisplay name="read_file" input={{}} status="complete" />);
    const details = container.querySelector("details");
    if (!details) throw new Error("the card has no details element");
    details.open = true;

    await user.click(screen.getByLabelText(/^Tool Call: read_file/));

    expect(details).not.toHaveAttribute("open");
  });

  it.each([
    ["a trailing zero", "1.10", "1.10"],
    ["an id past 2^53", '{"id":12345678901234567890}', '{\n  "id": 12345678901234567890\n}'],
  ])("shows a JSON result's number as the tool printed it: %s", (_case, result, shown) => {
    const { container } = render(
      <ToolCallDisplay name="run_command" input={{}} result={result} status="complete" />,
    );

    expect([...container.querySelectorAll("pre")].at(-1)?.textContent).toBe(shown);
  });

  // Trojan Source: the card is the only record of a call that ran without an
  // approval, so no invisible character in it may reach the screen raw, as none
  // does in the escaped approval row.
  describe("untrusted input and result text", () => {
    function blocks(container: HTMLElement): HTMLPreElement[] {
      return [...container.querySelectorAll("pre")];
    }

    it("shows bidi and zero-width characters in the input as escapes, still highlighted", () => {
      const { container } = render(
        <ToolCallDisplay
          name="run_command"
          input={{ command: "rm -rf /tmp/x\u202E\u2066 #safe\u2069", note: "a\u200Bb\uFEFF" }}
          status="executing"
        />,
      );
      const [input] = blocks(container);

      expect(input?.textContent).toBe(String.raw`{
  "command": "rm -rf /tmp/x\u202E\u2066 #safe\u2069",
  "note": "a\u200Bb\uFEFF"
}`);
      // Each spelled character is marked, and the string around it stays lime.
      const marked = [...(input?.querySelectorAll("[data-escape]") ?? [])];
      expect(marked.map((span) => span.getAttribute("title"))).toEqual(
        [0x202e, 0x2066, 0x2069, 0x200b, 0xfeff].map(
          (code) => `Invisible Character U+${code.toString(16).toUpperCase()}`,
        ),
      );
      const note = marked.slice(3);
      expect(note.map((span) => span.previousElementSibling?.textContent)).toEqual(['"a', "b"]);
      expect(note.at(-1)?.nextElementSibling?.textContent).toBe('"');
      const pieces = [
        ...note.map((span) => span.previousElementSibling),
        note.at(-1)?.nextElementSibling,
      ];
      expect(
        pieces.map((piece) =>
          piece instanceof HTMLElement ? piece.style.getPropertyValue("--token-color") : undefined,
        ),
      ).toEqual(["var(--color-lime)", "var(--color-lime)", "var(--color-lime)"]);
    });

    it("marks a non-JSON result's spelled characters, and keeps a collapsed preview's ellipsis outside them", () => {
      const rlo = String.fromCodePoint(0x202e);
      const { container } = render(
        <ToolCallDisplay
          name="read_file"
          input={{}}
          result={`ok${rlo}done ${"x".repeat(600)}`}
          status="complete"
        />,
      );
      const [, preview] = blocks(container);
      // The preview's text sits in the span that clips it on a line boundary.
      const clip = preview?.firstElementChild;

      const marked = [...(preview?.querySelectorAll("[data-escape]") ?? [])];
      expect(marked.map((span) => span.getAttribute("title"))).toEqual([
        "Invisible Character U+202E",
      ]);
      expect(marked[0]?.parentElement).toBe(clip);
      expect(clip?.lastChild?.nodeType).toBe(Node.TEXT_NODE);
      expect(clip?.lastChild?.textContent).toBe("\u2026");
    });

    it("marks the spelled characters of a full non-JSON result", () => {
      const { container } = render(
        <ToolCallDisplay
          name="read_file"
          input={{}}
          result={`ok${String.fromCodePoint(0x2066)}done`}
          status="complete"
        />,
      );
      const [, result] = blocks(container);

      expect(result?.querySelector("[data-escape]")).toHaveAttribute(
        "title",
        "Invisible Character U+2066",
      );
    });

    it("shows a non-JSON result's invisible characters as escapes", () => {
      const { container } = render(
        <ToolCallDisplay
          name="read_file"
          input={{}}
          result={"ok\u202Edone\u200B\r\nnext\uD800"}
          status="complete"
        />,
      );
      const [, result] = blocks(container);

      // A lone surrogate is not escaped; the engine draws a replacement glyph.
      expect(result?.textContent).toBe("ok\\u202Edone\\u200B\r\nnext\uD800");
    });

    it("shows a JSON result's invisible characters as escapes", () => {
      const { container } = render(
        <ToolCallDisplay
          name="read_file"
          input={{}}
          result={'{"text":"a\u2067b"}'}
          status="complete"
        />,
      );
      const [, result] = blocks(container);

      expect(result?.textContent).toBe(String.raw`{
  "text": "a\u2067b"
}`);
    });

    it("expands and collapses a long result from the keyboard, focus staying on the button", async () => {
      const user = userEvent.setup();
      const long = "a".repeat(600);
      const { container } = render(
        <ToolCallDisplay name="read_file" input={{}} result={long} status="complete" />,
      );
      await user.click(screen.getByLabelText("Tool Call: read_file, Complete"));
      const button = screen.getByRole("button", { name: "Show Full Result" });

      button.focus();
      await user.keyboard("{Enter}");
      expect(blocks(container)[1]?.textContent).toBe(long);
      expect(button).toHaveFocus();
      expect(button).toHaveTextContent("Show Less");

      await user.keyboard("{Enter}");
      expect(blocks(container)[1]?.textContent).toBe(`${"a".repeat(200)}…`);
      expect(button).toHaveFocus();
      expect(button).toHaveTextContent("Show Full Result");
    });

    it("escapes a collapsed result's preview and keeps an emoji that fits whole", () => {
      const long = `\u202E${"a".repeat(198)}\u{1F600}${"b".repeat(400)}`;
      const { container } = render(
        <ToolCallDisplay name="read_file" input={{}} result={long} status="complete" />,
      );
      const [, preview] = blocks(container);

      expect(preview?.textContent).toBe(`\\u202E${"a".repeat(198)}\u{1F600}…`);
    });

    it("cuts a collapsed result's preview between grapheme clusters, never inside an emoji", () => {
      const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
      const flag = "\u{1F1FA}\u{1F1F8}";
      for (const [result, expected] of [
        [`${"x".repeat(198)}${family}${"b".repeat(400)}`, `${"x".repeat(198)}…`],
        [`${"x".repeat(199)}${flag}${"b".repeat(400)}`, `${"x".repeat(199)}…`],
        [`${"x".repeat(195)}${family}${"b".repeat(400)}`, `${"x".repeat(195)}${family}…`],
      ] as const) {
        const { container, unmount } = render(
          <ToolCallDisplay name="read_file" input={{}} result={result} status="complete" />,
        );
        const [, preview] = blocks(container);

        expect(preview?.textContent).toBe(expected);
        unmount();
      }
    });
  });
});
