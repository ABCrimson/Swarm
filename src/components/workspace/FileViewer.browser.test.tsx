// FileViewer's gutter in real Chromium and WebKit (vitest.config.ts, project
// `browser`), with the app's stylesheets from `#test/browser-styles`: the
// gutter reaches the bottom of a pane taller than the file, so its ground and
// its rule run the whole height, and the rule sits between the digits and the
// code with 12 px on each side.

import "#test/browser-styles";
import { Suspense } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { FileViewer } from "#components/workspace/FileViewer";
import type { FilePreview } from "#lib/file-preview";

let host: HTMLElement | undefined;
let root: Root | undefined;

afterEach(() => {
  root?.unmount();
  root = undefined;
  host?.remove();
  host = undefined;
});

/** Renders the viewer for a text file in a 600 by 400 px pane and waits for its contents. */
async function renderFile(
  text: string,
): Promise<{ section: HTMLElement; gutter: HTMLElement; code: HTMLElement }> {
  host = document.createElement("div");
  host.style.cssText =
    "position: fixed; inset-block-start: 0; inset-inline-start: 0; inline-size: 600px; block-size: 400px; display: flex; flex-direction: column";
  document.body.append(host);
  root = createRoot(host);
  const mounted = root;
  const preview: FilePreview = { kind: "text", text };
  const selection = { path: "/proj/short.txt", preview: Promise.resolve(preview) };
  flushSync(() =>
    mounted.render(
      <Suspense fallback={null}>
        <FileViewer selection={selection} />
      </Suspense>,
    ),
  );
  const pane = host;
  await expect.poll(() => pane.querySelector("section")).not.toBeNull();
  await document.fonts.load('16px "JetBrains Mono Variable"', "0123456789");
  const section = pane.querySelector("section");
  const [gutter, code] = pane.querySelectorAll("pre");
  if (section === null || gutter === undefined || code === undefined) {
    throw new Error("The viewer rendered no contents");
  }
  return { section, gutter, code };
}

/** The engine's computed serialization of a colour token, read through `color` on a scratch element. */
function tokenColor(token: string): string {
  const reference = document.createElement("span");
  reference.style.color = `var(${token})`;
  document.body.append(reference);
  const color = getComputedStyle(reference).color;
  reference.remove();
  return color;
}

/** The bounding box of `node`'s text. */
function textRect(node: Node): DOMRect {
  const range = document.createRange();
  range.selectNodeContents(node);
  return range.getBoundingClientRect();
}

describe("FileViewer in a real engine", () => {
  it("runs the gutter the pane's whole height for a file shorter than the pane", async () => {
    const { section, gutter } = await renderFile("one\ntwo\nthree");

    expect(section.scrollHeight).toBe(section.clientHeight);
    expect(gutter.getBoundingClientRect().height).toBeGreaterThanOrEqual(section.clientHeight);
  });

  it("draws a 1 px rule in the border token on the gutter's right edge", async () => {
    const { gutter } = await renderFile("one\ntwo\nthree");
    const style = getComputedStyle(gutter);

    expect(style.borderRightWidth).toBe("1px");
    expect(style.borderRightStyle).toBe("solid");
    expect(style.borderRightColor).toBe(tokenColor("--color-border"));
  });

  it("puts 25 px between the digits and the code: 12 px, the 1 px rule, 12 px", async () => {
    const { gutter, code } = await renderFile("one\ntwo\nthree");

    expect(textRect(code).left - textRect(gutter).right).toBeCloseTo(25, 0);
  });
});
