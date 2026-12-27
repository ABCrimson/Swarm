import { test as base, expect, type Locator, type Page } from "@playwright/test";

/** Pages in the sidebar's "Page Navigation" landmark, in sidebar order (NAV_ITEMS in Sidebar.tsx). */
export const SIDEBAR_PAGES = [
  "Dashboard",
  "Workers",
  "Recorder",
  "Sessions",
  "Metrics",
  "Logs",
  "Tools",
  "Workspace",
  "Settings",
  "Threads",
] as const;
/** Every page of the classic view: Threads is a frame of its own and has no heading in its `<main>`. */
export type SidebarPage = Exclude<(typeof SIDEBAR_PAGES)[number], "Threads">;

/**
 * The frontend shell as the specs drive it: landmarks, navigation and the
 * command palette, plus the one readiness rule every spec relies on.
 */
export class SwarmApp {
  readonly page: Page;
  readonly nav: Locator;
  readonly main: Locator;
  readonly palette: Locator;

  constructor(page: Page) {
    this.page = page;
    this.nav = page.getByRole("navigation", { name: "Page Navigation" });
    this.main = page.getByRole("main");
    this.palette = page.getByRole("dialog", { name: "SWARM Command Palette" });
  }

  /** The current page's own `<h1>`, inside `<main>` (the page area). */
  heading(name?: string): Locator {
    return this.main.getByRole("heading", { level: 1, ...(name ? { name } : {}) });
  }

  /** Loads the app and waits until it takes input ({@link waitUntilReady}). */
  async open(): Promise<void> {
    await this.page.goto("/");
    await this.waitUntilReady();
  }

  /**
   * The app-ready signal. The shell's global shortcuts attach their
   * `keydown` listeners in effects of its first commit: Ctrl+K in
   * CommandPalette's layout effect, the dev-only performance-overlay
   * toggle in a passive effect. A key pressed before then is silently
   * lost. Pages are lazy chunks, so a page `<h1>` inside `<main>` only
   * renders in a later commit, and React flushes the shell's pending
   * effects before it renders anything else. The macrotask barrier then
   * covers the one other ordering (page and shell committing together)
   * by letting React's already-queued passive-effect flush (a scheduler
   * task posted at commit time) run before any input arrives. It is a
   * yield, not a sleep: nothing waits on the clock.
   */
  async waitUntilReady(): Promise<void> {
    await expect(this.heading()).toBeVisible();
    await this.page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve)));
  }

  /** Navigates through the sidebar and waits for the page's heading. */
  async goTo(name: SidebarPage): Promise<void> {
    await this.nav.getByRole("button", { name }).click();
    await expect(this.heading(name)).toBeVisible();
  }

  /** Opens the command palette with its default shortcut. */
  async openPalette(): Promise<Locator> {
    await this.page.keyboard.press("ControlOrMeta+k");
    await expect(this.palette).toBeVisible();
    return this.palette;
  }
}

/**
 * `test` with two fixtures:
 *
 * - `pageErrors` is automatic: every spec records the page's uncaught errors
 *   and fails at teardown if any is left after `allowedPageErrors`. A spec
 *   that provokes an error on purpose declares it with
 *   `test.use({ allowedPageErrors: [/message/] })`. An event that the app
 *   refuses because its payload is not a real one counts as an error, too: a
 *   spec that emits it would test nothing.
 * - `app` has already opened the app and waited for it to be ready, so no
 *   spec presses a key into a half-mounted shell.
 */
export const test = base.extend<{
  app: SwarmApp;
  allowedPageErrors: RegExp[];
  pageErrors: Error[];
}>({
  allowedPageErrors: [[], { option: true }],
  pageErrors: [
    async ({ page, allowedPageErrors }, use) => {
      const errors: Error[] = [];
      page.on("pageerror", (error) => errors.push(error));
      page.on("console", (message) => {
        if (message.text().startsWith("event-bus: invalid")) errors.push(new Error(message.text()));
      });
      await use(errors);
      const unexpected = errors.filter((error) =>
        allowedPageErrors.every((pattern) => !pattern.test(error.message)),
      );
      expect(unexpected, "Uncaught page errors").toEqual([]);
    },
    { auto: true },
  ],
  app: async ({ page }, use) => {
    const app = new SwarmApp(page);
    await app.open();
    await use(app);
  },
});

export { expect };
