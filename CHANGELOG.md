# Changelog

All notable changes to SWARM Orchestrator will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Conventional Commits](https://www.conventionalcommits.org/).

---

## [Unreleased]

### Breaking

- **The Linux AppImage needs glibc 2.44, so it runs on Ubuntu 26.10 or a distribution at least as new.** The Linux release leg builds in an Ubuntu 26.10 container instead of Ubuntu 22.04, and the AppImage bundles that image's libraries (the highest glibc symbol is referenced by `libjavascriptcoregtk-4.1.so.0`): it no longer runs on Debian 12 or 13 or on Ubuntu 22.04, 24.04 or 26.04 LTS, where it needed glibc 2.35. `swarmd` and the `swarm-desktop` binary still need only glibc 2.34. The `.deb` is built and tested on Ubuntu 26.10 and depends on the system's `libwebkit2gtk-4.1-0` and `libgtk-3-0` without a version, so dpkg installs it on an older distribution, where it is untested. An installed AppImage on an older distribution must not take the next update; install a new one from the release page only on a system new enough to run it. The release's "glibc floor of the Linux binaries" step measures the highest non-weak glibc version of `swarmd`, `swarm-desktop` and every library in the AppImage, and fails the release when one differs from its recorded floor in either direction ([Updater Keys: Linux](docs/updater-keys.md#linux-appimage-and-deb)).

### Added

- **Claude Code workers receive the repository's `AGENTS.md` and `CLAUDE.md`.** A Standard or Write-Enabled worker keeps `--setting-sources ""`; SWARM reads `<cwd>/AGENTS.md` and `<cwd>/CLAUDE.md` and sends them as the `initialize` request's `appendSystemPrompt`, a field the minimum CLI (2.1.318) and 2.1.333 both declare, so no command-line bytes grow and a dropped spawn leaves no file. Each file is cut at 32,768 bytes (Codex's default `project_doc_max_bytes`) with a marker line naming the kept and original bytes; a BOM is dropped and CRLF and lone CR become LF; `@` imports pass through as text and nothing else is opened; a symlink counts only when it resolves to a regular file inside the working directory; a read stops one byte past 1 MiB and times out after 5 s. Restricted workers and the probe receive neither file and open none. `crates/swarm-core/src/agent/instruction-budget.json` records the appended bytes per provider CLI (`claude-code` 15,635 for this repository, `codex` 0) and a test fails when a measured count differs from it. The spawn's log line carries per-file bytes, the total and the SHA-256 of the append (`sha2` `0.11.3`, a new direct pin with default features off); the event log gains nothing. Task-tool subagents of a Claude worker do not get the append. See [ADR-0038](docs/adr/0038-agent-provider-trust-model.md).
- **`swarmd --serve-ui` compresses what it serves.** tower-http's `CompressionLayer` encodes each response with the coding the request ranks highest of zstd and gzip, a `*` entry counting for both; a request that accepts neither, or ranks identity higher, gets the plain body, a request that refuses identity (`identity;q=0`, `*;q=0`) and accepts neither gets 406 Not Acceptable, and bodies under 32 bytes, images other than SVG and event streams are never compressed. `Vary: Accept-Encoding` and the security and cache headers are kept, and every `ETag` is weak, since one file's codings share it; `If-None-Match` revalidation still gets a 304.
- **The docs site carries share metadata and a 404 page, and prerenders its pages.** The index and every docs page carry canonical, Open Graph, Twitter card, theme-color and apple-touch-icon tags (`site/og.png`, `site/apple-touch-icon.png`); `dist-site/404.html` is a noindex page in the site chrome whose links point at `/Swarm/`; speculation rules prerender a docs link the pointer rests on, in Chromium (the CSP allows `'inline-speculation-rules'`); every scrollable code block and table is a focusable, named group (`role="group"` with an `aria-label`). The hand-copied fallback palette for browsers without `light-dark()` is gone.
- **The Windows installers ask for WebView2 136, and every installer carries its metadata.** `bundle.windows.minimumWebview2Version` is `136.0.0.0` (`RegExp.escape`), so both Windows installers update an older WebView2. The NSIS installer skips the update when the registry has no EdgeUpdate path; when an update fails it asks Abort, Retry or Ignore, and only Ignore installs over the old runtime, so the NSIS path has no hard floor. The MSI runs the update as a checked custom action, so a failed update fails the MSI install (macOS keeps `minimumSystemVersion` 15.4). `bundle` sets the publisher, homepage, copyright, the `DeveloperTool` category and a short and long description: the deb carries the homepage and both descriptions, the `.desktop` entry the category and short description, `Info.plist` the category and copyright, the rpm the homepage and both descriptions, both Windows installers the publisher and homepage, and the NSIS installer also the copyright.
- **The browser tab shows the SWARM icon, and each web bundle carries a license summary of its npm dependencies.** `index.html` links a 32 × 32 PNG icon and an apple-touch-icon, which Vite emits hashed under `/assets/` and `swarmd --serve-ui` serves as immutable images within the page's `img-src 'self'`. `vite build` writes Vite's license summary (`build.license`) to `THIRD-PARTY-LICENSES.md` at the root of `dist/` and `dist-web/`: each npm package with code in a JS chunk, with its declared license and the text of one license file; CSS-only packages and the Rust crates are not in it. `swarmd --serve-ui dist-web` serves it at `/THIRD-PARTY-LICENSES.md`.
- **The `swarmd --serve-ui` bundle has its own e2e suite.** `e2e/serve-ui.spec.ts` runs the `--mode web` build in the `web` (Chromium) and `web-webkit` Playwright projects against `e2e/swarmd-ws.ts`, a frame-level stand-in for the daemon's `/ws`: the `#t=` token handoff, a cold attach that hydrates from `list_workers`, and a reconnect whose `hello.lastSeq` replay shows every event once. `playwright.config.ts` starts both bundles' servers (4174 for the web bundle), and [End-to-End Testing](docs/e2e.md) states which engines run where.
- **More of the UI runs in real Chromium and WebKit.** The browser project covers the three modal dialogs (Spawn Worker, Causality Trace, Inject Instruction: Escape and focus return, native `closedby` and the press-and-release fallback on the backdrop, a drag ending on the backdrop that leaves the dialog open), the session actions menu (roving keys, Tab, Escape and outside-click dismissal) and `SplitPane`'s drag on real pointer capture. The session card's right-click menu is recorded as an expected failure in WebKit, where the right-button press that delivers `contextmenu` and opens the menu also light-dismisses it before the release (measured on Windows and Linux). Chromium delivers `contextmenu` on the press on Linux and on the release on Windows, and no right-button press or release light-dismisses a popover there, so the menu opens and stays open and the case passes. Two premise cases in the suite pin when each engine delivers `contextmenu` and whether a right-button press light-dismisses, and fail if either changes; macOS is unmeasured.

### Changed

- **Every Linux CI job runs in an `ubuntu:26.10` container.** `ci.yml`, `deps.yml`, `pages.yml` and `release.yml` pin the image by digest and pass `--init` (the container's PID 1 is otherwise `tail -f /dev/null`, which never reaps orphans, and a `swarm-core` test that waits for a killed orphan to vanish failed without it); the VM stays `runs-on: ubuntu-26.04`, because GitHub-hosted images stop there, and the jobs run as root. The new `.github/actions/ubuntu-container` bootstrap installs the baseline (`ca-certificates curl git xz-utils zstd libatomic1`, which the pinned Node nightly links) plus each job's packages, with apt retries and timeouts set and every `apt-get` under `install-with-retry.sh`; the jobs that call `gh` (the dependency report's issue step and the release's publish and verify jobs) also get the GitHub CLI from GitHub's apt repository, because Ubuntu 26.10's `gh` 2.46.0 has no `gh attestation`. The release's Linux leg swaps the default uutils coreutils for GNU coreutils, because `linuxdeploy-plugin-gtk` copies the GLib schema directory with `cp --archive --parents`, which uutils `cp` 0.12.0 and 0.13.0 reject with "are the same file". `cargo deny` runs from its 0.22.2 release binary (sha256-pinned, bumped by hand) instead of the Docker-based `cargo-deny-action`, and Workflow Lint installs `shellcheck`, `unzip` and `jq`. The e2e job installs `libssl3t64`: Playwright 1.66 falls back to its `ubuntu26.04` builds on 26.10, and its WebKit links OpenSSL 3, which 26.10 ships under that name. `CI OK` stays on `ubuntu-slim` without a container, because `ubuntu-slim` is itself an unprivileged container with no Docker daemon.
- **The e2e job's Playwright install, and the container bootstrap, retry a stalled package mirror without leaving apt behind.** `.github/scripts/install-with-retry.sh` runs every attempt under a child subreaper and tracks every descendant through `/proc` parent links, because `pnpm exec` starts its child in a new process group: a kill of `timeout`'s group missed `apt-get`, which kept the dpkg lock, and both retries died on it in about a second (run 46750317002). An attempt that prints nothing for 120 s is stalled; every attempt, a successful one too, ends by freezing and killing the whole tracked set and waiting until it is gone. Before a retry the apt and dpkg locks must be free and `dpkg --configure -a` must succeed; a `DEADLINE` (the e2e step sets 780 s inside its 14-minute timeout) bounds everything, repair included, and no attempt starts with under 60 s left. A stall costs minutes instead of the job's timeout.
- **Backend error messages lead in Title Case.** Each `AppError` variant's own text, for example ``Worker `<id>` Not Found``, `Registry At Capacity (64)`, `AI Queue Full (256 Capacity)` and ``Git Error: `git <subcommand>` Timed Out After <n>s``, now matches the Title Case of the toasts that carry it, in the shell and the browser build. A detail added at the call site (after a prefix such as `IPC Error:`, `IO Error:`, `Git Error:` or `Config Error:`) keeps its wording, so an I/O or git error's own text passes through as it is. Error kinds and wire shapes are unchanged.
- **Piped provider stdout is framed on its reader thread.** `spawn_piped`'s `piped-out-<pid>` thread runs `NdjsonFramer` itself and sends each line into the bounded 4096-line channel with a blocking send, so a 4 KiB read is no longer copied onto a second channel for a detached Tokio task to frame, `spawn_piped` needs no Tokio runtime, and a slow consumer backs up the child's stdout pipe without dropping a line. A framer error still arrives after every line framed before it.
- **The provider adapters use native async traits and write-once state.** `AgentAdapter::probe` and `spawn` are `async fn` in their implementations (only the dyn-held `AgentSession` boxes its futures, see ADR-0013), the command registry uses the crate's one `BoxFuture` alias, a Claude Code spawn reads the repository's deny list, its instruction files and the CLI path concurrently, Codex teardown runs once through a `tokio::sync::OnceCell`, and both adapters keep a framer error's teardown cause in a `OnceLock`.
- **The agent tests wait on signals and a paused clock.** The scheduler's queue and cap tests (all but the multi-threaded resize race and the `execute_turn` receipt tests, which wait on nothing), session registry and child-lease tests run on a paused Tokio clock; a replaced session, a settled turn and a finished turn are awaited through `Notify` and `watch` instead of millisecond polls; the `set_agent_concurrency` and `set_max_workers` overlap tests hold the first config write open until the second call has queued on the setting lock instead of sleeping 300 ms; the kill tests await the session shutdown they wait on; and the kill, attach and registry tests' remaining polls share one `test_support::wait_for`. `AttachPermit` keeps the closing receiver it subscribed in `begin_attach`, so `unless_closing` does no second lookup and treats a closed receiver, a fence gone, as a closing: a handshake whose fence is already gone is refused unpolled.
- **Clippy denies `mem::forget` and `process::exit` outside `main`** across the workspace (`mem_forget`, `exit`), so a leaked teardown guard or an exit that skips destructors fails the lint gate.
- **Dependencies.** pnpm `12.26.0` (`packageManager`; the lockfile's `packageManagerDependencies` follow). Rust gates run on `nightly-2026-12-02` (rustc `1.102.0-nightly`, the same commit as the 12-01 nightly, so no lint changed). `actions/setup-node` v7.2.0 in `ci.yml`, `pages.yml` and `release.yml` (its changes, the GitHub-token and prerelease-alias fixes and the new `allow-alpha` input, touch no input the workflows set). Vite `8.4.1` (published 2026-12-02; its fixes to `mergeConfig` of environment options and to `this.resolve` in dev touch nothing `vite.config.ts` or `vitest.config.ts` sets) and `@testing-library/user-event` `14.6.14` (month and week inputs no longer submit implicitly), both taken with `minimumReleaseAgeExclude` entries while younger than 24 hours. Playwright `1.66.0-alpha-2026-12-02` (`@playwright/test`, `playwright` and `playwright-core`, the npm `next` build, published 2026-12-02 and taken with `minimumReleaseAgeExclude` entries while younger than 24 hours; its WebKit moves from revision 2403 to 2404 and stays WebKit 27.2, Chromium and Firefox keep their revisions, and its types change only in doc comments, so no config, e2e spec or browser suite needed a change). knip `6.50.0` (published 2026-12-01; its file discovery moved to the new `globster` `1.0.0`, which `pnpm-workspace.yaml` takes with a `minimumReleaseAgeExclude` entry beside knip's own while both are younger than 24 hours; `knip.jsonc` needed no change). tower-http's new `compression-gzip` and `compression-zstd` features bring in `async-compression` `0.4.54`, `compression-codecs` `0.4.49`, `compression-core` `0.4.34`, `zstd` `0.14.5`, `zstd-safe` `8.4.0` and `zstd-sys` `2.2.0+zstd.1.6.0` (with `jobserver` `0.1.35` for its C build). axum builds without its default features (`http1`, `tokio`, `tracing` and `ws` only: no `json`, `query`, `form`, `matched-path` or `original-uri` extractors and no `tower-log`; HTTP/2 was never enabled), which takes `serde_path_to_error`, `serde_urlencoded` and `ryu` out of the lock. `swarmd` depends on `tracing-appender`, which the desktop shell already used, and swarm-core's dev `tokio` turns on `test-util`.
- **The frontend contract with Rust is tighter.** Ship progress and settled receipts carry a typed `ShipStepStatus` in Rust (the wire words stay `running`, `ok` and `error`), and the `worker_input` sources are one `WorkerInputSourceSchema`; `src/lib/event-payloads.contract.test.ts` reads `emitter.rs` and pins every event payload struct's fields and both enums to their Zod schemas. `list_workers` rejects a row that drops `pid`, `worktreePath` or `branch` (Rust always writes them, `null` when unset), session `createdAt` and turn `durationMs` must be integers, and the event envelope and cursor reject a `seq`, `ts` or `causeSeq` that is not a non-negative safe integer.
- **Biome lints with 20 more nursery rules, 71 in all**, among them `noUselessAwait`, `useAwaitThenable`, `noUselessTypeAssertion`, `useExhaustiveSwitchCases` and `noTestGlobals`. The e2e specs type-check in their own `tsconfig.e2e.json` (the node program plus the DOM lib), so `pnpm typecheck` runs five programs and no `/// <reference lib>` line is left; `moduleResolution` and `noUncheckedSideEffectImports`, which equal TypeScript's defaults, are gone from the tsconfigs. One-shot layout reads in the e2e specs retry through `toHaveCSS` and `expect.poll`.
- **knip fails on unused exports and types** as well as dead files and dependencies; the warn-level overrides are gone.
- **CI runs the Playwright suite in WebKit as well as Chromium.** The e2e job selects the `chromium`, `web`, `webkit` and `web-webkit` projects, so both bundles run in the engine behind WKWebView and WebKitGTK on every push and PR; Firefox stays opt-in. WebKit fires `online` on the page after load at times, and `wsTransport` answers that wake by replacing a socket that stays quiet for 1.5 s, which the daemon's 500 ms heartbeat prevents and the daemon stand-in, which has none, could not: `installSwarmd` keeps `online` from the page, so the reconnect and cold-attach tests no longer open an extra socket or lose a live event on WebKit.
- **Every e2e spec fails on an uncaught page error.** An automatic `pageErrors` fixture in `e2e/fixtures.ts` asserts at teardown; a spec that provokes one on purpose declares it with `test.use({ allowedPageErrors: [/message/] })`, as `boot.spec.ts` does for the module-load error `src/boot.ts` rethrows.
- **`cargo deny check` fails when an advisory ignore goes stale.** `patched` and `unused-ignored-advisory` are `deny`, so an ignored advisory that gains a patch every dependent can take, or no longer matches the graph, fails the check, and the glib `RUSTSEC-2024-0429` ignore expires on 2027-03-01. `deny.toml` needs cargo-deny 0.22.1 or newer.
- **The particle background does less work per frame.** Composite, chromatic aberration and vignette run in one final pass onto the canvas, so post-processing holds one full-resolution scene texture, and drawing and post-processing share one command encoder and submit. The canvas backing store holds at most 1920 × 1080 pixels and the CSS box stretches it; the compute pass simulates only the drawn particles, so the adaptive count sheds simulation cost too; every particle and post-process GPU resource carries a label. The canvas is configured `opaque`, and a software fallback adapter is refused instead of running the passes on the CPU, which logs and toasts No Compatible GPU Adapter Found once per launch.
- **`swarmd --log-file` writes from its own thread and rotates at start.** tracing-appender's non-blocking writer keeps log writes off the Tokio workers; a log past 8 MiB is moved to `<path>.1` when swarmd starts (before the data-directory lock, so a second instance with the same `--log-file` can rotate a running daemon's log). swarmd and the desktop shell log a panic before the default hook reports it, since a release build on Windows has no console.
- **Less re-rendering and less work on updates.** The log viewer keeps its first visible row in state instead of the scroll offset, so a scroll within one row does not re-render; the agent transcript edits the matching rows in place when a turn settles or a tool result arrives instead of drafting every row, and a permission answer that matches no row leaves the store as it was; a `get_metrics` snapshot refreshes the process table without Linux thread entries.
- **Smaller cleanups.** The README's Node and Tauri badges read the pinned versions from `package.json` and `Cargo.toml`. The error boundary drops its plain-object Tauri error branch: the commands that reject with an object (the ship commands and `agent_spawn`) go through wrappers in `#lib/tauri` that turn the rejection into an `Error`, and every other command rejects with a string. Two blur handlers pass `relatedTarget` to `contains()` without a type assertion. The secrets module and ADR-0026 state which copies of a key are zeroed on drop and which transient copies are not, and `vitest.config.ts` says why the unit project keeps `globals`.
- **`pnpm typecheck` builds the five TypeScript programs with `tsc -b`.** Each keeps its build info in `node_modules/.cache/tsc`, and a program whose inputs are not newer than its build info is skipped. The inputs are the files the build info lists, so a file added with an older preserved timestamp, or a dependency bump that leaves the previous version under `node_modules/.pnpm`, is not seen; `tsc -b --force` with the same five configs re-checks all of them.
- **The unit project isolates tests itself.** It restores spies, global stubs and env stubs and clears call history before every test (`restoreMocks`, `unstubGlobals`, `unstubEnvs`), so the suites' own `vi.clearAllMocks` and `vi.restoreAllMocks` calls, and the hooks that only undid stubs, are gone. A repository module is mocked with `vi.mock(import("#…"), factory)`, so tsc checks each fake against the module it replaces; the string form remains only for the partial `LazyStore` fakes, and the two fakes of the generic `invoke` keep an `as never`.
- **The e2e specs check what a UI action sends.** `ipcCalls(page, cmd)` in `e2e/tauri-ipc.ts` returns the arguments of every recorded `invoke`, so the transcript specs assert the `agent_permission_respond` that Allow and Deny send, and a denied request leaves no Allow button or allowed state. Accessibility-tree checks retry through `toMatchAriaSnapshot`.
- **The repository scripts set `process.exitCode` instead of exiting.** Biome's `noProcessExit` is an error in `scripts/`, `biome-plugins/` and `.github/scripts/`. `pnpm check:raw-oklch` reads Biome's `rdjson` report (the `json` reporter is experimental), fails with a message naming the status when Biome printed none, and removes its scratch directory through `using`; `pnpm check:compiler` decides whether to colour its failure header from stderr, where it prints it. The dev server's watcher also skips `dist-site/`, `.repos/`, `coverage/` and `playwright-report/`.
- **The age and trust checks have no missing-date escape.** `pnpm-workspace.yaml` sets `minimumReleaseAgeIgnoreMissingTime: false`, so a package the registry cannot date fails `pnpm install` instead of passing the age and trust checks with a warning.

### Fixed

- **Windows paths render single-backslashed.** `escapePathForDisplay` in `src/lib/display-escape.ts` doubles a backslash only where it would read as part of an escape the output also uses (before `\`, `n`, `r`, `t`, `u` followed by four hex digits or `{`, or an escaped character), so `C:\Users\me` shows as typed. The worktree path, project root, file viewer tooltip, ship preview's changed files and the causality panel's written files use it; the bidi and control-character escaping is unchanged, and approval prompts and free text keep the strict `escapeForDisplay`.
- **A Claude worker's subagents cannot start in a worktree of their own.** Every tier's deny list carries `Agent(isolation:*)`, the CLI's `Tool(param:value)` rule form (Claude Code 2.1.178; the probe floor is 2.1.318), which refuses an Agent call that sets `isolation` (`worktree`, or the cloud-sandbox `remote`) with no `can_use_tool` ask. The fixtures prove the argv and the denial report; the real CLI's refusal needs a model turn and is not measured.
- **A kill no longer waits out an agent's handshake.** `kill_worker` and the daemon's stop abandon an attach in flight: the spawn future is dropped, which kills its CLI, no `agent_session_started` is emitted, and `agent_spawn` rejects with ``Worker `<id>` Is Closing``. A kill waits only for session teardowns and for the abandoned CLI to be reaped: it removes the worker and its worktree only once every Claude Code or Codex child started for the worker has been reaped, waiting up to 10 s (past that it logs a warning and goes on). A dropped Codex spawn kills its app-server tree at once, with no 3 s grace, and a killed worker's private Codex home is deleted only after every Codex child started in it is reaped (up to 10 s, else the home is kept and the failure logged).
- **The Inject Instruction dialog keeps its draft when a drag-select ends on the backdrop.** It closes only on a press and release both outside the dialog, the test the Spawn Worker and Causality dialogs use, and only where the engine lacks `closedby`; the three dialogs share it from `src/components/ui/dialog.tsx`.
- **A tool card opens and closes in step with its header.** The native `details` element toggles itself, so a find-in-page or text-fragment match that opens it leaves the glyph and header background in sync, and the next click closes it. The summary keeps the native disclosure semantics instead of an explicit button role and `aria-expanded`.
- **The worker terminal leaves line-feed translation to the PTY.** xterm's `convertEol` is off, so a bare line feed from a full-screen program such as vim or htop on a Unix host moves the cursor down without returning it to column 0.
- **The webview chat counts a stopped or failed turn and says when it trimmed history.** The tokens and cost reported before a Stop or a stream error are recorded, so the totals include that turn; a turn whose history did not fit shows "N Earlier Exchanges Left Out Of The Model's Context". Tools are sent without `eager_input_streaming`, since no partial tool input is read.
- **A WebView without WebGPU no longer toasts "Particle Background Off" at every launch** (every launch on WebKitGTK). The reason is still logged once; failures after WebGPU is exposed (no adapter, no canvas context, the device request) still toast.
- **The agent-turn concurrency cap is one value.** `AgentScheduler` keeps the cap in a `tokio::sync::watch` channel and starts a turn while fewer turns run than it, instead of emulating a resizable `Semaphore` (permits forgotten on a decrease, a debt paid off by finishing turns). A decrease racing an increase can no longer run more turns than any cap ever set, and a decrease still cancels no running turn ([ADR-0018](docs/adr/0018-agent-turn-scheduler.md)).
- **A tool-permission dialog shows no leftover ANSI codes.** Colon-form and private-mode CSI sequences and an unterminated hyperlink escape are stripped from the text; one ANSI stripper serves both provider adapters and their stderr snippets.
- **A worker killed while its push was being recorded leaves no stale push record.** Recording a push holds the worker's registry entry until the record is in, and removing a worker clears its push record after the worker is gone.
- **A Codex probe that times out kills the whole CLI process tree.** `codex --version` and `codex login status` run in their own process group on Unix and are killed with `taskkill /T /F` on Windows, so the `node` and `codex` processes beneath npm's `codex.cmd` shim no longer outlive a hung probe; the limit also bounds the wait for the output pipes to close. A probe whose output reader thread cannot start is killed and reaped the same way and reports that the probe could not read its output (`Codex CLI Probe Could Not Read Its Output: ...`), since the CLI itself did start.
- **A Codex server that writes an over-long line and exits settles its turn with the line as the cause.** The reader takes a framer error already queued when stdout closes, so the synthesized settlement reads `(NDJSON Line Exceeded ...)` instead of the server's stderr.
- **Stopping the systemd unit lets swarmd stop its workers.** `KillMode=mixed` (systemd 209 or newer) sends the stop `SIGTERM` to swarmd alone, which stops its workers in its own order (ADR-0040) instead of every worker in the cgroup being signalled at once; `OOMPolicy=continue` (systemd 243 or newer) keeps a worker killed by the kernel OOM killer from stopping the daemon and every other worker.

---

## [0.14.1] - 2026-12-01

The work since v0.14.0: a narrower trust boundary for agent workers and the daemon (a private Codex home, a keychain-held API key, loopback-only plaintext `swarmd`, three webview permissions instead of `core:default`), a worker graph on `@xyflow/react` 13, Vitest browser mode, and the newest release of every dependency on every channel. Rust gates run on `nightly-2026-12-01` (rustc 1.102.0-nightly).

### Breaking

- **`swarmd` serves plain `ws://` only to loopback clients unless you pass `--allow-plaintext-lan`.** The daemon judges every connection by both of its ends: loopback is always served, private IPv4 (RFC 1918 and `100.64.0.0/10`, which holds IPv4 tailnet addresses) only with the new `--allow-plaintext-lan` switch, and anything public never, native IPv6 beyond `::1` included. A refused connection gets a `403` before the `Host` / `Origin` check and before the WebSocket upgrade takes a handshake slot. A concrete `--bind` that no connection could be served on (a private-LAN address without the flag, or a public one) exits `1` at startup. A wildcard bind that served LAN and tailnet clients now needs `--allow-plaintext-lan` for them, and a tailnet's IPv6 addresses are refused; an SSH tunnel or a TLS proxy on the same machine still works without it. Startup prints `Serving Plaintext Clients On: ...` naming what the bind serves ([Daemon: Reaching the Daemon Off-Box](docs/daemon.md#reaching-the-daemon-off-box)).
- **Claude Code workers now require `claude` 2.1.318 or newer**; the provider probe reports an older CLI as "Claude Code 2.1.318 Or Newer Required". The `stable` channel (2.1.330 on 2026-12-01) meets it. 2.1.318 is the newest release on which a repo's `.claude/settings.json` was measured to run no `apiKeyHelper`, apply no `env` and load no agents or skills under SWARM's argv ([ADR-0038](docs/adr/0038-agent-provider-trust-model.md)).
- **Codex workers run with a private `CODEX_HOME`.** Each worker's home is `<data dir>/codex-home/<worker id>`, holding a Swarm-written `config.toml` (no `[mcp_servers]`, no plugins, no project trust, and Codex's built-in `apps`, `remote_plugin`, `computer_use`, `browser_use`, `browser_use_external`, `browser_use_full_cdp_access`, `in_app_browser` and `skill_mcp_dependency_install` features off, so a worker has no built-in app connectors, computer use or browser tools) and a copy of your `auth.json`, so a worker no longer loads your Codex configuration, MCP servers or plugins. Killing a worker deletes its home, the `auth.json` copy included. User skills under `~/.agents/skills` still load ([ADR-0038](docs/adr/0038-agent-provider-trust-model.md)).
- **The desktop webview gets three Tauri core permissions instead of `core:default`.** `capabilities/default.json` grants `core:event:allow-listen`, `core:event:allow-unlisten` and `core:webview:allow-internal-toggle-devtools` (the inspector shortcut) and nothing else from core, so the page can call no window, menu, tray, path, app, image or resources command; `core_grants_are_events_and_the_devtools_shortcut` pins the set. A custom capability that relied on `core:default` must grant what it uses.
- **`Runtime::start` can fail with `RuntimeStartError::Metrics`.** sysinfo 0.40's `System::new_with_specifics` returns a `Result`, so `SharedSystem::new` does too; when the platform's system-information backend cannot be initialised, startup fails with `Failed To Start Host Metrics: <cause>`, beside the existing `Lock` and `EventLog` variants.
- **Toolchain floor.** A Rust `nightly-2026-12-01` (rustc 1.102.0-nightly; `rust-version` stays 1.101, since nothing the code uses is new in 1.102), Node `28.0.0-nightly20261201d4318d93f3` and pnpm `12.25.1` are required, as `rust-toolchain.toml` and `package.json` pin them.

### Added

- **Quitting with workers registered asks first.** Closing the main window, a user's exit and, on macOS, Cmd+Q or the app menu's Quit show "Quit SWARM Orchestrator?" with "N Workers Will Be Stopped" while the worker registry is not empty; Quit goes ahead through the usual cleanup and Keep Running changes nothing. Exits that carry a code (an update restart, a startup failure) are never asked. The macOS Dock's Quit, logout and shutdown still quit without asking, because tao has no `applicationShouldTerminate:` hook; they still run the orderly shutdown.
- **A badge counts the workers waiting on a permission question.** The dock badge on macOS and the launcher badge on Linux show how many workers have an unanswered permission request, and the window asks for attention when the number rises while it is unfocused (on Windows too, which has no badge count). Driven from the shell alone: no new command, permission or event.
- **The window reopens where you left it.** `tauri-plugin-window-state` `3.0.0-alpha.2` restores size, position, maximized and fullscreen state; never visibility, so the window still appears only once the core runs.
- **A second launch focuses the running app.** In bundled builds `tauri-plugin-single-instance` `3.0.0-alpha.3` (no `deep-link` feature) hands a second launch over to the running instance, which shows, unminimizes and focuses its window, and the second process exits 0. `pnpm tauri:dev` leaves it out, so a dev build beside the installed app still reports the held data directory ([ADR-0025](docs/adr/0025-single-instance-lock.md)).
- **The browser client reconnects when the page wakes.** `wsTransport` listens for `visibilitychange`, `pageshow` and `online`: a pending reconnect runs at once with the backoff reset, and an open socket that delivers no frame within 1.5 s is dropped and reconnected, so a tab that slept on a dead link recovers without waiting out its backoff.
- **Related Workers in the worker detail panel.** A labelled list of the workers that spawned, were spawned by or caused the selected one, grouped under Spawned By, Spawned and Caused By with workers in error first, each a button that selects it, with its state and a count of workers in error; six rows, then a Show More control that names how many rows it adds and how many are hidden.
- **`tracing` feature for the desktop shell.** `pnpm tauri dev --features tracing` turns on the spans Tauri and tauri-runtime-wry open around setup, IPC, event emission and script evaluation (`RUST_LOG=tauri=trace,swarm_desktop=debug` enables their targets; reading their timings needs a span-aware subscriber layer, which the shell does not install). Off by default, like `devtools`.
- **`SWARM_BUNDLED_DEV=1 pnpm dev`** opts into Vite's experimental full-bundle dev mode: a cold start to the first page heading took a median 2177 ms against 2496 ms unbundled (Vite 8.4.0, three runs each, 2026-12-01).
- **Vitest browser mode.** `pnpm test:browser` runs `*.browser.test.tsx` suites in headless Chromium and WebKit through `@vitest/browser-playwright` `5.2.0-beta.1`, beside the jsdom `unit` project that `pnpm test` and `pnpm test:coverage` run; the first suite covers the model picker's popover. CI runs it, and `pnpm typecheck` checks those files through `tsconfig.browser.json`.
- **A deterministic transcript fixture for e2e.** `e2e/tauri-ipc.ts` stands in for the shell's IPC bridge, `e2e/transcript.ts` replays event logs in the Rust `DomainEvent` shapes, and `e2e/anthropic-stream.ts` answers the webview chat with the streaming API's SSE body; `transcript.spec.ts` and `transcript-long.spec.ts` render agent and webview chats from them.

### Changed

- **Dependencies.** Every pin is the newest build on any channel as of 2026-12-01, with no package held; the toolchain pins are under Breaking. Rust: tokio `1.54.1`, parking_lot `0.13.0`, rusqlite `0.43.0` (libsqlite3-sys `0.40.0`, bundled SQLite still 3.54.1), sysinfo `0.40.5`, uuid `1.29.3`, anyhow `1.0.105`, regex `1.13.2`, zeroize `1.9.2`. The Tauri 3 alpha stack is `tauri` and `tauri-runtime-wry` `3.0.0-alpha.6` (`tauri-runtime` `3.0.0-alpha.5`, wry `0.57.4`), `tauri-build` `3.0.0-alpha.4`, `tauri-plugin-dialog` `3.0.0-alpha.4`, and the fs, opener, store, updater and notification plugins `3.0.0-alpha.3`; on npm `@tauri-apps/cli` `3.0.0-alpha.6`, `@tauri-apps/api` `3.0.0-alpha.3`, `@tauri-apps/plugin-dialog` `3.0.0-alpha.4` and `@tauri-apps/plugin-fs`, `plugin-opener` and `plugin-store` `3.0.0-alpha.3` (the newest on npm's `next` tag; the JS and Rust sides do not share a number). The Tauri releases port Tauri v2 fixes (a throwing `Channel` handler no longer stalls the channel, the fs `read` command caps its buffer, the updater restores the previous app when an install fails); neither breaking item reaches this app: alpha.6 moves the per-window and per-webview event listener registries into `tauri` and drops `WindowDispatch::on_window_event` and the runtime's event-handler types, none of which `src-tauri` uses, and RPM bundles are compressed with zstd by default, while the release builds only `deb` and `appimage` on Linux. `tauri.conf.json` names the `config/3.0.0-alpha.6` schema. `tauri-plugin-updater` is built with `default-features = false, features = ["rustls-tls", "system-proxy"]`: its `zip` feature only unpacked the v1 `.zip` and `.AppImage.tar.gz` bundles, which this app never ships. Frontend: React, react-dom and react-is `19.3.0-canary-f732f2ad-20261201` (`@types/react` `19.3.3`), `@anthropic-ai/sdk` `1.16.0`, Biome `2.6.9`, Vitest, `@vitest/browser-playwright` and `@vitest/coverage-v8` `5.2.0-beta.1`, TypeScript `7.1.0-dev.20261201.1`, `@playwright/test` `1.66.0-alpha-2026-12-01`, Vite `8.4.0`, `@vitejs/plugin-react` `6.3.0`, Tailwind CSS and `@tailwindcss/vite` `0.0.0-insiders.Xd87e332`, immer `11.2.14`, modern-cmdk `1.7.2`, zustand `5.1.0`, jotai `3.1.0`, elkjs `0.12.2`, `@xterm/xterm` `6.1.0-beta.340` (addon-fit beta.336, addon-webgl beta.333), recharts `3.11.3`, `@xyflow/react` `13.0.3`, `oxc-transform-react` and its WASI binding `0.158.0`, temporal-polyfill `1.0.9`, jsdom `31.0.1`, knip `6.49.0`, marked `18.4.0`, `@testing-library/jest-dom` `8.0.0`, `@testing-library/user-event` `14.6.13`, rollup-plugin-visualizer `7.3.0`, `@types/node` `26.6.11`. Every Rust crate that moved without a manifest change is transitive, among them cookie `0.18.3`, url `2.5.9`, wry `0.57.4`, tao `0.37.3`, hyper `1.13.0`, cc `1.12.0`, rustls-webpki `0.103.17`, toml `1.2.3`, jiff `0.2.46`, crc32fast `1.5.6` and toml_edit `0.25.21`; wry adds dom_query `0.30.0` and its html5ever `0.40` stack (beside tauri-utils' dom_query `0.28.0`), and notify-rust `4.19.0` adds zbus `6.6.0` beside zbus `5.19.0` on Linux (deny.toml warns on multiple versions); and the new nightly raised one lint, `unnecessary_to_owned` in a `swarm-core` test. CI uses `pnpm/action-setup` v6.1.1, `pnpm/setup` v3.2.0 (with `cache: true` it also caches the pnpm executable), `actions-rust-lang/setup-rust-toolchain` v2.0.1, `EmbarkStudios/cargo-deny-action` v2.1.5 (cargo-deny `0.22.2`), `zizmorcore/zizmor-action` v0.10.0-rc1 and zizmor `1.33.1`; actionlint stays `1.7.12`.
- **Crates must be a day old, and an unmet npm peer fails the install.** `.cargo/config.toml` sets `[registry] global-min-publish-age = "1 days"`, so cargo ignores a crate version published less than 24 hours ago whenever it resolves (`cargo update`, or any unlocked command after a manifest change); a `Cargo.lock` that already holds a version keeps it, so `--locked` builds and `cargo deny` are unchanged, and a direct `=x.y.z` pin to a same-day crate fails to resolve until the lock holds it. A same-day crate is taken with `CARGO_RESOLVER_INCOMPATIBLE_PUBLISH_AGE=allow cargo update -p <crate> --precise <version>`. `pnpm-workspace.yaml` sets `strictPeerDependencies: true`; the two peer violations the repo accepts stay as the two exact `peerDependencyRules.allowedVersions` entries in `pnpm-workspace.yaml`, each with its reason.
- **The Codex adapter is verified against codex-cli 0.174.0-alpha.15.** On 2026-12-01 that was the npm `alpha` build and 0.172.0 the npm `latest`; the app-server schemas of both are checked in under `crates/swarm-core/tests/fixtures/codex/schema/`, and a test fails on a method name the adapter speaks that is missing from the newest ([ADR-0017](docs/adr/0017-codex-app-server-protocol.md)).
- **`@xyflow/react` 13 is accepted with no trust exemption.** `13.0.3` and `@xyflow/system` `1.0.1` are published by the GitHub Actions trusted publisher (the same `oidcConfigId` as `12.12.1`) with SLSA v1 provenance, so `trustPolicy: no-downgrade` takes them; every `13.0.0-next` build before `13.0.0` lacked provenance. `.peak-modern-holds.json` lists no hold. Two more supply-chain facts: Tailwind CSS insiders builds now carry an `X`-prefixed hash (upstream's naming since 2026-11-24; published by the GitHub Actions trusted publisher with SLSA provenance), Vite 8.4.0 adds the optional dependency `napi-windows-process-start-time@0.1.0` (trusted publisher, attestation, no install scripts), `@xyflow/react` 13 adds `react-compiler-runtime@1.0.0` (published by the npm user `react-bot`, with no provenance attestation; `trustPolicy: no-downgrade` takes it because no earlier version of it carried provenance either), and knip `6.49.0` adds `parse-standard-args@0.3.0` through formatly `0.12.3` (trusted publisher, SLSA provenance).
- **React runs a canary and `oxc-transform-react` 0.158.0 sits above its peer cap.** `@crimson_dev/use-resize-observer` peers `react >=19.3.0`, which semver ranks the prerelease canary below; `@vitejs/plugin-react` 6.3.0 still caps its `oxc-transform-react` peer below 0.157.0 (an upper bound on a 0.x series, not a known break). `peerDependencyRules.allowedVersions` in `pnpm-workspace.yaml` accepts both, with a comment that says to drop each entry once its peer range catches up. The full gate and both `check:compiler` runs (native and forced WASI) pass on them.
- **The worker graph runs on `@xyflow/react` 13.** `onNodesChange` and `onEdgesChange` take changesets, the graph sets `forceColorMode="dark"`, `fitView` pads by `"8.3334%"` (the margin 12.x's `0.2` gave) and `elevateEdgesOnSelect={false}` keeps 12.x's edge stacking; the stylesheet comes from `@xyflow/react/style.css`, nested in `@layer components.xyflow`.
- **Biome 2.6.9 reorders CSS rules.** Its `noDescendingSpecificity` detection fix (#12419) reported pairs it had missed, so rules in `src/styles/components.css` and `site/site.css` moved with no computed-value change, and `site/site.css` carries reasoned `biome-ignore` suppressions for selectors that never match one element.
- **Recharts fills use fill objects.** `AIMetricsChart` and `MemoryChart` pass a module-level `linearGradient({ stops })` as `fill={{ color, definition }}` instead of an inline `<defs><linearGradient>` with a `useId` reference; recharts renders each definition under a per-series id.
- **The webview chat runs on `@anthropic-ai/sdk` 1.x (API version 2026-10-21) and offers Fable 5.2 and Mythos 5.2.** `BetaMessageParam` is a union keyed on `role`, and sampling parameters no longer exist on requests; `src/lib/anthropic.ts` and `src/lib/ai-chat.ts` narrow on `role` before they read a message. The SDK sends the key as `Authorization: Bearer <key>`; the tests assert that header. A `bad_request` error shows the SDK's own `APIError.apiMessage`. The `fable` and `mythos` picker keys now select `claude-fable-5-2` and `claude-mythos-5-2` ($8 input, $0.20 cache read, $40 output per MTok); `claude-fable-5-1` and `claude-mythos-5-1` stay priced ($10 / $0.25 / $50) outside the picker, so stored usage keeps its cost ([ADR-0036](docs/adr/0036-model-catalogue-and-per-attempt-pricing.md)).
- **`NAPI_RS_FORCE_WASI=true pnpm check:compiler` now runs the real WASI binding.** The binding's own `@emnapi/core` and `@emnapi/runtime` pins (2.0.0-alpha.6) died on load and the loader fell back to the native binding without saying so; `pnpm-workspace.yaml` overrides both to `2.0.0-beta.3` under `@oxc-transform-react/binding-wasm32-wasip1`, and the check now reports the `wasm32-wasip1` pipeline. The `source-map-js` override is gone: `1.2.2` resolves on its own.
- **The coverage floor is 93% statements, 87% branches, 90% functions and 94% lines** (`vitest.config.ts`), the measured floor of the Vitest 5.2.0-beta.1 run (93.14, 87.3, 90.16 and 94.62), rounded down.
- **Smaller cleanups.** The `read_file`/`write_file` deny lists take their file-name constants from the modules that own them, and their comment states the constraint; the JSON highlighter and the alert toast use design tokens (rose and amber) instead of ad hoc colors; `useSettingsBridge` lost a test-shaped wrapper and `agentConcurrencySyncAtom` is typed with `CapSync` directly. `docs/architecture.md` no longer repeats the event table that `docs/api.md` Type Tags owns, and `docs/contributing.md` points at `docs/e2e.md` instead of copying it.
- **Pages read quieter and in full.** Workers has one primary Spawn Worker action. Settings is one column of groups divided by rules, and the Tools page a list of rows divided by rules, instead of cards inside cards. On Logs the level pills show DEBUG and ERROR in full, and the search and source controls use the text face. The command palette's group headings are in mixed case. A chart with nothing to show says so in a plain line (Waiting For Samples, No Pending Requests) instead of drawing empty axes. The status bar's GPU readout is opt-in: `gpuOverlay` defaults off; turn it on from Settings or the status bar's Show GPU button. When the particle background cannot start, the reason goes to the Logs page and the toast lasts 3 seconds.
- **Biome 2.6 and TypeScript lint more.** `biome.json` enables 41 more nursery rules (51 in all, for example `noArraySortForMinMax`, `noPathConcat`, `useMathTrunc`, `usePackageJsonValidEngines`, `noNegatedArrayPredicate`, `noSharedBranchCode`). Its Markdown formatter is off, so `docs/` and the Markdown files are not reformatted; the YAML formatter is on. `tsconfig.json` (which `tsconfig.worker.json` extends) and `tsconfig.node.json` add `noFallthroughCasesInSwitch`, `noImplicitOverride`, `noImplicitReturns`, `noUncheckedSideEffectImports`, `noUnusedLocals`, `noUnusedParameters`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` and `noPropertyAccessFromIndexSignature`; the sites the last three flagged are narrowed or restructured, not cast. A fourth program, `tsconfig.browser.json`, checks the browser-mode suites.
- **Animation is CSS; `motion` is no longer a dependency.** Queue rows enter with `@starting-style` and leave through an explicit exiting state, tool calls collapse through `details` with a `grid-template-rows` transition, the graph's layout overlay fades with `transition-discrete`, and session cards spring along the new `--ease-spring` `linear()` token. The production build loses the 135.20 kB `motion` chunk (45.29 kB gzip) and its chunk group.
- **Styles come from the token layer.** Static inline styles and `CSSProperties` constants across the components became Tailwind utilities or component classes, and literals equal to a token became that token; the inline styles left only set CSS custom properties for runtime values. A Biome GritQL gate (`biome-plugins/no-raw-oklch.grit` and `no-raw-oklch-css.grit`) fails `biome ci` on any new raw `oklch(` outside `tokens.css`; the 167 literals that predate it are known exceptions keyed on file and value, and `pnpm check:raw-oklch` proves the gate and the list stay live. Scrollbars take Tailwind's `scrollbar-*` utilities, with the `::-webkit-scrollbar` rules kept for WebKit before 26.2.
- **The worker chat panes hold their layout.** Pane labels sit on the transcript's gutter, clear of the split handle's focus ring, and the transcript fades out under them instead of cutting a line in half (the fade drops while a row has keyboard focus). The toolbar keeps one row instead of wrapping a label: the model picker's label ellipsizes, with the full name in its title, and a narrow panel keeps only the AI ↔ PTY dot. Tool cards draw their status as line icons, fade their body in as they open and keep their focus ring inside the card. Status lines (Turn Complete, the queue's Active count, AI ↔ PTY) are set in the text face with only the numbers in mono. The ship preview's branch name ellipsizes so the commit pills after it stay whole, and its arrow, base branch and host wrap as one.
- **Long transcripts render less.** Agent transcript rows and committed webview chat messages carry `content-visibility: auto` (intrinsic sizes 51 px and 112 px for the content box, from the measured median rows), so off-screen rows skip rendering while staying findable and focusable; Home and End in a focused transcript jump to the oldest and newest row in one press.
- **Data a panel loads on open is read with `use()`.** The settings API key field, the spawn dialog's provider probes and the workspace file tree read keyed promise caches with `use()` under a Suspense boundary around only the reading field or row, and `Reveal` cross-fades the swap with a `ViewTransition`. The inject instruction box grows with its content.
- **Settings sync subscribes to the store.** `src/lib/settings-sync.ts` pushes persisted settings to the stores and the backend through one jotai `store.sub` subscription instead of seven effects, so a settings change re-renders no component; `useSettingsBridge` only starts and stops it.
- **New event logs use incremental auto-vacuum.** A new `swarm-events.db` is created with `auto_vacuum = INCREMENTAL`, so retention can free pages later without a full `VACUUM`; an existing log keeps its mode and opens unchanged.
- **Five more clippy lints are denied** (`assert_is_empty`, `redundant_clone`, `format_collect`, `needless_pass_by_ref_mut`, `duration_suboptimal_units`), and the Rust code moves to the toolchain's newer idioms: `assert_matches!`, `cfg_select!` for either/or platform pairs, `String::from_utf8_lossy_owned`, `Path::is_empty`, `Duration::from_mins` / `from_hours` and `fs::set_times`. No behaviour changes; the git budgets keep their values.
- **The unit-test setup mocks only what production imports.** `src/test/setup.ts` stubs `readDir`, `readTextFile`, `stat` and `writeTextFile` from the fs plugin; a suite that needs another member mocks it itself.

### Fixed

- **Spend-limit and payment errors from the Anthropic API are no longer shown as a retryable "Rate Limited (429)".** The SDK's `ContractSpendLimitReachedError` and `EnforcedSpendLimitReachedError` (both `RateLimitError` subclasses) and `PaymentRequiredError` (402) map to a new non-retryable `billing` kind with the message "Spend Limit Reached Or Payment Required — Check Your Plan In The Console".
- **Stopping or timing out a process tree signals the group by syscall, which ends a timed-out `git`'s descendants on Ubuntu 26.10.** On v0.14.0 with procps-ng 4.0.6 its `kill(1)` rejected the `-s <signal>` form aimed at a process group (a negative pid), so a `git` call that timed out was ended through its own pid while the hooks and helpers beneath it kept running. Process groups are now signalled with `kill(-pgid, sig)` through `rustix` instead of through `kill(1)`, whose argument grammar differs between procps-ng, busybox, util-linux and BSD. An already gone group (`ESRCH`, or `EPERM` on Apple targets, where a zombie member of the group is skipped) is the normal race and logs at debug level; a refused `SIGTERM` or `SIGKILL` logs a warning with the OS error, and a group id of 0, 1 or beyond `i32` is refused before any signal. New direct pin: `rustix` `1.1.6` (its `process` API only; already in the lockfile).
- **Stopping an agent session ends the provider's process tree.** If the provider still runs after its exit sequence and grace (at once, before its stdin closes, for a Claude Code turn in flight), `SIGKILL` goes to the provider's process group on Unix (`spawn_piped` children lead their own group; signalled by syscall, as in the entry above), or `taskkill /T /F` runs on Windows, so a hung Codex behind npm's `codex.cmd`, the `node` beneath it, and Bash-tool processes no longer survive (a descendant in another group or session still can).
- **macOS: killing a worker whose terminal output nobody reads no longer hangs.** A shell still running after its kill gets up to 1 MiB of unread terminal output discarded before the wait.
- **A refused `git worktree add -b` no longer leaves its branch behind.** When git refuses the add (an occupied, non-empty target), a branch the call created that still points at the base commit is deleted with `git branch -d`, never `-D`; a branch that already existed, or one that moved, is left alone, and a timed-out add returns without that rollback.
- **An event emitted during shutdown is no longer lost silently.** An emit that passed the sink's closed check just before shutdown could queue behind the shutdown barrier and be dropped with no log line. The check and the send now run under one lock that shutdown takes before it queues the barrier, so an emit racing shutdown is either queued ahead of the barrier or refused at the sink.
- **WebKit: clicking the backdrop closes the spawn dialog, the causality panel and the inject dialog.** WebKit (Safari, WKWebView and WebKitGTK) ships no `closedby="any"`; a dialog that is mid-spawn still refuses to close.
- **WebKit: the model picker opens centred.** It no longer appears in the window's top-left corner when anchor positioning is unavailable.
- **A signed commit no longer breaks the ship chain's diff stat.** Read-only git subcommands (`cat-file`, `diff`, `ls-files`, `rev-list`, `show`, `status`) run with `-c log.showSignature=false`, so a user's `log.showSignature=true` cannot put a signature check ahead of the `--numstat -z` records `ship::status` parses ([ADR-0012](docs/adr/0012-single-git-runner.md)).

### Security

- **The file commands refuse `swarm-secrets.json` and every Codex worker home.** `read_file` and `write_file` deny `swarm-secrets.json` and its `.corrupt-<ms>` backups beside `swarm-config.json` and `daemon-token`, and every path under `<data dir>/codex-home/`, where each worker keeps its copy of your Codex login.
- **The Anthropic API key moves to the OS keychain.** `anthropic_api_key` is kept under service `swarm`, user `anthropic_api_key` (Windows Credential Manager, macOS Keychain, the Secret Service on Linux), or in owner-only `<data dir>/swarm-secrets.json` while no keychain can be reached, such as on a headless `swarmd`; the next start that has a keychain reads that file's key back into it and deletes it from the file. `read_config` and `write_config` keep their shape and their `SecretFiltered` remote policy; a key an older build left in `swarm-config.json` is moved out once at startup (in the background), and otherwise on its first read or write or the next rewrite of the file. The keychain entry is one per OS user, shared by every data directory. New direct pins: `keyring` `4.2.0` (its `v1` stores only) and `zeroize` `1.9.2`, which zeroes the key on drop ([ADR-0026](docs/adr/0026-rust-owns-config-and-sessions.md)).
- **A push is bound to the preview it was shown with.** `git_push` takes an optional `expectedRemote` (absent in older clients, so no wire break); under the repo lock, before git runs, `origin`'s redacted push URL must equal it, or the push fails as `pushRejected` "Origin Changed Since The Preview" with no remedy. Both push actions of the Ship tab send the previewed `ShipPreflight.remote`, so an `origin` re-pointed after the preview is refused before git runs (a re-point by another process in the instant between that check and git's own lookup is not caught).
- **Four RustSec advisories closed.** `rustls-webpki` `0.103.17` (the fix landed in 0.103.16) removes RUSTSEC-2026-0382; building `tauri-plugin-updater` without its `zip` feature removes RUSTSEC-2026-0367, -0368 and -0369. `pnpm audit` reports no known vulnerabilities (`undici` `8.12.3`, reached through jsdom, replaces the `8.11.2` that carried eight advisories).
- **Two more RustSec advisories closed.** `cookie` `0.18.3` removes RUSTSEC-2026-0594 and `url` `2.5.9` removes RUSTSEC-2026-0592; both are transitive and moved with a full `cargo update`.
- **`cargo deny` reports unsound advisories for transitive crates too.** `deny.toml` sets `unsound = "all"` (the default scope hid them) and records the one it accepts: RUSTSEC-2024-0429, glib 0.18's `VariantStrIter` unsoundness, which reaches the Linux build through Tauri 3 alpha's GTK3 stack, is not called by anything in the tree, and is fixed only by glib 0.20 with GTK4.

---

## [0.14.0] - 2026-10-14

The work since v0.13.1: a Tauri 3 desktop shell, a rewritten agent and event core, hardened git and `swarmd`, a rebuilt frontend, and the newest release of every dependency on every channel. Rust gates run on `nightly-2026-10-14` (rustc 1.101).

### Breaking

- **Tauri 3.0 (alpha) replaces Tauri v2.** The whole stack moves together: `tauri` and `tauri-runtime-wry` `3.0.0-alpha.4`, `tauri-build` `3.0.0-alpha.3`, the fs/opener/store/updater/notification plugins `3.0.0-alpha.2`, `tauri-plugin-dialog` `3.0.0-alpha.3`, and the matching `@tauri-apps/*` JS packages. The webview runtime is chosen explicitly (`Builder::default().runtime(Wry::default())`). Anything built against the Tauri v2 API, capability files or `tauri.conf.json` shape must be ported. `tauri-plugin-shell` is gone, replaced by `tauri-plugin-opener`.
- **fs permission rename.** `tauri-plugin-fs` 3.0.0-alpha.2 removed the `read_text_file` and `write_text_file` commands. The capability identifiers `fs:allow-read-text-file` and `fs:allow-write-text-file` are now `fs:allow-read-file` and `fs:allow-write-file` (`readTextFile`/`writeTextFile` call `read_file`/`write_file`), and `fs:allow-stat` is granted for the workspace size pre-check. Custom capability files and any code naming the old identifiers need the rename.
- **Per-command ACL for the app commands.** `src-tauri/build.rs` generates `allow-<command>`/`deny-<command>` for each of the 39 app commands (`AppManifest::commands`, fed by `src-tauri/src/commands/command_list.rs`, the list the `commands!` macro forwards). `capabilities/default.json` grants each one, and an ungranted command is callable by no webview. Custom capability files must list the `allow-*` entries they need.
- **Dialog-grant-only filesystem access.** The webview no longer holds a static fs scope on `$HOME/**` or `$APPDATA/**`. Only paths the user picked in an open or save dialog are reachable, with a deny scope over the app data directory (API key, event log, daemon token) and common credential stores. Browsing a workspace's subdirectories needs the folder picker's `recursive: true`, and exports to a dialog-picked path are written in place. The unused `fs:allow-mkdir`, remove and rename grants are dropped.
- **Command arguments are normalized before `RemotePolicy`.** Remote clients can no longer slip denied arguments past the policy through alternate spellings, and `is_secret_key` is tighter. Clients that relied on the old behavior will be refused.
- **Desktop shell rewrite.** The hand-written command wrappers are replaced by registry forwarders generated by one macro. Command names, argument keys and success values are unchanged; errors are now the registry's own JSON, identical to what `swarmd` returns.
- **Toolchain floor** (see the table below): a Rust nightly at 1.101 and a Node 27 nightly are required.

### Dependency floor

| Component | Pin |
|---|---|
| Rust toolchain | `nightly-2026-10-14` (rustc 1.101), `rust-version = "1.101"` |
| Node | `27.0.0-nightly202610123b639be3a4` |
| pnpm | `12.13.0` |
| Tauri (crates) | `tauri` / `tauri-runtime-wry` `3.0.0-alpha.4`, `tauri-build` `3.0.0-alpha.3` |
| Tauri plugins (crates) | dialog `3.0.0-alpha.3`; fs, opener, store, updater, notification `3.0.0-alpha.2` |
| Tauri (npm) | `@tauri-apps/cli` `3.0.0-alpha.4`, `@tauri-apps/api` `3.0.0-alpha.2`, plugin-dialog `3.0.0-alpha.3`, plugin-fs/opener/store `3.0.0-alpha.2` |
| tokio / tokio-util / uuid | `1.53.3` / `0.7.20` / `1.28.0` |
| React / React DOM | `19.3.1` |
| TypeScript | `7.1.0-dev.20261014.1` |
| Vite / `@vitejs/plugin-react` | `8.3.4` / `6.1.2` |
| Vitest | `5.0.4` |
| Playwright | `1.65.0-alpha-2026-10-14` |
| Biome | `2.5.15` |
| Tailwind CSS | `0.0.0-insiders.2ce6652` |
| Zod / jotai / immer | `4.6.7` / `3.0.1` / `11.1.21` |
| motion / recharts / `@xyflow/react` | `14.2.0` / `3.11.0-canary.6` / `12.12.0` |
| `@anthropic-ai/sdk` | `0.134.0` |
| `temporal-polyfill` | `1.0.6` |

All pins are exact. The single hold is `@xyflow/react` at `12.12.0`: `13.0.0-next.0` has no provenance, so `trustPolicy: no-downgrade` refuses it. It is recorded in `.peak-modern-holds.json`.

### Added

- **knip dead-code gate** in CI (`knip.jsonc`, a reason on every ignore; dead files and dependencies fail, unused exports warn), and `scripts/sync-reference-repos.ts`, which fetches the exact pinned Tauri, xterm.js and React sources into a gitignored `.repos/`.
- **`swarmd` hardening.** Admission, auth and shutdown rewritten: Bearer clients skip the handshake permit, handshakes are capped per address (no per-address cap on loopback), pending handshakes close on shutdown, shutdown signal handlers install before startup, and `swarmd` exits through `Runtime::shutdown` and attaches at the engine's head seq. Event replay is restart-safe. Service units stay up, upgrade in place and find the agent CLIs; the install scripts have regression tests.
- **Claude Code adapter for the 2.1.28x control protocol.** The `initialize` handshake, interactive permission asks and graceful interrupt are implemented.
- **Codex adapter for the real `codex app-server` 0.156.1 protocol**, with per-worker scheduler admission and session-scoped turn locks; every Codex delta stream is closed and file-change approvals are one-shot.
- **Interactive agent permissions.** The agent chat answers permission requests in the UI, and the transcript lives in the store.
- **Chat engine outside React** (`#lib/ai-chat`): a transcript that survives tab switches, faithful Anthropic streaming, whole assistant turns kept, and the API key actually sent.
- **Live, resizable PTYs.** Each worker's PTY tracks its xterm.js view; shell exits surface to the UI; terminal output streams from the event bus with history replayed on mount.
- **Process-tree metrics.** Each worker's whole process tree is measured into a typed snapshot, with honest charts and live Tokens/s.
- **Backend-backed sessions.** Session import/export, startup restore, an accessible menu and forms.
- **Keep-alive page host** using `<Activity>` and `<ViewTransition>` with transition navigation; a native modal `<dialog>` for spawn, the Popover API plus CSS anchor positioning for the model selector, native popover/dialog in the graph.
- **Typed, validated event payloads** with bounded backfill retry; globally monotonic event seqs with engine flush/shutdown; a bounded topic bus.
- **Temporal everywhere.** `date-fns` is replaced by `Temporal` with `Intl.RelativeTimeFormat` (`src/lib/time.ts`). WebKit-based webviews ship no `Temporal`, so `src/boot.ts` loads `temporal-polyfill` before first render only when it is missing.
- **Native Oxc React Compiler on its WASI binding**, replacing the Babel fallback; `pnpm check:compiler` (run with `NAPI_RS_FORCE_WASI=true` in CI) fails when core components ship uncompiled.
- **`tauri-plugin-opener`**, with a URL scope for GitHub compare pages and a path scope for worktrees; `devtools` is an opt-in feature so signed release builds ship no web inspector.
- **Release and CI hardening.** Least-privilege, SHA-pinned CI with a 3-OS Rust matrix and end-to-end tests on the production build; releases gate on CI, use environment-scoped signing, publish provenance attestations and verify end to end; a dependency audit that alerts on failure; Dependabot for actions; Pages and release deploy from a cache-free install; newest action releases. Community health files and issue forms.
- **Dev-only perf overlay** and validated system logs.

### Changed

- **Doctests run for the Tauri-free crates only.** CI and the local gate run `cargo test --workspace --all-targets` and then `cargo test --doc -p swarm-core -p swarmd`: on Windows, tauri-build's static VC runtime support puts a stub `msvcrt.lib` on a link-search path that cargo hands to every workspace doctest, which cannot link against it.
- **Agent exit signals.** Both provider adapters share one signal table: a Claude Code session killed by signal 14 now reports `SIGALRM` (was `SIG14`), and an unlisted signal reports `signal <n>` (was `SIG<n>`), matching Codex.
- **Rust.** Release builds unwind panics and use `trim-paths = "all"`; workspace lints deny `missing_lints_inheritance`, `unused_workspace_package_fields` and `unknown_lints`; `LockError` derives `thiserror`; typed provider dispatch; the bus is a bounded topic registry with one send path; `swarmd` runs blocking startup work before the async runtime serves; desktop teardown runs once in Tauri 3's plugin cleanup hook (every exit path, including restart) on a helper thread, never on a Tokio worker; the log guard is a `parking_lot::Mutex`, dropped last; the store plugin uses `Builder::new()`.
- **Main window.** `backgroundThrottling: "disabled"` (macOS 14+ would suspend the hidden webview while agents run), `scrollBarStyle: "fluentOverlay"`, `preventOverflow: true`.
- **Frontend.** OKLCH design tokens with Tailwind utilities last in the cascade; accessible shell, workspace, settings and workers (real tablist/tabpanel, ARIA tree, switch/radio semantics, AA contrast, focus rings); layout-independent keyboard shortcuts that ignore IME composition; Zod 4 idioms; `withAlpha` via CSS relative color syntax; validated command wrappers with error causes; reducer-driven ship flow with honest failure states; stable WebGPU particles with prebuilt post-process bind groups.
- **Dependencies.** Every pin moved to the newest build on any channel (see the table above), refreshed on 2026-09-25, 2026-10-10, 2026-10-11, 2026-10-13 and 2026-10-14: Tauri 3 alpha.4, Node nightly 2026-10-12, pnpm 12.13.0, Rust `nightly-2026-10-14`, tokio 1.53.3, hyper 1.12.0 (Content-Length/Transfer-Encoding and keep-alive fixes for `swarmd`), serde_json 1.0.154, `pnpm/setup` v3.1.1, `taiki-e/install-action` v2.87.28, jsdom 30.1.2, marked 18.1.1, `@xterm/xterm` 6.1.0-beta.315 (addon-fit beta.311, addon-webgl beta.309), `oxc-transform-react` 0.154.0 (its WASI binding pins `@emnapi/core` and `@emnapi/runtime` 2.0.0-alpha.6 itself, inside `@napi-rs/wasm-runtime` 1.2.5's peer range, so the `pnpm-workspace.yaml` overrides are gone), `radix-ui` 1.8.2-rc.1791984254107, `@testing-library/user-event` 14.6.8, and a `cargo update` of ten transitive crates (cc 1.8.0, deranged 0.5.9, equivalent 1.0.3, rustls-native-certs 0.8.5, schemars and schemars_derive 1.2.3, syn 3.0.9, unicode-ident 1.0.27, zerocopy and zerocopy-derive 0.8.63), knip 6.41.0 as a devDependency.
- **Model catalog.** The picker offers Claude Fable 5.1, Opus 5.5, Sonnet 5.5, Haiku 5.5 and Mythos 5.1 (Mythos stays gated behind Anthropic's verification programs), each with its own cache-read price and capability flags; persisted model keys are unchanged. Haiku 5.5 has a long-prompt price tier: a request whose prompt exceeds 100,000 input tokens, cache reads and writes included, is billed at the long-prompt rates for every token. When the API serves a refusal-fallback attempt from another model, each attempt is priced by the model that served it (Opus 5 and Opus 4.8 for Fable 5.1 and Opus 5.5, Sonnet 5 for Sonnet 5.5), not at the requested model's rates.
- **AI Req/s removed (wire change).** The AI Req/s tile is gone and `system_metrics` no longer carries `aiReqPerSec`: nothing measured it and every tick sent a placeholder `0`. The payload is `cpuPercent`, `memoryMb`, `memoryTotalMb`, `workerCount` and `timestamp`; a client that read the field must stop.
- **macOS 15.4 is the minimum.** `bundle.macOS.minimumSystemVersion` is `15.4` (Tauri defaults to 10.13). The `esnext` bundle calls iterator helpers, `Error.isError` and `RegExp.escape` without a guard, which needs a Safari 18.4-class WKWebView.
- **Playwright and CI.** `playwright.config.ts` has opt-in `webkit` and `firefox` projects beside the default `chromium` one (`pnpm exec playwright test --project=webkit`); the whole suite passes on all three (one test is `fixme` on WebKit). CI runs `pnpm test:e2e --shuffle`, so no spec may depend on order.
- **Lints.** Biome's nursery rules `noReactObjectTypeAsDefaultProp`, `noMeaninglessVoidOperator`, `noFloatingPromises`, `noReturnInFinally`, `noUnmodifiedLoopCondition`, `noXorAsExponentiation`, `useFlatMathMinMax` and `useModernMathApis` are errors; clippy's `must_use_without_reason` is denied, so every `#[must_use]` states why.
- **Repository.** `AGENTS.md` is canonical, tests are colocated, the docs site is generated from `docs/*.md`, the root is a virtual workspace, LF line endings on every OS, and README badges, prerequisites and tech stack match the pins.
- **Docs.** Comments and docs follow the post-rewrite sources (chat engine, exit teardown, native.rs, git rustdoc links); the Pages job uses an explicit `ubuntu-26.04` runner. The phase history of `docs/architecture.md` moved into 33 decision records under `docs/adr/`, and the architecture doc is now a current-state reference; `docs/api.md` and `docs/daemon.md` were rewritten against the registry (36 commands plus 3 desktop-only), the event stream and the wire protocol, and describe the Windows daemon as a per-user logon Scheduled Task; README and the docs site describe Tauri 3. ADR-0034 to ADR-0037 record the fix wave's decisions: fail-closed persistence, the AI tool approval gate and file scope, the model catalogue priced per attempt, and the WebKit 18.4 / macOS 15.4 floor.

### Deprecated

- Nothing new. `tauri-plugin-shell`'s deprecated `open` is removed (see Removed).

### Removed

- **`useTheme` hook.** Reduced-motion readers subscribe to the atom directly, which carries its own media-query listener; `App` no longer mounts a theme subscription.
- `tauri-plugin-shell` (replaced by `tauri-plugin-opener`), the Babel React Compiler fallback (`@babel/core`, `@rolldown/plugin-babel`, `babel-plugin-react-compiler`), `date-fns`, the unused `fs:allow-mkdir`/remove/rename grants, `updater:default` from the webview capability, the dead `ParticleCanvas` duplicate, and `#lib/fs` (its calls conflict with the narrowed grants).

### Fixed

- **Service managers wait out the event drain.** `TimeoutStopSec` in `swarmd.service` and `ExitTimeOut` in the launchd plist rise from 60 s to 180 s: the 52.5 s a stop can take before the event drain plus the drain's 120 s `DRAIN_CEILING`, with margin. At 60 s, systemd or launchd could kill `swarmd` mid-drain, before it logged the events left unpersisted.
- **Shutdown no longer drops events on a slow disk.** Since every persistent event costs a disk flush, the 2.5 s event-writer drain at exit could run out while accepted events were still queued, and an exiting app or `swarmd` never wrote them (the first Windows CI run committed 407 of 500 in `lifecycle::tests::shutdown_persists_everything_recorded_before_it`, [job](https://github.com/ABCrimson/Swarm/actions/runs/38546843636/job/115795064860)). The drain now has no budget: shutdown closes the sinks and waits until the writer has committed the last event accepted before it, logging progress every 5 s. Only a 120 s safety ceiling (`DRAIN_CEILING`) ends it early, and that is logged at error level and fails the shutdown with the number of accepted events left unpersisted. `Runtime::shutdown`'s argument now bounds only the agent sessions, and `OrchestrationEngine::shutdown` takes no argument (ADR-0039, amended 2026-10-14).
- **Windows test executables load again.** The desktop crate embeds its Common Controls v6 manifest through the linker for every executable it links (tauri-build reaches only the binaries), so the lib and integration test harnesses no longer fail with `STATUS_ENTRYPOINT_NOT_FOUND` on the old `comctl32.dll`; the CI Rust matrix now runs `cargo test` on Windows for the first time.
- **Provider stderr redaction.** A credential cut by the 4 KiB stderr tail is now dropped instead of persisted half-redacted, and Codex probe output is redacted before it reaches `agent_probe` callers.
- **The browser build no longer spawns webview workers.** A build without `localAiChat` (`swarmd --serve-ui`) disabled the Webview Anthropic provider in the spawn dialog, but the command palette's Spawn Worker and template apply still created webview workers there. The palette command is now absent, template cards that spawn workers are disabled with "Available In The Desktop App Only", and `spawnWorkerFromSpec` and `applyTemplate` refuse with that reason.
- **Events fail closed.** An event whose seq cannot be reserved or whose append to the log fails is no longer emitted anywhere: not to the webview, not to the broadcast fanout, and `head_seq` does not move. The caller waiting on that event's seq is told. A failed append leaves a one-seq gap that an ephemeral `system_log` error explains, and clients skip it on backfill; a failed reservation rolls the seq counter back, so it leaves no gap, and events are dropped until the log recovers. Before, a failed append was logged and the event was delivered anyway, so a client could hold events the log could not replay. `worker_state` is emitted under the registry entry lock, and `reap()` trusts `try_wait()` over a kill's return value (portable-pty 0.9.0's `kill()` result is only advisory).
- **Persistence and events.** The config and sessions files are never clobbered when damaged, and writes are durable and atomic; `plugin-store` no longer overwrites Rust-owned config; deleting a session deletes its snapshots; a late permission answer never overwrites an expired request; custom tools keep legacy free-text parameter names; templates re-read after a write.
- **Git.** The ship chain and git runner use a deny list, porcelain v2 `-z`, raw stdout, graceful timeouts and stdin pathspecs; a timed-out git leaves no `index.lock`; an orphaned prose stream aborts on unmount.
- **Desktop shell.** The "already running" dialog no longer deadlocks on the main thread (certain on macOS); the single-instance lock is released on drop; the release log is written from a background thread and flushed at exit; "Open Compare Page" works again (the old shell `open` regex rejected every https URL) and compare pages work on any GitHub host; dialog-granted folders reach their dot entries on macOS and Linux; `ClientFrame`'s `Debug` never prints the daemon token or RPC args; IPC spans stop recording prompts, file contents and keystrokes.
- **Workers and agents.** No console window for provider CLIs on Windows; no fragments after a line overrun; capacity reserved before side effects; the PTY master is kept; `session_remove_worker` keeps its provenance; workers rehydrate on startup and the detail panel does not leak state across workers.
- **Tools and AI.** Every tool input is validated, custom-tool schemas are safe, the `run_command` copy is honest; executed tool results are recorded on cancel and a refusal rolls back only its round; system injections are never stranded.
- **UI.** Error-boundary retry budget and honest labels; SplitPane persists once per drag and clamps stored sizes; lossless JSON/JSONC highlighting; log tail-follow that follows, with deferred search; palette spawn/kill really act, with unique names and a 10 s kill confirmation; one distinguishable colour per metric; opaque terminal selection color; reduced motion also zeroes delays; per-type toast colors; xyflow base styles restored; the history date range ignores a bound `Temporal` cannot read; the app renders at once outside the desktop shell; `swarmd`'s served UI loads runtime `<style>` elements and `data:` fonts, and a missing `/assets` file is never marked immutable; the workspace file tree renders every visible row (it drew only the overscan rows before) and the file viewer refuses files over 2 MiB and binary files; palette ranking uses modern-cmdk's persisted frecency.
- **Remote UI transport.** The `swarmd` WebSocket transport subscribes before the first connect, rejects structured RPC errors unchanged (as Tauri IPC does), bounds the handshake, ignores stale sockets' handlers, ignores a malformed `#t=` fragment instead of blanking the app, stops reconnecting on a refused token (4401), and replaces half-open sockets.
- **Session export.** The round-trip, template capture and citation stripping.
- **Browser build and startup state.** Desktop-only controls gate on `hasCapability()` and show "Available In The Desktop App Only" instead of failing, `checkForUpdates()` rejects with "Update Checks Need The Desktop App" rather than reporting up to date, and the Settings API key form and the Ship preview's summary generation are disabled without the webview AI chat (the key is never read over `swarmd`), and session delete confirms with `window.confirm` without the Tauri bridge. Startup session restore replays deletion and worker-membership events received while the snapshot loads. The agent concurrency cap ("AI Concurrent Stream Limit") is acknowledged by the backend: it rolls back with an alert and Retry on failure or a 10 s timeout, and adopts the backend's value at launch. The spawn dialog's header close button respects the mid-spawn guard.
- **Ship over `swarmd`.** A ship commit or push no longer fails at 30 s: each ship command waits for the sum of the daemon's git budgets it can run plus a margin (`rpcDeadlineMs`, pinned to `git/cli.rs` by a test). A lost reply, a reply past its deadline, or a late `ship_settled` receipt shows as "Awaiting Confirmation" with no retry button and reconciles from the replayed ship events, then returns to idle for a preflight reload if nothing arrives. A link watchdog closes a socket that goes silent under a pending call. The browser build no longer calls the desktop opener after a ship.
- **A dropped Claude Code spawn or probe no longer leaks.** A `spawn` future dropped mid-handshake used to leave the `claude` child running (std `Child` does not kill on drop); the child is now killed and reaped and no session is announced. A dropped `probe` future also removes its private `swarm-claude-probe-*` directory.
- **Killing a worker stops its agent first.** `kill_worker` used to remove the worker, its shell and its worktree before it shut the agent session down, so a provider turn could keep running against a checkout being deleted, and a session still in its handshake could outlive the kill. The kill now marks the worker closing, waits for attaches in flight, shuts the session down (and waits for any other shutdown of it already running, from a second kill or `agent_shutdown`), and only then kills the shell and reconciles the worktree. While a worker is closing, `agent_spawn`'s attach, `agent_send_turn`, `agent_cancel` and `agent_permission_respond` fail with the new error ``Worker `<id>` is closing``. When `kill_worker` returns, no session of the worker is registered, handshaking or shutting down ([ADR-0040](docs/adr/0040-kill-stops-the-session-first.md)).
- **The ship receipt, the concurrency cap and the stop budget now match what the server did.** `ship_compare_url` settles its receipt from the worker's own recorded push (`PushRecord`), so it no longer takes `commitSha` or `pushedRef` and the receipt cannot carry a value the caller made up. `set_agent_concurrency` and `set_max_workers` reply with the cap in force, and the app shows and acknowledges that value and keeps one call of each in flight (a value requested meanwhile waits in a one-slot queue and goes out when the call settles or its 10 s ack timeout fires, and a call that settles late after a newer one makes the app send the latest value again), because the daemon orders calls only from the moment each reaches its lock. `swarmd` gives workers 40 s to stop (`STOP_WORKERS_TIMEOUT`, was 10 s, shorter than an adapter's 30 s handshake plus teardown), and `TimeoutStopSec` (`swarmd.service`) and `ExitTimeOut` (`dev.crimson.swarmd.plist`) are 180 s (see "Service managers wait out the event drain" above); the Windows Scheduled Task still stops without a graceful window. Snapshots, saved templates and automatic snapshots gate on a new `localStores` transport capability instead of `isTauri()`, so the browser build served by `swarmd` disables them.
- **The event log survives power loss.** It now commits with `synchronous=EXTRA` (FULL's per-commit WAL sync in WAL mode) and `fullfsync=1` (so macOS flushes the drive cache) instead of `synchronous=NORMAL`, and refuses to open with anything weaker, so a committed event and a seq reservation now survive an OS crash or power loss as well as a process crash (on storage that honours flushes), and a seq is never reissued after one. Each persistent event now waits for a flush of the `-wal` file, and events queued behind it wait too: measured on ext4 in a WSL2 VHD, about 2 ms per event (roughly 500 events/s against about 27,000 with `NORMAL`); through `/mnt/c` about 1 ms more at p50 ([ADR-0039](docs/adr/0039-event-log-flushes-every-commit.md), [Performance](docs/performance.md)).
- **Overlapping settings changes no longer leave the file and the live cap disagreeing.** Two concurrent `set_agent_concurrency` or `set_max_workers` calls could leave the file holding one value and the live cap another. Each command now holds its setting's lock (FIFO) across the config write and the live apply. Calls apply in the order they reach the setting's lock, and the file and the live cap always end on the same value. Each request runs as its own task, so two requests sent without waiting for the first reply can reach the lock in either order; the app therefore keeps one `set_max_workers` call in flight, as it does for `set_agent_concurrency`: a Worker Registry Cap committed meanwhile waits in a one-slot queue (the latest value replaces any older one) and goes out when the call settles or its 10 s ack timeout fires, and a failure rolls the field back with an alert and Retry. Each reply is the cap in force once that call has applied (a number; it was `null`).
- **Ship size guard measures the committed blob.** A staged-only commit is the index, but the 5 MiB deny rule read the working-tree file, so a blob staged over the limit and then shrunk on disk was committed. Staged mode now measures the index blob (`git ls-files --stage`, then `git cat-file --batch-check`); "all" mode measures the file about to be staged, and the index is measured again right before `git commit` in both modes. The guard holds before hooks run: a pre-commit hook runs inside `git commit` and can stage a file it never measured. Non-UTF-8 file names are matched the way the status snapshot decodes them.
- **Push binds the commit, not the branch.** `git_push` resolved a sha and then pushed `refs/heads/<branch>`, so a commit that landed in between was pushed while the receipt named the older sha. It now pushes `<sha>:refs/heads/<branch>` (still never forced), resolves the sha from the branch tip it already read, and records the upstream afterwards (a sha source does not set one). Every successful push is also recorded in the worker registry, and the compare page and its receipt read that record, not the caller or the live branch. `PushOutcome` gains `remote` and `remoteRef`.

### Security

- **rustls 0.23.46.** Four advisories published 2026-10-14 against 0.23.45 (RUSTSEC-2026-0346 to -0349: Debug impls exposing TLS session secrets, buffered data sent after ECH rejection, unbounded Brotli certificate decompression, a ServerHello downgrade); the patched release reaches the app through reqwest, the updater plugin and the platform verifier.
- **`source-map-js` pinned to 1.2.2.** `css-tree` (reached through `jsdom`, a dev dependency) still resolves a version GHSA-68fv-2mgg-jv7q flags for an event-loop denial of service; a `pnpm-workspace.yaml` override pins the patched release so `pnpm audit` in CI passes.
- **One escaping module for displayed paths and names.** `escapeForDisplay` moved out of `ApprovalArgs.tsx` into `src/lib/display-escape.ts`, and the file viewer now escapes its header, its tooltip and the contents region's accessible name too (a path containing a right-to-left override, U+202E, shows the visible text `\u202E` instead of silently reordering). The agent chat, approval rows and ship preview import the same function.
- **Rendered names and paths go through `escapeForDisplay`.** The file tree, worker detail and list, graph nodes and context menu, causality trace, session cards and toasts, history search, template cards, the spawn dialog's project root and the error notices that echo it, the agent model badge, the command palette's Kill entry, tool-call and permission headers and the ship preview's tool names escape a bidi override or other control character instead of rendering it, so a file, branch, worker or session name cannot spoof what the user reads. Display only: commands, IPC calls, keys and comparisons still get the raw value (so does a workflow export). Export-location toasts show the path the user chose in the save dialog unescaped.
- **Agent sessions trust no repo configuration** ([ADR-0038](docs/adr/0038-agent-provider-trust-model.md)). A repo's `.claude/settings.json` could run commands (`apiKeyHelper`) and redirect the CLI (`env`) before any approval; the Claude Code probe and every tier now pass `--setting-sources ""`, and SWARM appends only the repo's `permissions.deny` strings (at most 8 KiB of JSON) to the inline deny list. As a result a Standard or WriteEnabled worker no longer receives the repo's `CLAUDE.md`, `.claude/rules`, `.claude/skills` or `.claude/agents`. The probe runs in a fresh private directory instead of the shared temp root; every tier denies `EnterWorktree` and `ExitWorktree` and Restricted also denies `PowerShell`, `DesignSync`, `WebSearch` and `PushNotification`; bypass and auto permission modes are disabled in the inline settings. Both adapters refuse a relative, empty or missing working directory and find the CLI only on absolute `PATH` entries (an npm `claude.cmd` maps to its `claude.exe`).
- **Webview AI tools ask first.** `run_command`, `spawn_worker`, `kill_worker`, `write_file` and `read_file` wait for the user's approval (Allow Once, Allow For Session or Deny) inside their own `execute`, so no caller can skip the gate. A session grant covers one exact call, keyed by tool, worker and argument (the exact command string, the path as given, the worker name for `spawn_worker`); it never releases another pending call, and `write_file` never gets one. The prompt lists every validated field that will run as escaped data (backslashes doubled; newline, carriage return and tab as `\n`, `\r`, `\t`; other control, bidi and zero-width characters as `\uXXXX`), and a long value is cut with a count of the hidden characters: Allow stays disabled until each cut value has been expanded once, and commands and file paths are never cut. Stopping a turn or killing its worker denies the turn's pending tool calls, so neither leaves a parked turn or its stream slot behind.
- **`read_file` and `write_file` scope.** The paths are canonicalized (symlinks resolved, an existing write target included, which also expands Windows 8.3 short names) before the scope and deny-list checks, and the deny list compares names case-insensitively: `swarm-config.json` (the API key), the daemon token and its `.daemon-token.<rand>` mint-time temp file, the backup files named after them, and `~/.ssh`, `~/.gnupg` and `~/.aws`. On Windows a write is refused when the file name contains `:` (an NTFS alternate data stream), ends in `.` or a space, or is a device name (`CON`, `NUL`, `COM1`, `COM¹`, ...).
- Dialog-grant-only filesystem scopes with a deny scope over secrets (see Breaking); devtools excluded from release builds; command args normalized before `RemotePolicy`; `is_secret_key` hardened; daemon token and RPC args redacted from `Debug`; `swarmd` admission and auth hardened; browserslist refreshed for GHSA-73wf-gq98-2v4g; least-privilege, SHA-pinned workflows with attested releases; per-command ACL for the app commands (see Breaking).
- **`worker_input` previews no longer leak credentials the terminal would reassemble.** The preview stripped control characters one at a time before redacting, so a credential edited with backspace or DEL, split by an escape sequence, a readline editing key, or an invisible code point reached the event log and the `swarmd` fanout unredacted. The preview is now withheld (`[preview withheld: line editing]`) when the input contains any control other than CR or LF (BS, DEL, TAB, ESC, C1 controls). Otherwise the raw text is redacted, every format and default-ignorable code point is dropped, CR and LF become spaces, and the text is redacted again before the 120-character cut. CR overwrite is not modelled: readline ends the line at CR, so the shell receives two lines.
- **WebView2 SmartScreen stays on.** `additionalBrowserArgs` replaces wry's Windows default, and the string had copied that default verbatim, including `msSmartScreenProtection`. SmartScreen vets downloads and navigations, so the flag is dropped (`msWebOOUI`, `msPdfOOUI` and WebGPU stay) and the policy is pinned in `config_contract`.
- **The release verifier sends its token only to this repository's asset URLs.** `verify-updater-manifest.sh` sent the job's `contents: write` token to every `platforms.*.url` in `latest.json`. Each URL is now checked up front against two forms scoped to `$GITHUB_REPOSITORY` (`api.github.com` asset URLs and `github.com` release downloads); only the API form carries the token, and curl is pinned to https and never follows a redirect with the token (`--location-trusted` is not used).
- **Provider stderr in failure messages no longer leaks glued or half-read credentials, and more credential shapes are redacted.** `stderr_snippet` now strips ANSI escapes before redacting (a colour code glued to a token, as in `[0msk-…` or `[0mhttps://u:p@h`, defeated the word boundary the patterns anchor on) and drops an unterminated trailing run (the drain thread can sit between two reads of one write, so it may be the front half of a token). `redact` also covers AWS temporary key ids (`ASIA…`), Google API keys (`AIza…`), Google OAuth access tokens (`ya29.…`), JWTs and `Bearer` tokens (the word stays). The Claude Code probe directory's drop guard is armed before the directory is created, so a probe future dropped during the create no longer leaves an empty directory behind.
- **The ship preview shows the host `git push` reaches.** Preflight and the compare page read `origin`'s push URL (`git remote get-url --push --all`), so a `remote.origin.pushurl` or `url.<base>.pushInsteadOf` set in a worktree no longer leaves the preview showing the fetch host while the push goes elsewhere, and an `origin` with more than one push URL is a blocker. `https://evil.example?@github.com/o/r` (git pushes it to evil.example) no longer parses or redacts into a github.com URL: the parser ends a URL authority at `?` and `#` and refuses a second `@`, an scp-like host is what follows the last `@` (as OpenSSH reads it), and redaction stops a userinfo at `?`/`#` but takes it to the last `@`, so a password containing `@` no longer leaks its tail.
- **The webview can open no path.** `opener:allow-open-path` (`$HOME/.swarm/worktrees/**`, every file an agent could write there) is gone from the capability; the worker detail's worktree link calls the new native command `open_worker_directory` with a worker id, and the shell opens only that worker's registered worktree directory, refusing a file, symlink or junction in its place.

### Earlier on this line (2026-08-27, already on `main`)

#### Changed

- **Modern layout + de-bloat (2026-08-27)** — a house-rules `CLAUDE.md` was added at the root (distilled from the original build spec), the build spec itself was archived to `docs/history/SWARM_NEW.md`, and the superpowers plans moved under `docs/superpowers/plans/`.
- **Evergreen bump + idiom pass (2026-08-27)** — Rust `nightly-2026-08-21` → `nightly-2026-08-27`, pnpm `11.21.0` → `12.0.0` GA, Node engines `26.7.0` → `26.8.1`; React/React-DOM → `canary-a1124489-20260826`, Zod → `4.5.0-canary.20260827`, TypeScript → `7.1.0-dev.20260826.1`, `@playwright/test` → `1.63.0-alpha-2026-08-27`, Vitest + `@vitest/coverage-v8` `4.1.10` → `5.0.0-rc.2`, jsdom → `30.0.1`, `@testing-library/jest-dom` → `7.0.1`, `radix-ui` → `1.7.0-rc`, recharts → `3.11.0-canary.0`, xterm betas, `@xyflow/react` `12.11.5`, jotai `2.20.3`, uuid `1.26.0` plus a full `cargo update` of the transitive tree. Several of 0.13.1's deliberately-held pre-releases (Vitest 5, jsdom 30, pnpm 12, radix 1.7) landed here now that they've stabilized; dashmap 7-rc, libc 1.0-alpha, jotai 3-alpha, and date-fns 5-alpha remain held. Gate: 621 Vitest + 391 cargo tests green, typecheck/lint/build clean.

#### Docs

- **Accuracy + aesthetics overhaul (2026-08-27)** — every doc re-verified against the modernized tree: README badges/tech-stack/status synced to `v0.13.1` and the new pins, the Rust test-coverage table rebuilt from current per-module counts, stale `swarm-orchestrator/` paths removed from the setup guides, Vite chunk-splitting terminology corrected to `codeSplitting` (the shipped `vite.config.ts` API), and the docs site pages synced to match. The API reference's table of contents now lists every Registry command (`set_max_workers`, `session_remove_worker`, `set_agent_concurrency`, the Config commands); the previously-undocumented `session_worker_removed` event joined both type-tag tables; the architecture module map and invoke-table were completed against the live command surface; the contributing guide's frontend-test table now covers all five `src/__tests__/` directories with real file counts; and SECURITY.md's release-pipeline gap note was refreshed to the post-v0.13.1 reality.

---

## [0.13.1] - 2026-08-22

Maintenance & modernization release — no new user-facing features (the app behaves identically to 0.13.0). The repo went public, the whole stack moved to its bleeding edge, the layout was flattened, and the human-facing docs became a hosted site.

### Changed

- **Bleeding-edge dependency sweep** — canary/pre-release tips where they exist plus safe bumps: React/React-DOM `19.3.0-canary-eafeac09`, Zod `4.5.0-canary`, TypeScript `7.1.0-dev`, `@playwright/test` `1.63.0-alpha`, Biome `2.5.10`, Vite `8.2.2`, `@vitejs/plugin-react` `6.1.0`, motion `13.1.1`, immer `11.1.18`, `@anthropic-ai/sdk` `0.120.0`; Rust toolchain → **nightly-2026-08-21**, axum `0.8.9`, tower-http `0.7.0`, tokio-tungstenite `0.29.0` (aligned to axum's `ws` to keep one copy), uuid `1.24.1`, getrandom `0.4.3`, futures-util `0.3.34`; CI actions → v7. Day-one-alpha / stalled-rc majors (dashmap 7-rc2, libc 1.0-alpha, vitest 5-rc, jsdom 30, pnpm 12-rc, jotai 3-alpha, date-fns 5-alpha, radix 1.7-rc) were deliberately **held** pending dedicated migrations.
- **Repo flattened to root** — the app moved out of the `swarm-orchestrator/` subfolder; the repo root is now the project (CI, Tauri config, and every doc path repointed; git history preserved as renames).
- **Updater endpoint corrected** — `tauri.conf.json`'s updater slug pointed at the dead `crimson-dev/swarm-orchestrator`; repointed to `ABCrimson/Swarm`. With the repo now public, its `releases/latest` `latest.json` is publicly fetchable, so in-app updates resolve and work.

### Added

- **Documentation site** — the six human-facing docs (architecture, API, daemon, performance, e2e, contributing) are now a dark-only, self-contained crimson-design site deployed to **GitHub Pages** at [abcrimson.github.io/Swarm](https://abcrimson.github.io/Swarm/), with a sticky scroll-spy TOC and a bleeding-edge SVG favicon.

### Docs

- Full accuracy sweep: every project `.md` was audited against the code, and the top-level docs (README, SECURITY, contributing, architecture, API, performance) were corrected from 0.10.0-era drift to the shipped v0.13.x reality — plus a new root README with a hand-crafted SVG hero and a native Mermaid architecture diagram.

---

## [0.13.0] - 2026-08-15

Seven PRs since the 0.12.0 tag: the headless `swarmd` daemon shipped end-to-end — remote WebSocket transport with reattach-by-seq-replay, then release binaries and non-elevated per-user service units for all three platforms; a second agent provider (`CodexAdapter` over `codex app-server` JSON-RPC) that proves the adapter trait survives a structurally different protocol family; the ship chain's machine-verifiable causal PR body; the agent-UI polish pass; Playwright end-to-end tests running in CI for the first time in the project's history; and a small-debts hardening wave (live-adjustable concurrency, session pruning, ship config-leak defense).

### Added — Headless daemon: `swarmd` + remote WebSocket transport (Phases 2-3)

- **`swarm_core::runtime::Runtime`** (`crates/swarm-core/src/runtime.rs`) — the shared constructor both shells now call: worker registry, session manager, message bus/router, the ordered event log, the background metrics loop, the git capability probe + startup worktree prune, and the agent scheduler's executor closure, all in one place. `swarm-desktop`'s `lib.rs` setup body shrank to path resolution + this call + `app.manage()`; nothing about what it constructs changed.
- **Single-instance lock, first in the sequence** (`swarm_core::lock::SingleInstanceLock`) — OS-native advisory locking (`flock(2)` on Unix, a deny-all Windows share mode), acquired before the event log is opened by BOTH shells. Two engines on one `swarm-events.db` would collide on the primary key while live emission kept assigning duplicate `seq`; a losing contender gets a Title Case message naming the winner's pid (and bind address, for `swarmd`).
- **`swarm_core::commands::Registry`** — one `name -> handler(Ctx, Value)` dispatch table; every command's real logic now lives exactly once, in `swarm_core::commands::*`. Both the `swarm-desktop` `#[tauri::command]` wrappers (now thin JSON-marshaling shims) and `swarmd`'s WS `rpc` dispatcher call the same `Registry::dispatch`. A CI-checkable contract test (`registry_contract.rs`) parses `lib.rs`'s own `generate_handler!` source via `include_str!` and asserts it matches `Registry::keys() ∪ NATIVE_ONLY` (`check_for_updates`, `send_notification` — the two commands that need a live webview/OS plugin).
- **`swarmd`** (`crates/swarmd`, new workspace member, `[lib]` + `[[bin]]`) — the headless daemon: runs the identical `Runtime`, no webview, no `tauri`/`tauri-plugin-*` link-time dependency (a separate binary, not a `--headless` flag — Tauri links `libwebkit2gtk` at build time on Linux). Authenticated WebSocket at `/ws`: `hello`/`ready`/`event`/`replayEnd`/`rpc`/`rpcResult` frames (`swarm_core::protocol`, serde-only); server-side `stream_from`-equivalent replay subscribes to the engine's broadcast fanout BEFORE reading SQLite (no snapshot/live hole) and re-runs the identical paging routine on `RecvError::Lagged`; two-lane per-connection backpressure (persistent events block the connection, never the engine; ephemeral events — `worker_output`/`system_metrics`/`system_log`/`agent_turn_delta`/terminal `worker_input` — drop newest-first above a watermark). 256-bit token (`getrandom`, hex, 0600/DACL-permissioned, persists across restarts), non-loopback bind refused on a fresh data dir, constant-time (`subtle`) compare, `Host`/`Origin` validation on every WS upgrade, `read_config` denies secret-shaped keys at the WS layer before the registry ever sees the request. `--serve-ui <dir>` serves a `pnpm build:web` bundle via `tower-http::ServeDir` with a CSP header excluding `api.anthropic.com`. New direct dependency: `axum` (the one genuinely new crate in the tree — `tower-http`/`getrandom`/`subtle`/`libc`/`futures-util`/`tokio-tungstenite` were already present transitively at the exact pinned versions). Integration test suite drives a REAL axum server + REAL `tokio-tungstenite` client through cold-attach handshake, reconnect-with-replay exactness, rpc round-trip, and the auth/secret-denial matrix.
- **`src/lib/transport.ts`** — `Transport` interface (`invoke`/`listen`/`connect`/`capabilities`) with `tauriTransport` (today's Tauri IPC code, moved intact) and `wsTransport` (reconnect with backoff+jitter, `hello{lastSeq}` on every reconnect sourced from `event-bus.ts`'s new `getLastSeq()` export, token from `location.hash` → `sessionStorage` with immediate fragment scrub). Selected once at module load by a Vite `define` (`pnpm build:web` only); `pnpm dev`/`tauri dev`/`tauri build` are completely unaffected. `src/lib/tauri.ts` keeps its entire public API — all 44 files that reference `#lib/tauri` (source and tests; `grep -rl "#lib/tauri" src` — 41 unchanged importers plus the 3 seam files themselves) needed zero changes outside `tauri.ts`/`event-bus.ts` (verified via `git diff`) — delegating through the selected transport; `isTauri()` keeps its exact original meaning, a new `hasTransport()` backs the handful of command wrappers that work over either transport.
- **`pnpm build:web`** (`vite build --mode web`, output to `dist-web/`, never colliding with the Tauri bundle's `dist/`).
- **Vitest `wsTransport` suite** (16 tests, fake `WebSocket`): handshake/token handling, replay-then-live delivery, control-frame-vs-event-frame classification at the boundary, mid-replay disconnect + exponential-backoff reconnect with a correctly-refreshed `lastSeq`, auth-failure surfacing, rpc round-trip.
- **`src/lib/kv.ts`** — a `Kv` abstraction (`TauriStoreKv` / `DaemonConfigKv`) as the migration target for the four `@tauri-apps/plugin-store` call sites (`lazy-store`/`templates`/`snapshots`/`store-integrity`); landed and unit-tested in isolation, not yet wired to any of the four (deferred — none are on the MVP remote surface).
- **Docs:** `docs/architecture.md` gained a "Runtime Modes" section; `docs/api.md` gained a "Wire Protocol (swarmd)" section covering every frame shape and the auth/replay/backpressure model.

### Added — Headless daemon Phase 5: service units + release binaries

- **`swarmd` now ships as a release binary.** `release.yml` builds `swarmd` for all four targets (`x86_64-pc-windows-msvc`, `aarch64-apple-darwin`, `x86_64-apple-darwin`, `x86_64-unknown-linux-gnu`) and attaches each as `swarmd-<target>` plus a `.sha256` to the draft release, alongside the desktop bundles. The build step runs on **`workflow_dispatch` too** (upload gated to tag pushes), so a tag-free dispatch dry-run validates the daemon build+package across every platform before any real release — mirroring how the existing `tauri-action` step only publishes when `tagName` is non-empty. A new `verify-swarmd-binaries` job asserts all four are attached, matching the existing `verify-updater-manifest` self-check.
- **Per-user service units** (`crates/swarmd/service/`) install `swarmd` as a background service that starts on login and restarts on failure: a **systemd `--user` unit** (`swarmd.service`) on Linux, a **launchd LaunchAgent** (`dev.crimson.swarmd.plist`) on macOS, and a **per-user logon Scheduled Task** on Windows. All three run **non-elevated, as the invoking user** — swarmd runs worker agents as you and touches your app-data and repos, so a root/SYSTEM service would be both wrong and needlessly wide. Idempotent `install.sh`/`uninstall.sh` (Linux + macOS, with launchd path substitution and `0700` logs so the token-bearing connect URL is never world-readable) and `install.ps1`/`uninstall.ps1` (Windows, output redirected to a user-private `%APPDATA%` log). Uninstall never touches the data directory or event log.
- **Loopback-first by design.** No unit passes `--bind`; swarmd already refuses a non-loopback bind on a data directory with no token yet, so every install is loopback-only until you deliberately establish the token and front it with your own TLS/tunnel.
- **Docs:** new `docs/daemon.md` — the operator guide (getting the binary, quick start, per-platform service install, retrieving the connect token, the two-step for reaching the daemon off-box, the security model, uninstalling).
- **Scope note — Phase 4 (scrollback reattach fidelity) resolved by design, not code:** the ordered log already replays every *persisted* event on reattach, and `agent_block` (the settled turn content) is persisted — so an adapter-path worker reattaches faithfully; only the ephemeral `agent_turn_delta` "typing" animation is lost, by the same design decision that keeps it off the WAL. The remaining scrollback gap is specific to the ephemeral `worker_output`/`ai_stream_delta` webview path, which is slated for retirement (`is_persistent`'s own comment ties `ai_stream_delta`'s eventual removal to the webview path it serves). Building a PTY scrollback ring buffer now would be fidelity investment in a retiring path; it is intentionally deferred to the webview-retirement decision, which itself waits on post-release cost/latency soak data.

### Added — Multi-provider agent adapter layer (Phase 4: `CodexAdapter` + bus disposition)

- **`CodexAdapter`/`CodexSession`** (`crates/swarm-core/src/agent/codex.rs`) — the second concrete `AgentAdapter`/`AgentSession` implementation, driving `codex app-server`'s stateful, bidirectional JSON-RPC 2.0 protocol (as opposed to Claude Code's one-way `stream-json`) over the same `spawn_piped` substrate. **Lands with zero changes to either trait method's signature** — the trait pair proven to survive a genuinely different protocol family. The one addition, `Capabilities::interactive_permissions`, is exactly the kind of change the trait's own design anticipated (a new field on a plain data type it already returns, not a new method).
- **A real interactive-permissions round-trip** — `CodexSession::respond_permission` writes a matching JSON-RPC response back to the child process, unblocking a turn genuinely waiting on it; the opposite of `ClaudeCodeSession::respond_permission`'s documented no-op. New `agent_permission_respond` command (`workerId`/`requestId`/`decision`) — the multi-provider plan anticipated it but nothing needed to call it through the command layer until Codex made the round-trip real. `agent_permission_request`'s `suggestedDecision`/`denialSubclass` stay absent for a Codex session — the event IS the pending question, not a report of an already-decided one.
- **Codex is not installed on the build machine** — every fixture under `crates/swarm-core/tests/fixtures/codex/` is AUTHORED from the multi-provider plan's cited method names (`item/started`, `item/completed`, `item/agentMessage/delta`) plus this adapter's own JSON-RPC extrapolation for the rest (`thread/start`, `thread/sendMessage`, `turn/completed`, `turn/failed`, `approval/request`); `codex.rs`'s module doc carries the full ASSUMPTIONS list a live install must confirm. `approvalPolicy`/`sandboxPolicy` string tokens (`untrusted`/`on-request`/`on-failure`, never `"never"`; `read-only`/`workspace-write`, never `"danger-full-access"`) are grounded in the real Codex CLI's documented config vocabulary — higher confidence than the JSON-RPC shapes carrying them. `resume` is honestly `false`: `CodexAdapter::spawn` explicitly rejects a spawn spec's `resume` field rather than silently ignoring it.
- **A genuine cross-task race, found by a flaky test under full-workspace load** — promoting a turn's confirmation sentinel to its real, server-issued `TurnId` originally happened in `send_turn`'s own post-`.await` continuation; since resolving a oneshot only wakes the awaiting task without preempting the current one, already-buffered notifications (including the terminal one) could process first on the single-threaded reader task, corrupting the turn's settlement. Fixed by moving the promotion into the reader task's own synchronous response handling.
- **Review hardening (FIX-1/2/3): wire-order independence + turn/failed coverage.** `settle_turn` no longer depends on `thread/sendMessage`'s response arriving before its turn's terminal notification — it now trusts the notification's own `turnId` and settles exactly once regardless of which line wins the wire race (previously: zero `agent_turn_settled` events plus a stuck `in_flight_turn` that `teardown` would later misreport as an ungraceful-exit error). Proven both orders by dedicated tests, plus a new `turn/failed` fixture exercising the previously-entirely-untested failure code path.
- **Registry + spawn routing:** `agent_spawn`/`agent_probe` now dispatch to `ClaudeCodeAdapter` or `CodexAdapter` by `ProviderId`; every other agent command stays provider-generic, reaching the live session purely through `AgentSessionRegistry` by worker id. `SpawnWorkerDialog` offers Codex as a third provider option, each provider probed and disabled independently (one provider's unavailability never masks the other's).
- **Bus disposition, part 2 — the bus is the routing layer, not dead.** DELETED `create_pipeline`/`execute_pipeline`/`PipelineStage`/`apply_transform` (~150 lines — `execute_pipeline` never awaited a stage's completion; `apply_transform` only ever narrowed the INITIAL payload) plus the `bus_subscribe`/`bus_create_pipeline`/`bus_list_pipelines` commands (`bus_subscribe` was a second subscription primitive with zero callers anywhere in the shipped app). `Router::send_direct`/`send_broadcast` now emit `bus_message` onto the ordered spine THEMSELVES, unconditionally — before this, delivery depended entirely on an active `bus_subscribe` forwarder task that nothing ever started, so a sent message had nowhere to go in practice. `causeSeq` threads through `bus_send`/`Router` onto the emitted envelope. Registry entry count: 37 → 35 (ship's `ship_context` had already brought it to 37; +1 `agent_permission_respond`, −3 deleted bus commands — the drift-proof contract test ratified 35 after the rebase).
- **Tests:** 14 new `CodexAdapter` fixture tests (happy turn, tool-call correlation, the interactive approval round-trip — proven by a fake server that hangs until the real response arrives — kill-mid-turn, a Codex-specific pre-confirmation death edge case, framer-error, busy rejection, idempotent shutdown, the `"never"`-approval-policy-unconstructible proof, probe honesty, capability honesty) plus new `Router`/bus tests asserting `bus_message` emission with zero active subscribers.

### Added — Ship chain Phase 2: the causal PR body

- **`EventLog::events_for_worker_between(eventTypes, workerId, from, to, limit)`** (`orchestration/log.rs`) — worker-AND-type-scoped in the SQL itself (`json_extract(payload, '$.workerId') = ? AND type IN (...)`), fetched newest-first with the oldest rows dropped on overflow, returning `(events, truncated)`. Closes a silent-truncation bug in the first cut of `ship_context`: a range-wide cap applied BEFORE filtering to one worker let a busy multi-worker session's OTHER workers crowd the shipping worker's own newest, most ship-relevant turns out of the fetched window entirely, with no signal that it had happened. `events_between` (the plain bounded-range primitive, unaffected by the bug) stays for symmetry with `events_since`.
- **`git::causal::build_ship_context`** (`crates/swarm-core/src/git/causal.rs`, tauri-free, pure) groups a worker's `agent_block`/`agent_tool_call`/`agent_tool_result`/`agent_turn_settled` events by `turnId` into a tool-call table (name, target, ok/err) plus any `commit_created` rows, for one seq range — **not** `agent_turn_started`, whose `requestId` lives in a different correlation-id space than `ClaudeCodeAdapter`'s `turnId` (see `docs/architecture.md`'s Phase 2 section for the full plan-vs-landed adaptation this turned up: two independent AI paths, two different id spaces, and the original plan's assumed turn-root event exists in only one of them). `agent_turn_started` rows are still fetched — not to build a turn, but to set `hasUncapturedWebviewActivity`, distinguishing "this worker genuinely did nothing" from "this worker's activity used the webview chat path, invisible to this query" in the empty-record message. Target extraction reads only an allowlist of path/command-shaped `input` fields, never `content`/`body`, so no tool payload can carry a secret into what the AI prose step below feeds a model. Turns beyond 200 are dropped oldest-first with an honest `omittedTurnCount`; a truncated SQL fetch sets `eventsTruncated`, folded into the same disclosure.
- **`ship_context` command** (`RemotePolicy::Allowed`, matching `git_ship_preflight`) resolves `(seqFrom, seqTo]` via the same `resolve_seq_range` algorithm `git_stage_commit` already uses, then runs `events_for_worker_between` + `build_ship_context` on a read-only connection inside `spawn_blocking` — the `events_since`-handler pattern. Registry now has 37 entries (was 36).
- **`src/lib/ship-causal.ts`** — the two-part body composer. `renderCausalRecordSection` is entirely deterministic (seq range, turn count, diff stat, commits, a tool-call table) — the model never writes it; a zero-turn range renders one of two honest messages (`emptyRecordMessage`) alongside the diff stat, never a fabricated table. `composeShipBody` renders the Causal Record FIRST, the AI prose second — deliberately, so a model writing its own fake `## Causal Record` heading into its prose can never precede or be mistaken for the real, code-generated one. `generateCausalProse` is the one function that can fail (no API key, network, refusal); every `[seq N]` it cites is checked against the actual fetched range by `stripUnknownSeqCitations` before render — an invented or out-of-range citation is stripped unconditionally, the same honesty rule that killed the `Math.random()` charts. `buildCausalPromptInput` is the sole prompt-assembly site and reads only `diffStat`/`branch`/turn-shaped fields — pinned by a static source-scan test asserting the module never imports `#lib/tauri`/calls `readConfig`, plus a contaminated-object runtime test. `renderTruncationNote` unifies the `omittedTurnCount`/`eventsTruncated` disclosure into one honest sentence, shared by the markdown body and the UI panel.
- **UI (`ShipPreview.tsx`):** an editable "What Changed / Why" textarea with a Generate/Regenerate action sits above a read-only Causal Record table rendered from `ShipContext` — a still-loading context and a genuinely empty range render two distinct Title Case messages, never conflated; the empty-range message itself further distinguishes "did nothing" from "webview-chat-invisible" (NIT-4). `useShip.ts` fetches the causal record best-effort right after preflight (never blocking shipping on its success) and feeds the composed body into `ship_compare_url`'s `body`, falling back to Phase 1's commit-message-derived body if the causal record never resolved in time.
- **Tests:** a seeded event-log fixture proving `ship_context`'s output excludes another worker's events and matches exactly the expected seqs (Rust); a heavy-cross-worker-noise fixture proving the shipping worker's newest turn survives a tight row cap untruncated; a citation-strip test; an empty-range honest-degradation test (both messages); a prompt-assembly test proving no config value/token/`.env` content can reach the model; a fake-heading-in-prose test proving the real Causal Record always renders first; vitest coverage for `ShipPreview`'s causal section (loading vs. empty vs. truncated) and the AI prose section's generate/regenerate/failure states.
- **Docs:** `docs/architecture.md`'s Ship Chain section gained a "Phase 2 — The Causal Record" subsection covering the composition design, the machine-vs-model boundary, and the FIX-1/FIX-2/NIT-4 review fixes; `docs/api.md` gained the `ship_context` command (`eventsTruncated`/`hasUncapturedWebviewActivity` included).

### Added — Agent UI polish: designed spawn dialog + richer transcript

- **Designed spawn dialog** (`SpawnWorkerDialog`) replaces the inline header provider picker — the polished redesign deferred from Phase 3 — with provider/model/trust-tier selection and per-provider, capability-honest gating.
- **Richer `AgentChat` transcript** rendering directly from the `agent_*` stream, with queue-depth tracking and `turnId`-correlated per-message error surfacing (two multi-queue bookkeeping bugs caught and fixed under review).
- **Provider badge** on worker rows and in `WorkerAIPanel`'s toolbar via a shared `Pill` component. Merged independently of `swarmd` (disjoint files), keeping the daemon's rebase conflict-free.

### Added — End-to-end tests in CI (Playwright)

- **Playwright wired into CI** via a dedicated `e2e` job (`timeout-minutes: 15`, explicit `CI: "true"` env) — the suite had never run in the project's history until this landed.
- **Coverage expanded 3 → 29 tests** across the frontend shell, its hard no-Tauri-backend boundary, and the documented path past it; `docs/e2e.md` covers the suite and the `tauri-driver` / event-log-as-oracle roadmap.

### Added — Small debts: live concurrency, session pruning, ship hardening

- **`set_agent_concurrency` command** — the agent-turn scheduler's concurrency is now live-adjustable instead of fixed at 3. Review caught a cap-violation (permits added before the old debt was retired let 13 turns run at a limit of 4, proven by an out-of-tree harness) and a settings bridge that clobbered the persisted cap with the pre-hydration default on every launch; both fixed, with a revert-verified peak-concurrency regression test.
- **`session_remove_worker` command** — closes the grows-forever `workerIds` set; a removed worker cannot be resurrected.
- **Ship defense-in-depth** — the ship chain now denies an untracked `.claude/settings.json` from being committed (real-git proof in both directions), so SWARM's own agent config can never leak into a user's repository.
- **`Bash(pattern)` deny-glob canaried pattern-granular** — a real-CLI canary confirmed the glob deny form gates per-pattern (`echo*` denied while `pwd` allowed in the same run), not just bare tool names.

---

## [0.12.0] - 2026-08-15

Eleven PRs since 0.11.2: the evergreen dependency wave, the Phase-0 boundary-bug fixes it unblocked, CI's first real runs ever, worktree-per-worker isolation, the tauri-free `swarm-core` crate split, the Linux release target and the repo's first-ever macOS bundles, the ship chain, the provenance envelope and measured causality graph, and the multi-provider agent adapter layer culminating in the `ClaudeCodeAdapter` — SWARM workers can now be real Claude Code sessions.

### Added — Multi-provider agent adapter layer (Phase 3: ClaudeCodeAdapter, complete)

- **Two spike verdicts underpin this phase:** the Phase 1 adapter spike's GO verdict (a six-gate empirical measurement against the real `claude` CLI) authorized building the Phase 2 contract this phase completes; the permission-gating mini-spike's verdict — interactive mid-turn permissioning is not buildable on this provider (`--permission-mode manual` is a silent no-op) — is why `agent_permission_request` below is a report, not a request.
- **`ClaudeCodeAdapter`/`ClaudeCodeSession`** (`crates/swarm-core/src/agent/claude_code.rs`) — the first concrete `AgentAdapter`/`AgentSession` implementation, driving `claude -p --output-format stream-json --input-format stream-json --include-partial-messages --verbose` over `spawn_piped`. Maps `system/init` → `agent_session_started`; `stream_event content_block_delta` → `agent_turn_delta` (ephemeral); the `assistant` line completing a block → `agent_block`, plus `agent_tool_call` for `tool_use` blocks; `user` tool-result lines → `agent_tool_result`; the terminal `result` line → `agent_turn_settled` (`status` from `subtype == "success"`, `costUsd`/`usage`/`durationMs`/`numTurns` verbatim).
- **Condition A, concretely implemented:** every spawn passes `--setting-sources project` plus the tier's permission config as **inline `--settings` JSON on the argv — nothing is ever written into the user's worktree.** (The branch's first cut wrote a `<cwd>/.claude/settings.json` file; adversarial review traced that to three failures at once — the ship chain committing SWARM's config into the user's repo, `git worktree remove` refusing forever on the now-dirty tree, and a human's own committed settings file being clobbered — and refuted the code's "no `--settings` flag exists" justification with a live CLI run. The inline form was then verified live to compose with `--setting-sources project`: deny honored, zero plugins, byte-identical gating to the file-based spike run.) Trust tiers (`ClaudeCodeTrustTier`: `Restricted`/`Standard`/`WriteEnabled`) map to `--permission-mode dontAsk`/no-flag/`acceptEdits` plus a tier-specific deny list. `bypassPermissions` is unconstructible by this adapter — `AgentSpawnSpec::permission_mode` is parsed through a closed 3-token vocabulary that fails closed on anything else, argv-proven in tests (including that no settings path inside a worktree is constructible).
- **Condition B implemented:** `ClaudeCodeSession` synthesizes exactly one `agent_turn_settled{status: "error", error: "Process Exited Without A Receipt"}` + `agent_session_exited` on kill, crash, or an NDJSON framer error — never zero, never two (an async `teardown_gate` mutex serializes the teardown critical section across `shutdown`/`cancel`/the reader task's own natural-EOF path; a `parking_lot` mutex handles the ownership handshake between a genuine `result` line and a concurrent teardown).
- **`agent_permission_request` repurposed as a denial REPORT for this provider** — the mid-turn interactive round-trip is not buildable (`--permission-mode manual` is a silent no-op, verified empirically). The payload gained `denialSubclass` (`"mode"` / `"ungranted_write"` / `"redirection_guard"`, classified from the provider's `decision_reason_type`/`message`) and `message` (the provider's raw text) — additive, `#[serde(default)]`, mirrored in `agent-events.ts`.
- **Empirical finding — multi-turn reality:** one `claude -p` process, fed more than one stream-json turn before EOF, handles each in the SAME process and session (own `init`/`result` pair per turn, stable `session_id`). `ClaudeCodeSession` keeps one child alive for its whole lifetime; `--resume` is used only to rehydrate a session whose process is gone, never as a per-turn respawn strategy.
- **`acceptEdits` canary — PASS.** A real-CLI canary run (`--permission-mode acceptEdits --setting-sources project`, $0.05) confirmed Write executes cleanly with zero `permission_denied` events, gating the `WriteEnabled` trust tier.
- **Command surface:** `agent_spawn` (spawns a worker via the existing worktree-isolation path, then attaches a session), `agent_send_turn` (enqueues through the new `AgentScheduler`), `agent_cancel`, `agent_shutdown`, `agent_probe` (bounded `--version` check, never a hang). `kill_worker` now also tears down any attached agent session (best-effort). New `AgentSessionRegistry` (live `Arc<dyn AgentSession>` by worker id).
- **Minimal frontend wiring:** a provider/model/trust-tier picker on the Workers page spawn flow (`agentSpawn`), a provider badge on worker rows and in `WorkerAIPanel`'s toolbar, and `AgentChat.tsx` — a simple event-driven transcript rendering directly from `agent_block`/`agent_tool_call`/`agent_tool_result`/`agent_permission_request`/`agent_turn_settled`, wired to `agentSendTurn`. The full spawn-dialog/polished-panel redesign is a deferred follow-up branch.
- **Every admitted turn terminates (Phase 3 review wave):** the turn executor now holds a per-session lock across `send_turn` → a new `AgentSession::await_turn_completion` — so the scheduler's semaphore bounds real concurrent *executions* (previously the permit released the moment the turn hit stdin, gating nothing), back-to-back turns to one worker serialize instead of the second being silently dropped on `AgentSessionBusy`, and any rejection synthesizes an error receipt so the chat can never wedge waiting on a settlement that will never come. Live token deltas now stream into the in-progress `AgentChat` bubble; `agent_probe` gates the provider option with typed Title Case reasons; Cancel is a real affordance.
- **Tests:** adapter unit tests drive a fake `node` child process replaying canned NDJSON copied verbatim from the spike logs (`crates/swarm-core/tests/fixtures/claude_code/`), covering the happy path onto a live engine with persistence-class assertions, tool-call/result id correlation, kill-mid-turn synthesis, a two-turn same-session fixture, NDJSON-framer-error surfacing, all three permission-denial subclasses, busy rejection, idempotent shutdown, per-tier inline-settings argv content, and the `bypassPermissions` argv proof. 273 `swarm-core` tests (was 251), 20 `swarm-desktop` tests (unchanged), 16 doctests (unchanged), 518 vitest (was 515).

### Fixed — Phase 2 review wave (adapter contract + NDJSON framer hardening)

- **NDJSON framer O(n²) scan amplification.** The framer's `\n` search re-scanned the retained partial-line prefix from byte 0 on every `push()` call — for a large line fed in `spawn_piped`'s 4096-byte read chunks, this measured ~13.4B byte-comparisons for a single 10MB line (a >1000x blowup). Fixed with a persistent `scan_from` cursor: each byte is now scanned at most once over the framer's lifetime. A test with an instrumented scan-byte counter proves linear behavior and fails against the pre-fix code.
- **No line-length cap.** An unterminated line (a desynced/non-NDJSON provider) grew the framer's buffer without bound. Added `MAX_LINE_BYTES` (10MB); an overrun returns a typed `AppError::LineTooLong` that `spawn_piped` surfaces via a new `PipedHandle::framer_errors` channel — the framer clears its own buffer and keeps parsing subsequent lines, but the caller must treat the overrun as a session-level failure (never silently truncate JSON).
- **`AgentSession::shutdown` contract change** (binding before any Phase 3 adapter is built against it): `shutdown(self: Box<Self>)` → `shutdown(&self)`, now idempotent (a second call returns the cached `ExitSummary`, never re-kills or re-emits) — this is what lets a session live behind `Arc<dyn AgentSession>` instead of a one-shot `Box`. The trait's doc now states the full concurrency contract as binding: `send_turn` while a turn is in flight returns a typed `AppError::AgentSessionBusy` (a session never queues — that's the scheduler's job); `cancel` may race `send_turn`/`shutdown` safely; no internal lock may be held across an `.await`; and Condition B is restated as a hard invariant — shutdown (or child death) during an in-flight turn yields EXACTLY ONE synthesized `agent_turn_settled`, never zero, never two. `MockAgentSession` gained interior mutability and an ownership handshake between `send_turn`/`shutdown` to prove it; new tests cover shutdown-during-in-flight (exactly one settled), double-shutdown (idempotent), and send-while-busy.
- **`agent_turn_settled.status` is now a closed `AgentTurnStatus` enum** (`Ok`/`Error`), matching the `ProviderId`/`PermissionDecision` precedent this branch already set, rather than a bare string.
- **Piped-process substrate hardening:** `PipedHandle::kill_and_wait` mirrors the PTY reap pattern (drop stdin, kill, wait) so nothing forgets to reap a child; stderr now retains a live, bounded ~4KB tail (`PipedHandle::stderr_tail`) instead of only a byte count, so a provider's fatal startup message is recoverable; `spawn_piped` documents the runtime it requires (`# Panics` if called outside a Tokio context).
- **Credential-leak regression coverage extended to the command layer:** a second span-capture test (`commands::worker::tests`) reproduces `spawn_worker`'s own `#[tracing::instrument]` shape (no live `tauri::App` harness exists in this codebase, so it mirrors the established `WorkerInputArgs` shadow-struct pattern) and asserts no env secret leaks there either.
- **Scheduler test hardened** from `<=` to `assert_eq!` on peak concurrent-executor count, and the module doc now documents two pre-existing, unchanged-behavior limitations inherited from the deleted `ai/queue.rs`: priority cannot preempt already-running lower-priority work, and `QueueFull` can trigger against an "idle" heap (backpressure is on the channel, not heap depth).
- **`agent-events.ts`** gained a Rust-side serde-pin test for all five `ProviderId` wire values and a doc comment stating it is consumed starting Phase 3.
- **Docs:** `docs/architecture.md`'s adapter-layer trait snippet and piped-process-substrate description updated to match; `docs/contributing.md`'s test-coverage table refreshed (the deleted `ai::queue`/`ai::stream` rows replaced with the actual current per-module counts); `docs/api.md`'s remaining `ai_stream_settled` `waitFor` example replaced with the actively-emitted `ship_settled`; `README.md`'s AI-streaming blurb, source tree, and commands table no longer advertise the deleted `ai_request` command.

### Added — Multi-provider agent adapter layer (Phase 2: spine contract + traits)

- **`AgentAdapter`/`AgentSession` trait pair** (`crates/swarm-core/src/agent/adapter.rs`): the one Rust interface every provider CLI (Claude Code, Codex, OpenCode, Gemini) will implement so all their turns land as normalized events on the existing ordered spine. `ProviderId`, `Capabilities` (with doc comments carrying the Phase 1 spike's empirical findings — sentence-clause delta granularity, kill-only cancel on Windows, native-cost truth, permission-mode support), `ProbeReport`, `AgentSpawnSpec`, `TurnInput`, `ExitSummary`, and `PermissionDecision` round out the contract. Object-safe via a hand-written `BoxFuture` alias rather than a new `async-trait` dependency.
- **The `agent_*` event family**, extending (not duplicating) the existing `agent_turn_started`: `agent_session_started`, `agent_turn_delta` (ephemeral), `agent_block`, `agent_tool_call`, `agent_tool_result`, `agent_permission_request`, `agent_turn_settled`, `agent_session_exited`. Causality rides the existing envelope-level `originWorker`/`causeSeq` (no payload-level duplication). A `MockAdapter` integration test drives a full session lifecycle (spawn → turn → deltas → settled → shutdown) through a live `OrchestrationEngine`, asserting every variant lands in its correct persistence class.
- **`AgentScheduler`** (`agent/scheduler.rs`): absorbed `ai/queue.rs` wholesale — the same BinaryHeap-priority + Semaphore-gated + JoinSet-tracked + bounded-mpsc(256) machinery, retyped from `AiRequest`/`AiPriority` to `AgentTurnRequest`/`TurnPriority` and made generic over an injected executor (no concrete provider client exists yet). Unwired in this shell — constructed lazily once Phase 3's adapters exist.
- **`spawn_piped` + `NdjsonFramer`** (`worker/proc.rs`): a sibling to `spawn_pty` for JSON-protocol provider CLIs, reusing the identical `spawn_blocking` reader → bounded `mpsc(4096)` → forwarder backpressure shape over `Stdio::piped()` instead of a pseudo-terminal (a PTY's line discipline corrupts NDJSON framing). The framer transplants and improves on `ai/client.rs`'s line-splitting loop, compacting its buffer once per `push()` call instead of once per line.
- **The credential-leak-in-waiting tracing fix:** `do_spawn_worker` and its Tauri command wrapper both `#[tracing::instrument]`ed `config: WorkerConfig` unskipped — `WorkerConfig` derives `Debug` including `env: HashMap<String, String>` verbatim, so any env value (a future per-profile API key) would have been captured into the span at `swarm_core=debug`. Both are fixed (`config` now skipped; a redacted summary logged instead); a regression test drives a real spawn with a secret-shaped env value through a captured `tracing_subscriber::fmt` subscriber and asserts it never appears in the output.

### Removed — the Rust AI stack (Phase 2)

- **Deleted `ai/client.rs`, `ai/stream.rs`, `ai/queue.rs`** (the whole `ai` module) — the Anthropic Messages API client, its SSE parser, and its priority queue existed to speak an API the multi-provider pivot stops calling from Rust. The line-framing loop was transplanted into `worker/proc.rs`'s `NdjsonFramer` first; the queue's machinery was absorbed into `agent/scheduler.rs`'s `AgentScheduler` first.
- **Deleted the `ai_request` command and its `AiQueue` shell wiring.** Zero shipped frontend code ever called it (the real chat flow streams `@anthropic-ai/sdk` directly from the webview). `agent_turn_started` — actively used by that webview chat flow — survives, moved to a new `commands/agent.rs`, unrenamed (no frontend change needed).
- **`AiPriority` retired** in favor of the scheduler's own `TurnPriority`. `AiStreamDelta`/`AiStreamSettled` `SwarmEvent` variants are KEPT for now (the webview path may still bridge onto them during the Phase 5 migration) — `AgentTurnDelta` is added to `is_persistent`'s ephemeral exclusion list now, closing the latent "streamed deltas persisted at ~800 rows/s" bug before any real adapter could trigger it.
- **Frontend:** additive Zod schemas for the new `agent_*` event payloads (`src/lib/agent-events.ts`) for future event-bus consumption — no UI wired to them yet.

### Added — Measured causality graph + inspector (Phases 6–7)

- **The Workers topology graph now renders MEASURED causal edges, never fabricated ones.** Deleted the phase0 "Spawn Order" chain (`SpawnOrderEdge.tsx`, which connected every worker in Map insertion order regardless of whether anything actually happened between them) in favor of edges derived from stamped `swarm://events` envelopes — a new `src/store/provenance.ts` Zustand store ingests every envelope, deriving `spawn`/`kill`/`command`/`message` edges only from a real `originWorker` plus a resolvable target. Repeated same-kind occurrences collapse into one edge with a `×N` label and a thickness ramp; `file_written` becomes a `"Wrote N Files"` node badge instead of an edge (files aren't workers).
- **The empty state is the deliverable:** hand-spawned workers with no measured causality render as nodes with ZERO edges and a quiet "No Measured Causality Yet" hint — an honest empty canvas rather than a meaningless line. `GraphLegend.tsx` shows a row only for edge kinds actually present, and nothing at all when the graph has none.
- **User-drawn annotations stay visually and structurally distinct:** hand-drawing an edge (`onConnect`, unchanged UX) now tags it `kind: "manual"` with its own desaturated style and legend row — measured facts and user annotations are never merged.
- **Causality inspector (`CausalityPanel.tsx`):** click a measured edge, or use a worker's new "View Causality" action, to walk its causal chain backward — the bySeq ring first, falling back to a single-row `events_since({ limit: 1 })` backfill on a miss — terminating at a real root (typically `agent_turn_started`) or a 50-hop cap. Renders as a vertical, root-first trace with tabular-nums seqs; rows click through to the worker they name.
- Endpoint-drop: an edge whose endpoint worker was killed drops off the canvas but is never deleted from the provenance store — still findable via the inspector by seq.

### Added — Provenance stamping (ordered log → causality graph, Phases 2–5)

- **Envelope-level causal attribution:** every `swarm://events` envelope and persisted row can now carry `originWorker`/`causeSeq` — who caused an event and what it was reacting to, distinct from a payload's own subject `workerId` (see the subject-vs-causer rule in `docs/architecture.md`). Absent (not `null`) when unattributed, so the common case (e.g. `worker_output`) pays no wire tax. The engine records provenance; it never infers it.
- **`agent_turn_started` command:** a narrow webview intake `AIChat.tsx` calls once per AI/agent turn, before the first streaming round, returning the real seq the engine assigned via a non-blocking ack-oneshot (`EventSink::emit_awaiting_seq`). That seq becomes `causeSeq` on every tool-driven side effect the turn executes (`spawn_worker`, `kill_worker`, `worker_input`, `write_file`).
- **`worker_input` event:** emitted after a successful PTY write, with `{ workerId, bytes, source, preview? }`. `source` is `"terminal"`, `"tool"`, or `"automation"`; a control-stripped preview (first ~120 chars) is generated only for `tool`/`automation` — raw human keystrokes get a byte count only and are excluded from persistence entirely, so typed secrets are never archived.
- **Real `read_file`/`write_file` Rust commands** (`commands/fs.rs`, previously an empty stub) with path scoping matching `tauri-plugin-fs`'s capability config (reads under `$APPDATA`/`$HOME`, writes under `$APPDATA`/`$HOME/.swarm`). `write_file` emits a stamped, persisted `file_written { path, bytes }` event; `src/lib/tools.ts`'s `read_file`/`write_file` AI tools now invoke these commands instead of the plugin-fs path.
- **`bus_message` free attribution:** `bus_subscribe`'s forwarder now stamps `originWorker` from the message's own `fromWorker` — real attribution for every inter-agent bus message with no additional caller plumbing.
- **Optional `originWorker`/`causeSeq` IPC args** on `spawn_worker`, `kill_worker`, `pause_worker`, `resume_worker`, `worker_input`, `create_session`, `delete_session` — absent by default, every pre-existing caller is unaffected.
- **SQLite migration ladder:** a `PRAGMA user_version` ladder adds `origin_worker`/`cause_seq` columns to the events table (existing rows come back `NULL` — the truthful historical value) plus a partial index on `(origin_worker, seq)` for worker-scoped queries. `events_since` gains an optional `limit` (clamped to the existing 5000-row cap) for future single-row lookups.

### Fixed

- **`worker_input` was broken for every caller:** the Rust command's `data: Vec<u8>` parameter could not deserialize the plain JS string every frontend call site (`useTerminal.ts`, the `run_command` AI tool, the workspace watcher's auto-injection) actually sends — `serde_json` expects a JSON array of byte numbers for `Vec<u8>`, not a string. Changed to `data: String`, writing its UTF-8 bytes to the PTY; a regression test pins the old signature's failure mode down permanently.

### BREAKING CHANGE

`worker_input`'s Tauri command signature changed from `data: Vec<u8>` to `data: String`. Every in-repo caller was already broken by the old signature (it has never worked since it was written) and is updated by this release, but any external code invoking `worker_input` directly over IPC with a JSON byte array will now fail deserialization the other way — pass a plain UTF-8 string instead.

### Added — Ship chain (Phases 0–1): commit → push → prefilled compare page

- **One confirmed click ships a worker's changes**: `git_ship_preflight` → `git_stage_commit` → `git_push` → `ship_compare_url`, wired to a new Ship tab with a literal per-action command plan (trailers disclosed) and an editable, deterministic Conventional-Commit message.
- **Preflight refuses before it mutates**: a primary-checkout guard, detached HEAD, protected-branch prefix globs, and a missing remote all leave `canShip` honestly false before anything runs; `--force`, `--no-verify`, and `git add -A` are unconstructible by the command surface (argv-tested), every mutation runs under a per-repo lock, and hooks always run.
- **The secret deny list is enforced, not just previewed**: in "Already Staged" mode, denied paths a human already `git add`ed are actively unstaged before commit (`git restore --staged`), and an unstage failure hard-aborts rather than shipping the secret; redaction is proven at the choke point against a real credentialed URL, including a split-token-at-truncation case.
- **Honest ship lifecycle**: receipts are now awaited with a 30s budget that exceeds the backend's own 20s git timeout (closing a window where a slow-but-successful push could still be reported "failed"); `NothingToCommit` with `ahead > 0` (already-committed, unpushed work) proceeds straight to push instead of stranding the commit; push resolves the live branch and HEAD sha server-side; the compare-page base comes from the remote's default branch; degenerate `Swarm-Seq-Range` trailers are omitted rather than emitting `0..0`.
- **Commits carry a `Swarm-Seq-Range` trailer** binding them to the event log. `worktree_created`'s lookup is one indexed `(type, seq)` query, replacing a full-log scan.
- Hardened across two adversarial review rounds — 3 blockers (receipt-timeout vs. git budget, stranded commits with no push affordance, staged-mode committing what it labeled "Skipped") plus 12 further fixes, every one landing with a regression test (including a receipt-timeout test whose mock `waitFor` had no real timer until this wave). Gates: Rust 215 unit + 16 doctests (main: 165 + 16) · vitest 448/448 (44 files) · clippy `-D warnings` all-targets · biome ci · typecheck.

### Fixed — macOS release bundling (the repo's first-ever macOS bundles)

- **`.icns` was missing from `bundle.icon`**: the first-ever Release dry run proved Linux and Windows, but macOS bundling died with `Failed to create app icon: No matching IconType` (only PNGs and a Windows `.ico` were listed). Generated the full-fidelity `icon.icns` via `tauri icon` from the existing 1024px source and added it to the bundle config — no other icon churn.
- **The macos-13 Intel runner pool is dead**: the x86_64 leg sat queued 2h+ while every other leg ran — the last free Intel runner pool no longer schedules. The Intel build now cross-compiles on the arm64 runner (`--target x86_64-apple-darwin`); both mac legs carry explicit targets. The updater manifest keeps all four platform keys.

### Added — Worktree-per-worker isolation (Phase 1)

- **Spawning a worker inside a git project creates its own worktree**: `~/.swarm/worktrees/<repo>-<hash8>/w-<id8>` on a fresh `swarm/*` branch off HEAD, locked with the worker's UUID, PTY started there. No repo present → exactly today's shared-cwd behavior; repo present but worktree creation fails → the spawn hard-fails rather than silently colliding on a shared cwd.
- **Safety as tested guarantees**: worktree removal never uses `--force` and branch cleanup never uses `-D` (both argv-proven unconstructible); dirty worktrees are preserved (real-git integration tests, including an end-to-end PTY-kill case); `preserved_dirty` is reserved strictly for git's own dirty-tree refusal — a locked tree, a permission error, or any unrecognized failure now report honestly as `failed` instead of being laundered into "preserved"; the `swarm/*` branch is deleted only on clean removal with an unmoved tip, so real committed agent work always survives.
- **Two persisted events** ride the ordered spine: `worktree_created` (its own seq is the anchor the ship chain binds diffs to) and `worktree_removed`.
- **Git facade in the tauri-free core**: arg-vector-only invocations (injection surface reviewed and cleared), `CREATE_NO_WINDOW`, timeouts with child kill, per-repo op serialization, startup prune, and a git-capability probe wired to the UI for the first time ever (`system_log`'s first frontend consumer).
- **Also fixed along the way**: `plugins.shell.open`'s regex was never configured, so every `open()` call in the app silently no-op'd; the Project Root picker now validates the target is a real repo before persisting and revalidates on load; template spawns inherit isolation.
- Hardened by an adversarial review round: proof tests that hardcoded `cmd.exe` (never ran on Linux CI) now resolve the shell via the real production default-shell path; worktree disposition no longer launders a locked tree or a mid-delete permission error into `preserved_dirty`; the forever-leaking `swarm/*` branches are now cleaned up on an unmoved tip. Gates: Rust 159 tests (was 92 + 16 on main) · vitest 424/424 (42 files) · clippy `-D warnings` all-targets · biome ci · typecheck.

### Added — Crate split: tauri-free `swarm-core` (headless plan, Phase 1)

- **Zero-behavior-change extraction** of the domain core (worker/PTY, AI, bus, sessions, orchestration/event log, errors) into a workspace lib crate: `src-tauri/` is now a workspace root with `swarm-desktop` (the Tauri shell) and `crates/swarm-core` (no `tauri` anywhere in its dependency tree — now enforced by a CI gate, `cargo tree -p swarm-core -e normal`). Every exact dependency pin now lives once in `[workspace.dependencies]`; the crate version is single-sourced via `[workspace.package]`.
- **The `EventSink` emit seam** replaces `emit_event(&AppHandle, …)` at 8 call sites. A review round caught the initial broadcast-only design losing real events: a `tokio::broadcast(4096)` channel never blocks and overwrites the oldest entry on overflow, and one worker streaming a few thousand `worker_output` events/sec against that global buffer trips `Lagged` in well under a second — since those events aren't persisted, the unmodified frontend gap-backfill loop then returns `[]` forever and the terminal livelocks. Fixed by keeping the primary delivery path a synchronous injected closure (lossless, back-pressured, per-failure logged) that exactly mirrors the pre-split direct `app.emit` call; the broadcast fanout survives only as a documented-lossy secondary channel, reserved for a future `swarmd` remote-subscriber phase that will heal lag via `events_since` replay instead.
- **Ports for Phase 2**: `Paths` (data-dir injection), config logic (atomic writes, process-wide lock) moved into the core, and a `SessionStore` trait with the `tauri-plugin-store` impl kept in the shell.
- Proof of zero behavior change: `git diff main -- swarm-orchestrator/src …` empty · 92 unit + 16 doctests at exact parity with pre-split main, none modified · `cargo doc` warnings 4 → 0 · full gate suite green (fmt, clippy `-D warnings` workspace-wide, biome ci, typecheck, 400 frontend tests). Unblocks worktree-per-worker isolation, the ship chain, provenance, the multi-provider adapters, and a future `swarmd` daemon — all land their Rust inside `swarm-core`.

### Added — Linux release target (provenance plan, Phase 1)

- **`ubuntu-22.04` release leg** (deliberately not `ubuntu-latest` — 24.04's glibc 2.39 floor would exclude Debian 12 / Ubuntu 22.04 users) building deb + AppImage via matrix-scoped `--bundles` args; `tauri.conf.json` untouched.
- **`workflow_dispatch` dry runs stay release-free**: an empty `tagName` makes `tauri-action` build bundles without creating a GitHub release — the de-risk for the fact this repo had compiled on Linux in CI but never *bundled* there. (A review round caught the first cut creating a bogus `main`-tagged release on a dispatch run; fixed before merge.)
- **`verify-updater-manifest` job**: the four parallel per-platform build jobs fetch-modify-upload `latest.json` non-atomically — a lost platform key was silent before this job existed; it is now a red X before a human publishes the draft. Gated to tag pushes.
- Docs: AppImage-only updater support on Linux called out in `UPDATER_KEYS.md` and `README.md` (a `.deb` install will see updates it cannot apply).

### Fixed — Phase 0: the boundary bugs the evergreen audit found

- **File tools work for the first time**: `read_file`/`write_file` AI tools invoked Tauri commands that did not exist — every call silently failed. Rerouted through `#lib/fs` over `tauri-plugin-fs`, with OS permission errors now distinguished from capability-scope denials by matching the plugin's exact `forbidden path:` error text (the previous looser substring match had also been misclassifying legitimate in-scope OS errors, e.g. Windows' "Access is denied").
- **The `WorkerConfig` naming collision is gone (`WorkerSpawnSpec` split)**: two incompatible types shared one name — Rust's `{name,shell,cwd,env,rows,cols}` and TS's `{name,role?,model?,systemPrompt?}` — so `spawnWorker` sent only `{config:{name}}` and every templated worker silently produced an identical bare shell, while Rust's `shell`/`cwd`/`env` were unreachable from the frontend. The TS type is renamed `WorkerSpawnSpec` and split into `WorkerProcessOptions` (name/shell/cwd/env, sent to Rust) and `WorkerAgentMetadata` (role/model/systemPrompt, client-side only, in a new `useWorkerAgentStore`). Templates finally configure workers, and `session_add_worker` got its first caller.
- **Pre-existing `create_session` bug fixed**: the required `config` argument was never sent, so template application failed IPC deserialization on every call ("missing required key config") — structurally dead before this branch. Fixed at the one raw `invoke()` call site, with the response now normalized (`createdAt` → ISO, `updatedAt` seeded) and Zod-validated before it reaches the store.
- **Session creation race closed both ways**: an earlier fix that dropped the client-side `addSession()` call (relying solely on the `session_created` event) introduced a race between Rust's event-writer thread and `create_session`'s own return — either ordering could lose `workerIds`. `addSession()` is restored AND the `session_created` handler now merges into an existing store entry instead of replacing it, so whichever write lands first is preserved.
- **Per-worker model truth**: a templated worker's effective model was already computed correctly for the AI request, but `ModelSelector` still read/wrote only the global persisted atom, so the dropdown could show Sonnet while requests went to Opus and picking Haiku did nothing. `ModelSelector` now accepts a `workerId` and, when that worker has a pinned model, becomes the single source of truth for both display and selection — a manual pick scopes to that worker's own metadata instead of clobbering the shared, persisted selection.
- Three adversarial review rounds total (4 blockers, 10 fixes, 9 nits found and resolved); final diff independently re-verified in code. Gates (post-rebase, under Biome 2.5.8 / React canary 22e4f993 / motion 13): `pnpm exec biome ci .` exit 0 (176 files) · typecheck clean · 400/400 tests, 40 files (main: 342/32).

### Fixed — CI actually runs

- **The workflow files had never executed, ever**: GitHub Actions only reads workflows from the repository-root `.github/workflows`; SWARM's lived under `swarm-orchestrator/.github/` — zero runs exist for this repo despite Actions being enabled in the GitHub UI. Relocated `ci.yml`/`deps.yml`/`release.yml` (plus `CODEOWNERS` and the issue templates) to the repo root and repointed every path-sensitive step for the subdirectory layout: per-job `working-directory` defaults, `pnpm/action-setup`'s `package_json_file`, `setup-node`'s `cache-dependency-path`, `rust-cache` workspaces, step-level cargo working directories, and `tauri-action`'s `projectPath`.

### Added / Fixed — Evergreen dependency wave (44 verified upgrade rows)

- All 44 verified upgrade rows from the 2026-08-13 evergreen sweep, landed as 13 sequenced commits respecting every coupling rule, plus two review-wave commits. Headliners: **React canary** `5123b063-20260708` → **`22e4f993-20260811`** (with a stale exclude-hash rewrite), **Vite** `8.1.4` → **`8.2.1`** (`@vitejs/plugin-react` `6.0.5`, rolldown `1.2.4`), **Biome** `2.5.4` → **`2.5.8`** (`$schema` added; two small chore commits had already carried `main` from `2.5.3` to `2.5.4` immediately after 0.11.2 shipped), **Tailwind CSS** `4.3.2` → **`4.3.3`** (core + Vite plugin), a 14-package UI/state batch (`radix-ui`, `recharts`, `sonner`, `xyflow`, `elkjs`, the fontsource trio, `@testing-library/user-event`, `immer`, `jotai`, `zustand`, zod canary `20260812`, `@anthropic-ai/sdk` `0.116.0`), the `@xterm/xterm`/`addon-fit`/`addon-webgl` beta trio, **`motion`** `12.42.2` → **`13.1.0`** (major; sole breaking change — `@emotion/is-prop-valid` removal — verified inert in this codebase), the Tauri dialog/store plugin pair (npm + crate in lockstep), a `tokio`/`serde`/`anyhow`/`thiserror`/`uuid`/`rusqlite` batch (`serde_core` split verified aligned in `Cargo.lock`), **`dashmap`** `7.0.0-rc2` → **`6.2.1`** (owner's call: the maintained line over an abandoned release candidate; zero API delta, `update_state_if`'s CAS atomicity re-verified against 6.2.1's shard-lock source), **Rust toolchain** `1.98.0-beta` → **`nightly-2026-08-13`** (owner's call: rustc 1.99.0-nightly), **Node** `26.5.0` → **`26.7.0`** + pnpm `11.21.0` + Playwright `1.62.1`, and workflow environment pins synced across `ci`/`release`/`deps.yml`.
- **Found along the way: Biome 2.5.8 fixed a module-resolver panic that had been silently skipping `useTauri.ts`** from every formatting check — `main`'s `biome ci` had been reporting green while actually checking only 163 of the repo's 165 files. This wave formats the previously-unmasked file so the gate checks what it claims to check.
- Gates (independently re-run by the reviewer): `pnpm exec biome ci .` exit 0 · typecheck clean · 342/342 tests (delta vs. pre-wave main: zero) · `cargo fmt --check` · `cargo clippy --all-targets -- -D warnings` · cargo test 92 unit + 16 doctests · e2e 3/3.

---

## [0.11.2] - 2026-07-15

### Post-release polish

### Added

- **Native alert notifications:** an Alerts toggle (off by default) mirrors every alert toast as a native OS notification via the previously-uncalled `send_notification` command — visible even when the app is in the background
- **Configurable worker registry cap:** the backend's 64-worker limit is now a real setting — `set_max_workers` validates (1–256), persists to `swarm-config.json`, applies immediately to new spawns (running workers are never evicted), and is re-applied on launch; the command validates → persists → applies, so a failure always leaves the live cap unchanged

### Fixed

- **Command palette search works:** `filter={false}` had switched off the machine's multi-strategy scorer entirely, so typing never filtered anything and the most-used command stayed first regardless of the query; items now pass their visible label as the scored value, frecency presorts the empty-query order, and the dialog remounts per open cycle (the machine's search state survives close while the input resets — a stale query silently corrupted the next open)
- **App settings hydrate by merging over defaults**, so settings persisted by older versions don't surface newer keys as `undefined`

### Feedback Batch 1 + follow-up cleanups

Fixes every defect from the 2026-07-10 owner feedback session, wires two previously-inert feature surfaces end-to-end, and promotes the most-wanted hardcoded constants into real settings.

### Fixed

- **Memory metrics use real hardware totals:** the backend now transmits `memory_total_mb` (from `sysinfo`), replacing four independent hardcoded 16 GB denominators — no more "Memory usage critically high: 216%" on large machines; one shared `memSeverity`/`memoryAvailableMb` helper (`src/lib/memory.ts`) guards divide-by-zero until the first real total arrives
- **AI configuration works in packaged builds:** new `read_config`/`write_config` Tauri commands persist to `swarm-config.json`, and Settings gains a masked API Key field — the AI chat key path previously invoked commands that did not exist
- **Workers Graph no longer hangs on "Computing layout...":** the ELK layout engine runs inside its own worker without the nested-worker spawn that crashed on module evaluation; worker failures surface as an error state with a 10s watchdog, StrictMode replay and rAF starvation (occluded/minimized windows) are handled, and superseded layout runs are ignored via a run token
- **Model picker renders from the shared catalog:** Fable 5 and Mythos 5 (with a "Requires Project Glasswing" badge on its own row) are selectable everywhere; context/output labels derive from catalog data; the Rust client never sends sampling parameters and surfaces `stop_reason: "refusal"` instead of rendering a blank reply
- **Particle background diagnostics:** each silent WebGPU failure gate (missing `navigator.gpu`, null adapter, null context) warns once with the specific reason; canvas stacking fixed so a successful init renders behind content
- **AI chat model dropdown escapes the toolbar:** portaled to `document.body` with position tracking, keyboard focus handling preserved
- **Charts cap at the trailing 20 samples** (`MAX_CHART_POINTS`/`lastN`): long-lived sessions no longer compress every chart into noise; AI token-usage records prune to the trailing 60s rate window
- **GPU Frame Time Overlay setting actually works:** the Settings toggle and the status bar's Hide/Show GPU button now share one persisted atom (the toggle was dead); theme storage migrated to a v2 key so existing installs keep their particles preference and regain the readout
- **Title Case everywhere:** all user-facing strings — labels, toasts, errors, full sentences — follow the owner's Title Case convention, with worker-count pluralization centralized
- **Pill component consolidation:** one `Pill` with size/tone variants replaces every ad-hoc chip; interactive controls (e.g. Kill) are real buttons
- **Tools, Logs, and Workspace pages are reachable again** via new command-palette navigation entries (no code path set the page atom to them)
- **Dead IPC wrappers removed:** `startAiStream`/`cancelAiStream`/`searchHistory` pointed at backend commands that were never registered

### Added

- **Tools run end-to-end:** AI chat sends built-in + custom tool schemas with every request and executes tool calls in a capped agentic loop (execute → `tool_result` → continue); custom tools persist via the settings store, run their scripts in a sandboxed Blob Worker (off-thread, no Tauri IPC, hard 10s termination), and enforce the API's `^[a-zA-Z0-9_-]{1,64}$` name contract at save, hydrate, and request assembly; turns are cancellable at every await boundary (Cancel/unmount/queue-dequeue)
- **Settings catalog:** alert cooldown, auto-snapshot interval, log retention cap, AI concurrent stream limit, chat history worker cap (all live-wired, committed on blur/Enter with clamping), remappable keybindings for the command palette / graph toggle / performance overlay (with duplicate-assignment guard), a Check For Updates button, and an update-check-on-launch toggle

### Phase 1: ordered event core

Replaces the legacy per-channel event system with a single ordered channel. Every backend event -- worker, session, AI streaming, metrics, logs, bus messages -- now flows through one `swarm://events` Tauri channel as a `{ seq, ts, type, payload }` envelope, assigned by a single-writer `OrchestrationEngine` running on its own thread, so wire order is total across every event type.

- **Single-writer engine:** `OrchestrationEngine` (`src-tauri/src/orchestration/engine.rs`) owns one dedicated writer thread that every `emit_event()` call is routed through; it assigns the monotonic `seq`, persists per policy, and emits -- eliminating the possibility of two threads racing to claim the same sequence number
- **SQLite append-only log:** events are persisted to `<app-data>/swarm-events.db` (WAL mode, `events(seq PRIMARY KEY, ts, type, payload) STRICT`); sequence numbering resumes from the log's max `seq` across restarts
- **Persistence policy:** `worker_output`, `system_metrics`, and `system_log` are high-frequency telemetry -- they consume a `seq` and flow live but are never written to the log. Every other type (`worker_spawned`, `worker_killed`, `worker_state`, `session_created`, `session_deleted`, `ai_stream_delta`, `ai_stream_settled`, `bus_message`) persists
- **`ai_stream_settled` receipt:** a new terminal event emitted exactly once per AI request, after the final `ai_stream_delta`, on both success (`status: "ok"`) and failure (`status: "error"`, with `error` set) -- the receipt pattern that replaces inferring completion from a stream event's `done` flag. (Frontend consumption is not yet wired to a UI -- this lands the contract.)
- **`events_since(after_seq)`:** a new IPC command returning persisted envelopes ascending, capped at 5000 rows per call, for gap backfill and replay
- **Frontend event bus:** `src/lib/event-bus.ts` replaces all `listen()`-per-channel call sites with `connectEventBus()` + `onEvent()`/`waitFor()`; envelopes are zod-validated, sequence gaps trigger an `events_since` backfill with a pending-buffer to preserve ordering against concurrently-arriving live events
- **Legacy per-channel events removed:** `worker:spawned`, `worker:killed`, `worker:output`, `worker:state`, `session:created`, `session:deleted`, `system:metrics`, `ai:stream_delta`, `system:log`, and `swarm://bus-message` are no longer emitted as distinct Tauri channels -- `emit_event()` now routes exclusively through the engine

### BREAKING CHANGE

Any code still calling `listen("worker:spawned", ...)` (or any other legacy per-channel name) against the Tauri backend will no longer receive events. Subscribe via `swarm://events` and the `type` field, or use `src/lib/event-bus.ts`'s `onEvent()`.

---

## [0.10.0] - 2026-07-09

### Evergreen Modernization Pass

Full dependency refresh to July-2026 latest across the entire stack, plus a batch of critical runtime fixes and new features surfaced along the way. Headline dependency bumps:

- TypeScript `6.0.0-dev` -> **7.0.2** (native compiler)
- Vite `8.0.0` -> **8.1.4** (Rolldown; `minify: "oxc"`; `manualChunks` replaced by `rolldownOptions.output.advancedChunks`)
- Vitest `3.x` -> **4.1.10**
- `@vitejs/plugin-react` `4.x` -> **6.0.3**, with React Compiler now running via `@rolldown/plugin-babel` + `reactCompilerPreset()` instead of a Babel-in-plugin-react pipeline
- `jsdom` `26.x` -> **29.1.1**
- Biome `2.4.6` -> **2.5.3**
- Tailwind CSS `4.2.1` -> **4.3.2**
- `@anthropic-ai/sdk` `0.78.0` -> **0.110.0**
- Tauri `2.10` -> **2.11.5** (CLI 2.11.4)
- `tokio` `1.50.0` -> **1.52.3**
- `sysinfo` `0.35.x` -> **0.39.6**
- Rust toolchain `1.95.0-beta` -> **1.98.0-beta**
- Node.js `25.8.1` -> **26.5.0**
- Package manager: **npm -> pnpm 11.11.0** (pinned via `packageManager` in `package.json`; every script and CI workflow now runs through pnpm)
- `framer-motion` -> **`motion` 12.42.2** (the package was renamed upstream; there is no `framer-motion` dependency anymore)

### Fixed

- **Immer MapSet in production:** `enableMapSet()` is now called unconditionally at module load (`main.tsx` and each store that models domain data as `Map`/`Set`), not only reachable in dev/test paths -- Map/Set-backed Zustand stores now work correctly in production builds
- **Fonts actually load:** Migrated from a `public/fonts` static asset directory (which had gone stale) to the `@fontsource-variable/{jetbrains-mono,syne,dm-sans}` packages, so the three variable fonts are guaranteed to load and stay in sync with their declared versions
- **Post-process pipeline await bug:** WebGPU post-processing pipeline creation now correctly awaits `createRenderPipelineAsync`/`createComputePipelineAsync` end-to-end instead of racing pipeline use against in-flight compilation
- **Resize-observer virtualization:** Virtualized lists (`SessionList`, `FileTree`, `LogViewer`) now recompute visible ranges correctly on container resize via `@crimson_dev/use-resize-observer`
- **AI stream error termination:** The AI client now always emits a terminal `ai:stream_delta` event with `done: true` for a given `requestId`, even on network failure, malformed SSE, or a stream that ends without `message_stop` -- the frontend can no longer be left waiting on a request that never resolves
- **Bus contract unification:** `bus_send` no longer emits `swarm://bus-message` directly; delivery to the frontend happens exclusively through the background task spawned by `bus_subscribe`, guaranteeing each message reaches the frontend at most once in one consistent shape
- **TOCTOU-safe pause/resume:** Worker state transitions now go through `WorkerRegistry::update_state_if`, an atomic compare-and-set, closing a race window where a separate read-then-write could clobber a concurrent state change
- **Atomic session writes + fs permissions:** Session persistence writes are atomic, and `src-tauri/capabilities/default.json` now scopes write/remove/rename permissions to `$APPDATA/**` and `$HOME/.swarm/**` (reads remain broader, under `$APPDATA/**` and `$HOME/**`, to support workspace browsing)
- **GPU buffer clamp + per-frame texture reuse:** Particle and post-processing GPU buffers/textures are allocated once at a fixed `maxParticles`/canvas size and reused every frame, instead of being reallocated per frame; the adaptive particle count is clamped to `[2,000, 50,000]`
- **Honest charts:** Metrics charts render only real telemetry (`sysinfo` CPU/memory, worker counts) -- no synthetic/placeholder series remain in the shipped charts
- **TopBar live count:** The TopBar worker/session count now reflects live store state instead of a stale snapshot

### Added

- `WorkerAIPanel` is now mounted on the Workers page -- a combined terminal + AI chat split view per worker, with tool execution routed through the worker's PTY
- Tool-call display: AI tool calls and their results render inline in the chat stream
- `session_add_worker` Tauri command -- registers a worker against a session's `workerIds` list, auto-saving to `sessions.json`
- Per-worker metrics: `get_metrics` now returns a `perWorker` array (workerId, pid, cpuPercent, memoryBytes) sourced from a single shared `sysinfo::System` (`SharedSystem`), alongside the existing aggregate counts
- Update signing is fully configured: Ed25519 keypair generated, public key set in `tauri.conf.json`, CI release workflow (`release.yml`) signs artifacts via the `TAURI_SIGNING_PRIVATE_KEY` secret

### Removed

- Dead code: `src/lib/{agent-loop,diff,replay,test-utils,token-costs}.ts` and the `src/lib/providers/` multi-provider registry (the app is Anthropic-native via `src/lib/anthropic.ts`)
- Dead components: `DiffViewer`, `ReplayControls`, `ReplayTimeline`, `Drawer`, `ScrollArea`, `WorkerAnalytics`, `WorkerCard` -- the session replay feature they supported was removed as dead code
- `rayon` removed from `Cargo.toml` (unused; sequential aggregation under `spawn_blocking` is cheaper than parallel dispatch overhead at the 64-worker cap)
- `vaul` removed from `package.json` (no longer used now that `Drawer` is gone)

---

## [0.9.9] - 2026-03-16

### Changed
- Final integration verification pass across all 100+ files
- Pinned all Cargo.toml dependency versions exactly
- Removed CSP `unsafe-inline` from style-src
- Narrowed Tauri capability permissions
- Added Biome domain rules for React and test files
- Version bump to release candidate

### Fixed
- Fixed AbortSignal propagation through provider abstraction layer
- Fixed remaining floating promises and unstable useEffect dependencies

---

## [0.9.8] - 2026-03-16

### Security Audit
- Removed all manual `useMemo`/`useCallback` (112 instances) for React Compiler compliance
- Replaced `std::sync::Mutex` with `parking_lot::Mutex` throughout Rust backend
- Pinned all dependency versions exactly (zero ranges)
- Redacted API key from Debug/Serialize derives
- Added reqwest timeout configuration (120s request, 10s connect)
- Wrapped all blocking lifecycle functions in `spawn_blocking`
- Added `CancellationToken` with `tokio::select!` for metrics loop shutdown
- Added `JoinSet` for AI queue task lifecycle management
- Converted unbounded channels to bounded (PTY: 4096, AI queue: 256)
- Added `AbortSignal` propagation through streaming pipeline
- Removed all light mode CSS (dark-only mandate)
- Added virtualization to SessionList and FileTree
- Added search debouncing to LogFilter
- Replaced `globalThis.confirm` with Tauri native dialog
- Migrated `atomWithStorage` to Tauri plugin-store backend
- Created LICENSE (MIT) and SECURITY.md
- Fixed CHANGELOG formatting and milestone alignment
- Added frontend test step to CI workflow
- Barrel distortion chromatic aberration in WebGPU post-processing
- Async WebGPU pipeline creation

---

## [0.9.7] - 2026-03-14

### Added

- Comprehensive `///` doc comments on every public function, struct, enum, trait, and module across all 23 Rust source files
- Module-level `//!` documentation with architecture diagrams and data flow descriptions
- `# Arguments`, `# Returns`, `# Errors`, and `# Examples` sections following Rust doc conventions
- README.md complete rewrite with architecture diagram, tech stack table, project structure, and milestone status
- CHANGELOG.md documenting all milestones from 0.0.1 through 0.9.7
- `docs/architecture.md` -- system architecture deep dive
- `docs/api.md` -- Tauri IPC command reference with parameters, return types, errors, and examples
- `docs/contributing.md` -- development setup, code standards, commit conventions, and PR process

---

## [0.9.6] - 2026-03-14

### Added

- Cross-platform build verification (Windows, macOS ARM64, macOS x86_64)
- Platform-specific PTY shell defaults (PowerShell on Windows, bash on Unix)
- Target triples in `rust-toolchain.toml` (`x86_64-pc-windows-msvc`, `aarch64-apple-darwin`, `x86_64-apple-darwin`)

---

## [0.9.5] - 2026-03-14

### Changed

- Comprehensive error boundary coverage across all page shells
- Graceful degradation for WebGPU context loss with automatic recovery
- Retry logic hardening for AI streaming failures with exponential backoff
- PTY spawn error recovery with user-facing diagnostic messages

---

## [0.9.4] - 2026-03-14

### Added

- ARIA attributes for all interactive components
- `aria-hidden` on decorative WebGPU canvas
- Keyboard navigation support for command palette, graph controls, and context menus
- `prefers-reduced-motion` media query integration across all animations

---

## [0.9.3] - 2026-03-14

### Changed

- Memory optimization: eliminated unnecessary clones in worker registry iteration
- Reduced allocation pressure in PTY output bridge (4KB buffer with zero-copy forwarding)
- Session manager uses `DashMap::get()` with clone instead of full iteration where possible

---

## [0.9.2] - 2026-03-14

### Changed

- Startup time optimization: deferred AI client initialization to `setup` closure
- Lazy-loaded WebGPU device initialization with fallback detection
- Session restore runs synchronously in setup to avoid race conditions

---

## [0.9.1] - 2026-03-14

### Changed

- Vite 8 bundle optimization with Rolldown bundler
- Tree-shaking analysis via `VITE_BUNDLE_ANALYZE=true`
- Release profile: `lto = "fat"`, `codegen-units = 1`, `panic = "abort"`, `strip = "symbols"`

---

## [0.9.0] - 2026-03-14

### Changed

- Performance audit and optimization pass across frontend and backend
- Zustand `subscribeWithSelector` for minimal re-renders
- Jotai atoms with `atomWithStorage` for persistent UI state
- React 19 Compiler integration via `babel-plugin-react-compiler`
- Hash imports (`#components/*`, `#store/*`, `#lib/*`, etc.) for clean module resolution
- Recharts `isAnimationActive={false}` globally for render performance
- `tokio::task::spawn_blocking` for all rayon-based computations

---

## [0.8.x] - 2026-03-14

### Added

- Real-time metrics dashboard with CPU, memory, throughput, and AI queue charts
- MetricCard component with sparkline trend indicators
- CPUChart, MemoryChart, ThroughputChart, AIMetricsChart, AIQueueChart components using Recharts
- AlertRule system with configurable thresholds and notification channels
- PerformanceOverlay dev tool: React render count, Zustand selector count, GPU frame time (Ctrl+Shift+P toggle)
- Background metrics collection loop (500ms interval) with `spawn_blocking` for rayon
- `get_metrics` Tauri command for on-demand metrics snapshot
- System metrics event (`system:metrics`) with cpu, memory, worker count, and AI request rate

---

## [0.7.x] - 2026-03-14

### Added

- Session management system with DashMap-backed CRUD operations
- Persistent session storage via `tauri-plugin-store` (`sessions.json`)
- Auto-save on session create/delete with crash recovery on startup
- Session components: SessionList, SessionCard, SessionActions (export/import)
- HistorySearch component for filtering session history
- TemplateSelector for creating sessions from predefined templates
- Snapshot/restore functionality for workspace state
- Session export/import via JSON files with `tauri-plugin-dialog`

---

## [0.6.7] - 2026-03-14

### Added

- ParticleBackground conditional wrapper with WebGPU support detection
- `isWebGPUSupported()` gate, `themeAtom.particlesEnabled` toggle, and `reducedMotionAtom` respect
- Solid OKLCH background fallback (`oklch(0.06 0.02 220)`) when particles are disabled

---

## [0.6.x] - 2026-03-14

### Added

- WebGPU device initialization with adapter selection, context loss recovery, and graceful fallback (`lib/webgpu.ts`)
- GPU-driven particle compute pipeline: 64-workgroup WGSL compute shader for position/velocity update (`lib/particles.ts`)
- Instanced billboard render pipeline: WGSL vertex/fragment shaders with additive blending
- Post-processing pipeline: bloom, chromatic aberration, vignette via ping-pong framebuffers (`lib/postprocess.ts`)
- `useWebGPU` hook: device lifecycle, canvas resize handling, context loss recovery, reduced-motion integration
- `useParticleSync` hook: maps worker states to particle simulation parameters (delta hue, spawn rate, turbulence)
- ParticleCanvas component: fixed `z-index: 0` WebGPU canvas, `pointer-events: none`, `aria-hidden`
- All WGSL shaders use OKLCH-derived color calculations

---

## [0.5.x] - 2026-03-14

### Added

- AIChat component: full chat interface with message input, scroll-to-bottom, per-worker conversations
- AIMessageStream component: streaming AI response renderer with markdown code blocks, OKLCH syntax highlighting, cursor animation
- AIQueue component: visual queue display with position indicators, priority badges, estimated wait times, cancel functionality
- ModelSelector component: Claude opus/sonnet/haiku selector with context window, cost estimate, capability badges
- ToolCallDisplay component: animated accordion for tool name, input, and result with Framer Motion expand/collapse
- MessageHistory component: per-worker conversation history with virtualized list and IntersectionObserver
- WorkerAIPanel component: combined terminal + AI chat split view with tool execution routed through worker PTY
- AI error classification system with retry logic and rate-limit handling (`lib/ai-error.ts`)
- Swarm tool framework: Zod v4 schema-driven tool definitions with Anthropic API conversion (`lib/tools.ts`)
- Message history Zustand store with per-worker conversation persistence (`store/message-history.ts`)

---

## [0.4.x] - 2026-03-14

### Added

- WorkerGraph component: full interactive DAG topology with XYFlow ReactFlow, minimap, and background grid
- WorkerNode custom node: status-colored borders, sparkline badges, selection ring with OKLCH glow
- DependencyEdge custom edge: animated dash-flow SVG markers with OKLCH stroke
- GraphControls component: zoom/fit/reset controls with Framer Motion button animations
- GraphContextMenu component: right-click context menu for worker actions (restart, kill, inspect, detach)
- WorkerDetail panel: expanded worker info with uptime, message count, tool calls, error metrics
- WorkerCard component: per-worker stats card with inline Recharts sparklines
- WorkerAnalytics component: detailed per-worker analytics (messages/time, tool calls, error timeline) using Recharts
- WorkerTerminal component: xterm.js terminal with WebGL2 renderer per worker
- StatusBar component: fixed bottom bar with AI cost estimate, worker count, system status
- Shared Recharts OKLCH theme: axis props, grid props, tooltip styles, legend styles (`lib/chart-theme.ts`)
- Dedicated metrics chart components: CPUChart, MemoryChart, ThroughputChart, AIMetricsChart, AIQueueChart, MetricCard
- PerformanceOverlay dev tool: React render count, Zustand selector count, GPU frame time (Ctrl+Shift+P toggle)
- Session components: SessionList, SessionCard, SessionActions (export/import), HistorySearch, TemplateSelector
- All Recharts components use `isAnimationActive={false}` for performance

---

## [0.3.9] - 2026-03-14

### Added

- Command Palette component (`modern-cmdk`) with frecency-ranked sorting
- Graph components: WorkerNode, DependencyEdge, GraphControls (XYFlow + ELK)
- SplitPane resizable layout with persistent pane sizes via Jotai + `plugin-store`
- Drawer component wrapping vaul with snap points and OKLCH styling
- MetricsChart real-time dashboard using Recharts with OKLCH stroke colors
- AI streaming integration: `useAiStream` hook, Anthropic SDK async generator, Zod v4 tool schema conversion
- Worker lifecycle hooks: `useWorker` with React 19 `useOptimistic`, `useSpawnWorker`
- Session CRUD hooks: `useSession`, `useSessionActions` with IPC-backed operations
- ELK layout Web Worker with topology fingerprinting for diff-based re-layout
- JSON syntax highlighter with full OKLCH token palette

---

## [0.2.x] - 2026-03-14

### Added

- Tauri event system: typed `SwarmEvent` enum with `snake_case` type tags and `camelCase` payload fields
- Worker PTY bridge: `portable-pty` 0.9.0 spawn with Tokio mpsc output streaming
- Worker registry: `DashMap`-backed concurrent store with rayon aggregate metrics
- Worker lifecycle operations: spawn, pause, resume, kill with event emission
- Session manager: `DashMap`-backed CRUD with persistent store via `tauri-plugin-store`
- AI client: `reqwest`-based Anthropic Messages API with SSE streaming
- AI priority queue: `BinaryHeap` with `Semaphore`-based concurrency limiting (default: 3 concurrent)
- Metrics collection loop: 500ms interval with `spawn_blocking` for rayon
- Structured tracing: JSON output in release, pretty output in debug, `RUST_LOG` env override
- Error system: `thiserror` 2.0.18 with custom `Serialize` impl for IPC transport (10 error variants)
- Application entry point: Tokio multi-thread runtime scaled to CPU cores

---

## [0.1.x] - 2026-03-13

### Added

- OKLCH design token system with `@theme`, `@utility`, `@variant` blocks
- CSS `@property` typed custom properties for GPU-accelerated animations
- Reduced motion media query with universal animation/transition override
- Component CSS: buttons, inputs, badges, scroll areas, command palette
- Animation keyframes: pulse-ring, glow-breathe, dash-flow, scan-line, shimmer, spinner
- Zustand 5 stores: workers, sessions, AI queue, system metrics (all with `subscribeWithSelector` + immer)
- Jotai atoms: UI state, frecency scoring, theme persistence
- Zod v4 schemas: Worker, Session, MetricPoint, SystemMetrics, AiMessage, AiQueueItem
- `useTauri` hooks: `useInvoke`, `useListen` with proper cleanup
- `useTheme` hook: `prefers-reduced-motion` media query sync
- `useTerminal` hook: xterm.js with WebGL2 renderer, FitAddon, resize observer integration
- Tauri IPC wrapper: typed `invoke`/`listen` functions for all backend commands
- File system utilities: atomic write pattern, scoped read/write, JSON helpers
- Test utilities: mock invoke/listen, mock event emitter, mock worker store
- UI components: Button (ref as prop), Badge, Input, ScrollArea, Spinner, Toast (Sonner), ErrorBoundary
- Layout components: AppShell (CSS Grid + GSAP startup), Sidebar, Topbar
- Page shells: Dashboard, Workers, Sessions, Metrics, Settings

---

## [0.0.1] - 2026-03-13

### Added

- Initial project scaffold with Tauri v2.10, React 19 canary, TypeScript 6.0-dev
- Complete dependency manifest with exact pinned versions
- Vite 8.0.0 stable build configuration with Rolldown bundler
- Biome 2.4.6 linting and formatting configuration
- Rust 1.95.0-beta workspace with all crate dependencies
- OKLCH-based CSS architecture with Tailwind CSS 4.2.1
- Zustand 5, Jotai 2.18.1, and Zod v4 state management setup
- Rust module skeleton with DashMap worker registry
- CI/CD workflows for lint, build, release, and dependency auditing
- Cosmic Nexus application icon at multiple resolutions
