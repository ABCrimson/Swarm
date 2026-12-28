import "#test/browser-styles";
import "@fontsource-variable/hanken-grotesk/index.css";
import "@fontsource/ibm-plex-mono/400.css";
import "#styles/shell.css";
import "#styles/rail.css";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { NewThread } from "#components/thread/NewThread";
import { agentProbe } from "#lib/tauri";
import { railOrder } from "#lib/thread/threads";
import { useCompose } from "#store/compose";

// What only an engine shows of the page that starts a thread: that it is one
// product with an open thread, and that its choices are one table.

vi.mock("#lib/tauri", async (original) => ({
  ...(await original<typeof import("#lib/tauri")>()),
  agentProbe: vi.fn(),
  readConfig: vi.fn(async () => null),
  validateRepoRoot: vi.fn(async (path: string) => path),
}));

let host: HTMLElement;
let root: Root;

beforeEach(() => {
  localStorage.clear();
  useCompose.setState({ drafts: new Map(), refusals: new Map(), queues: new Map() });
  vi.mocked(agentProbe).mockReset().mockResolvedValue({ available: true, version: "2.1.400" });
  document.documentElement.setAttribute("data-theme", "dark");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  root.unmount();
  host.remove();
  document.documentElement.removeAttribute("data-theme");
  await page.viewport(1280, 800);
});

/** The page, and under it the foot of an open thread of the same width. */
async function show(width: number): Promise<void> {
  await page.viewport(width, 900);
  flushSync(() =>
    root.render(
      <>
        <div data-frame="threads" className="shell" style={{ height: 700 }}>
          <NewThread
            threads={{
              status: "ready",
              error: null,
              retry: () => {},
              rows: new Map(),
              order: railOrder(new Map(), []),
              now: 0,
              slots: null,
            }}
            place={{ kind: "new", project: "/dev/tern", from: null }}
            onStarted={() => {}}
            onBack={() => {}}
          />
        </div>
        <div className="tile" id="open">
          <div className="dock">
            <div className="composer">
              <textarea aria-label="Message" rows={1} />
            </div>
          </div>
        </div>
      </>,
    ),
  );
  await expect.element(page.getByRole("radio", { name: "New Worktree" })).toBeInTheDocument();
  await expect.element(page.getByText("Claude Code 2.1.400")).toBeInTheDocument();
  await document.fonts.ready;
}

const one = (selector: string): HTMLElement => {
  const found = host.querySelector<HTMLElement>(selector);
  if (found === null) throw new Error(`No ${selector}`);
  return found;
};
const rectOf = (selector: string): DOMRect => one(selector).getBoundingClientRect();
/** The first letter of the first text in an element, whatever draws it. */
function firstLetter(element: Element): DOMRect {
  const text = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode();
  if (text === null) throw new Error("No text");
  const range = document.createRange();
  range.setStart(text, 0);
  range.setEnd(text, 1);
  return range.getBoundingClientRect();
}
const TRACKS = ".new-track, .new-field";
const rectsOf = (selector: string): DOMRect[] =>
  [...host.querySelectorAll(selector)].map((element) => element.getBoundingClientRect());

it.each([1176, 760, 536, 390, 320])(
  "is one page with an open thread, %i px wide",
  async (width) => {
    await show(width);
    const box = rectOf(".new-thread .composer");
    const open = rectOf("#open .composer");
    expect([box.left, box.width]).toEqual([open.left, open.width]);
    const look = (selector: string) => {
      const { borderRadius, backgroundColor, padding } = getComputedStyle(one(selector));
      return { borderRadius, backgroundColor, padding };
    };
    expect(look(".new-thread .composer")).toEqual(look("#open .composer"));

    // Start stands in the foot of the box, under the text and never over it.
    const start = rectOf("[type='submit']");
    const text = one(".new-thread textarea");
    const clear = Number.parseFloat(getComputedStyle(text).borderBottomWidth);
    expect(start.top).toBeGreaterThanOrEqual(text.getBoundingClientRect().bottom - clear);
    expect(start.bottom).toBeLessThanOrEqual(box.bottom + 1);
    expect(start.right).toBeLessThanOrEqual(box.right + 1);
    expect(box.right - start.right).toBeLessThanOrEqual(9);

    // Every control of the table begins on one line and has one height, and so has every name.
    const tracks = rectsOf(TRACKS);
    expect(tracks).toHaveLength(5);
    expect(new Set(tracks.map(({ left }) => Math.round(left))).size).toBe(1);
    expect(new Set(tracks.map(({ height }) => Math.round(height))).size).toBe(1);
    const names = [...host.querySelectorAll(".new-rows > :is(fieldset, label)")].map(firstLetter);
    expect(names).toHaveLength(5);
    const heading = firstLetter(one("h1")).left;
    for (const [i, name] of names.entries()) {
      const track = tracks[i];
      if (track === undefined) throw new Error("No control");
      // Names of capitals that lean out or in by a hair begin on the axis all the same.
      expect(Math.abs(name.left - heading)).toBeLessThan(3);
      const middle = (name.top + name.bottom) / 2 - (track.top + track.bottom) / 2;
      if (width < 480) expect(name.bottom).toBeLessThanOrEqual(track.top + 1);
      else expect(Math.abs(middle)).toBeLessThan(2);
    }

    // A finger has its room on every choice.
    const least = width < 760 ? 44 : 24;
    for (const { height } of rectsOf(".new-choice")) expect(height).toBeGreaterThanOrEqual(least);

    // Both fields have one width, and the arrow of the first stands in it.
    const [folder, model] = rectsOf(".new-field");
    expect(folder?.width).toBe(model?.width);
    expect(rectOf(".new-select svg").right).toBeLessThan(folder?.right ?? 0);

    const form = one(".new-thread");
    expect(form.scrollWidth).toBeLessThanOrEqual(form.clientWidth);
    for (const { right } of [box, ...tracks, ...rectsOf(".new-rows p")]) {
      expect(right).toBeLessThanOrEqual(form.getBoundingClientRect().right);
    }
  },
);

it("puts what a row has to say straight under its value", async () => {
  await show(1176);
  const [agent] = rectsOf(".new-track");
  const said = firstLetter(page.getByText("Claude Code 2.1.400").element());
  const chosen = firstLetter(page.getByText("Claude Code", { exact: true }).element());
  if (agent === undefined) throw new Error("No agent");
  expect(Math.abs(said.left - chosen.left)).toBeLessThan(1);
  expect(said.top - agent.bottom).toBeLessThan(10);
});

it("draws the choice by more than a shade, and the arrows move it", async () => {
  await show(1176);
  const look = (name: string) => {
    const radio = page.getByRole("radio", { name }).element();
    const { appearance, backgroundColor } = getComputedStyle(radio);
    const { fontWeight } = getComputedStyle(page.getByText(name, { exact: true }).element());
    return { appearance, backgroundColor, fontWeight };
  };
  const chosen = look("Standard");
  const other = look("Restricted");
  expect([chosen.appearance, other.appearance]).toEqual(["none", "none"]);
  expect(chosen.fontWeight).not.toBe(other.fontWeight);
  expect(chosen.backgroundColor).not.toBe(other.backgroundColor);
  await userEvent.click(page.getByText("Restricted", { exact: true }));
  await expect.element(page.getByRole("radio", { name: "Restricted" })).toBeChecked();
  // A press gives a radio button no focus in WebKit; Tab does.
  await userEvent.click(page.getByRole("textbox", { name: "Model" }));
  await userEvent.keyboard("{Tab}{ArrowRight}{ArrowRight}");
  const last = page.getByRole("radio", { name: "Write-Enabled" });
  await expect.element(last).toBeChecked();
  await expect.element(last).toHaveFocus();
  expect(getComputedStyle(last.element()).outlineStyle).toBe("solid");
});

it("takes a press on the tier that stands there as chosen for a choice", async () => {
  await show(1176);
  const folder = page.getByRole("combobox", { name: "Folder" });
  const trust = (name: string) => page.getByRole("radio", { name });
  const home = async (): Promise<void> => {
    await userEvent.click(page.getByText("Write-Enabled", { exact: true }));
    await userEvent.selectOptions(folder, "Home Folder");
    await expect.element(trust("Standard")).toBeChecked();
  };
  const elsewhere = async (): Promise<void> => {
    await userEvent.selectOptions(folder, "Another Folder…");
    await userEvent.fill(page.getByRole("textbox", { name: /^A Folder On/ }), "/dev/tern");
    await userEvent.keyboard("{Enter}");
    await expect.element(trust("Write-Enabled")).toBeEnabled();
  };

  await home();
  await elsewhere();
  await expect.element(trust("Write-Enabled")).toBeChecked();

  await home();
  await userEvent.click(page.getByText("Standard", { exact: true }));
  await elsewhere();
  await expect.element(trust("Standard")).toBeChecked();

  await home();
  (trust("Standard").element() as HTMLElement).focus();
  await userEvent.keyboard(" ");
  await elsewhere();
  await expect.element(trust("Standard")).toBeChecked();
});

it("takes a press beside the text for one on its box", async () => {
  await show(1176);
  await userEvent.click(page.getByText("Codex", { exact: true }));
  const { height } = rectOf(".new-thread .composer");
  await userEvent.click(one(".new-thread .composer"), { position: { x: 20, y: height - 6 } });
  await expect.element(page.getByRole("textbox", { name: "What Should Be Done?" })).toHaveFocus();
});

it("says why it cannot start louder than which version is there", async () => {
  await show(1176);
  const version = getComputedStyle(page.getByText("Claude Code 2.1.400").element());
  const quiet = { color: version.color, size: Number.parseFloat(version.fontSize) };
  vi.mocked(agentProbe).mockResolvedValue({ available: false, detail: "Not Signed In" });
  await userEvent.click(page.getByText("Codex", { exact: true }));
  await expect.element(page.getByText("Not Signed In")).toBeInTheDocument();
  const why = getComputedStyle(page.getByText("Not Signed In").element());
  expect(why.color).not.toBe(quiet.color);
  expect(Number.parseFloat(why.fontSize)).toBeGreaterThan(quiet.size);
});
