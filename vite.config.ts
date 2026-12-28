import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import type { PluginOption, UserConfig } from "vite";
import { defineConfig } from "vite";
import pkg from "./package.json" with { type: "json" };

/**
 * The React Compiler runs as the Oxc port: `react({ compiler: true })`
 * does the compiler, TypeScript stripping, JSX and Fast Refresh in one
 * Rust pass through `oxc-transform-react`. Its loader prefers the
 * prebuilt N-API binding and falls back to the WASI build
 * (`@oxc-transform-react/binding-wasm32-wasip1`, a devDependency) when
 * the native one cannot load — e.g. Windows Smart App Control refusing
 * it ("An Application Control policy has blocked this file").
 * `NAPI_RS_FORCE_WASI=true pnpm check:compiler` exercises that path on
 * any host; `pnpm check:compiler` fails the build when the key UI
 * components ship uncompiled either way. The dev server also surfaces
 * the compiler's recoverable bail-out diagnostics (`reportDiagnostics`).
 */
const reactWithCompiler = (dev: boolean): PluginOption[] =>
  react({ compiler: dev ? { reportDiagnostics: true } : true });

// `#components/*`, `#lib/*`, … resolve through package.json `imports` —
// Vite, Vitest and TypeScript all read that map natively, so there is no
// `resolve.alias` block to keep in sync.
export default defineConfig(async ({ mode, command }): Promise<UserConfig> => {
  const { SWARM_BUNDLED_DEV, TAURI_ENV_DEBUG } = process.env;
  const analyzePlugins: PluginOption[] = [];
  if (mode === "analyze") {
    const { visualizer } = await import("rollup-plugin-visualizer");
    analyzePlugins.push(
      visualizer({
        open: true,
        filename: "dist/bundle-stats.html",
        gzipSize: true,
      }),
    );
  }

  return {
    // Keep the terminal history visible: `tauri dev` prints Rust build output alongside Vite's.
    clearScreen: false,
    plugins: [...reactWithCompiler(command === "serve"), tailwindcss(), ...analyzePlugins],

    define: {
      __APP_VERSION__: JSON.stringify(pkg.version),
      // Selects `wsTransport` at build time for `pnpm build:web`
      // (`--mode web`); every other mode sets it to "tauri", so
      // `#lib/transport` constructs no `WsTransport` and `transport` is `tauriTransport`.
      __SWARM_TRANSPORT__: JSON.stringify(mode === "web" ? "ws" : "tauri"),
    },

    build: {
      // tauri-codegen embeds every file in `dist/` in the executable, and a
      // release webview has no inspector to read a map. The web build and
      // Tauri debug builds keep theirs; `pnpm build --sourcemap` turns them
      // back on for the rest.
      sourcemap: mode === "web" || TAURI_ENV_DEBUG === "true",
      // Tauri renders in WebView2 (Chromium) on Windows, WKWebView on macOS (the system WebKit, updated with the OS or a standalone Safari update) and WebKitGTK on Linux (follows the distro). No syntax downleveling (target esnext), so the floor is set by the APIs the code calls unguarded: Safari/WebKit 18.4 (iterator helpers, Error.isError, RegExp.escape, JSON.rawJSON). macOS 15.4 is the oldest macOS that guarantees it (Safari 18.4 also installs on 13/14, but Info.plist can only require an OS version), and `bundle.macOS.minimumSystemVersion` in tauri.conf.json enforces it. On Windows the floor is Chromium 136 (`RegExp.escape`), which `bundle.windows.minimumWebview2Version` makes both installers try to reach by updating WebView2 (under NSIS a machine without an EdgeUpdate registry path, or a failed update the user ignores, keeps the old runtime; the MSI fails its install when the update fails). Temporal, missing in Safari/WKWebView before 27.3, WebKitGTK before 2.54 and WebView2 before 144, is polyfilled at boot (src/boot.ts).
      // `build:web`'s target is any modern evergreen browser, close enough not to warrant a second target.
      target: "esnext",
      // `build:web` writes to a separate directory so it never collides
      // with (or gets clobbered by) the Tauri bundle's own `dist/` —
      // `swarmd --serve-ui dist-web` points at this one.
      outDir: mode === "web" ? "dist-web" : "dist",
      modulePreload: { polyfill: false },
      // Fonts always stay files: both CSPs say `font-src 'self'`, which blocks
      // the `data:` URI Vite would make of a font under 4 KiB. Every other
      // asset follows Vite's default.
      assetsInlineLimit: (file) => (file.endsWith(".woff2") ? false : undefined),
      // Writes Vite's license summary to `THIRD-PARTY-LICENSES.md` at the
      // root of the output directory: each npm package with code in a JS
      // chunk, the `license` field of its package.json and the text of the
      // first LICENSE, LICENCE or COPYING file in its directory. CSS-only
      // packages (Tailwind) and the Rust crates are not in it. The default
      // `.vite/license.md` would be a hidden path, which `swarmd --serve-ui`
      // answers with a 404.
      license: { fileName: "THIRD-PARTY-LICENSES.md" },
      rolldownOptions: {
        output: {
          // Rolldown's codeSplitting groups define the vendor chunks and one
          // of the app's own. A group also takes its modules' dependencies
          // unless it says otherwise, and at equal priority the first match
          // wins. So `state` and `d3-shared` come before `graph`: otherwise it
          // takes zustand's core and the d3 modules recharts shares, and every
          // page loads it.
          codeSplitting: {
            groups: [
              { name: "react-vendor", test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/ },
              { name: "state", test: /node_modules[\\/](zustand|immer|jotai)[\\/]/ },
              { name: "d3-shared", test: /node_modules[\\/]d3-(color|interpolate)[\\/]/ },
              { name: "graph", test: /node_modules[\\/](@xyflow|elkjs)[\\/]/ },
              { name: "terminal", test: /node_modules[\\/]@xterm[\\/]/ },
              { name: "charts", test: /node_modules[\\/](recharts|d3-[a-z-]+)[\\/]/ },
              // The first screen loads them all. The threads and the pages load
              // some of them, which would make each of those a file of its own there.
              {
                name: "live",
                test: /[\\/]src[\\/](store[\\/](agent-sessions|ai|logs|message-history|system|worker-agents|workers)|lib[\\/](ansi|format|memory|metrics-aggregation|project-root|tool-approvals)|hooks[\\/]use(Navigate|RequestKill|WaitingWorkers))\.ts$/,
                includeDependenciesRecursively: false,
              },
            ],
          },
        },
      },
    },

    optimizeDeps: {
      // useElkLayout imports only the thin elk-api driver; the layout engine
      // runs in src/workers/elk.worker.ts. The dep scanner never crawls worker
      // entries, so without the explicit elk-worker entry a cold dev server
      // discovers it on first graph render and force-reloads every open page.
      include: ["elkjs/lib/elk-api.js", "elkjs/lib/elk-worker.js"],
    },

    worker: {
      format: "es",
    },

    // `SWARM_BUNDLED_DEV=1 pnpm dev` serves the client from one Rolldown
    // bundle instead of unbundled modules (Vite's experimental full-bundle
    // dev mode; HMR boundaries are computed in the browser, so an accept in
    // a dead branch reloads the page). Opt-in because it is experimental. On
    // 2026-12-01 (Vite 8.4.0) a cold start, from spawning the dev server to
    // the first page heading in Chromium, took a median 2177 ms bundled against
    // 2496 ms unbundled, three runs each.
    experimental: {
      bundledDev: SWARM_BUNDLED_DEV === "1",
    },

    server: {
      port: 1420,
      strictPort: true,
      // boot.ts loads the app through `import("./main.tsx")` and PageHost
      // and FullView lazy-load every page and App the thread shell; unbundled dev (the default) pre-transforms only static imports, so a
      // cold server would transform each of these on first request. Pages are
      // named one by one: a `*.tsx` glob also matches the colocated
      // `*.test.tsx` files and pulls vitest and Testing Library into the dev
      // dep optimizer, which re-bundles and reloads the page.
      warmup: {
        clientFiles: [
          "./src/main.tsx",
          "./src/pages/Dashboard.tsx",
          "./src/pages/Workers.tsx",
          "./src/pages/Recorder.tsx",
          "./src/pages/Sessions.tsx",
          "./src/pages/Metrics.tsx",
          "./src/pages/Diagnostics.tsx",
          "./src/pages/Swarm.tsx",
          "./src/pages/Logs.tsx",
          "./src/pages/Tools.tsx",
          "./src/pages/Workspace.tsx",
          "./src/pages/Settings.tsx",
          "./src/components/shell/ThreadShell.tsx",
        ],
      },
      watch: {
        // Vite already ignores .git, node_modules, test-results and its cache
        // dir. Cargo's target/ may live under src-tauri/ or at the repo root.
        // .repos/ (the reference checkouts), coverage/, playwright-report/ and
        // dist-site/ are generated or read-only trees the app never imports.
        ignored: [
          "**/src-tauri/**",
          "**/crates/**",
          "**/target/**",
          "**/dist/**",
          "**/dist-web/**",
          "**/dist-site/**",
          "**/.repos/**",
          "**/coverage/**",
          "**/playwright-report/**",
        ],
      },
    },
  };
});
