// SessionCard's actions menu in real Chromium and WebKit (vitest.config.ts,
// project `browser`). The jsdom suite runs it against a popover shim; here
// the engine owns the top layer, the queued `toggle` event that moves focus
// to the first item, light dismiss and the focus return. ModelSelector's twin
// already covers the generic popover contract; this one proves the menu's
// own: first-item focus on open, the roving keys, Tab closing it, Escape
// returning focus to the trigger, and the right-click path through
// `showPopover({ source })` (open where a right-button press does not
// light-dismiss an open popover; where it does, a separate case pins the
// defect named in the note on that case).
//
// No layout assertions: the anchored placement is Tailwind utilities, and the
// browser project loads no CSS plugins, so they would be inert here.
// `#lib/tauri` is mocked in spy mode, not with an `importOriginal` factory:
// it sits in an import cycle (`#lib/transport` → `#lib/event-bus` →
// `#lib/tauri`), and the browser mocker's `importOriginal` never settles on it.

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
          onExport={vi.fn()}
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

// The card formats its time with Temporal, which an engine may lack (the app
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

/**
 * Where the card's right-click menu flashes and closes (the open defect):
 * `contextmenu` arrives on the press, the card opens the menu from it, and
 * the same press then light-dismisses the menu. WebKit takes this branch;
 * Chromium does not (it keeps the menu open whether it opened on the press,
 * on Linux, or on the release, on Windows).
 */
const RIGHT_CLICK_MENU_FLASHES = CONTEXTMENU_ON_PRESS && RIGHT_PRESS_LIGHT_DISMISSES;

const trigger = () => page.getByRole("button", { name: 'Actions For Session "Test Session"' });
/** The menu, open or not: a closed popover is outside the accessibility tree. */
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

    await expect.element(item("Export As JSON")).toHaveFocus();
  });

  it("moves focus with the arrow keys, Home and End", async () => {
    mount();
    await openFromKeyboard();
    await expect.element(item("Export As JSON")).toHaveFocus();

    await userEvent.keyboard("{ArrowDown}");
    await expect.element(item("Save As Template")).toHaveFocus();
    await userEvent.keyboard("{End}");
    await expect.element(item("Delete Session")).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(item("Export As JSON")).toHaveFocus();
    await userEvent.keyboard("{ArrowUp}");
    await expect.element(item("Delete Session")).toHaveFocus();
    await userEvent.keyboard("{Home}");
    await expect.element(item("Export As JSON")).toHaveFocus();
  });

  it("closes on Tab", async () => {
    mount();
    await openFromKeyboard();
    await expect.element(item("Export As JSON")).toHaveFocus();

    await userEvent.keyboard("{Tab}");

    await expect.element(menu()).not.toBeVisible();
  });

  it("closes on Escape and returns focus to the trigger", async () => {
    mount();
    await openFromKeyboard();
    await expect.element(item("Export As JSON")).toHaveFocus();

    await userEvent.keyboard("{Escape}");

    await expect.element(menu()).not.toBeVisible();
    await expect.element(trigger()).toHaveFocus();
  });

  it("closes on a click outside it", async () => {
    mount();
    await openFromKeyboard();

    // The target is not focusable, so only the popover's light dismiss can close the menu.
    await userEvent.click(page.getByText("Elsewhere"));

    await expect.element(menu()).not.toBeVisible();
  });

  it(`delivers contextmenu ${CONTEXTMENU_ON_PRESS ? "on the press" : "on the release"} of a right-click here`, async () => {
    mount();
    const card = page.getByRole("button", { name: /^Test Session/ });
    const buttonsAtContextMenu: number[] = [];
    const listening = new AbortController();
    onTestFinished(() => listening.abort());
    document.addEventListener("contextmenu", (event) => buttonsAtContextMenu.push(event.buttons), {
      signal: listening.signal,
    });

    await userEvent.click(card, { button: "right" });

    expect(buttonsAtContextMenu).toEqual([CONTEXTMENU_ON_PRESS ? 2 : 0]);
  });

  // A scratch popover, no product component: the light-dismiss rule the
  // right-click cases below depend on, as this engine applies it.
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

  // Product defect (open), measured on 2026-12-02: in WebKit on Windows and
  // Linux (the engine of WKWebView and WebKitGTK), contextmenu arrives on
  // the press, `onContextMenu` calls showPopover(), and the same press then
  // light-dismisses the menu before the button is released, so it flashes
  // and closes. Chromium on Windows and Linux keeps it open, so there this
  // is a plain passing case; macOS is unmeasured. GraphContextMenu opens
  // its menu in a task after `pointerup` (`openOnRelease`); SessionCard does
  // not. Drop `fails`, and the signature case after this one, once it does.
  (RIGHT_CLICK_MENU_FLASHES ? it.fails : it)(
    "opens the same menu on a right-click on the card, focusing its first item",
    async () => {
      mount();

      await userEvent.click(page.getByRole("button", { name: /^Test Session/ }), {
        button: "right",
      });

      // A short wait: where the defect closes the menu, the default one only
      // delays the expected failure.
      await expect.element(menu(), { timeout: 1000 }).toBeVisible();
      await expect.element(item("Export As JSON")).toHaveFocus();
    },
  );

  // `it.fails` above passes on any failure, so where it applies it cannot
  // tell the defect from a right-click that never reaches showPopover().
  // This pins the defect's own signature: the menu opens, then closes before
  // `pointerup`. It fails if the handler is lost, and when the defect is
  // fixed. `beforetoggle` fires synchronously on each change; queued
  // `toggle` events coalesce, so an open and a close before the task runs
  // would arrive as one.
  it.runIf(RIGHT_CLICK_MENU_FLASHES)(
    "opens the menu on the press of a right-click on the card and light-dismisses it in the same press (the open defect)",
    async () => {
      mount();
      const sequence: string[] = [];
      const listening = new AbortController();
      onTestFinished(() => listening.abort());
      const { signal } = listening;
      menu()
        .element()
        .addEventListener(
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

      await userEvent.click(page.getByRole("button", { name: /^Test Session/ }), {
        button: "right",
      });

      await expect.poll(() => sequence).toEqual(["open", "closed", "pointerup"]);
    },
  );
});
