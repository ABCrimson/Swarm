import { expect, SIDEBAR_PAGES, test } from "./fixtures.ts";

// ── Navigation ────────────────────────────────────────
//
// Frontend-shell coverage only: this suite runs the Vite app (the dev
// server locally, the production preview build in CI; see
// playwright.config.ts) with NO Tauri backend (`isTauri()` is false,
// `invoke()` degrades gracefully — see `src/lib/tauri.ts`). It exercises
// routing, the sidebar, and backend-free empty states. It does NOT and
// cannot exercise worker spawn/PTY/real IPC — see `docs/e2e.md` for the
// documented boundary and the tauri-driver roadmap for closing it.

// Pages the command palette also navigates to (a sync, untransitioned
// page change, which must still render <main>).
const PALETTE_PAGES = [
  { command: "Go To Tools", heading: "Tools" },
  { command: "Go To Logs", heading: "Logs" },
  { command: "Go To Workspace", heading: "Workspace" },
] as const;

test.describe("Navigation", () => {
  test("loads the dashboard inside the app shell's landmarks", async ({ app, page }) => {
    await expect(page).toHaveTitle("Swarm");
    const banner = page.getByRole("banner");
    await expect(banner).toContainText("Swarm");
    // The app name is not a heading: every page renders its own <h1>.
    await expect(banner.getByRole("heading")).toHaveCount(0);
    await expect(app.nav).toBeVisible();
    await expect(page.getByRole("contentinfo")).toBeVisible();
    await expect(app.heading("Dashboard")).toBeVisible();
  });

  test("sidebar exposes an accessible nav landmark with every top-level page", async ({ app }) => {
    await expect(app.nav).toBeVisible();
    // Every page as a button, in sidebar order.
    await expect(app.nav).toMatchAriaSnapshot(
      SIDEBAR_PAGES.map((name) => `- button "${name}"`).join("\n"),
    );
  });

  test("clicking each sidebar item navigates to the corresponding page", async ({ app }) => {
    for (const name of SIDEBAR_PAGES) {
      if (name === "Threads") continue;
      await app.goTo(name);
      await expect(app.nav.getByRole("button", { name })).toHaveAttribute("aria-current", "page");
    }
  });

  test("Threads takes the place of the whole frame, and leads back to the same page", async ({
    app,
    page,
  }) => {
    // What the browser paints its own bars with, beside the ground of the page they stand over.
    const bars = () =>
      page.evaluate(() => {
        const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
        const asked = new Option().style;
        asked.color = meta?.content ?? "";
        const ground = getComputedStyle(document.documentElement).getPropertyValue("--color-void");
        const drawn = new Option().style;
        drawn.color = ground;
        return [asked.color, drawn.color];
      });
    const classic = ["oklch(0.188 0.004 230)", "oklch(0.188 0.004 230)"];
    expect(await bars()).toEqual(classic);
    await app.goTo("Logs");
    await app.nav.getByRole("button", { name: "Threads" }).click();
    const rail = page.getByRole("navigation", { name: "Threads" });
    await expect(rail).toBeVisible();
    await expect(app.nav).toBeHidden();
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await expect(page.locator("html")).toHaveAttribute("data-theme", colorScheme);
      const [asked, drawn] = await bars();
      expect(asked).toBe(drawn);
      expect(asked).toContain(colorScheme === "light" ? "0.968" : "0.188");
    }
    // A press never leaves the focus on the page's body.
    await expect(rail.getByRole("button").first()).toBeFocused();
    await rail.getByRole("button", { name: "Classic View" }).click();
    await expect(app.heading("Logs")).toBeVisible();
    await expect(page.locator("html")).not.toHaveAttribute("data-theme");
    expect(await bars()).toEqual(classic);
    await expect(app.nav.getByRole("button", { name: "Logs" })).toBeFocused();
  });

  test("the classic view comes back whole, without its entrance", async ({ app, page }) => {
    // The specs run with reduced motion, which has no entrance.
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await app.nav.getByRole("button", { name: "Threads" }).click();
    const rail = page.getByRole("navigation", { name: "Threads" });
    const back = rail.getByRole("button", { name: "Classic View" });
    await expect(back).toBeVisible();
    const least = await back.evaluate(async (button: HTMLButtonElement) => {
      const area = document.querySelector("#main-content");
      if (area === null) throw new Error("No page area");
      button.click();
      const seen: number[] = [];
      while (seen.length < 10) {
        await new Promise(requestAnimationFrame);
        if (area.checkVisibility()) seen.push(Number(getComputedStyle(area).opacity));
      }
      return Math.min(...seen);
    });
    expect(least).toBe(1);
  });

  test("a reload opens the frame that was open, and never shows the other one on the way", async ({
    app,
    page,
  }) => {
    await page.addInitScript(() => {
      const seen = new Set<string>();
      Object.assign(window, { seen });
      const look = (): void => {
        for (const nav of document.querySelectorAll("nav")) {
          if (nav.checkVisibility()) seen.add(nav.getAttribute("aria-label") ?? "");
        }
        requestAnimationFrame(look);
      };
      look();
    });
    const seen = () => page.evaluate(() => [...Reflect.get(window, "seen")]);
    await app.nav.getByRole("button", { name: "Threads" }).click();
    const rail = page.getByRole("navigation", { name: "Threads" });
    await expect(rail).toBeVisible();
    await page.reload();
    await expect(rail).toBeVisible();
    // What is hidden is drawn after what is on screen.
    const pages = page.locator('nav[aria-label="Page Navigation"]');
    await expect(pages).toBeAttached();
    await expect(pages).toBeHidden();
    expect(await seen()).toEqual(["Threads"]);

    await rail.getByRole("button", { name: "Classic View" }).click();
    await expect(app.heading("Dashboard")).toBeVisible();
    await expect(app.nav.getByRole("button", { name: "Dashboard" })).toBeFocused();
    await page.reload();
    await app.waitUntilReady();
    await expect(rail).toHaveCount(0);
    expect(await seen()).toEqual(["Page Navigation"]);
  });

  test("the palette leads into the threads and on to a page beside them, and the focus follows", async ({
    app,
    page,
  }) => {
    await app.goTo("Logs");
    let palette = await app.openPalette();
    await palette.getByRole("option", { name: "Go To Threads" }).click();
    const rail = page.getByRole("navigation", { name: "Threads" });
    await expect(rail.getByRole("button").first()).toBeFocused();

    palette = await app.openPalette();
    await expect(palette.getByRole("option", { name: /^Go To / })).toHaveCount(0);
    await palette.getByRole("option", { name: "Open Diagnostics" }).click();
    const title = page
      .locator("[data-view]")
      .getByRole("heading", { level: 1, name: "Diagnostics" });
    await expect(title).toBeFocused();
    await expect(rail).toBeVisible();
  });

  test("arrow keys move focus between sidebar nav items", async ({ app, page }) => {
    const buttons = app.nav.getByRole("button");

    await buttons.first().focus();
    await expect(buttons.first()).toBeFocused();

    await page.keyboard.press("ArrowDown");
    await expect(buttons.nth(1)).toBeFocused();

    await page.keyboard.press("End");
    await expect(buttons.last()).toBeFocused();

    await page.keyboard.press("Home");
    await expect(buttons.first()).toBeFocused();

    await page.keyboard.press("ArrowUp");
    await expect(buttons.last()).toBeFocused();
  });

  for (const { command, heading } of PALETTE_PAGES) {
    test(`the command palette navigates to "${heading}"`, async ({ app }) => {
      const palette = await app.openPalette();
      await palette.getByRole("option", { name: command }).click();

      await expect(palette).toBeHidden();
      await expect(app.heading(heading)).toBeVisible();
      await expect(app.nav.getByRole("button", { name: heading })).toHaveAttribute(
        "aria-current",
        "page",
      );
    });
  }

  test("a visited page keeps its state when you navigate away and back", async ({ app, page }) => {
    // Settings keeps the threshold draft in component state: only a page
    // kept mounted while hidden still shows it.
    await app.goTo("Settings");
    await page.getByRole("button", { name: "Edit Thresholds" }).click();
    await page.getByRole("spinbutton", { name: "CPU Warning" }).fill("55");

    await app.goTo("Metrics");
    await app.goTo("Settings");

    await expect(page.getByRole("spinbutton", { name: "CPU Warning" })).toHaveValue("55");
  });

  test("Tab reaches the sidebar from any page", async ({ app }) => {
    await app.goTo("Logs");

    const tabStops = app.nav.locator('button[tabindex="0"]');
    await expect(tabStops).toHaveCount(1);
    await expect(tabStops).toHaveAccessibleName("Logs");
  });

  test("Workers page shows the empty state (graph view) when no workers exist", async ({
    app,
    page,
  }) => {
    await app.goTo("Workers");

    // Graph view is the default (see graphViewAtom's default in #store/ui).
    await expect(page.getByRole("tab", { name: "Graph" })).toHaveAttribute("aria-selected", "true");
    await expect(
      page
        .getByRole("tabpanel", { name: "Graph" })
        .getByText("No Workers Running", { exact: true }),
    ).toBeVisible();
  });

  test("Workers page shows the empty state (list view) when no workers exist", async ({
    app,
    page,
  }) => {
    await app.goTo("Workers");
    await page.getByRole("tab", { name: "List" }).click();

    await expect(
      page.getByRole("tabpanel", { name: "List" }).getByText("No Workers Running", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText("Spawn A Worker To See It Listed")).toBeVisible();
  });

  test("Sessions page shows the empty state when no sessions exist", async ({ app, page }) => {
    await app.goTo("Sessions");

    await expect(page.getByText("No Sessions Yet")).toBeVisible();
    await expect(page.getByText("A Session Keeps Threads Together Under A Name")).toBeVisible();
  });
});
