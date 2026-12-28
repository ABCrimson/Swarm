// The foot of the changes in Chromium and WebKit, with the app's own styles: what jsdom cannot lay out.
// The real foot and the real `useShip` stand in a panel's body, over a server that answers as each case
// tells it to.

import "#test/browser-styles";
import "@fontsource-variable/hanken-grotesk/index.css";
import "@fontsource/ibm-plex-mono/400.css";
import "#styles/shell.css";
import "#styles/spine.css";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cdp, page, server, userEvent } from "vitest/browser";
import { ShipFoot } from "#components/panel/ShipFoot";
import { keepInTab } from "#hooks/keepInTab";
import { gitStageCommit, ShipCommandError, shipContext } from "#lib/tauri";
import type { ShipError } from "#store/types";
import { at, failedWith, ID, makeContext, TIDES } from "#test/ship-fixture";

vi.mock(import("#lib/event-bus"), () => ({ onEvent: () => () => {} }));
vi.mock(import("#lib/tauri"), { spy: true });
vi.mock(import("sonner"), { spy: true });

type Props = React.ComponentProps<typeof ShipFoot>;

let root: Root;
let host: HTMLElement;
let cases = 0;

const hookFailed = (output: string): ShipError => ({
  kind: "hookFailed",
  message: "Git Rejected The Commit \u2014 Fix What It Reports Below, Then Ship Again.",
  remedy: null,
  output,
});

/** The foot under 300 px of files, in a body that is 420 px wide unless the case says otherwise. */
function show(over: Partial<Props> = {}, width = 420): void {
  host.style.width = `${width}px`;
  flushSync(() => {
    root.render(
      <>
        <button type="button">Outside</button>
        <aside
          className="panel"
          style={{ display: "flex", height: 560, position: "static", width: "100%" }}
        >
          <div className="panel-body" data-testid="body">
            <div style={{ height: 300 }} />
            <div ref={keepInTab}>
              <ShipFoot
                thread={{ ...TIDES, id: `${ID}-${cases}` }}
                changes={at("s1")}
                stand={{ kind: "none" }}
                lack={null}
                onReadLog={() => {}}
                busy={null}
                onDraft={() => {}}
                toShip={false}
                onShip={() => {}}
                {...over}
              />
            </div>
          </div>
        </aside>
      </>,
    );
  });
}

const ship = page.getByRole("button", { name: "Commit 1 File And Push" });
const outside = page.getByRole("button", { name: "Outside" });
const notice = page.getByRole("group", { name: "Commit Rejected" });
const output = page.getByRole("region", { name: "Git Output" });
const copyButton = page.getByRole("button", { name: "Copy Git Output", exact: true });
const box = (one: Element) => one.getBoundingClientRect();
const body = () => page.getByTestId("body").element();

/** Two frames: the layout and the observers of the last change have run. */
const settle = async (): Promise<void> => {
  for (let frame = 0; frame < 2; frame += 1) await new Promise(requestAnimationFrame);
};

/** Presses the button and has the commit fail; `during` runs while it is under way. */
async function fails(during: () => void = () => {}): Promise<void> {
  const { promise, reject } = Promise.withResolvers<never>();
  vi.mocked(gitStageCommit).mockReturnValue(promise);
  show();
  await expect.element(ship).toHaveAttribute("aria-disabled", "false");
  await userEvent.click(ship);
  await expect.element(page.getByRole("heading", { name: "Staging 1 File" })).toHaveFocus();
  during();
  reject(new ShipCommandError(hookFailed("pre-commit: lint failed")));
  await expect.element(notice).toBeInTheDocument();
  await settle();
}

const isInside = (one: Element): boolean =>
  box(one).top >= box(body()).top - 0.5 && box(one).bottom <= box(body()).bottom + 0.5;

beforeEach(async () => {
  cases += 1;
  document.documentElement.setAttribute("data-shell", "");
  await page.viewport(1280, 800);
  await document.fonts.load('12px "IBM Plex Mono"', "Probe");
  vi.mocked(shipContext).mockImplementation(async (worker) => makeContext(worker));
  host = document.createElement("div");
  host.className = "shell";
  host.style.display = "block";
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  root.unmount();
  host.remove();
  document.documentElement.removeAttribute("data-shell");
  vi.resetAllMocks();
});

describe("a ship that failed", () => {
  it("comes into view, and leaves the focus where somebody went", async () => {
    await fails(() => outside.element().focus());
    await expect.element(outside).toHaveFocus();
    expect(isInside(notice.element())).toBe(true);
    expect(document.scrollingElement?.scrollTop).toBe(0);
  });

  it("takes the focus that the press left on the heading", async () => {
    await fails();
    await expect.element(notice).toHaveFocus();
    expect(isInside(notice.element())).toBe(true);
    expect(document.scrollingElement?.scrollTop).toBe(0);
  });
});

describe("Git Output", () => {
  const stop = () => output.element().getAttribute("tabindex");
  const lines = (count: number) =>
    failedWith(hookFailed(Array.from({ length: count }, (_, i) => `line ${i + 1}`).join("\n")));

  it("is no stop while all of it is in sight", async () => {
    show({ stand: failedWith(hookFailed("pre-commit: lint failed")) });
    await settle();
    notice.element().focus();
    await userEvent.keyboard("{Tab}");
    await expect.element(copyButton).toHaveFocus();
  });

  it("is a stop while it scrolls, and not once it fits", async () => {
    show({ stand: lines(40) });
    await expect.poll(stop).toBe("0");
    notice.element().focus();
    await userEvent.keyboard("{Tab}");
    await expect.element(output).toHaveFocus();
    show({ stand: lines(2) });
    await expect.poll(stop).toBeNull();
    // One line that wraps past the bound, and does not in a wide panel.
    const wide = failedWith(hookFailed("x".repeat(1400)));
    show({ stand: wide });
    await expect.poll(stop).toBe("0");
    show({ stand: wide }, 1200);
    await expect.poll(stop).toBeNull();
  });

  // The block does not grow any more then, so only what is in it tells of the change.
  it("becomes a stop with the line that is one too many", async () => {
    show({ stand: lines(11) });
    await settle();
    expect(stop()).toBeNull();
    expect(box(output.element()).height).toBeLessThanOrEqual(240);
    show({ stand: lines(12) });
    await expect.poll(stop).toBe("0");
    expect(box(output.element()).height).toBe(240);
  });

  // Stubbed: a headless engine on a desk computer reaches the clipboard of whoever sits at it.
  it("is copied byte for byte, by a button that keeps its width and says Copied", async () => {
    const text = `C:\\Users\\dev\\acme\tline 1\r\n${String.fromCodePoint(0x202e)}txt.exe -> done`;
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    show({ stand: failedWith(hookFailed(text)) });
    const { width } = box(copyButton.element());
    await userEvent.click(copyButton);
    const copied = page.getByRole("button", { name: "Copied", exact: true });
    await expect.element(copied).toBeVisible();
    expect(copyButton.query()).toBeNull();
    expect(box(copied.element()).width).toBe(width);
    expect(write).toHaveBeenCalledExactlyOnceWith(text);
  });

  // A live region speaks when something is added to it.
  it("tells a second copy as well", async () => {
    vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    show({ stand: failedWith(hookFailed("lint failed")) });
    await userEvent.click(copyButton);
    const said = page.getByText("Git Output Copied.");
    await expect.element(said).toBeInTheDocument();
    const first = said.element();
    await userEvent.click(page.getByRole("button", { name: "Copied", exact: true }));
    await expect.poll(() => said.element() === first).toBe(false);
    expect(first.isConnected).toBe(false);
  });

  it("says when the clipboard refuses", async () => {
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(
      new DOMException("Write permission denied.", "NotAllowedError"),
    );
    show({ stand: failedWith(hookFailed("lint failed")) });
    await userEvent.click(copyButton);
    await expect
      .poll(() => vi.mocked(toast.error).mock.calls)
      .toEqual([["Could Not Copy The Git Output \u2014 Select It In The Notice And Copy It."]]);
    await expect.element(copyButton).toBeVisible();
  });

  it("wraps a line of 226 letters, whose rest steps in by two, and never scrolls sideways", async () => {
    const line =
      "remote: error: GH006: Protected branch update failed for refs/heads/swarm/agent-7f3c2a91 \u2014 required status check ci / CI OK is expected; see https://github.com/acme/orchestrator/settings/branch_protection_rules/41 for details.";
    expect(line).toHaveLength(226);
    show({ stand: failedWith(hookFailed(line)) });
    await settle();
    const region = output.element();
    expect(region.scrollWidth).toBe(region.clientWidth);
    const pre = region.querySelector("pre");
    if (pre === null) throw new Error("No text");
    const range = document.createRange();
    range.selectNodeContents(pre);
    // An engine may add a rectangle without a width where it wraps.
    const starts = new Map<number, number>();
    for (const { width, top, left } of range.getClientRects()) {
      if (width > 0)
        starts.set(Math.round(top), Math.min(starts.get(Math.round(top)) ?? left, left));
    }
    const lefts = [...starts].sort(([a], [b]) => a - b).map(([, left]) => left - box(pre).left);
    const probe = document.createElement("span");
    Object.assign(probe.style, { display: "block", width: "2ch" });
    pre.append(probe);
    const step = box(probe).width;
    expect(lefts.length).toBeGreaterThan(2);
    expect(Math.abs(lefts[0] ?? Number.NaN)).toBeLessThanOrEqual(0.5);
    for (const left of lefts.slice(1)) expect(Math.abs(left - step)).toBeLessThanOrEqual(0.5);
  });
});

describe("what goes in", () => {
  const all = page.getByRole("radio", { name: "Everything" });
  const staged = page.getByRole("radio", { name: "Only What Is Staged" });
  const choose = (mode: "all" | "staged"): void =>
    show({ changes: { ...at("s1", { staged: ["fit.py"] }), mode, setMode: choose } });
  const pill = (one: typeof all) => {
    const label = one.element().closest("label");
    if (label === null) throw new Error("It has no label");
    return label;
  };

  it("moves with the arrow keys", async () => {
    choose("all");
    all.element().focus();
    await userEvent.keyboard("{ArrowRight}");
    await expect.element(staged).toHaveFocus();
    await expect.element(staged).toBeChecked();
    await userEvent.keyboard("{ArrowLeft}");
    await expect.element(all).toHaveFocus();
    await expect.element(all).toBeChecked();
  });

  it("is entered at the one that is chosen, with a ring round its words", async () => {
    choose("staged");
    page.getByLabelText("Commit Message").element().focus();
    await userEvent.keyboard("{Tab}");
    await expect.element(staged).toHaveFocus();
    expect(getComputedStyle(pill(staged)).outlineStyle).toBe("solid");
    expect(getComputedStyle(pill(all)).outlineStyle).toBe("none");
  });

  it("moves nothing by its choice, and is 44 px to press on a phone", async () => {
    await page.viewport(390, 844);
    choose("all");
    const apart = () => box(pill(staged)).left - box(pill(all)).left;
    const before = apart();
    expect(box(pill(all)).height).toBe(44);
    await userEvent.click(pill(staged));
    await expect.element(staged).toBeChecked();
    expect(apart()).toBe(before);
  });
});

describe("a commit that goes along", () => {
  it("keeps its hash and its message together, and its lack under it", async () => {
    const withheld = [{ path: "stations/keys.pem", reason: "Looks Like A Private Key" }];
    const subject = "keep the station list sorted and say why its order matters to the fit";
    const one = { sha: "f00d123", subject, message: `${subject}\n\nWhy.`, files: 12, withheld };
    for (let width = 320; width <= 480; width += 20) {
      show({ changes: at("s1", { unpushed: [one, { ...one, sha: "beef123" }] }) }, width);
      const row = page.getByRole("button", { name: "Whole Message Of f00d123" }).element();
      const hash = row.parentElement?.querySelector("code");
      if (!hash) throw new Error("No hash");
      expect(Math.abs(box(hash).bottom - box(row).bottom)).toBeLessThan(8);
    }
    const [first, second] = host.querySelectorAll<HTMLElement>("li:has(> .ship-commit)");
    const bad = first?.querySelector(".ship-bad");
    const words = second?.querySelector(".ship-commit");
    if (!(first && words && bad)) throw new Error("No commits");
    // With the 2 px that a line of it has over and under it.
    expect(box(words).top - box(bad).bottom).toBe(8);
    expect(box(bad).left - box(first).left).toBe(12);
    expect(getComputedStyle(bad).borderInlineStartWidth).toBe("1px");
  });
});

describe("the button", () => {
  const bar = () => {
    const found = ship.element().closest(".ship-bar");
    if (found === null) throw new Error("It stands in no bar");
    return found;
  };

  it("holds to the lower edge once the foot is reached, over the lines never", async () => {
    show({ changes: at("s1", { behind: 3 }) });
    // The foot begins under the edge: all that is in sight is to be read.
    body().scrollTop = 0;
    host.querySelector<HTMLElement>(".panel-body > div")?.style.setProperty("height", "900px");
    await settle();
    expect(box(bar()).top).toBeGreaterThan(box(body()).bottom);
    body().scrollTop = 700;
    await settle();
    expect(Math.abs(box(bar()).bottom - box(body()).bottom)).toBeLessThanOrEqual(0.5);
    body().scrollTop = body().scrollHeight;
    await settle();
    expect(Math.abs(box(bar()).bottom - box(body()).bottom)).toBeLessThanOrEqual(0.5);
    expect(getComputedStyle(body()).maskImage).toBe("none");
  });

  it("stays armed while what stands above it scrolls", async () => {
    show();
    body().scrollTop = 200;
    await expect.element(ship).toHaveAttribute("aria-disabled", "false");
    const { top } = box(ship.element());
    body().scrollTop = 230;
    await settle();
    expect(box(ship.element()).top).toBe(top);
    await expect.element(ship).toHaveAttribute("aria-disabled", "false");
  });

  it.each([480, 320])("has its menu over it, from its own edge, in %i px", async (width) => {
    show({ changes: at("s1", { hostSupportsCompare: true }) }, width);
    body().scrollTop = body().scrollHeight;
    await settle();
    await userEvent.click(page.getByRole("button", { name: "More Ways To Ship" }));
    const menu = page.getByRole("menu", { name: "More Ways To Ship" });
    await expect.element(menu).toBeVisible();
    await settle();
    const [over, door, panel] = [menu.element(), ship.element(), body()].map(box);
    if (!(over && door && panel)) throw new Error("Nothing to compare");
    expect(over.left).toBeCloseTo(door.left, 0);
    expect(over.bottom).toBeLessThanOrEqual(door.top);
    expect(over.bottom).toBeGreaterThan(door.top - 8);
    expect(over.right).toBeLessThanOrEqual(panel.right - 20);
  });

  it("is 44 px to press on a phone, and its field does not make the page zoom", async () => {
    await page.viewport(390, 844);
    show({}, 390);
    expect(box(ship.element()).height).toBe(44);
    const more = page.getByRole("button", { name: "More Ways To Ship" }).element();
    expect(box(more).height).toBe(44);
    expect(box(more).right).toBeLessThanOrEqual(390 - 20);
    const field = page.getByLabelText("Commit Message").element();
    expect(getComputedStyle(field).fontSize).toBe("16px");
  });

  // Playwright's WebKit cannot be asked for forced colours.
  it.skipIf(server.browser !== "chromium")("has an edge where fills are dropped", async () => {
    const features = [{ name: "forced-colors", value: "active" }];
    await cdp().send("Emulation.setEmulatedMedia", { features });
    try {
      show({ stand: failedWith(hookFailed("lint failed")) });
      for (const one of [ship.element(), output.element(), copyButton.element()])
        expect(getComputedStyle(one).borderTopWidth).toBe("1px");
    } finally {
      await cdp().send("Emulation.setEmulatedMedia", { features: [] });
    }
  });
});
