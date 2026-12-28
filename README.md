<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/readme/hero-dark.svg" />
    <img src=".github/readme/hero-light.svg" alt="Swarm" width="1200" />
  </picture>
</p>

<p align="center">Swarm runs Claude Code and Codex agents side by side, and keeps one record of what they do.</p>

<p align="center">
  <a href="https://github.com/ABCrimson/Swarm/actions/workflows/ci.yml"><img alt="CI status on main" src="https://img.shields.io/github/actions/workflow/status/ABCrimson/Swarm/ci.yml?branch=main&label=CI&style=flat-square&labelColor=1f2426" /></a>
  <a href="https://github.com/ABCrimson/Swarm/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/ABCrimson/Swarm?label=release&color=61696d&style=flat-square&labelColor=1f2426" /></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/github/license/ABCrimson/Swarm?color=61696d&style=flat-square&labelColor=1f2426" /></a>
  <a href="https://abcrimson.github.io/Swarm/"><img alt="Docs site" src="https://img.shields.io/badge/docs-abcrimson.github.io%2FSwarm-61696d?style=flat-square&labelColor=1f2426" /></a>
  <br />
  <a href="rust-toolchain.toml"><img alt="Rust toolchain pinned in rust-toolchain.toml" src="https://img.shields.io/badge/dynamic/toml?url=https%3A%2F%2Fraw.githubusercontent.com%2FABCrimson%2FSwarm%2Fmain%2Frust-toolchain.toml&query=%24.toolchain.channel&label=Rust&color=61696d&style=flat-square&labelColor=1f2426" /></a>
  <a href="package.json"><img alt="Node.js pinned in package.json devEngines" src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2FABCrimson%2FSwarm%2Fmain%2Fpackage.json&query=%24.devEngines.runtime.version&label=Node&color=61696d&style=flat-square&labelColor=1f2426" /></a>
  <a href="package.json"><img alt="Package manager pinned in package.json" src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2FABCrimson%2FSwarm%2Fmain%2Fpackage.json&query=%24.packageManager&label=package%20manager&color=61696d&style=flat-square&labelColor=1f2426" /></a>
  <a href="Cargo.toml"><img alt="Tauri, exact pin in Cargo.toml (the badge shows the = operator)" src="https://img.shields.io/badge/dynamic/toml?url=https%3A%2F%2Fraw.githubusercontent.com%2FABCrimson%2FSwarm%2Fmain%2FCargo.toml&query=%24.workspace.dependencies.tauri.version&label=Tauri&color=61696d&style=flat-square&labelColor=1f2426" /></a>
</p>

> [!IMPORTANT]
> **Latest release: [v0.14.1](https://github.com/ABCrimson/Swarm/releases/tag/v0.14.1) (2026-12-01)**, a security-hardening and dependency release on the Tauri 3 (alpha) stack. Its breaking changes are listed under `[0.14.1]` in [CHANGELOG.md](CHANGELOG.md). This page describes `main`; `[Unreleased]` in the changelog lists what has landed since.

<p align="center">
  <picture>
    <source media="(max-width: 480px) and (prefers-color-scheme: dark)" srcset="site/img/hero-phone-dark.webp" />
    <source media="(max-width: 480px)" srcset="site/img/hero-phone-light.webp" />
    <source media="(prefers-color-scheme: dark)" srcset="site/img/hero-dark.webp" />
    <img src="site/img/hero-light.webp" alt="The thread Offline Tide Tables in Swarm: the steps its agent took, then Working 5 min, a second message that is Queued, and the message box. On a wide screen the list of threads stands at its left: Search Index and Backfill Old Segments ask for permission, with Deny and Allow Once under them, and others are at work or finished." width="1108" />
  </picture>
</p>

The picture shows [Threads](docs/threads.md), the view being built on `main`. No release has it yet, and the app does not open with it: [run it from source](#install-and-run), then press Threads in the sidebar. The work in it is invented; it is the log that Swarm's own tests run on.

## What It Is

Swarm supervises many coding agents at once. Each worker is a shell on its own pseudo-terminal, optionally in its own git worktree and driving Claude Code or Codex over a structured protocol. Everything that happens is an event on one ordered stream backed by a SQLite log, which the UI renders, a pull request body cites, and a headless daemon replays to remote clients. It is a Tauri 3 (alpha) desktop app with a React 19 frontend, and the same Rust core also runs headless as `swarmd`.

## What Main Does Today

The code on `main` as of this commit.

- **Threads.** Each worker is one thread: what you asked, the steps it took, its open question with Deny and Allow Once, and the message box, beside a list where whoever needs you stands first ([Threads](docs/threads.md)).
- **Seven pages beside the threads.** Swarm, the graph of who started whom, Recorder, Diagnostics, Sessions, Tools, Workspace and Settings, in a dark and a light theme.
- **One Tauri-free core, two shells.** A Tauri 3 (alpha) desktop app and the headless `swarmd` daemon ([guide](docs/daemon.md)) both embed the same `swarm-core` library ([ADR-0001](docs/adr/0001-tauri-free-core-two-shells.md)).
- **Two providers behind one trait pair.** Claude Code over its stream-json control protocol ([ADR-0016](docs/adr/0016-claude-code-control-protocol.md)) and Codex over `codex app-server` ([ADR-0017](docs/adr/0017-codex-app-server-protocol.md)) both implement `AgentAdapter` and `AgentSession` ([ADR-0013](docs/adr/0013-provider-adapter-trait-pair.md)).
- **Trust tiers that fail closed.** Three tiers, `restricted`, `standard` and `write_enabled`; absent means `standard`, and any other token is refused ([the tier table](#providers-and-trust-tiers), [ADR-0015](docs/adr/0015-trust-tiers-closed-vocabulary.md)).
- **A worktree per worker, never force-removed.** A worker can get its own locked git worktree on a `swarm/` branch ([ADR-0007](docs/adr/0007-worktree-per-worker-system-git.md)); removal never forces, and a dirty tree is preserved ([ADR-0008](docs/adr/0008-worktree-removal-never-forces.md)).
- **A ship chain bound to the commit sha.** Commit, push, then a prefilled GitHub compare page. The push sends the commit sha it resolved and is never forced, and every attempt ends in one `ship_settled` receipt ([Architecture: Ship Chain](docs/architecture.md#ship-chain), [ADR-0009](docs/adr/0009-ship-chain-structural-guarantees.md)).
- **An event log flushed every commit.** A persistent event is on stable storage before it is emitted, and a block of seqs before its first seq is issued, on storage that honours fsync. Ephemeral events such as terminal output are never stored ([the guarantee and its cost](#the-event-log-guarantee), [ADR-0039](docs/adr/0039-event-log-flushes-every-commit.md)).
- **Claude Code sessions trust no repo configuration.** A Claude Code session loads no settings file (`--setting-sources ""`), and both provider CLIs are found only on absolute `PATH` entries ([ADR-0038](docs/adr/0038-agent-provider-trust-model.md)).
- **A kill stops the provider session first**, then the worker's shell and worktree ([ADR-0040](docs/adr/0040-kill-stops-the-session-first.md)).
- **A Recorder page over the event log.** It draws what every worker did as one strip of time and shows the swarm as it was at any moment of it, read-only ([The Flight Recorder](docs/recorder.md)).
- **A browser build that gates desktop-only controls.** The `pnpm build:web` bundle, served by `swarmd --serve-ui`, reads the transport's capability flags and hides or disables controls that need the desktop app ([daemon guide: What the Browser Build Offers](docs/daemon.md#what-the-browser-build-offers), [ADR-0024](docs/adr/0024-transport-chosen-at-build-time.md)).
- **React Compiler on Oxc.** The compiler, TypeScript stripping, JSX and Fast Refresh run in one pass through `oxc-transform-react`, with a WASI fallback binding ([ADR-0032](docs/adr/0032-react-compiler-oxc-wasi.md)).
- **Temporal for dates**, with `temporal-polyfill` loaded at boot only when the runtime lacks `Temporal` ([ADR-0031](docs/adr/0031-temporal-polyfill-boot-entry.md)).

## Architecture

```mermaid
flowchart TB
    FE["React 19 Frontend (src/)"]
    subgraph shells["Two Shells"]
        DESK["swarm-desktop (src-tauri/)"]
        DAEMON["swarmd (crates/swarmd)"]
    end
    subgraph core["swarm-core, Tauri-Free"]
        RT["Runtime and Command Registry"]
        SCHED["AgentScheduler"]
        PROV["ClaudeCodeAdapter and CodexAdapter"]
        ENG["OrchestrationEngine"]
        LOG[("EventLog (SQLite)")]
        DISK["Stable Storage (Synced Every Commit)"]
        GIT["Worktrees and Ship Chain (git/)"]
    end
    FE -->|"Tauri IPC"| DESK
    FE -->|"WebSocket /ws"| DAEMON
    shells --> core
    DESK ~~~ RT
    DAEMON ~~~ RT
    RT --> SCHED
    SCHED --> PROV
    RT --> ENG
    ENG --> LOG
    LOG --> DISK
    RT --> GIT
```

One Rust core, two shells. `swarm-desktop` forwards Tauri IPC calls to the core; `swarmd` serves the same registry and the event stream over an authenticated WebSocket, and the frontend reaches it with the `pnpm build:web` bundle. CI checks that `cargo tree -p swarm-core` and `cargo tree -p swarmd` contain no `tauri` crate. The registry holds 41 commands; a client of the daemon can call all but `read_file` and `write_file`, and the desktop app adds eight that need the webview or the OS (`NATIVE_ONLY`). Full reference: [docs/architecture.md](docs/architecture.md).

## Providers and Trust Tiers

Each worker's tier maps onto the provider's own permission settings ([ADR-0015](docs/adr/0015-trust-tiers-closed-vocabulary.md)). Absent means `standard`; any other token is refused.

| Tier | What it maps to |
| --- | --- |
| `restricted` | **Claude Code:** `--restricted`, `--permission-mode dontAsk`, deny list for `Bash, PowerShell, Write, Edit, NotebookEdit, EnterWorktree, ExitWorktree, Agent(isolation:*), SendMessage, ListAgents, ScheduleWakeup, DesignSync, WebSearch, PushNotification`<br />**Codex:** `untrusted` approvals, `read-only` sandbox |
| `standard` | **Claude Code:** `--permission-mode manual`, deny list of `EnterWorktree`, `ExitWorktree`, `Agent(isolation:*)`, `SendMessage`, `ListAgents`, `ScheduleWakeup`, `Monitor` and destructive Bash patterns<br />**Codex:** `untrusted` approvals, `workspace-write` sandbox |
| `write_enabled` | **Claude Code:** `--permission-mode acceptEdits`, the same deny list as `standard`<br />**Codex:** `on-request` approvals, `workspace-write` sandbox |

In your home folder, or in a folder that contains it, no agent writes without asking you: `write_enabled` is refused there, and Codex runs `standard` with the `read-only` sandbox. A worktree and any folder below the home folder keep the tiers above.

Under `untrusted` Codex asks about each command and each patch, and gives no command a terminal, because what the model types into a command that you allowed is not asked about. Under `on-request` commands keep their terminals; commands in the sandbox and patches in the folder run unasked, and one that wants out of the sandbox asks, as does what is typed into it later. On Windows Codex runs without a sandbox in every folder: there it asks about each command and each patch in every tier, and a command that you allow can write anywhere. In `write_enabled` it can then also be typed into without a question.

The tiers hold only with a provider CLI that knows the settings they use: Claude Code 2.1.318 or newer and Codex 0.154.0 or newer. The page that starts a thread says so when the one it finds is older or does not state its version, and such a Codex gets no session at all.

No tier maps to Claude Code's `bypassPermissions`, and the Codex types have no `never` or `danger-full-access` variants, so those values cannot be put on the wire.

Per [ADR-0038](docs/adr/0038-agent-provider-trust-model.md), a Claude Code session loads no repo settings (`--setting-sources ""`). Swarm reads only the `permissions.deny` string entries from `<cwd>/.claude/settings.json` and appends them, in file order and up to 8 KiB of JSON, to the tier's deny list (at the first entry that does not fit, that entry and all later ones are dropped): a repo can narrow a session and nothing else. Standard and Write-Enabled sessions also receive `<cwd>/AGENTS.md` and `<cwd>/CLAUDE.md` as a system-prompt append, each cut at 32 KiB; Restricted sessions receive neither. The Bash deny patterns are a convenience fence, not the gate; the gate is the permission mode plus the human.

## The Event Log Guarantee

The decision, verbatim from [ADR-0039](docs/adr/0039-event-log-flushes-every-commit.md):

> `EventLog::init` sets `PRAGMA synchronous = EXTRA` and `PRAGMA fullfsync = 1` on the writer connection, reads both back (neither pragma echoes its value) and fails the open with `AppError::EventLog` unless they read 3 and 1. In WAL mode EXTRA is FULL: each event append and each seq reservation is its own committed transaction and syncs the `-wal` file before the writer goes on, so an event is on stable storage before it is emitted and a block of seqs before its first seq is issued.

The cost, as measured on 2026-10-13 on an Intel Core Ultra 9 290HX Plus under WSL2 (Ubuntu-26.04, ext4 on a VHD), 3000 appends of a 392-byte payload: the shipped `synchronous=EXTRA` ran at 463 and 492 events/s (two runs, p50 2.2 to 2.4 ms), within run-to-run noise of `FULL` at 469 to 514 events/s (p50 1.97 to 2.19 ms), against 23219 to 31606 events/s at `NORMAL`. On GitHub-hosted runners the same test measured a p50 per commit of 0.75 ms on macOS APFS (`F_FULLFSYNC`) and 3.37 ms on native Windows NTFS at `synchronous=EXTRA`, both under the 5 ms gate of ADR-0039. Method and the full table: [docs/performance.md](docs/performance.md#event-log-persistence).

## Install and Run

Prerequisites, from `package.json`, `rust-toolchain.toml`, [docs/contributing.md](docs/contributing.md), `MIN_GIT_VERSION` in `crates/swarm-core/src/git/cli.rs` and `minimumSystemVersion` in `src-tauri/tauri.conf.json`:

- **pnpm** at the version in `packageManager` (`pnpm@13.0.0-alpha.0`).
- **Node.js** at the nightly pinned in `engines.node` and `devEngines.runtime` (`onFail: download`); per docs/contributing.md, pnpm downloads it, so do not install it separately.
- **Rust** at the nightly pinned by `rust-toolchain.toml`; any `cargo` command in the repo installs it.
- **What your system builds a desktop app with:** the Microsoft C++ Build Tools on Windows, Xcode's Command Line Tools on macOS, WebKitGTK's libraries on Linux ([Contributing: Prerequisites](docs/contributing.md#prerequisites)).
- **git 2.32 or newer** (a startup probe reports older versions).
- **macOS 15.4 or newer** to run the desktop app on macOS ([ADR-0037](docs/adr/0037-webkit-floor-and-macos-15-4.md)).

Desktop app, from a clone:

```bash
pnpm install --frozen-lockfile
pnpm tauri:dev      # builds the Rust core and launches the desktop app
```

Headless daemon with the browser UI, from the repository root ([docs/daemon.md](docs/daemon.md)):

```bash
pnpm build:web                       # the browser bundle, output in dist-web/
cargo build -p swarmd --release      # binary at target/release/swarmd (swarmd.exe on Windows)
target/release/swarmd --serve-ui dist-web
```

`swarmd` binds `127.0.0.1:8787` by default. When stdout is a terminal it prints the connect URL, `http://127.0.0.1:8787/#t=<token>`; otherwise `swarmd connect-url` prints it. Without `--serve-ui`, a WebSocket client connects to `ws://127.0.0.1:8787/ws`.

> [!WARNING]
> The token is the only authentication and the WebSocket is plain `ws://`. Do not put `--bind 0.0.0.0:PORT` on the open internet; reach a remote daemon through an SSH tunnel or a reverse proxy that terminates TLS ([daemon guide](docs/daemon.md#reaching-the-daemon-off-box)).

Released binaries (desktop installers and `swarmd`) are attached to the [v0.14.1 release](https://github.com/ABCrimson/Swarm/releases/tag/v0.14.1). The installers are still named SWARM Orchestrator, and they are not signed for Windows or notarized by Apple.

## Roadmap At A Glance

The plan starts from 0.14.1, released 2026-12-01. 1.0.0 is a compatibility and trust promise, not a claim that more agents produce better work; that is measured in 1.1.0. Each major's outcome, scope and acceptance evidence: [docs/roadmap.md](docs/roadmap.md#the-ten-majors-at-a-glance).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/readme/roadmap-dark.svg" />
    <img src=".github/readme/roadmap-light.svg" alt="Roadmap: from 0.14.1, released 2026-12-01, the ten majors are 0.15.0 Thread Shell And Durable Spine, 0.16.0 Recoverable Jobs, 0.17.0 Governed Organization, 0.18.0 Review And Ship, 0.19.0 Accountable Operations, 1.0.0 Release Evidence (the compatibility and trust promise), 1.1.0 Measured Value, 1.2.0 The Agent Surface, 1.3.0 Causal Record and 1.4.0 Scale What Wins." width="640" />
  </picture>
</p>

## Docs

Also published at <https://abcrimson.github.io/Swarm/>.

| Page | Summary |
| --- | --- |
| [API Reference](docs/api.md) | The command, event and wire-protocol contract of the backend: 49 commands, one ordered event stream, two transports. |
| [Architecture](docs/architecture.md) | The current-state reference: how the system is put together at this commit. |
| [Contributing](docs/contributing.md) | Development setup, code standards, and contribution guidelines. |
| [The `swarmd` Daemon](docs/daemon.md) | Running Swarm headless, as a per-user background program reachable over an authenticated WebSocket. |
| [End-to-End Testing](docs/e2e.md) | Playwright coverage for the frontend shell, its hard boundary, and the documented (not yet built) path past it. |
| [The Flight Recorder](docs/recorder.md) | What the Recorder page can and cannot know from the event log, and the traps in drawing and measuring it. |
| [Performance Architecture](docs/performance.md) | Performance targets, budgets, and implementation details. |
| [Roadmap](docs/roadmap.md) | The next ten major releases and the minor releases between them, as planned on 2026-10-13 and amended by the owner's decisions since. |
| [Threads](docs/threads.md) | How the thread view decides what each agent is doing, when a question may be answered, and what a turn's receipt counts. |
| [Updater Keys](docs/updater-keys.md) | How the in-app updater is signed: the Ed25519 keypair, the CI signing flow, signed-version enforcement, and how each Linux bundle would update. |

Decision records are indexed in [docs/adr/README.md](docs/adr/README.md).

## Gates

The commands a change must pass are listed in [AGENTS.md](AGENTS.md#gates), the canonical copy. CI gathers every job into the single required status `CI OK`.

<details>
<summary>Pinned Versions At This Commit</summary>

| Component | Pin | Source |
| --- | --- | --- |
| App | 0.14.1 | `package.json` |
| pnpm | 13.0.0-alpha.0 | `package.json` `packageManager` |
| Node.js | 28.0.0-nightly2026122893d30516a5 | `package.json` `devEngines.runtime` |
| Rust toolchain | nightly-2026-12-28 (rustc 1.103.0-nightly; `rust-version` 1.101, edition 2024) | `rust-toolchain.toml`, `Cargo.toml` |
| Tauri | 3.0.0-alpha.7 (`tauri`, `tauri-runtime-wry`) | `Cargo.toml` |
| React | 19.3.0-canary-0572957b-20261221 | `package.json` |
| TypeScript | 7.2.0-dev.20261217.1 | `package.json` |
| Vite | 8.5.0-beta.0 | `package.json` |
| Biome | 2.6.12 | `package.json` |
| Vitest | 5.2.0-beta.3 | `package.json` |
| Playwright | 1.67.0-alpha-2026-12-28 | `package.json` |

</details>

## Security

Do not open a public issue for a vulnerability. Report it through [GitHub Security Advisories](https://github.com/ABCrimson/Swarm/security/advisories/new) or by email to security@crimson.dev, as described in [SECURITY.md](SECURITY.md).

## Contributing

Setup, standards and the pull request process are in [docs/contributing.md](docs/contributing.md). House rules from [AGENTS.md](AGENTS.md), which `CLAUDE.md` imports: pnpm is the only package manager, every dependency version is pinned exactly, and Biome is the only frontend linter and formatter.

## License

[MIT](LICENSE). Copyright (c) 2026 Albert Badalov.
