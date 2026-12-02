import { defineConfig, devices } from "@playwright/test";

const { CI } = process.env;
const ci = !!CI;

/**
 * CI tests what ships: the production bundles (Rolldown, the React
 * Compiler, minification) served by `vite preview`. Local runs reuse the
 * dev servers for fast iteration; `CI=1 pnpm test:e2e` reproduces the CI
 * setup.
 *
 * Two bundles, two servers. The desktop bundle (Tauri IPC) is on Tauri's
 * devUrl port locally and 4173 in CI. The `pnpm build:web` bundle that
 * `swarmd --serve-ui` serves (`--mode web`: `wsTransport`, written to
 * `dist-web`) is on 4174; its specs route `/ws` to a stand-in daemon
 * (`e2e/swarmd-ws.ts`), so nothing listens there but Vite. The web
 * bundle's servers run with `--mode web` in CI too: Vite refuses a second
 * dev or preview server with the same root, config file and mode while one
 * runs, and the desktop preview already holds mode `production`.
 */
const server = ci
  ? {
      command: "pnpm exec vite build && pnpm exec vite preview --port 4173 --strictPort",
      url: "http://localhost:4173",
    }
  : { command: "pnpm dev", url: "http://localhost:1420" };
const webServer = ci
  ? {
      command:
        "pnpm exec vite build --mode web && pnpm exec vite preview --mode web --outDir dist-web --port 4174 --strictPort",
      url: "http://localhost:4174",
    }
  : { command: "pnpm exec vite --mode web --port 4174 --strictPort", url: "http://localhost:4174" };

/** The specs for the `swarmd --serve-ui` bundle; every other spec drives the desktop bundle. */
const SERVE_UI_SPECS = /serve-ui\.spec\.ts$/;

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  forbidOnly: ci,
  // Retries only classify: a test that needs one is reported as flaky and,
  // with failOnFlakyTests, fails the run instead of passing silently. The
  // retry's trace is kept for diagnosis.
  retries: ci ? 2 : 0,
  failOnFlakyTests: ci,
  reporter: ci ? [["github"], ["html", { open: "never" }]] : "html",
  use: {
    trace: {
      mode: "on-first-retry",
      snapshots: { dom: true, aria: true, screen: true },
    },
    // The shell runs motion animations; settle them instantly for deterministic assertions.
    reducedMotion: "reduce",
  },
  // `chromium` and `web` run by default. WebKit (the engine behind WKWebView
  // and WebKitGTK) runs with `--project=webkit --project=web-webkit`, which
  // CI's e2e job adds, and Firefox with `--project=firefox`. docs/e2e.md
  // records what passes on each engine.
  projects: [
    {
      name: "chromium",
      testIgnore: SERVE_UI_SPECS,
      use: { ...devices["Desktop Chrome"], baseURL: server.url },
    },
    {
      name: "webkit",
      testIgnore: SERVE_UI_SPECS,
      use: { ...devices["Desktop Safari"], baseURL: server.url },
      default: false,
    },
    {
      name: "firefox",
      testIgnore: SERVE_UI_SPECS,
      use: { ...devices["Desktop Firefox"], baseURL: server.url },
      default: false,
    },
    {
      name: "web",
      testMatch: SERVE_UI_SPECS,
      use: { ...devices["Desktop Chrome"], baseURL: webServer.url },
    },
    {
      name: "web-webkit",
      testMatch: SERVE_UI_SPECS,
      use: { ...devices["Desktop Safari"], baseURL: webServer.url },
      default: false,
    },
  ],
  // Both servers start for every run, whichever projects it selects.
  webServer: [server, webServer].map((entry) => ({
    ...entry,
    reuseExistingServer: !ci,
    // CI includes the production build.
    timeout: ci ? 180_000 : 60_000,
  })),
});
