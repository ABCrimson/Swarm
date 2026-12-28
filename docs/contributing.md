# Contributing

> Development setup, code standards, and contribution guidelines for Swarm.

The house rules (exact pins, pnpm only, no manual memoization, `parking_lot`, and the traps that waste an afternoon) live in [`AGENTS.md`](../AGENTS.md) and apply to every contributor, human or agent. This page covers setup, standards and process.

---

## Table of Contents

- [Development Setup](#development-setup)
- [Code Standards](#code-standards)
- [Design Rationale](#design-rationale)
- [Commit Conventions](#commit-conventions)
- [Pull Request Process](#pull-request-process)
- [Testing](#testing)

---

## Development Setup

### Prerequisites

| Tool    | Version                                  | Purpose                                      |
|---------|------------------------------------------|----------------------------------------------|
| Node.js | 28.0.0-nightly2026122893d30516a5 (`devEngines.runtime`) | Frontend build and dev server (pnpm downloads it; do not install it separately) |
| pnpm    | 13.0.0-alpha.0 (`packageManager`)        | Package management; npm and yarn are not used |
| Rust    | nightly-2026-12-28 (`rust-toolchain.toml`; rustc 1.103.0-nightly) | Backend compilation (`rust-version` 1.101)   |

Every version is pinned exactly: `package.json`, `pnpm-workspace.yaml`, the root `Cargo.toml` and `rust-toolchain.toml` are the source of truth, and this table follows them. The Node pin is the newest nightly whose `index.json` and `SHASUMS256.txt` list a Windows x64 build, because `devEngines.runtime` provisioning needs that checksum; a pin held back for any other reason is recorded in `.peak-modern-holds.json`. A version must also be a day old before it resolves: `minimumReleaseAge` for npm packages (a same-day pin needs a `minimumReleaseAgeExclude` entry) and `.cargo/config.toml` for crates (cargo ignores a younger release when it resolves, unless `Cargo.lock` already holds it; a same-day crate is taken with `CARGO_RESOLVER_INCOMPATIBLE_PUBLISH_AGE=allow cargo update -p <crate> --precise <version>`, and once `Cargo.lock` holds it, every command accepts it). `strictPeerDependencies` makes an unmet npm peer fail the install; a `"<package>><peer>:peer"` entry under `overrides` in `pnpm-workspace.yaml` sets the range a package accepts instead of the one it publishes.

What a desktop app is built with on each system comes from the system and not from the repository:

- **Windows:** the Microsoft C++ Build Tools with **Desktop development with C++**, which the pinned `x86_64-pc-windows-msvc` target links with. The app is drawn by WebView2, which Windows 10 (from version 1803) and Windows 11 have already.
- **macOS:** Xcode's Command Line Tools (`xcode-select --install`).
- **Linux:** Tauri's WebKitGTK system libraries. The `packages:` input of the Rust job's `.github/actions/ubuntu-container` step in `.github/workflows/ci.yml` lists the exact packages (the job runs in an `ubuntu:26.10` container).

### Rust Toolchain

`rust-toolchain.toml` configures the toolchain, and any `cargo` command in the repo installs it:

```toml
[toolchain]
channel    = "nightly-2026-12-28"
profile    = "minimal"
components = ["rustfmt", "clippy", "rust-src", "rust-analyzer"]
targets    = [
  "x86_64-pc-windows-msvc",
  "aarch64-apple-darwin",
  "x86_64-apple-darwin"
]
```

On Windows the compiler has to be a nightly, whatever `rust-version` says: `swarm-core` uses one unstable library feature there ([ADR-0014](adr/0014-piped-stdio-for-json-providers.md)).

The repo is one virtual Cargo workspace: run `cargo` from the repository root, not from `src-tauri`.

> [!WARNING]
> On Windows, an Application Control policy can block freshly compiled build scripts and test binaries (`os error 4551`). Smart App Control in enforce mode is one source; a hash policy can block them while Smart App Control's enforce flag reads 0. `cargo fmt` still works; if you see 4551, run `cargo check`, `clippy`, `test` and `build` in WSL. A `PATH` longer than 8191 characters breaks native test fixtures and `pnpm` scripts in other ways. See [`AGENTS.md`](../AGENTS.md#ways-to-hurt-yourself).

### First-Time Setup

```bash
# Clone the repository
git clone https://github.com/ABCrimson/Swarm.git
cd Swarm

# Install frontend dependencies (exact versions from pnpm-lock.yaml)
pnpm install --frozen-lockfile

# Verify the Rust workspace
cargo check --workspace

# Start the desktop app
pnpm tauri:dev
```

A bundled build lets one instance run: a second launch focuses the first and exits. `pnpm tauri:dev` leaves that plugin out (it keys on the bundle identifier the installed app shares), so beside a running installed app it still starts and shows the data-directory lock dialog instead of silently focusing the installed app ([ADR-0025](adr/0025-single-instance-lock.md)).

`SWARM_BUNDLED_DEV=1 pnpm dev` (or `pnpm tauri:dev`) serves the client from one Rolldown bundle, Vite's experimental full-bundle dev mode: a cold start to the first page heading took a median 2177 ms against 2496 ms unbundled (Vite 8.4.0, 2026-12-01, three runs each). HMR boundaries are then computed in the browser, so an accept in a dead branch reloads the page; it stays opt-in while Vite marks it experimental.

Two opt-in cargo features of `swarm-desktop` change what a build carries: `devtools` ships the web inspector in a release build (debug builds always have it; a release build writes no source maps, so for readable sources run, in a POSIX shell (Git Bash on Windows; PowerShell drops the JSON's quotes), `pnpm tauri build --features devtools --config '{"build":{"beforeBuildCommand":"pnpm build --sourcemap"}}'`), and `tracing` turns on the spans Tauri and tauri-runtime-wry open around setup, IPC, event emission (`app::emit`) and webview script evaluation, for measuring event delivery (`pnpm tauri dev --features tracing`, then `RUST_LOG=tauri=trace,swarm_desktop=debug`; the default filters leave those targets out; the shell's log subscriber prints events, not span timings, so attach a span-aware layer (for example fmt with `with_span_events(FmtSpan::CLOSE)`) to measure). At `tauri=trace` the IPC spans carry every command's whole arguments and answers, the messages people send and the API key among them, so keep such a log to yourself. Neither is on in a signed release.

### Editor Setup

**VS Code recommended extensions:**

- `rust-analyzer` -- Rust language server
- `biomejs.biome` -- Biome formatter/linter
- `Tailwind CSS IntelliSense` -- Tailwind autocomplete
- `tauri-apps.tauri-vscode` -- Tauri helpers

**Settings:**

```json
{
  "editor.defaultFormatter": "biomejs.biome",
  "editor.formatOnSave": true,
  "[rust]": {
    "editor.defaultFormatter": "rust-lang.rust-analyzer"
  }
}
```

---

## Code Standards

### TypeScript / React

**Formatter/Linter:** Biome (the only one; no ESLint, no Prettier). Its nursery rules in `biome.json` (`noFloatingPromises`, `noReactObjectTypeAsDefaultProp`, `noMeaninglessVoidOperator`, `useReactCompiler` and others) are part of the standard.

```bash
# Lint + format (auto-fix)
pnpm check

# Lint only
pnpm lint

# Format only
pnpm format
```

CI runs `pnpm exec biome ci .`, which fails on any error-level diagnostic and writes no fixes; the rules `biome.json` sets to `warn` are reported but do not fail it.

**Type checker:** `pnpm typecheck` builds six `tsc` programs with `tsc -b`, which keeps its build info in `node_modules/.cache/tsc` and skips a program whose inputs are not newer than that info. The inputs are the files that info lists, so a file added with an older preserved timestamp, or a dependency bump that leaves the previous version in pnpm's store, is not seen; after either, `pnpm exec tsc -b --force tsconfig.json tsconfig.worker.json tsconfig.node.json tsconfig.e2e.json tsconfig.browser.json tsconfig.test.json` re-checks all of them. The six programs are `tsconfig.json` (the app, without its tests), `tsconfig.worker.json`, `tsconfig.node.json` (configs, `scripts/`, `.github/scripts/`, `biome-plugins/*.ts`), `tsconfig.e2e.json` (`e2e/`; it extends the node program and adds the DOM lib for `evaluate` callbacks), `tsconfig.browser.json` (the `*.browser.test.tsx` suites) and `tsconfig.test.json` (every other colocated test and `src/test/`; it alone under `src/` loads Node's types, so app code that reaches for `process` or `node:fs` fails the check). All of them set `noUncheckedIndexedAccess` (an indexed read is `T | undefined`), `exactOptionalPropertyTypes` (an optional property does not accept an explicit `undefined`: omit the key, or say `| undefined` where it is a real value) and `noPropertyAccessFromIndexSignature` (a dotted read means a known key). Narrow or restructure; do not answer them with `!` or a cast.

**Import style:** Use hash imports exclusively. `package.json` `"imports"` is the only alias map, and Biome's `noRestrictedImports` rejects parent-relative paths (`../`).

```typescript
// Correct
import { Button } from "#components/ui/Button";
import { useWorker } from "#hooks/useWorker";
import { useWorkerStore } from "#store/workers";

// Incorrect
import { Button } from "../../components/ui/Button";
import { Button } from "@/components/ui/Button";
```

**React patterns:**

- React 19 canary with the React Compiler (the Oxc port) -- no manual `useMemo`, `useCallback`, or `React.memo`; `pnpm check:compiler` fails when a key component ships uncompiled
- `ref` as a regular prop (React 19 pattern), not `forwardRef`
- `useOptimistic` for optimistic UI updates
- Zustand (with `immer` and `subscribeWithSelector` where a store needs them) for domain state
- Jotai atoms for UI state; settings that persist use `atomWithSettings` (`#store/persisted`)
- Dates and durations go through `#lib/time` (Temporal plus `Intl`); `src/boot.ts` installs the Temporal polyfill where the webview has none

**Color system:** OKLCH only. Never use `rgb()`, `hsl()`, `hex`, or named colors. Raw `oklch(…)` values belong in `src/styles/tokens.css`; components take a token as a utility (`bg-surface-1`), with the `/N` alpha modifier (`bg-amber/15`), as `var(--color-…)` or through relative color syntax.

```css
/* Correct */
color: var(--color-fg-bright);
background: oklch(from var(--color-surface-1) l c h / 0.8);

/* Incorrect */
color: oklch(0.85 0.15 220);   /* raw literal outside tokens.css: fails biome ci */
color: #3b82f6;
color: rgb(59, 130, 246);
color: hsl(217, 91%, 60%);
```

The raw-OKLCH gate is two Biome GritQL plugins, `biome-plugins/no-raw-oklch.grit` (TS/TSX) and `no-raw-oklch-css.grit` (CSS), wired in `biome.json` `plugins`. They skip tests, `tokens.css`, and the consumers that need concrete colors (`useTerminal.ts`, `particles.ts`, `postprocess.ts`). CSS has no exception. In TSX the classic view's literals are known exceptions keyed on file and value, not line: delete an entry when its literal becomes a token, and never add one for new code. `pnpm check:raw-oklch` proves that the fixtures in `biome-plugins/fixtures/` still fail and that every exception still matches a literal; CI runs it.

A new color needs three things in the same change: its night value in the `@theme` of `tokens.css`, its day value under `:root[data-theme="light"]`, and a line in `PAIRS` of `src/styles/tokens.browser.test.tsx` for each ground it stands on, with the least contrast it needs there (4.5 for words, 3 for the edge of a control or a mark). The suite fails a color without a day side by itself, but not one without a pair. No color says a state alone: a word or a shape says it too.

Every user-facing UI string is Title Case.

### The Mark

The mark is three threads, side by side, laid into one cord: many agents, one ordered record. `src/assets/mark.svg` is the only drawing of it. It holds the bare mark, in one ink, and the icon's cord, lit from the upper left; each is drawn again for every small size with its threads on whole pixels (a scaled thread lands between pixels and blurs). With them stand the outlines of the word and of the link preview's two lines (Hanken Grotesk 500). Every other file that shows the mark is written from there by `scripts/make-mark.ts`; never edit or optimize one by hand.

The paths in `mark.svg` are final. They were computed (three tubes, laid, seen from the front, with curves fitted to the outlines), but the program is not in the repository: `pnpm mark` puts the paths on their plates and packs them, and cannot move a thread. The comment at the head of the file keeps the numbers of the two largest drawings. To change the shape, draw every size anew from one set of numbers.

```bash
pnpm mark         # writes the files that are not current
pnpm check:mark   # writes nothing; names each file that is not what the source draws
```

| Files | For |
|-------|-----|
| `src-tauri/icons/icon.ico` | Windows: the app, the window and both installers. The taskbar's sizes at 100, 125, 150, 175 and 200% (24, 30, 36, 42, 48), the title bar's (16, 20, 24, 28, 32), and larger ones to 256 |
| `src-tauri/icons/icon.icns` | macOS: the rounded body of Apple's app icon template, 824 of 1024 |
| `src-tauri/icons/*.png` | Linux: the desktop entry's icons and the window |
| `src/assets/`, `site/` | The browser tab (`favicon.svg` is the bare mark, follows the system's scheme and has a cut for each display scale; the PNG and the ICO are the icon, for a browser that takes no SVG), the touch icon, the site's header (`site/mark.svg`; the page's `srcset` names the cut) and the link preview |
| `.github/readme/hero-*.svg` | The README's banner |
| `src/components/shell/Rail.tsx` | The paths of the sign at the top of the thread list, of which `shell.css` shows the one for the display's scale |

Four rules hold the family together:

- **The bare mark is always one ink, and never larger than 48 px.** Alone and large it reads as a chess rook. Where there is room (the banner, the link preview, the touch icon) stands the icon's cord instead, its ends running out of the picture.
- **Outside the running app the live colour (`--color-live` in `src/styles/tokens.css`) is in one place: one thread of the icon's cord.** In the app it says that an agent is at work; in the icon, that one of the threads is.
- **The threads leave the plate through the flat of its top edge.** The macOS and Linux plates are the roundest, and one cord fits all three: wider, its outer threads run into the corners and are cut aslant. At every size the space between two threads is at least half a thread, or the three close to a block.
- **The rim lies over the threads.** Under them, a pale thread takes the plate's edge away on a light taskbar. The icon has no rim under 28 px, where it would take a pixel that the cord needs.

Run `pnpm check:mark` when `src/assets/mark.svg`, `scripts/make-mark.ts` or a file they draw changes. CI does not: the script draws with the pinned Playwright's Chromium (`pnpm exec playwright install --only-shell chromium`). There `src/assets/mark.test.ts` holds the sizes, the threads on whole pixels, the unbroken rim, the colour and the favicon's two inks.

An incremental Rust build does not see a new `icon.ico` (tauri-build does not watch it), so the `.exe` keeps the old one until `src-tauri/tauri.conf.json` is touched.

### The Pictures Of The App

`site/img/` holds the pictures of the app on the site's front page and in the README. They are taken, not drawn: `e2e/pictures.ts` opens the built desktop bundle over the e2e suite's stand-in shell, with the log that the thread tests run on (`src/test/threads-fixture.ndjson`) and the clock set to the thread's own times. While it runs it serves the bundle on port 4346, and fails when something else answers there.

```bash
pnpm build && pnpm pictures   # all of them, by day and by night; needs ImageMagick 7 (`magick`)
pnpm pictures hero list       # only the scenes named
```

Take them again when the thread view changes in a way they show, and look at the page afterwards. Nothing checks them, and three things hang on what is in them: the alternative texts and the notes in `site/index.html` (each picture stands there twice, the second time for paper), the heights in its `<source>` and `<img>` elements, and in `site/site.css` the rows of `.notes`, which put a note level with the row it speaks of.

### Rust

**Formatter:** `cargo fmt`

**Linter:** `cargo clippy` with warnings denied (zero tolerance). The workspace lint tables in the root `Cargo.toml` and `clippy.toml` are part of the standard: `unsafe_code` is denied (outside tests one file has it, with an `#[expect]` and a `SAFETY` comment on each block: the Windows job object in `worker/tree_kill/windows/job.rs`), `allow_attributes` is denied (suppress only with `#[expect(lint, reason = "...")]`), `must_use_without_reason` is denied (write `#[must_use = "why"]`), and `std::sync::Mutex`/`RwLock` are banned types. Also denied: `assert_is_empty` (write `assert_ne!(x, "")`, or `assert_eq!(v, [] as [T; 0])` when `T` is not inferable, so a failure prints the value), `redundant_clone`, `format_collect`, `needless_pass_by_ref_mut`, `duration_suboptimal_units` (`Duration::from_mins(2)`, not `from_secs(120)`), `mem_forget` (teardown rides on `DropGuard`s, so a forgotten guard leaks what it should clean up) and `exit` (`std::process::exit` only in `main`, since it skips every destructor).

```bash
# From the repository root
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked --all-targets
cargo deny check
```

**Documentation:** Public items carry `///` doc comments: a one-line summary, a longer description when the behavior is non-obvious, and `# Errors` / `# Panics` sections where the function can fail or panic.

**Error handling:**

- `AppError` (`thiserror`) is the domain error in `swarm-core`; it serializes as its display string
- `anyhow::Result` is for internal/infrastructure errors (PTY, child processes); map it to `AppError` at module boundaries
- Command handlers live once in `swarm-core`'s command registry and return JSON values; the desktop forwarders and `swarmd`'s WebSocket `rpc` frames both go through it, so a command cannot behave differently in the two shells

**Concurrency:**

- `DashMap` for concurrent collections
- `parking_lot` for mutexes and rwlocks
- `tokio::task::spawn_blocking` for CPU-bound and blocking work (sysinfo refresh, child waits, PTY teardown)
- Never do blocking or CPU-bound work directly on a Tokio async task
- `WorkerRegistry::update_state_if` for compare-and-set state transitions instead of a separate get-then-set (avoids TOCTOU races)

---

## Design Rationale

Binding decisions live in the [architecture decision records](adr/README.md); read the record that covers a part before you change it. The notes below are short background on a few library choices; where a record exists (Zustand + Jotai: [ADR-0027](adr/0027-three-tier-frontend-state.md)), the record is authoritative.

### Why Zustand + Jotai?

**Zustand** manages domain state (workers, sessions, provenance, AI) because it provides:
- `subscribeWithSelector` for minimal re-renders
- `immer` middleware for immutable updates
- No providers or context -- works with Tauri's single-window model

**Jotai** manages UI state (theme, layout, selections, current page) because it provides:
- Atomic granularity (one atom per piece of state)
- Persistence through `atomWithSettings` without Zustand ceremony
- Bottom-up reactivity ideal for UI toggles

### Why OKLCH?

OKLCH (Oklab Lightness Chroma Hue) is a perceptually uniform color space:
- Lightness changes look linear to the human eye
- Hue interpolation produces natural transitions (no gray zones)
- Chroma control prevents over-saturation on wide-gamut displays
- CSS `oklch()` is supported in all modern browsers

### Why WebGPU (not Canvas 2D or WebGL)?

- Compute shaders enable GPU-driven particle simulation (no CPU overhead)
- Instanced rendering handles thousands of particles in a single draw call
- Post-processing pipeline (bloom, chromatic aberration) runs entirely on GPU
- It is optional: without WebGPU, or with reduced motion, the background is a plain color

### Why portable-pty?

- Cross-platform PTY abstraction (Windows ConPTY, Unix openpty)
- Proper pseudo-terminal semantics (signal handling, job control)
- Compatible with @xterm/xterm for accurate terminal emulation
- Maintained crate with stable API

### Why DashMap?

- Concurrent reads: each shard is a `RwLock`, so readers never block each other (critical for metrics collection)
- Per-shard write locks (minimal contention)
- A direct replacement for `RwLock<HashMap<K, V>>`, with an API close to `std::collections::HashMap`
- Used by the worker registry, the session manager, the agent session registry and the per-repository git locks

---

## Commit Conventions

Follow [Conventional Commits](https://www.conventionalcommits.org/) with these types:

| Type       | Description                                         |
|------------|-----------------------------------------------------|
| `feat`     | A new feature                                       |
| `fix`      | A bug fix                                           |
| `docs`     | Documentation changes only                          |
| `style`    | Code style (formatting, missing semicolons, etc.)   |
| `refactor` | Code change that neither fixes a bug nor adds a feature |
| `perf`     | Performance improvement                             |
| `test`     | Adding or correcting tests                          |
| `build`    | Changes to build system or dependencies             |
| `ci`       | CI/CD configuration changes                         |
| `chore`    | Other changes that don't modify src or test         |

**Format:**

```text
<type>(<scope>): <description>

[optional body]

[optional footer(s)]
```

**Examples:**

```text
feat(worker): add PTY resize support

Add resize_pty command that sends SIGWINCH to the worker's PTY
when the terminal panel is resized.

Closes #42
```

```text
fix(ai): handle rate-limit 429 responses

The AI client now recognizes 429 status codes and returns a
specific error variant instead of a generic AI error.
```

```text
docs(api): document the ship_context causal record
```

---

## Pull Request Process

### Before Opening a PR

1. **Branch from `main`** -- create a feature branch:
   ```bash
   git checkout -b feat/my-feature main
   ```

2. **Run all checks locally** (the same gates CI runs, from `AGENTS.md`):
   ```bash
   # Frontend
   pnpm typecheck          # app, worker, node, e2e, browser-test and unit-test tsconfigs
   pnpm exec biome ci .
   pnpm check:raw-oklch    # the raw-OKLCH gate still fails its fixtures; no stale exception
   pnpm test:coverage
   pnpm test:browser       # after `pnpm exec playwright install --only-shell chromium webkit`
   pnpm build && pnpm build:web
   pnpm check:compiler && NAPI_RS_FORCE_WASI=true pnpm check:compiler
   pnpm check:first-screen # gzipped bytes before the first paint, desktop and web; builds both in memory
   pnpm exec knip --treat-config-hints-as-errors
   pnpm test:e2e --shuffle --project=chromium --project=web --project=webkit --project=web-webkit
   pnpm build:site

   # Backend, from the repository root
   cargo fmt --all --check
   cargo clippy --workspace --all-targets --locked -- -D warnings
   cargo test --workspace --locked --all-targets
   cargo test --locked --doc -p swarm-core -p swarmd   # doctests: Tauri-free crates only (ci.yml says why)
   RUSTDOCFLAGS="-D warnings" cargo doc --no-deps --locked -p swarm-core -p swarmd
   cargo deny check
   # swarm-core and swarmd stay Tauri-free (ci.yml `rust-policy`): no line may match ^tauri
   for crate in swarm-core swarmd; do
     cargo tree --locked -p "$crate" -e normal --prefix none --format "{p}" | grep -E "^tauri"
   done

   # Workflow files (ci.yml `workflows` job: actionlint, the manifest-verifier test, the install-retry test (stand-in commands; needs util-linux's setsid and perl), then zizmor); only needed when you touch .github/
   actionlint
   bash .github/scripts/verify-updater-manifest.test.sh
   bash .github/scripts/install-with-retry.test.sh
   zizmor .github          # online audits (pinned SHA vs its # vX.Y.Z comment, known-vulnerable actions) run only with GH_TOKEN set
   ```

   CI also runs these as jobs of `ci.yml`: `frontend`, `knip`, `e2e`, `rust` (three operating systems), `rust-policy`, `cargo-deny` and `workflows`, gathered into the single required status `CI OK`.

3. **Write tests** for new behavior, frontend and backend.

4. **Walk the "Hit Every Surface" list** in `AGENTS.md`: desktop, `swarmd --serve-ui`, CLI, both providers, replay, reverse states.

5. **Update documentation** if your change affects:
   - Tauri IPC commands (update `docs/api.md`)
   - The daemon's wire protocol or flags (update `docs/daemon.md`)
   - Architecture (update `docs/architecture.md`)
   - A recorded design decision (write a new record under `docs/adr/` and mark the old one superseded, per [its README](adr/README.md))
   - Public Rust APIs (update `///` doc comments)

### PR Guidelines

- **Title:** Use conventional commit format (`feat(scope): description`)
- **Description:** Explain *what* changed and *why*
- **Size:** Keep PRs focused. One feature or fix per PR.
- **Screenshots:** Include before/after screenshots for UI changes
- **Breaking changes:** Call out in the PR description and add a `BREAKING CHANGE:` footer

### Review Checklist

- [ ] All CI checks pass (lint, type-check, clippy, tests)
- [ ] New public Rust items have `///` doc comments
- [ ] New commands are documented in `docs/api.md`
- [ ] No `rgb()`, `hsl()`, or hex colors (OKLCH only)
- [ ] No `forwardRef` or manual `useMemo`/`useCallback`
- [ ] Hash imports used (no relative paths)
- [ ] A page or control that changed was looked at by day and by night, at 1440, 1024 and 390 px
- [ ] Docs touched by the change state the code as it is now

---

## Testing

### Rust Tests

```bash
# From the repository root
cargo test --workspace --locked --all-targets

# Run a specific test
cargo test -p swarm-core test_registry_insert_get_remove

# Run tests with output
cargo test --workspace --locked --all-targets -- --nocapture

# Run doc-tests only
cargo test --locked --doc -p swarm-core -p swarmd
```

**In-tree test modules** and what they cover:

| Crate / module                | Covers                                                  |
|-------------------------------|---------------------------------------------------------|
| `swarm-core` `git`            | Binary discovery, worktree add/lock/unlock/remove, ship preflight/commit/push, causal-record generation, secret redaction |
| `swarm-core` `agent`          | The `AgentAdapter` contract, Claude Code and Codex adapters against the fake-CLI fixtures, the session registry, the turn scheduler |
| `swarm-core` `worker`         | Registry (capacity, `update_state_if`), lifecycle, PTY and piped-process plumbing, NDJSON framing |
| `swarm-core` `commands`       | Registry dispatch, `RemotePolicy` gating, `events_since` paging, `read_file`/`write_file` scope and deny list (canonicalization, Windows name refusals), credential-leak regressions |
| `swarm-core` `orchestration`  | Persistence policy, envelope shape, provenance stamping, the SQLite event log, fail-closed persistence and seq reservation |
| `swarm-core` `events`         | Wire serialization, `snake_case` type tags, `camelCase` payloads, provenance |
| `swarm-core` `session`        | Session manager CRUD and atomic persistence |
| `swarm-core` `bus`            | Channels and the router |
| `swarm-core` top-level modules | `error`, `config`, `lock`, `metrics`, `protocol`, `runtime`, `state_file`, `stores`, `clock`, `paths`, `redact`, `secrets` |
| `swarmd`                      | Unit tests (CLI parsing, the daemon token and Host/Origin policy, the WebSocket writer, per-peer caps and replay) and integration tests that drive a real daemon over WebSocket and HTTP (the static UI included) and cover the service scripts (`install.sh`/`uninstall.sh` against shims on Linux; the PowerShell scripts and unit files checked statically) |
| `swarm-desktop`               | Unit tests (command list and per-command ACL, capability and config contracts, dialog grants, lifecycle teardown, the attention badge count, the quit guard's decisions, the second-launch focus on a mock window, the `store_*` commands: closed store names, debounced saves, the exit flush, store problems) and an integration test of the shared Tokio runtime |

`cargo test --workspace --locked --all-targets` prints the current count per target; the counts move with every change, so this page does not record them.

### Frontend Testing

Frontend tests run via Vitest, in two projects of `vitest.config.ts`. `unit` (`pnpm test`; `pnpm test:coverage` adds the coverage floor) runs every `*.test.{ts,tsx}` but the `*.browser.test.tsx` suites on jsdom, covering components, hooks, stores, and `lib/` utilities. `browser` (`pnpm test:browser`) runs the `*.browser.test.tsx` suites headless in real Chromium and WebKit through `@vitest/browser-playwright`, for what jsdom cannot model: the popover top layer, light dismiss, focus, layout and computed styles (WebKit stands in for WKWebView and WebKitGTK). It needs the Playwright shells (`pnpm exec playwright install --only-shell chromium webkit`), loads no setup file, and serves from Vitest's own port range, never 1420. Unlike `unit` (`css: false`, no plugins), it compiles Tailwind through `@tailwindcss/vite` as the app build does, so a suite that imports `#test/browser-styles` first gets the app's stylesheets in `src/main.tsx`'s order (the bundled fonts, modern-cmdk's base styles, `global.css`) and can assert a computed style; a suite that imports no stylesheet renders with the engine's defaults. The suites are colocated with what they cover like any other (`git ls-files "*.browser.test.tsx"` lists them); `tsconfig.json` excludes these files and `tsconfig.browser.json` type-checks them. The project sets `optimizeDeps.force`, so every run rescans the suites' imports and pre-bundles them before the first test: Vite keys its dependency cache on the lockfile and config, not on the test files, and would otherwise reuse a cache written before a suite gained an import, find that import mid-run, reload the page and fail the reloaded suites on React hooks. A run that still prints "Vite unexpectedly reloaded a test" has an import the scanner cannot follow; nothing turns that warning into a failure.

Tests are **colocated**: `X.test.ts(x)` sits next to the `X.ts(x)` it covers, and a suite that covers one facet of a larger module takes a dotted suffix (`src/lib/tools.file-io.test.ts`, `src/lib/tools.spawn-worker.test.ts`). Import the module under test through its `#` alias like any other code. Vitest collects `src/**/*.test.{ts,tsx}` only, so the Playwright `e2e/*.spec.ts` suites are never picked up.

| Location | Focus |
|----------|-------|
| `src/assets/mark.test.ts` | The icon files against the source of the mark: sizes, threads on whole pixels, the unbroken rim, the one live thread, the two inks |
| `src/boot.test.ts`, `src/App.test.tsx` | The entry point (zod runs jitless before the app module loads) and the root component's event-bus failure toast (a refused token's stays up, on the first connect or on a reconnect) |
| `src/components/**/*.test.{ts,tsx}` | UI primitives, the graph and causality surfaces, layout, logs, the lines of Diagnostics, sessions, and the agent/ship surfaces |
| `src/hooks/*.test.tsx` | `useWorker`, `useElkLayout`, `useTerminal`, `useWebGPU`, `useSettingsBridge`, `useShip`, and the event-stream hooks |
| `src/lib/*.test.{ts,tsx}` | `anthropic`, `context-menu`, `event-bus`, `export`, `keybindings`, `lineage`, `models`, `settings-sync`, `time`, the `tools*` suites, `transport` (the `wsTransport` client), `webgpu`, `worker-spawn`, ... |
| `src/pages/*.test.tsx` | The pages with their own control surface (`Diagnostics`, `Recorder`, `Sessions`, `Settings`, `Swarm`, `Tools`, `Workers`) |
| `src/store/*.test.ts` | The Zustand stores and persisted settings |

Tauri IPC is mocked globally in `src/test/setup.ts`: `vi.mock` stubs `@tauri-apps/api/core` (`invoke`, `isTauri`) and `@tauri-apps/api/event` (`listen`), plus the `dialog`, `fs` and `opener` plugins, `#lib/lazy-store` (its three handles as empty stores; `src/lib/lazy-store.test.ts` tests the real module) and `sonner`, each with only the members production code imports (for `fs`: `readDir`, `readTextFile`, `stat`, `writeTextFile`); a test that needs another member mocks it itself. Individual tests override the default rejected/no-op behavior with `vi.mocked(invoke).mockResolvedValueOnce(...)` as needed. `src/test/top-layer-shim.ts` fills the jsdom gaps (dialogs, popovers, `ResizeObserver`, `scrollIntoView`); the suites that need it import it.

The `unit` project clears call history and restores spies, global stubs and env stubs before every test (`clearMocks`, `restoreMocks`, `unstubGlobals`, `unstubEnvs`), so a suite needs no cleanup hook of its own (the `vi.unstubAllGlobals()` calls left in a few suites drop a stub in the middle of a test on purpose); a module-level `vi.stubGlobal` is undone before the first test, so stub in a `beforeEach`. An override a test sets on a plain `vi.fn()` (`mockResolvedValue`, `mockImplementation`) stays for the file's later tests, since `mockReset` is off: reseed it in that file's `beforeEach`. Mock a repository module with `vi.mock(import("#lib/x"), factory)`, so tsc checks the fake against the module; the string form stays only where the fake cannot be typed (a partial `NativeStore`), with a comment saying so.

### End-to-End Tests (Playwright)

```bash
pnpm exec playwright install --with-deps --only-shell chromium webkit   # once per machine
pnpm test:e2e   # the chromium and web projects
pnpm exec playwright test --project=webkit --project=web-webkit   # the WebKit projects CI also runs
pnpm exec playwright test --project=firefox   # opt-in: after `playwright install firefox`
```

Playwright drives the frontend headless with no Tauri backend: the dev servers locally, the production bundles (`vite build` + `vite preview`: the desktop bundle, and the `--mode web` bundle `swarmd --serve-ui` serves, whose specs answer the daemon socket with a stand-in) in CI, where it runs as the `e2e` job (`.github/workflows/ci.yml`) in Chromium and WebKit (the `chromium`, `web`, `webkit` and `web-webkit` projects), with `--shuffle`; Firefox is opt-in. The per-spec coverage table, the no-backend boundary and the `tauri-driver` + event-log-oracle design for the next phase are in **[docs/e2e.md](e2e.md)**.
