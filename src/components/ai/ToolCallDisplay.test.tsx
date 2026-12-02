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
      const value = [...(input?.querySelectorAll("span") ?? [])].find(
        (span) => span.textContent === String.raw`"a\u200Bb\uFEFF"`,
      );
      expect(value?.style.getPropertyValue("--token-color")).toBe("var(--color-lime)");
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

    it("escapes a collapsed result's preview and cuts it between code points", () => {
      const long = `\u202E${"a".repeat(198)}\u{1F600}${"b".repeat(400)}`;
      const { container } = render(
        <ToolCallDisplay name="read_file" input={{}} result={long} status="complete" />,
      );
      const [, preview] = blocks(container);

      expect(preview?.textContent).toBe(`\\u202E${"a".repeat(198)}\u{1F600}…`);
    });
  });
});
