import tailwindcss from "@tailwindcss/vite";
import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";
import pkg from "./package.json" with { type: "json" };

// `#components/*`, `#lib/*`, … resolve through package.json `imports`
// (see vite.config.ts) — no alias block here either.
//
// Deliberately no React plugin: both projects run on Vite's built-in Oxc
// JSX/TS transform WITHOUT the React Compiler, so they exercise plain
// component semantics. Compiler coverage is gated separately by
// `pnpm check:compiler` (scripts/check-react-compiler.ts). The browser
// project compiles Tailwind (`@tailwindcss/vite`), so a suite that imports
// `#test/browser-styles` can assert computed styles; the unit project has no
// plugins and `css: false`.
//
// Two projects share this file. `unit` runs every `*.test.{ts,tsx}` on jsdom
// (`pnpm test`, `pnpm test:coverage`). `browser` runs the
// `*.browser.test.tsx` suites in real Chromium and WebKit through Playwright
// (`pnpm test:browser`), for what jsdom cannot model: the popover top layer,
// light dismiss, focus and layout. WebKit stands in for WKWebView and
// WebKitGTK. The browser server takes Vitest's own port range (23315 and up),
// never Vite's 1420 or the e2e preview port.
export default defineConfig({
  // Mirrors vite.config.ts's `define` — components reading __APP_VERSION__
  // (e.g. Settings, Sidebar) need it defined to render under vitest/jsdom.
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  test: {
    // `pnpm test:coverage` (CI runs it on every push and PR) measures the
    // unit project only. The thresholds are a ratchet, not a target: the
    // measured floor, rounded down (2026-12-25, Vitest 5.2.0-beta.3: 94.31%
    // statements, 89.13% branches, 91.32% functions, 95.79% lines), so
    // coverage can only go up. Raise them whenever a change lifts the numbers.
    coverage: {
      provider: "v8",
      include: ["src/**/*.{ts,tsx}"],
      exclude: ["src/**/*.test.{ts,tsx}", "src/test/**", "src/workers/**", "src/vite-env.d.ts"],
      // Full table in the log, browsable report in coverage/index.html.
      reporter: ["text", "html"],
      thresholds: {
        statements: 94,
        branches: 89,
        functions: 91,
        lines: 95,
      },
    },
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          // No test uses a Vitest global (every file imports from "vitest"),
          // but @testing-library/react registers its `beforeAll` that sets
          // IS_REACT_ACT_ENVIRONMENT only when `beforeAll` exists on
          // globalThis. Without this switch React stops warning about updates
          // outside act(). Drop it only together with a setup-file
          // `beforeAll` that sets that flag.
          globals: true,
          environment: "jsdom",
          // Measured 2026-09-23 (Vitest 5.0.1): isolate:false failed 3–18 tests (shared module state);
          // vmThreads ran 6.6–8.6s vs forks 6.0–6.4s. Set explicitly so Vitest stops hinting at them.
          pool: "forks",
          isolate: true,
          setupFiles: ["./src/test/setup.ts"],
          // Tests are colocated with their source. Keep this explicit: Vitest's
          // default glob would also collect the Playwright e2e/*.spec.ts suites.
          include: ["src/**/*.test.{ts,tsx}"],
          exclude: ["src/**/*.browser.test.tsx"],
          // Before every test Vitest restores spied originals (restoreMocks),
          // global stubs (unstubGlobals) and env stubs (unstubEnvs), and
          // clears call history (clearMocks, default true).
          restoreMocks: true,
          unstubGlobals: true,
          unstubEnvs: true,
          css: false,
        },
      },
      {
        extends: true,
        // Vitest hands Vite's dependency optimizer every `*.browser.test.tsx`
        // as a scan entry, so a scan pre-bundles everything the suites import
        // before the first test runs. Vite keys the cached result
        // (node_modules/.vite/vitest/<sha1 of "browser">/deps) on the lockfile
        // and the config, not on those entries, so a cache written before a
        // suite gained an import is reused without a scan: the import is
        // found mid-run, Vite re-bundles and reloads the page, and the
        // reloaded suites fail on React hooks ("Cannot read properties of
        // null (reading 'useRef')"). `force` (marked experimental in Vite
        // 8.5's types) rescans and re-bundles on every run instead; re-check
        // it when Vite is bumped. If a run still prints "Vite unexpectedly
        // reloaded a test", the scanner missed an import (one it cannot
        // follow statically); neither Vitest nor Vite has a switch that fails
        // the run on that reload, so read the warning.
        optimizeDeps: {
          force: true,
          // The scan never enters src/workers/elk.worker.ts, and WorkerGraph's
          // legend case runs the real layout engine that worker imports.
          include: ["elkjs/lib/elk-worker.js"],
        },
        // Compiles a suite's stylesheet imports (`#test/browser-styles`) the
        // way vite.config.ts does for the app.
        plugins: [tailwindcss()],
        test: {
          name: "browser",
          include: ["src/**/*.browser.test.tsx"],
          // Vitest's default of 1 s is too short for the first drawn frame of a
          // suite: WebKit without a GPU on 4 cores took up to 0.87 s for it.
          expect: { poll: { timeout: 5_000 } },
          // No setup file: the Tauri mocks and jsdom polyfills are for jsdom,
          // and a browser suite renders against the real platform.
          browser: {
            enabled: true,
            headless: true,
            provider: playwright(),
            // Every instance inherits this; an instance may override it.
            viewport: { width: 1280, height: 800 },
            instances: [{ browser: "chromium" }, { browser: "webkit" }],
          },
        },
      },
    ],
  },
});
