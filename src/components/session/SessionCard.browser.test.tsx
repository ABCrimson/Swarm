// The menu of a session's line in real Chromium and WebKit (vitest.config.ts,
// project `browser`). The jsdom suite runs it against a popover shim; here
// the engine owns the top layer, light dismiss and the focus return. The menu
// is the shared `Menu`; this suite proves what the line makes of it:
// first-item focus on open, the roving keys, Tab closing it, Escape returning
// focus to the trigger, and the right-click path, which opens the menu only
// once the right button is released (`openContextMenu` in
// `#lib/context-menu`), so the press cannot light-dismiss it, and which
// focuses the first item again when the menu is already open.
//
// `#lib/tauri` is mocked in spy mode: every export keeps its real
// implementation until a case stubs it.

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { page, server, userEvent } from "vitest/browser";
import { SessionCard } from "#components/session/SessionCard";
import { ensureTemporal } from "#lib/polyfills";
import { hasCapability } from "#lib/tauri";

vi.mock(import("#lib/tauri"), { spy: true });

let root: Root | undefined;
let host: HTMLElement | undefined;

function mount(): void {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const mounted = root;
  flushSync(() => {
    mounted.render(
      <>
        <SessionCard
          session={{
            id: "0f0e0d0c-0b0a-4908-8706-050403020100",
            name: "Test Session",
            workerIds: [],
            createdAt: "2026-01-15T10:30:00.000Z",
            updatedAt: "2026-01-15T10:30:00.000Z",
          }}
          isActive={false}
          onActivate={vi.fn()}
          onSnapshot={vi.fn()}
          onExportMarkdown={vi.fn()}
          onExportJson={vi.fn()}
          onCreateTemplate={vi.fn()}
          onDelete={vi.fn()}
        />
        <div style={{ position: "fixed", right: 0, bottom: 0, inlineSize: 40, blockSize: 40 }}>
          Elsewhere
        </div>
      </>,
    );
  });
}

// The line formats its time with Temporal, which an engine may lack (the app
// installs the same polyfill in src/boot.ts).
beforeAll(ensureTemporal);

beforeEach(() => {
  // The desktop build: every menu item available.
  vi.mocked(hasCapability).mockReturnValue(true);
});

afterEach(() => {
  root?.unmount();
  host?.remove();
  root = undefined;
  host = undefined;
  vi.resetAllMocks();
});

/**
 * Whether this engine fires `contextmenu` on the press of a right-click
 * rather than on its release. Measured on 2026-12-02 under Playwright: on
 * the press in WebKit on Windows and Linux and in Chromium on Linux, on the
 * release in Chromium on Windows. macOS is unmeasured; the predicate assumes
 * the press there. The first right-click case pins it.
 */
const CONTEXTMENU_ON_PRESS = server.browser === "webkit" || server.platform !== "win32";

/**
 * Whether a right-button press outside an open `popover="auto"`
 * light-dismisses it. Measured on 2026-12-02 under Playwright: WebKit on
 * Windows and Linux closes it during the press, after `contextmenu` and
 * before `pointerup`; Chromium on Windows and Linux closes it on neither the
 * press nor the release of a right or middle button, only on a primary
 * click. macOS is unmeasured. The second right-click case pins it.
 */
const RIGHT_PRESS_LIGHT_DISMISSES = server.browser === "webkit";

const trigger = () => page.getByRole("button", { name: 'Actions For Session "Test Session"' });
/** The menu, which is there while it is asked for. */
const menu = () =>
  page.getByRole("menu", { name: 'Actions For Session "Test Session"', includeHidden: true });
const item = (name: string) => page.getByRole("menuitem", { name });

/** Opens the menu from the keyboard, as WebKit does not focus a button on a mouse click. */
async function openFromKeyboard(): Promise<void> {
  trigger().element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(menu()).toBeVisible();
}

describe("SessionCard actions menu (real browser)", () => {
  it("opens from the keyboard with focus on its first item", async () => {
    mount();

    await openFromKeyboard();

    await expect.element(item("Use This Session")).toHaveFocus();
  });

  it("moves focus with the arrow keys, Home and End", async () => {
    mount();
    await openFromKeyboard();
    await expect.element(item("Use This Session")).toHaveFocus();

    await userEvent.keyboard("{ArrowDown}");
    await expect.element(item("Take A Snapshot")).toHaveFocus();
    await userEvent.keyboard("{End}");
    await expect.element(item("Delete This Session")).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(item("Use This Session")).toHaveFocus();
    await userEvent.keyboard("{ArrowUp}");
    await expect.element(item("Delete This Session")).toHaveFocus();
    await userEvent.keyboard("{Home}");
    await expect.element(item("Use This Session")).toHaveFocus();
  });

  it("closes on Tab", async () => {
    mount();
    await openFromKeyboard();
    await expect.element(item("Use This Session")).toHaveFocus();

    await userEvent.keyboard("{Tab}");

    await expect.element(menu()).not.toBeInTheDocument();
  });

  it("closes on Escape and returns focus to the trigger", async () => {
    mount();
    await openFromKeyboard();
    await expect.element(item("Use This Session")).toHaveFocus();

    await userEvent.keyboard("{Escape}");

    await expect.element(menu()).not.toBeInTheDocument();
    await expect.element(trigger()).toHaveFocus();
  });

  it("closes on a click outside it", async () => {
    mount();
    await openFromKeyboard();

    // The target is not focusable, so only the popover's light dismiss can close the menu.
    await userEvent.click(page.getByText("Elsewhere"));

    await expect.element(menu()).not.toBeInTheDocument();
  });

  it(`delivers contextmenu ${CONTEXTMENU_ON_PRESS ? "on the press" : "on the release"} of a right-click here`, async () => {
    mount();
    const card = page.getByRole("button", { name: /^\d\d:\d\d ?Test Session/ });
    const buttonsAtContextMenu: number[] = [];
    const listening = new AbortController();
    onTestFinished(() => listening.abort());
    document.addEventListener("contextmenu", (event) => buttonsAtContextMenu.push(event.buttons), {
      signal: listening.signal,
    });

    await userEvent.click(card, { button: "right" });

    expect(buttonsAtContextMenu).toEqual([CONTEXTMENU_ON_PRESS ? 2 : 0]);
  });

  // A scratch popover, no product component: the light-dismiss rule that
  // makes the card wait for the release before it opens the menu, as this
  // engine applies it.
  it(`${RIGHT_PRESS_LIGHT_DISMISSES ? "light-dismisses an open popover on the press" : "keeps an open popover open through the press and release"} of a right-click outside it here`, async () => {
    const popover = document.createElement("div");
    popover.popover = "auto";
    popover.textContent = "Scratch Popover";
    const outside = document.createElement("div");
    outside.textContent = "Outside";
    outside.style.cssText = "position: fixed; left: 0; top: 0; inline-size: 40px; block-size: 40px";
    document.body.append(popover, outside);
    onTestFinished(() => {
      popover.remove();
      outside.remove();
    });
    popover.showPopover();
    const sequence: string[] = [];
    const listening = new AbortController();
    onTestFinished(() => listening.abort());
    const { signal } = listening;
    popover.addEventListener(
      "beforetoggle",
      (event) => {
        if (event instanceof ToggleEvent) sequence.push(event.newState);
      },
      { signal },
    );
    document.addEventListener("pointerup", () => sequence.push("pointerup"), {
      capture: true,
      signal,
    });
    outside.addEventListener("contextmenu", (event) => event.preventDefault(), { signal });

    await userEvent.click(page.getByText("Outside"), { button: "right" });

    expect(sequence).toEqual(RIGHT_PRESS_LIGHT_DISMISSES ? ["closed", "pointerup"] : ["pointerup"]);
    expect(popover.matches(":popover-open")).toBe(!RIGHT_PRESS_LIGHT_DISMISSES);
  });

  // Every engine: the menu opens after the right button's release (where
  // `contextmenu` arrives on the press, the card waits for the release;
  // where it arrives on the release, the card opens at once) and nothing
  // closes it. `beforetoggle` fires synchronously on each change, so an open
  // and a close in the same press would both show here; queued `toggle`
  // events coalesce and would hide them.
  it("opens the same menu on a right-click on the card, after the release, focusing its first item", async () => {
    mount();
    const sequence: string[] = [];
    const listening = new AbortController();
    onTestFinished(() => listening.abort());
    const { signal } = listening;
    // On its way down: it does not bubble, and the menu is there only once it is asked for.
    document.addEventListener(
      "beforetoggle",
      (event) => {
        if (event instanceof ToggleEvent) sequence.push(event.newState);
      },
      { capture: true, signal },
    );
    document.addEventListener("pointerup", () => sequence.push("pointerup"), {
      capture: true,
      signal,
    });

    await userEvent.click(page.getByRole("button", { name: /^\d\d:\d\d ?Test Session/ }), {
      button: "right",
    });

    await expect.element(menu()).toBeVisible();
    await expect.element(item("Use This Session")).toHaveFocus();
    expect(sequence).toEqual(["pointerup", "open"]);
  });

  // A second right-click on the line while the menu is open: in Chromium the
  // press leaves it open and moves focus to the line, so the line opens
  // another. In WebKit the press closes the menu and the release reopens it.
  it("focuses the first item again on a second right-click on the card with the menu open", async () => {
    mount();
    const card = page.getByRole("button", { name: /^\d\d:\d\d ?Test Session/ });
    await userEvent.click(card, { button: "right" });
    await expect.element(item("Use This Session")).toHaveFocus();
    await userEvent.keyboard("{End}");
    await expect.element(item("Delete This Session")).toHaveFocus();

    await userEvent.click(card, { button: "right" });

    await expect.element(menu()).toBeVisible();
    await expect.element(item("Use This Session")).toHaveFocus();
  });

  // The keyboard's `contextmenu` carries no held button, so the card opens the
  // menu at once. Only Chromium raises `contextmenu` for these keys under
  // Playwright (measured on 2026-12-02: WebKit on Windows and Linux fires the
  // key events and no `contextmenu`); the jsdom suite pins the no-button
  // path for every engine.
  for (const [name, keys] of [
    ["the menu key", "{ContextMenu}"],
    ["Shift+F10", "{Shift>}{F10}{/Shift}"],
  ] as const) {
    it.runIf(server.browser === "chromium")(
      `opens the same menu on ${name} on the card, focusing its first item`,
      async () => {
        mount();
        page
          .getByRole("button", { name: /^\d\d:\d\d ?Test Session/ })
          .element()
          .focus();

        await userEvent.keyboard(keys);

        await expect.element(menu()).toBeVisible();
        await expect.element(item("Use This Session")).toHaveFocus();
      },
    );
  }
});
