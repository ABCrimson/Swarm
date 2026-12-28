# AGENTS.md — Swarm

The house rules for every agent and contributor working in this repo. This
file is canonical; `CLAUDE.md` only imports it.

## Dependencies: Bleeding Edge, Exact Pins

- **Newest on any channel.** Every dependency, toolchain and runtime pins the
  newest version on any channel (latest/next/canary/alpha/beta/rc/nightly).
  The only exception is a newest build that is verifiably broken for this repo:
  pin the newest working build and record it, with the reason and an evidence URL, in `.peak-modern-holds.json` (the freshness sweep reads it).
- **Exact pins only.** Zero `^`, `~` or ranges in `package.json`; Rust crates
  use `=x.y.z` in the root `[workspace.dependencies]`; Rust is pinned to a
  dated nightly in `rust-toolchain.toml`.
- `pnpm-workspace.yaml` enforces this: `saveExact`, `engineStrict`,
  `minimumReleaseAge` (24h) and `trustPolicy: no-downgrade`. A pin younger than
  24h needs a `minimumReleaseAgeExclude` entry. There is no `.npmrc`.
  `strictPeerDependencies` makes an unmet peer fail the install; accept one
  only as an exact `package>peer:peer` entry under `overrides`, with its reason in
  a comment.
- **Crates follow the same day.** `.cargo/config.toml` sets `[registry]
  global-min-publish-age = "1 days"`: when cargo resolves (`cargo update`, or
  any unlocked command after a manifest change) it ignores a crate version
  published less than a day ago, and a `Cargo.lock` that already holds a
  version keeps it, so `--locked` commands are unaffected. A same-day crate is
  taken with a one-off `CARGO_RESOLVER_INCOMPATIBLE_PUBLISH_AGE=allow cargo update -p
  <crate> --precise <version>`; there is no standing exception list. Record the
  crate and version in that commit's message and in the CHANGELOG entry.

## Package Management: pnpm Only

- Never npm, npx or yarn. Use `pnpm add -D <pkg>@<version>`, `pnpm exec`,
  `pnpm dlx`.
- pnpm switches itself to the `packageManager` version, and
  `devEngines.runtime` provisions the pinned Node nightly for scripts (the
  version is in `package.json`; it is the newest nightly whose `index.json`
  and `SHASUMS256.txt` list a win-x64 build). No Corepack (it is not bundled with Node 25+).
- Ground API use in the installed version: `node scripts/sync-reference-repos.ts` checks
  out Tauri, xterm.js and React at the exact pinned versions into the gitignored
  `.repos/` (read-only; never edit it). Read those sources and `node_modules/<pkg>`
  types instead of recalling an API.

## TypeScript / React

- ESM only — no CommonJS anywhere. Node scripts in `scripts/` are erasable
  TypeScript that Node runs natively.
- The React Compiler owns memoization: no manual `useMemo`, `useCallback` or
  `memo`. No `forwardRef` — pass `ref` as a prop (React 19).
- `package.json` `"imports"` is the only alias map (`#components/*`,
  `#hooks/*`, `#lib/*`, `#pages/*`, `#store/*`, `#styles/*`, `#test/*`). Parent-relative
  imports (`../`) are forbidden (Biome `noRestrictedImports`).
- Tests are colocated: `X.test.ts(x)` sits next to `X.ts(x)`; a suite for one
  facet of a module is `X.<facet>.test.ts`. Shared setup is `src/test/setup.ts`;
  a suite that needs a real engine (popover top layer, focus, layout) is
  `X.browser.test.tsx` and runs in Chromium and WebKit (`pnpm test:browser`);
  Playwright specs live in `e2e/`.
- Every user-facing UI string is Title Case. Colors are OKLCH only — never
  hex, `rgb()`, `hsl()` or named colors — and a new raw `oklch(` value goes
  only in `src/styles/tokens.css` (the canvas, xterm and WebGPU
  consumers excepted); components use the tokens. The Biome
  GritQL raw-OKLCH plugins in `biome-plugins/` fail anything new, and the
  literals that predate them are a baselined exception list that `pnpm
  check:raw-oklch` only lets shrink. Animation is CSS
  (`@starting-style`, `linear()` springs via `--ease-spring`); there is no
  animation library.
- `tsconfig` turns on `noUncheckedIndexedAccess`,
  `exactOptionalPropertyTypes` and `noPropertyAccessFromIndexSignature`:
  narrow an indexed read or omit an optional key, never silence it with `!`
  or a cast.
- Biome is the only frontend linter and formatter. No ESLint, no Prettier.

## Rust

- One virtual workspace at the repo root: `crates/swarm-core` (tauri-free
  core), `crates/swarmd` (headless daemon), `src-tauri` (desktop shell).
- No `std::sync::Mutex` / `RwLock` — use `parking_lot`. Enforced by
  `clippy.toml` + `[workspace.lints]`.
- Never block a Tokio worker thread; use `spawn_blocking` for CPU or blocking
  work.
- Suppress a lint only with `#[expect(lint, reason = "...")]`; `#[allow]` is
  denied.

## Ways to Hurt Yourself

Traps this repo and its maintainer's Windows host actually set. Each one fails
silently or misleadingly; know them before you debug anything else.

- **Rust gates on the maintainer's Windows host run natively only under a
  deduplicated `PATH`, and App Control can still block them.** Smart App
  Control's enforce flag reads 0 (registry `VerifiedAndReputablePolicyState`,
  read 2026-11-04), and on 2026-11-04 `cargo check` and
  `cargo test -p swarm-core --locked --all-targets` (691 passed) ran natively
  once `PATH` was pruned to existing directories: with the raw `PATH` below,
  `cmd.exe` finds neither `ping` nor `node`, so every fixture test that
  shells out fails. A build script or test binary refused with `os error 4551`
  ("An Application Control policy has blocked this file") means a hash policy
  survived the flag: run `clippy`, `test` and `build` in WSL (Ubuntu-26.10)
  against the Windows checkout instead. Neither `pnpm tauri build` nor the
  `swarm-desktop` tests have been proven natively; `cfg(windows)` code is
  proven by the CI Windows runner.
- **The user `PATH` on that host is longer than 8191 characters.** `cmd.exe`,
  which pnpm uses to run package scripts on Windows, expands it to nothing, so
  `pnpm typecheck` or `pnpm test` then fail with "tsc is not recognized" even
  though the tools are installed. Run scripts with a deduplicated PATH of
  existing directories only. A nested `pnpm` inside a script also self-switches
  to the `packageManager` pin and refuses a pin younger than `minimumReleaseAge`
  (it ignores `minimumReleaseAgeExclude`), so put the pinned pnpm itself first
  on PATH, as CI's pnpm setup does. Never modify the global pnpm.
- **Vite owns port 1420 (`strictPort`), and local Playwright reuses whatever
  answers there.** `playwright.config.ts` sets `reuseExistingServer` outside
  CI, so a dev server left running from another worktree is silently tested
  instead of your code. The `web` projects' local server on 4174 is reused
  the same way. Give a parallel worktree its own ports (a throwaway
  Playwright config with its own `webServer` entries that also sets each
  project's `use.baseURL`, which overrides the top-level one), or stop the
  stray server. CI never reuses: it builds and serves `vite preview` on 4173
  (desktop) and 4174 (`--mode web`).
- **Playwright's WebKit can stop drawing on that Windows host.** Under load a
  page stops getting animation frames, with or without app code in it, so a
  click waits for the element to be stable until the test times out. Judge the
  `webkit` and `web-webkit` projects in an `ubuntu:26.10` container, as CI
  runs them, before you look for the cause in the app.
- **`wsl.exe` re-parses its arguments.** Paths, `$VARS`, quotes and
  parentheses from the Windows side get mangled or expanded twice. From Git
  Bash set `MSYS_NO_PATHCONV=1` and pass `/mnt/c/...` paths, and put the real
  command in a script file run with `bash script.sh` instead of `bash -lc
  "..."`.
- **The React Compiler runs through Oxc, and its native binding may be blocked
  too.** The loader falls back to the WASI binding
  (`@oxc-transform-react/binding-wasm32-wasip1`); `NAPI_RS_FORCE_WASI=true pnpm
  check:compiler` proves that path and CI runs it. A component that silently
  ships uncompiled is a performance bug, not an error, so `pnpm
  check:compiler` is a gate.
- **A pin younger than 24 hours does not install** until it has a
  `minimumReleaseAgeExclude` entry, and the Node nightly must have win-x64 in
  its `index.json` and `SHASUMS256.txt`, because `devEngines.runtime` takes the
  checksum from there; a newer nightly without it is skipped (a zip on the
  server is not enough). Let `pnpm install` name what it rejects; add
  exactly that, nothing broader. CI's `pnpm/setup` runs `pnpm runtime set
  node <version> -g` in each job, which resolves the nightly live, not from
  the lockfile, so on the day it is cut one job can fail with
  `ERR_PNPM_PACKAGE_MANAGER_NO_MATCHING_PLATFORM_VARIANT` on a stale copy of
  the still-growing `SHASUMS256.txt` while the others pass; rerun that job
  later.
- **A same-day crate fails any resolve that does not find it in `Cargo.lock`.**
  With the one-day cutoff, cargo ignores a crate version younger than a day
  unless `Cargo.lock` already holds it. `cargo update` (or `cargo update -p
  <crate>`) unlocks it: a transitive crate falls back to its previous release,
  and a direct `=x.y.z` pin fails with "version ... is too new". Raising a
  `=x.y.z` pin in `Cargo.toml` to a same-day release fails the same way on the
  next unlocked `cargo check`, `cargo build` or `pnpm tauri:dev`. `--precise`
  alone does not lift the cutoff. Pass
  `CARGO_RESOLVER_INCOMPATIBLE_PUBLISH_AGE=allow` to the one `cargo update -p
  <crate> --precise <version>` that takes it. Once `Cargo.lock` holds the
  version, locked and unlocked commands and `cargo deny` accept it.
- **A peer violation shows only on an install that resolves.**
  `pnpm install --frozen-lockfile` skips resolution and passes; the first
  `pnpm install` after a dependency changes fails and names the package and
  the peer it wants.
- **Temporal is missing in older supported webviews** (WKWebView before Safari
  27.3, WebKitGTK before 2.54, WebView2 before 144). `src/boot.ts` loads
  `temporal-polyfill` before the app and only then imports `main.tsx`. Do not
  import app code from `index.html` or add an earlier entry. Other ES2026+
  APIs have the same gap on WebKit; check support before using one.
- **`swarm-core` and `swarmd` must stay Tauri-free.** A `tauri` crate in their
  `cargo tree` is a CI failure. Put shared behavior in `swarm-core`, shell
  behavior in `src-tauri`.
- **CI's Linux jobs are root in an `ubuntu:26.10` container with `--init`, not
  on the hosted VM.** A test that expects an OS permission denial passes
  falsely as root, and a test that waits for a killed orphan to vanish needs
  the init to reap it. The hosted image's tools (`jq`, `shellcheck`, `gh`,
  Node's `libatomic`, OpenSSL 3) are absent unless the job's bootstrap
  (`.github/actions/ubuntu-container`) installs them, and 26.10's coreutils
  are uutils, so GNU-only flags or behaviour can differ (the release leg
  switches to GNU coreutils for linuxdeploy).
- **Never kill processes by name pattern, and never write to a live install.**
  Other worktrees and the user's running app share this machine; stop only the
  PIDs you started. Tests use temp data directories, never the app data
  directory.

## Hit Every Surface

A change is not done until every surface it can reach behaves. Walk this list
before reporting done, and say which items you could not run.

- **Tauri desktop** (`pnpm tauri:dev`): the same `swarm_core::commands::Registry`
  behind Tauri commands, capability ACLs (`src-tauri/capabilities/`), CSP,
  native-only commands.
- **`swarmd --serve-ui`** (`pnpm build:web`, then `swarmd --serve-ui dist-web`):
  the browser build over the authenticated WebSocket, `wsTransport` instead of
  Tauri IPC, no native dialogs or fs plugin.
- **CLI**: `swarmd` itself (`--help`, `connect-url`, flags) and the provider
  CLIs it drives.
- **Both providers**: Claude Code (`claude`, `stream-json`) and Codex (`codex
  app-server`, JSON-RPC), plus the webview Anthropic path (`spawn_worker`). The
  fake CLI fixtures under `crates/swarm-core/tests/fixtures/` cover the first
  two without credentials.
- **Replay**: the ordered event log. A new or changed event must persist (or
  be deliberately ephemeral), keep `seq` continuous, and survive cold attach
  and `events_since` paging with a `lastSeq` replay.
- **Reverse states**: a one-way door is a bug. Pause has resume, kill is
  followed by a clean registry, a cancelled turn leaves no queued work, a
  denied approval leaves no half-applied write, a failed persist emits nothing.
- **Contracts and docs**: command names, event payloads and wire frames match
  on both sides (Rust and TypeScript), and the docs that describe them are
  updated in the same change.

## Docs

`docs/*.md` is the only source for the GitHub Pages site. `pnpm build:site`
renders it into `site/_template.html` and writes `dist-site/`; never commit
generated HTML. A new page needs a link in the list of `site/_template.html`
and a card in the Documentation section of `site/index.html`, each called by
the page's H1 (the build fails otherwise), plus a row in README.md's Docs table
(nothing checks that one). The front page says in words what the last release
has and has not, so a new version fails the build until they are read again. Its
pictures show the built app: take them again when what they show changes (`pnpm
build && pnpm pictures`; nothing checks that one).

Content rules:

- **Internals only for what a maintainer would get wrong without it**:
  decisions, constraints and traps. No feature catalogs, no PR summaries, no
  narrative of how the code got here (history lives in the git log and
  `CHANGELOG.md`).
- **Rewrite, never append.** When a decision changes, edit or delete the old
  text. A paragraph that says "previously" or "was removed in" is a sign the
  rewrite was skipped.
- **A doc states the code at this head.** Versions, counts, paths, limits and
  command names are checked against the code or a command run today, in the
  same change that moves them. If a number is not worth re-measuring, leave it
  out.
- Do not commit plans, research notes or agent scratch files. The one exception is `docs/roadmap.md`, the public release plan: what it says exists today follows the rule above and is re-checked at every release head.

## Gates

Frontend (all must pass):

```bash
pnpm install --frozen-lockfile
pnpm typecheck          # tsc -b: tsconfig.json, tsconfig.worker.json, tsconfig.node.json, tsconfig.e2e.json, tsconfig.browser.json, tsconfig.test.json, tsconfig.test.json
pnpm exec biome ci .
pnpm test:coverage      # Vitest unit project (jsdom) plus the coverage floor in vitest.config.ts
pnpm test:browser       # Vitest browser project: *.browser.test.tsx in Chromium and WebKit
pnpm build              # also: pnpm build:web
pnpm check:compiler     # also: NAPI_RS_FORCE_WASI=true pnpm check:compiler
pnpm check:raw-oklch    # the raw-OKLCH Biome plugins still fail their fixtures; no stale exception
pnpm check:first-screen # gzipped bytes before the first paint, desktop and web, against their ceilings; builds both in memory
pnpm exec knip --treat-config-hints-as-errors   # dead code / unused deps (knip.jsonc)
pnpm test:e2e --shuffle --project=chromium --project=web --project=webkit --project=web-webkit   # Playwright in Chromium and WebKit; firefox is opt-in
pnpm build:site         # docs site
```

Rust (from the repo root):

```bash
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked --all-targets
cargo test --locked --doc -p swarm-core -p swarmd   # doctests: Tauri-free crates only (ci.yml says why)
RUSTDOCFLAGS="-D warnings" cargo doc --no-deps --locked -p swarm-core -p swarmd   # rustdoc warnings denied, same two crates
cargo deny check
# plus: cargo tree -p swarm-core / -p swarmd must contain no tauri crate (ci.yml rust-policy)
```

Workflows (the `workflows` job of `ci.yml`; run it when you touch `.github/`):

```bash
actionlint              # the version pinned in ci.yml
bash .github/scripts/verify-updater-manifest.test.sh   # needs jq; the release verifier's URL allowlist
bash .github/scripts/install-with-retry.test.sh        # the bounded install retry (e2e browser install, container bootstrap, release GNU coreutils swap), against stand-in commands
zizmor .github          # the version pinned in ci.yml; set GH_TOKEN so the online audits (pinned SHA vs its # vX.Y.Z comment, known-vulnerable actions) run as they do in CI
```

CI gathers every job into the single required status `CI OK`.

Run the desktop app with `pnpm tauri:dev`; package it with `pnpm tauri:build`.
