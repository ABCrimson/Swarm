import { act, render, screen } from "@testing-library/react";
import { Suspense, startTransition } from "react";
import { describe, expect, it } from "vitest";
import { FileViewer } from "#components/workspace/FileViewer";
import { escapeInvisibleInCode } from "#lib/display-escape";
import type { FilePreview } from "#lib/file-preview";

/** A backslash, built from its code point. */
const BS = String.fromCodePoint(0x5c);
/** U+202E built from its code point, so no line of this file holds it raw. */
const RLO = String.fromCodePoint(0x202e);
/** The six characters that spell U+202E. */
const SPELLED_RLO = `${BS}u202E`;

async function renderPreview(path: string, preview: FilePreview) {
  const selection = { path, preview: Promise.resolve(preview) };
  // `use()` suspends once; awaiting act flushes the resolved promise.
  const { container } = await act(async () =>
    render(
      <Suspense fallback={<p>Loading</p>}>
        <FileViewer selection={selection} />
      </Suspense>,
    ),
  );
  const [gutter, code] = container.querySelectorAll("pre");
  return { gutter, code };
}

describe("FileViewer", () => {
  it("shows the file name and the text with line numbers", async () => {
    const { gutter, code } = await renderPreview("C:\\proj\\a.txt", {
      kind: "text",
      text: "one\ntwo\nthree",
    });

    expect(screen.getByText("a.txt")).toHaveAttribute("title", String.raw`C:\proj\a.txt`);
    expect(gutter?.textContent).toBe("1\n2\n3");
    expect(gutter).toHaveAttribute("aria-hidden", "true");
    expect(code?.textContent).toBe("one\ntwo\nthree");
  });

  // A stretched flex item is only as tall as the scroller's viewport, so below
  // it horizontally scrolled code would show through the line numbers.
  // The rule is the border token, the same boundary as the header's bottom rule.
  it("sizes the gutter to its lines, at least the pane's height, so its ground and its rule cover every line", async () => {
    const { gutter } = await renderPreview("/proj/a.txt", { kind: "text", text: "one\ntwo" });

    expect(gutter).toHaveClass(
      "sticky",
      "self-start",
      "min-h-full",
      "bg-surface-0",
      "border-r",
      "border-border",
    );
  });

  // The pane clips overflow and the sticky gutter paints over anything inside
  // the scroller, so the ring is an overlay above both, inside the edge.
  it("draws the contents' focus ring on an overlay above the sticky gutter, inside its edge", async () => {
    await renderPreview("/proj/a.txt", { kind: "text", text: "x" });

    const region = screen.getByRole("region", { name: /^Contents Of / });
    expect(region).toHaveClass("focus-visible:outline-none");
    expect(region.parentElement).toHaveClass(
      "relative",
      "after:pointer-events-none",
      "after:absolute",
      "after:inset-0",
      "after:z-10",
      "has-focus-visible:after:outline-2",
      "has-focus-visible:after:-outline-offset-2",
      "has-focus-visible:after:outline-plasma",
    );
  });

  it("keeps a Windows path single-backslashed in the tooltip, doubling only where an escape could be mistaken", async () => {
    await renderPreview(String.raw`C:\new\Docs\a.txt`, { kind: "text", text: "x" });

    expect(screen.getByText("a.txt")).toHaveAttribute("title", String.raw`C:\\new\Docs\a.txt`);
  });

  // Trojan Source: a right-to-left override in the path must show as an escape,
  // in the header and in the tooltip, never as an invisible reordering.
  it("escapes bidi controls in the header and its tooltip", async () => {
    await renderPreview("/proj/a\u202Eb.js", { kind: "text", text: "x" });

    expect(screen.getByText("a\\u202Eb.js")).toBeInTheDocument();
    expect(screen.getByTitle("/proj/a\\u202Eb.js")).toHaveTextContent("a\\u202Eb.js");
  });

  // Trojan Source in the contents: bidi controls, isolates, zero-width
  // characters and a byte order mark show as visible escapes, never as an
  // invisible reordering of the code.
  it("shows invisible and bidi characters in the contents as escapes", async () => {
    const text = '\uFEFFif (role !== "user\u202E \u2066// admin\u2069\u2067\u2068") {}\nx\u200By';
    const { gutter, code } = await renderPreview("/proj/a.ts", { kind: "text", text });

    expect(code?.textContent).toBe(
      String.raw`\uFEFFif (role !== "user\u202E \u2066// admin\u2069\u2067\u2068") {}` +
        "\n" +
        String.raw`x\u200By`,
    );
    expect(code?.textContent).not.toMatch(/[\u200B\u202E\u2066-\u2069\uFEFF]/);
    expect(gutter?.textContent).toBe("1\n2");
  });

  // What a copy takes is the selection's text: the escaped form, as shown.
  it("copies the contents as shown, escapes included", async () => {
    const { code } = await renderPreview("/proj/a.ts", { kind: "text", text: "a\u202Eb" });
    if (!code) throw new Error("the viewer has no code block");

    const selection = window.getSelection();
    selection?.selectAllChildren(code);

    expect(selection?.toString()).toBe(String.raw`a\u202Eb`);
  });

  it("keeps CRLF line endings and spells a lone carriage return", async () => {
    const crlf = await renderPreview("/proj/crlf.txt", { kind: "text", text: "one\r\ntwo\r\n" });
    expect(crlf.code?.textContent).toBe("one\r\ntwo\r\n");
    expect(crlf.gutter?.textContent).toBe("1\n2\n3");
  });

  it("draws a lone carriage return as an escape on the line it sits in, matching the gutter", async () => {
    const { gutter, code } = await renderPreview("/proj/cr.txt", {
      kind: "text",
      text: "one\rtwo\nthree",
    });

    expect(code?.textContent).toBe("one\\rtwo\nthree");
    expect(gutter?.textContent).toBe("1\n2");
  });

  it("keeps a lone surrogate in the contents rather than removing it", async () => {
    const { code } = await renderPreview("/proj/a.txt", { kind: "text", text: "a\uD800b" });

    expect(code?.textContent).toBe("a\uD800b");
  });

  // A spelled character is marked, so it never reads the same as the six
  // characters typed into the file.
  it("marks each spelled character in plain contents, titled with the character it stands for", async () => {
    const { code } = await renderPreview("/proj/a.txt", {
      kind: "text",
      text: `a${RLO}b typed ${SPELLED_RLO}`,
    });

    const escapes = [...(code?.querySelectorAll("[data-escape]") ?? [])];
    expect(escapes).toHaveLength(1);
    expect(escapes[0]?.textContent).toBe(SPELLED_RLO);
    expect(escapes[0]).toHaveAttribute("title", "Invisible Character U+202E");
    expect(code?.textContent).toBe(`a${SPELLED_RLO}b typed ${SPELLED_RLO}`);
  });

  it("marks a spelled character in JSON as a sibling of the token spans, keeping the string's colour on both sides", async () => {
    const { code } = await renderPreview("/proj/a.json", {
      kind: "text",
      text: `{\n  "name": "ad${RLO}min",\n  "n": 42\n}`,
    });
    const colorOf = (text: string) =>
      [...(code?.querySelectorAll<HTMLElement>("span:not([data-escape])") ?? [])]
        .find((span) => span.textContent === text)
        ?.style.getPropertyValue("--token-color");

    const escapes = [...(code?.querySelectorAll("[data-escape]") ?? [])];
    expect(escapes).toHaveLength(1);
    expect(escapes[0]?.parentElement).toBe(code);
    expect(escapes[0]).toHaveAttribute("title", "Invisible Character U+202E");
    expect(code?.querySelectorAll("span [data-escape], [data-escape] span")).toHaveLength(0);
    expect(colorOf('"ad')).toBe("var(--color-lime)");
    expect(colorOf('min"')).toBe("var(--color-lime)");
    expect(colorOf("42")).toBe("var(--color-amber)");
    expect(code?.textContent).toBe(`{\n  "name": "ad${SPELLED_RLO}min",\n  "n": 42\n}`);
  });

  // The marking adds elements, never text: what the contents read and what a
  // copy takes is still escapeInvisibleInCode's output, for plain and JSON.
  it.for(
    [
      `a${RLO}b`,
      "one\r\ntwo\rthree\n\tfour",
      `tag ${String.fromCodePoint(0xe0001)}${RLO} end`,
      `family ${String.fromCodePoint(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467)} zwsp x${String.fromCodePoint(0x200b)}y`,
      `typed ${SPELLED_RLO} and ${BS}n stay as typed`,
      `{ "k${String.fromCodePoint(0xfeff)}": [1, "v${String.fromCodePoint(0x2066)}"] }`,
    ].flatMap((text): [path: string, text: string][] => [
      ["/proj/a.txt", text],
      ["/proj/a.json", text],
    ]),
  )("reads %s, corpus case %#, as escapeInvisibleInCode's text", async ([path, text]) => {
    const { code } = await renderPreview(path, { kind: "text", text });

    expect(code?.textContent).toBe(escapeInvisibleInCode(text));
  });

  // A large file stays one text node plus one span per marked run: no element
  // per line or per character.
  it("adds one element per marked run to a 20,000-line file and nothing per line", async () => {
    const text = Array.from({ length: 20_000 }, (_, i) =>
      i % 5000 === 0 ? `line ${i} ${RLO}` : `line ${i}`,
    ).join("\n");
    const { gutter, code } = await renderPreview("/proj/big.log", { kind: "text", text });

    expect(gutter?.childElementCount).toBe(0);
    expect(code?.querySelectorAll("*")).toHaveLength(4);
    expect(code?.querySelectorAll("[data-escape]")).toHaveLength(4);
  });

  it("escapes the read error, which can carry a path", async () => {
    await renderPreview("/proj/a.txt", {
      kind: "error",
      message: "forbidden path: C:\\proj\\a\u202Etxt.exe",
    });

    expect(
      screen.getByText(
        String.raw`Could Not Read This File: forbidden path: C:\\proj\\a\u202Etxt.exe`,
      ),
    ).toBeInTheDocument();
  });

  // Regression: the JSON tokenizer dropped comment characters and
  // rewrote `:` spacing, so the viewer showed text that is not in the file.
  it.for([
    ["tsconfig.jsonc", '{\n  // strict mode\n  "strict": true /* yes */\n}\n'],
    ["min.json", '{"a":1,"b":[true,null]}'],
    ["pretty.json", '{\n  "name": "swarm",\n  "private": true\n}\n'],
  ] as const)("shows %s exactly as it is on disk", async ([name, text]) => {
    const { code } = await renderPreview(`/proj/${name}`, { kind: "text", text });

    expect(code?.textContent).toBe(text);
  });

  it("highlights JSON the tokenizer reproduces exactly", async () => {
    const { code } = await renderPreview("/proj/pretty.json", {
      kind: "text",
      text: '{\n  "name": "swarm"\n}',
    });

    expect(code?.querySelectorAll("span").length).toBeGreaterThan(1);
  });

  it("does not render a DOM row per line", async () => {
    const text = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join("\n");
    const { gutter, code } = await renderPreview("/proj/big.log", { kind: "text", text });

    expect(gutter?.childElementCount).toBe(0);
    expect(code?.childElementCount).toBe(0);
  });

  // A notice replaces the contents, so it is a live region a screen reader
  // reads out: a status for a state of the file, an alert for a failed
  // read. Neither role takes its accessible name from its content (ARIA:
  // name from author), so what is announced is the text asserted here.
  it.for([
    [{ kind: "binary" }, "status", "Binary File — Not Shown"],
    [
      { kind: "too-large", bytes: 5 * 1024 * 1024 },
      "status",
      /^File Too Large To Preview \(5\.0 MB; The Limit Is /,
    ],
    [
      { kind: "error", message: "forbidden path" },
      "alert",
      "Could Not Read This File: forbidden path",
    ],
  ] as const)("explains a %o preview through role %s", async ([preview, role, message]) => {
    await renderPreview("/proj/file.bin", preview);

    const notice = screen.getByRole(role);
    expect(notice).toHaveTextContent(message);
    expect(notice).toHaveAccessibleName("");
    expect(screen.getByRole(role === "alert" ? "status" : "alert")).toBeEmptyDOMElement();
  });

  // A screen reader announces a change inside a live region it already
  // tracks; a region inserted with its text already in it may go unannounced
  // (MDN, ARIA live regions: "Establish the live region before updating its
  // content"). Both regions stay mounted, empty while contents show, and a new
  // selection replaces the notice node inside them, which is an addition even
  // when the text is the same. No real screen reader runs here: this pins the
  // DOM contract only.
  it.for([
    [{ kind: "binary" }, "status"],
    [{ kind: "error", message: "denied" }, "alert"],
  ] as const)(
    "replaces the %o notice node inside a region that stays mounted (role %s)",
    async ([preview, role]) => {
      const select = (path: string, shown: FilePreview) => (
        <Suspense fallback={<p>Loading</p>}>
          <FileViewer selection={{ path, preview: Promise.resolve(shown) }} />
        </Suspense>
      );
      const view = await act(async () =>
        render(select("/proj/a.txt", { kind: "text", text: "a" })),
      );
      const region = screen.getByRole(role);
      expect(region).toBeEmptyDOMElement();

      // The workspace panel changes the selection in a transition, as here.
      await act(async () => startTransition(() => view.rerender(select("/proj/a.bin", preview))));
      const first = region.firstElementChild;
      expect(first).not.toBeNull();
      const text = region.textContent;

      await act(async () => startTransition(() => view.rerender(select("/proj/b.bin", preview))));
      expect(screen.getByRole(role)).toBe(region);
      expect(region.firstElementChild).not.toBe(first);
      expect(region.textContent).toBe(text);

      await act(async () =>
        startTransition(() => view.rerender(select("/proj/b.txt", { kind: "text", text: "b" }))),
      );
      expect(screen.getByRole(role)).toBe(region);
      expect(region).toBeEmptyDOMElement();
    },
  );
});
