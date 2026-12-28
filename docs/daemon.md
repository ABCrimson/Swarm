# The `swarmd` Daemon

> Running Swarm headless -- as a per-user background program, reachable over an authenticated WebSocket instead of the desktop webview.

---

## Table of Contents

- [What `swarmd` Is](#what-swarmd-is)
- [Getting the Binary](#getting-the-binary)
- [Quick Start (Loopback)](#quick-start-loopback)
- [What the Browser Build Offers](#what-the-browser-build-offers)
- [Command Line](#command-line)
- [Installing as a User Service](#installing-as-a-user-service)
  - [Linux (systemd)](#linux-systemd)
  - [macOS (launchd)](#macos-launchd)
  - [Windows (Scheduled Task)](#windows-scheduled-task)
- [Retrieving the Connect URL](#retrieving-the-connect-url)
- [Reaching the Daemon Off-Box](#reaching-the-daemon-off-box)
- [Security Model](#security-model)
- [Running and Stopping](#running-and-stopping)
- [Uninstalling](#uninstalling)

---

## What `swarmd` Is

`swarmd` runs the exact same `swarm_core::runtime::Runtime` the desktop shell does -- worker registry, session manager, the single ordered event log, the agent scheduler -- with **no webview and no `tauri` link-time dependency**. It serves the 41 registry commands and the event stream over an authenticated WebSocket (`crates/swarmd/src/ws.rs`) instead of Tauri IPC; the frame-by-frame contract is in [API Reference: Wire Protocol](api.md#wire-protocol-swarmd). A remote client reattaches by replaying the log from a sequence number, so a reconnect resumes exactly where it left off, even across a daemon restart. A page that loads anew replays nothing; it reads the live state, open agent questions included, from the snapshot commands (`list_agent_sessions` for the agents), so a question asked before a reload, or in another browser, can be answered in this one. What the chat said before the reload is not shown. While the daemon is away, Threads says so and since when, and shows what was last heard ([Threads](threads.md#when-the-server-is-away)); the classic pages say nothing of it, except that a refused token leaves a toast. A ship commit or push keeps running when the browser's connection drops, and its outcome reaches the browser through the replayed log.

It is a **per-user** program, not a system daemon: it runs worker agents as you, reads and writes your app-data directory under your home, and shells out to `git` against your repositories and worktrees. Every install path below registers it as a **user** service (systemd `--user`, a launchd LaunchAgent, a per-user logon Scheduled Task) running **non-elevated**. Running it as root / SYSTEM would break that ownership model and needlessly widen its blast radius.

It uses the **same data directory as the desktop app** (`dev.crimson.swarm-orchestrator` under your platform's app-data location), so the two share one event log, config and session set. A single-instance lock (`daemon.lock`) lets only one of them run against that directory at a time: whichever starts second refuses to start and says which shell holds it (`swarmd` exits with status 75; the desktop app shows a dialog and exits with status 1). Stop the desktop app before starting the daemon, or point one of them at another directory with `--data-dir`.

## Getting the Binary

**From a release:** each tagged release attaches a `swarmd-<target>` binary (plus `.sha256` next to it) for four targets:

| Target | Asset |
|---|---|
| Windows (x86_64) | `swarmd-x86_64-pc-windows-msvc.exe` |
| macOS, Apple Silicon | `swarmd-aarch64-apple-darwin` |
| macOS, Intel | `swarmd-x86_64-apple-darwin` |
| Linux (x86_64, glibc 2.34 or newer) | `swarmd-x86_64-unknown-linux-gnu` |

The Linux binary references glibc 2.34 at most (the release measures this on every build and fails on a difference), so it runs on Debian 12 and 13 and on Ubuntu 22.04 and later.

Verify the checksum (`sha256sum -c swarmd-<target>.sha256`) and mark it executable (`chmod +x` on Unix). Each binary also carries a Sigstore build-provenance attestation; `gh attestation verify swarmd-<target> --repo ABCrimson/Swarm` checks it.

**From source** (from the repository root; `swarmd` is a member of the Cargo workspace):

```sh
cargo build -p swarmd --release
# binary at target/release/swarmd[.exe]
```

The toolchain is pinned by `rust-toolchain.toml`.

## Quick Start (Loopback)

Run it directly to confirm it works before installing a service:

```sh
swarmd                      # binds 127.0.0.1:8787 by default
```

On Linux and macOS it raises its own soft open-file limit to 1024 at startup, as far as the hard limit allows (a macOS shell starts at 256; Linux already starts at 1024), and logs a warning when the result is still below 816: the 560 client sockets its connection limits allow plus a fixed 256 for worker pipes, git, the event log and replay readers. If you see it, start `swarmd` where the hard limit (`ulimit -Hn`) is higher. The 256 does not grow with the worker cap, and each worker holds about three descriptors (an agent CLI's stdin, stdout and stderr pipes), so a daemon running many workers under full connection load needs a higher `ulimit -n`; `swarmd` keeps a soft limit that is already above 1024. Every process `swarmd` starts (agent CLIs, git, hooks, the shells in terminal panes) inherits that limit. When `swarmd` set it, it is 1024, `FD_SETSIZE`, so a child that uses `select()` never gets a descriptor it cannot watch; a higher soft limit you set is kept and passed on as it is.

On startup, **when stdout is a terminal**, it prints the connect URL, with the token in the URL **fragment** (never sent to the server, never logged by an intermediary):

```text
Swarm Daemon Listening On http://127.0.0.1:8787/#t=<token>
```

Anywhere else (a service manager, a redirect) it prints only the address and the command that produces the URL, so the token never reaches a log:

```text
Swarm Daemon Listening On http://127.0.0.1:8787/ (Run `swarmd connect-url` For The Connect URL)
```

Either way a status line follows (the log's `swarmd started` line records the policy as `serves`). It names the networks plaintext clients are served on through this bind: `Serving Plaintext Clients On: Loopback Only` for a loopback bind (even with `--allow-plaintext-lan`, because no LAN peer can reach a loopback socket) and for a wildcard bind without the flag, which adds ` (LAN Clients Are Refused Without --allow-plaintext-lan)`. Only a wildcard or private-LAN bind with `--allow-plaintext-lan` prints `Loopback And Private IPv4 Networks (RFC 1918, 100.64.0.0/10)`.

To get a browser UI from the daemon itself, build the web bundle (`pnpm build:web`, output in `dist-web/`) and serve it with `--serve-ui dist-web`, then open the connect URL. Without `--serve-ui`, point any WebSocket client at `ws://127.0.0.1:8787/ws`. `Ctrl-C` stops it gracefully.

## What the Browser Build Offers

The page `--serve-ui` serves talks to the daemon over the WebSocket (`wsTransport`), not Tauri IPC, so it has no native dialogs, no filesystem plugin, no OS notifications and no updater, and no webview-direct Anthropic chat. The frontend reads that from the transport's capability flags (`hasCapability()` in `src/lib/tauri.ts`, fixed per build), or, for the opener and the plugin calls themselves, from `isTauri()`, and either hides a control or disables it with "Available In The Desktop App Only", rather than offering it and failing.

| Control | Desktop app | `--serve-ui` browser build |
| --- | --- | --- |
| Workspace page, Open Project (folder picker, file tree, file viewer) | Works | No button; the page says "Files Of A Project Can Be Read In The Desktop App Only" |
| Graph Export / Import Workflow | Works | Hidden |
| Sessions: Import, and Export As Markdown and Export As JSON in a session's menu; Diagnostics: Export Metrics | Work (native save and open dialogs) | Disabled, with "Available In The Desktop App Only" beside or under them |
| Sessions: delete | Asks in a dialog of the page | The same |
| Sessions: Take A Snapshot and Save As Template in a session's menu, the palette's Snapshot Session (the `localStores` capability) | Work (local store files) | Take A Snapshot and Save As Template are disabled, with "Available In The Desktop App Only"; Snapshot Session is absent from the command palette |
| Sessions, Templates: Yours; automatic snapshots (the `localStores` capability, and the Tauri bridge for the store reads and writes) | Saved templates load from a local store file; a snapshot of the active session is taken every Auto-Snapshot Interval | Yours shows "Available In The Desktop App Only" in place of the saved templates (the built-in ones stay); automatic snapshots do not run, and Settings' Auto-Snapshot Interval is disabled with the same reason |
| Tools: New Tool, Write The First, and a tool's Edit and Delete (the `localStores` capability) | Work (kept in the settings file) | Hidden; Yours says "Available In The Desktop App Only" (the built-in ones stay) |
| Ship: Open Compare Page (receipt) | Opens the default browser through the opener plugin | Opens the compare page in a new browser tab (`window.open`); the "Commit + Push + Open Compare Page" action's post-ship auto-open runs only in the desktop app (where a failure shows the warning toast "Shipped, But Could Not Open The Compare Page: …"), so the browser build opens nothing on its own and shows no toast |
| Worker AI panel: webview chat, model selector, Inject Instruction, Queue | Works for workers without an agent's chat (a chat stays, readable, after its session ends) | Replaced by a notice, "Available In The Desktop App Only"; Claude Code and Codex workers chat as usual |
| Alert thresholds: OS notification mirror | Works when enabled in Settings | The in-app toast only |
| Settings, About: Check For Updates | Works | Button disabled, "Available In The Desktop App Only" beside it |
| Settings: Check For Updates On Launch (About) and Native Alert Notifications (Alerts) | Work | Toggles disabled, with "Available In The Desktop App Only" |
| Spawn dialog: Webview Anthropic provider, folder picker; the palette's Spawn Worker; applying a template that has workers (the `localAiChat` capability: these spawn webview workers) | Work; Webview Anthropic is the default provider | The provider and folder picker are disabled, with "Available In The Desktop App Only" (the dialog starts on Claude Code); Spawn Worker is absent from the command palette; template cards that have workers are disabled with the same reason, and `spawnWorkerFromSpec` and `applyTemplate` refuse with it |
| Settings, Claude API Key: API Key field, Save API Key | Work | Both disabled, with "Available In The Desktop App Only"; the key is never read, because `swarmd` denies secret-shaped config keys to remote clients |
| Ship preview: summary Generate / Regenerate | Streams a draft from the webview to Anthropic | Disabled, with "Available In The Desktop App Only"; the summary text area stays editable |

The disabled Check For Updates button is what a browser-build user sees. `checkForUpdates()` itself rejects with "Update Checks Need The Desktop App" when the transport has no updater or there is no Tauri bridge (for example a plain-browser preview of the desktop build, where the button stays enabled and the failure toast, "Update Check Failed", carries that text), so a check that did not run never reads as "up to date".

## Command Line

```text
swarmd [OPTIONS]
swarmd connect-url [--bind ADDR] [--data-dir PATH]
```

| Option | Meaning |
|---|---|
| `--bind ADDR` | Listen address, default `127.0.0.1:8787`. A non-loopback address needs a token minted by an earlier loopback run; a private-LAN one also needs `--allow-plaintext-lan`, and a public one is refused (see [Reaching the Daemon Off-Box](#reaching-the-daemon-off-box)). |
| `--allow-plaintext-lan` | Also serve plain `ws://` clients on private IPv4 networks (RFC 1918, `100.64.0.0/10`). Without it only loopback clients are served. A switch: it takes no value. |
| `--data-dir PATH` | Data directory, default the desktop app's: `%APPDATA%\dev.crimson.swarm-orchestrator` on Windows, `~/Library/Application Support/dev.crimson.swarm-orchestrator` on macOS, `$XDG_DATA_HOME/dev.crimson.swarm-orchestrator` (else `~/.local/share/...`) elsewhere. The OS keychain holds one `swarm`/`anthropic_api_key` entry per OS user, shared by every data directory; migrating a legacy key, or adopting a `swarm-secrets.json` key, from any data directory replaces it, and clearing it clears it for all. |
| `--serve-ui DIR` | Serve the `pnpm build:web` bundle in `DIR` at `/` (refused at startup if there is none). Responses are compressed with zstd or gzip as `Accept-Encoding` asks; `/assets/*` is cached for a year (`immutable`), and a missing asset is a 404, never `index.html`; any other path serves its file under `DIR` with `Cache-Control: no-cache`; a missing path whose last segment has an extension, such as the `/favicon.ico` a browser requests on its own, is a 404 with `Cache-Control: no-store`, and only a path without one, a client-side route, gets `index.html`; a path with a hidden segment (`/.env`), a backslash or encoded separator, a `~` or a `:` is a 404 (`crates/swarmd/src/serve_ui.rs` states the full rules). |
| `--allow-host NAME[:PORT]` | Also accept this name in the `Host` / `Origin` headers (a reverse proxy, a MagicDNS name). Repeatable. A name without a port matches any port. |
| `--log-file PATH` | Append logs to `PATH` (created private to you on Unix) instead of stderr. A file larger than 8 MiB is moved to `PATH.1` (replacing the previous one) when the daemon starts; a run that never restarts keeps appending. The move happens before the data-directory lock, so a second instance started with the same `--log-file` can rotate a running daemon's log, and a failed rename leaves the oversized file in use. A panic is logged before the default report, because under the Windows task stderr goes nowhere. |
| `-h`, `--help` / `-V`, `--version` | Usage / version. |
| `connect-url` | Print the connect URL (it carries the token) and exit; fails if no token exists yet. |

Flags other than `--allow-plaintext-lan` take their value as the next argument or inline (`--bind=ADDR`). `RUST_LOG` overrides the default log filter (`swarm_core=info,swarmd=info,warn`), except that the WebSocket library never logs below `debug`: its `trace` lines hold whole frames, so the token and every message.

**Exit status:** `0` clean stop, `2` bad command line, `75` (`EX_TEMPFAIL`) another Swarm instance holds the data directory, `1` any other startup failure.

## Installing as a User Service

The `crates/swarmd/service/` directory holds ready-to-use unit files and install scripts. The scripts locate a `swarmd` binary (`$SWARMD_BIN`, a release asset or `swarmd` next to the script, the repository's `target/release`, or `PATH`), install it to a per-user location, and register the service. All are **idempotent** -- re-run to upgrade the binary or refresh the unit. On Linux and macOS the service gets the `PATH` of the shell that runs `install.sh`, so agent CLIs such as `claude` and `codex` are found; re-run it after installing new ones. On Windows the task runs with your logon environment, so a CLI added to your user PATH is found after you sign in again.

### Linux (systemd)

```sh
cd crates/swarmd/service
./install.sh
```

This copies `swarmd` to `~/.local/bin/` (`$SWARMD_BIN_DEST` overrides), installs `swarmd.service` to `~/.config/systemd/user/` with a drop-in (`swarmd.service.d/install.conf`) that sets `ExecStart` to the installed binary and `PATH` to yours, enables it and **restarts** it so a running daemon moves onto the new binary. The unit is `Type=exec`, restarts on failure after 5 s, gives up after 5 starts in 5 minutes, never restarts on exit status 75, and allows 180 s to stop (the worst-case graceful shutdown is about 53.5 s plus the event drain, which gives up at 120 s; see [Running and Stopping](#running-and-stopping)). `KillMode=mixed` sends the stop `SIGTERM` to `swarmd` alone, so `swarmd` stops its workers in its own order (provider session, shell, worktree; [ADR-0040](adr/0040-kill-stops-the-session-first.md)) instead of every worker in the cgroup being signalled at once, and systemd `SIGKILL`s whatever remains afterwards. `OOMPolicy=continue` (systemd 243 or newer) keeps a worker process killed by the kernel OOM killer from stopping the daemon and every other worker; `systemd-oomd` still kills the whole unit cgroup. It deliberately has no sandboxing directives: every worker terminal would inherit them. To start it at boot and keep it running after you log out:

```sh
sudo loginctl enable-linger "$USER"
```

### macOS (launchd)

```sh
cd crates/swarmd/service
./install.sh
```

This installs the binary, fills the absolute binary path, log directory and your `PATH` into `dev.crimson.swarmd.plist`, writes it to `~/Library/LaunchAgents/`, and `launchctl bootstrap`s it into your `gui/<uid>` domain. It is a **LaunchAgent** (per user), not a LaunchDaemon. launchd restarts it after a crash but not after a clean exit (`KeepAlive` / `SuccessfulExit` false), spaces retries a minute apart (`ThrottleInterval` 60), allows 180 s between `SIGTERM` and `SIGKILL` (`ExitTimeOut`), and sets the soft descriptor limit to 1024 (`SoftResourceLimits`; launchd's default is 256), the value `swarmd` would raise it to itself, which covers the 816 descriptors its startup check counts: the 512 HTTP connection slots and the WebSocket pools, plus a fixed 256 that does not grow with the worker count (see [Quick Start](#quick-start-loopback) for many workers). Logs go to `~/Library/Logs/swarmd/swarmd.log`, a directory at mode `0700` -- never `/tmp`.

### Windows (Scheduled Task)

```powershell
cd crates\swarmd\service
.\install.ps1
```

**This is a per-user logon Scheduled Task, not a Windows service.** The script installs `swarmd.exe` under `%LOCALAPPDATA%\Programs\swarmd` and registers a task, *"SWARM Daemon (swarmd)"*, with an at-logon trigger for your account, the *Interactive* logon type and run level *Limited* (non-elevated). It runs hidden (through `conhost.exe --headless`) in your interactive session, with no execution time limit and normal priority, and the scheduler restarts it up to 3 times, one minute apart, if it fails. `swarmd` writes its own log, `%APPDATA%\dev.crimson.swarm-orchestrator\swarmd.log` (`--log-file`).

What that means in practice:

- It **does not start before you log on**, and it runs only in your logon session. After a reboot, nothing runs until you sign in.
- It has **no Service Control Manager integration**: no boot-time start, no SCM recovery actions, no service account.
- It therefore **does not suit a headless Windows machine** that nobody logs on to interactively (for example one reached only over SSH): the daemon would never start there.

A real Windows service is not implemented; `install.ps1` is the only Windows installer today. Stop and start the task with `Stop-ScheduledTask` / `Start-ScheduledTask -TaskName 'SWARM Daemon (swarmd)'`.

## Retrieving the Connect URL

The token is minted on first run and stored in `<data-dir>/daemon-token`, created already private (mode `0600` on Unix; on Windows a DACL reduced to your account's SID): it is written to a `.daemon-token.<rand>` temporary file beside the final name and then linked into place without clobbering, so no reader sees a partial or world-readable token and two racing first runs converge on one. It is never written to a service log. Ask the binary for the URL instead, as the same user:

| Platform | Command |
| --- | --- |
| Linux | `~/.local/bin/swarmd connect-url` |
| macOS | `~/.local/bin/swarmd connect-url` |
| Windows | `& "$env:LOCALAPPDATA\Programs\swarmd\swarmd.exe" connect-url` |

Add `--bind ADDR` and `--data-dir PATH` if the daemon runs with non-default values. The install scripts print the exact command when they finish. The services' logs show the listen address and any warnings:

| Platform | Logs |
| --- | --- |
| Linux | `journalctl --user -u swarmd -f` |
| macOS | `tail -f ~/Library/Logs/swarmd/swarmd.log` |
| Windows | `Get-Content -Wait "$env:APPDATA\dev.crimson.swarm-orchestrator\swarmd.log"` |

## Reaching the Daemon Off-Box

By default every install binds **loopback only**, and `swarmd` **refuses** a non-loopback bind on a data directory that has never completed a loopback run -- there is no token yet to authenticate with. The check runs before anything could mint a token, so a refused run does not create the file that would let an identical second run through. Exposing it takes deliberate steps:

1. **Establish the token.** Run once on loopback (any install above does this). This mints `<data-dir>/daemon-token`.
2. **Front it with transport security you control.** The token is the *only* authentication and the WebSocket is plain `ws://`; do not put `--bind 0.0.0.0:PORT` on the open internet. Reach it instead through an SSH tunnel (`ssh -L 8787:127.0.0.1:8787 host`, keeping the local port equal to the daemon's, or adding `--allow-host 127.0.0.1:<port>` for another one) or a reverse proxy that terminates TLS, forwards WebSocket upgrades and adds its own access control, started with `--allow-host proxy.example.com` so its `Host` / `Origin` are accepted. A non-loopback bind also hard-fails unless the token file could be restricted to you (mode `0600` on Unix; on Windows a DACL with only your SID) and, on Unix, the data directory tightened to `0700`. On Windows the data directory keeps the ACL it inherits: the default under `%APPDATA%` is private to you, and a `--data-dir` elsewhere is neither restricted nor checked.
3. **Admit the private network, if you want LAN clients.** `swarmd` speaks plain `ws://` only, so it judges every connection by both of its ends before anything else: **loopback** (both ends loopback, which includes every SSH-tunnel and same-machine proxy client) is always served; **private LAN** (both ends loopback or private IPv4, RFC 1918 or `100.64.0.0/10`, plain or IPv4-mapped, at least one not loopback) only with `--allow-plaintext-lan`; **public** (any other address, every native IPv6 address but `::1` included, or a local end the OS could not report) never. Both ends count because a public peer on a private interface came through a port forward, and a private peer on a public interface means that interface faces the internet. `100.64.0.0/10` is carrier-grade NAT space that IPv4 tailnet addresses share with carriers and other VPNs, so it is treated as private space, never as proof of a tailnet; a tailnet's IPv6 addresses are public here. A concrete `--bind` address no connection could be served on (a private-LAN one without the flag, or any public one) exits `1` at startup before any file work; a wildcard bind is judged per connection. With the flag, a wildcard bind serves LAN and IPv4 tailnet clients: a request whose `Host` names the interface address it actually reached is accepted automatically.

The connect URL shows the bind address, or the loopback address (`127.0.0.1` / `[::1]`) for a wildcard bind. Replace the origin with the one your client reaches (`https://swarm.example.com/#t=<token>`).

## Security Model

- **Token in the URL fragment**, never a query parameter -- it is not sent to the server on the initial request and not captured by intervening proxies. The browser client moves it into `sessionStorage` and scrubs it from the address bar once its script runs; until then, on a first load or when a tab whose token was refused reloads with a fresh fragment, the token is visible there. A client that can send headers may use `Authorization: Bearer <token>` on the upgrade instead.
- **256-bit token, constant-time comparison**, minted with `getrandom`, validated on load (exactly 64 hex characters; a malformed file is an error, never silently replaced), permissions re-applied on every start. No unauthenticated mode exists. The token guards `/ws` only: the static `--serve-ui` bundle is served without it, behind the exposure gate and the Host and Origin checks, and holds no secrets.
- **The plaintext exposure gate on every request** (step 3 above), in the request layer before the Host and Origin checks, and again in the `/ws` upgrade before it takes a handshake slot, so a refused peer never holds one. What a peer can hold before it is judged is a TCP connection: every accepted connection, refused or not, takes one of 512 HTTP connection slots (`Limits::max_open_connections`; an upgraded WebSocket leaves it) and is closed with no response if it sends no complete request head within 10 s (`Limits::header_read_timeout`), which also closes an idle keep-alive connection. An incomplete request head that reaches 64 KiB is answered `431` and its connection closed, so a held slot pins at most about 128 KiB of buffer (hyper's read buffer grows by doubling). The slots are one pool for every address, with no per-address share; while every slot is held, new connections wait in the listen backlog. A refused connection gets a `403` with `Connection: close`, whose body names what it would need (`Plaintext Connections Over A Private LAN Need --allow-plaintext-lan.` or `Plaintext Connections Are Served Only On Loopback And Private IPv4 Networks.`), and a warning in the log with both ends; the connection closes after that one response, so pipelining refused requests and never reading the answers holds nothing. A refusal by the Host and Origin checks below closes its connection the same way. A connection whose socket has accepted no write for 60 s (`Limits::write_stall_timeout`, nginx's `send_timeout` default) is dropped as well (the OS reports a socket writable again only once the peer has taken a share of its send buffer, so a peer reading slowly through a small receive window can be dropped too); hyper has no write timeout of its own, so `swarmd` checks once a second. A served peer is not bounded otherwise: the 10 s clock runs only while hyper waits for a request head, so a client that sends a request at least every 10 s and reads the answers keeps its slot, and 512 such connections, which need no token, from one local process (or, with `--allow-plaintext-lan`, one LAN host) make every new client wait in the backlog, Bearer clients and the UI included. The warnings for every refusal a peer can trigger before it authenticates (this gate's, the Host and Origin checks', the upgrade's `503`s, a handshake closed for a bad `hello` or at its deadline, and one closed for a wrong or missing token) are throttled per kind, so a flood of one kind cannot hide another: the first of each kind is logged, then at most one line per second for that kind, each with `suppressed`, the number of refusals of that kind left unlogged since its previous line. It decides what `swarmd` serves, not what can reach the port: it is not a firewall.
- **Host and Origin checks on every request**, `/ws` and the static `--serve-ui` routes alike. WebSocket upgrades are exempt from CORS, and a DNS-rebinding page can reach a loopback daemon under an attacker's host name, so a `Host` (and `Origin`, when sent) that does not name the connection's own local address, a loopback spelling on a loopback connection, or an `--allow-host` entry gets a `403`.
- **Bounded admission**: 32 authenticated connections, a separate pool of 16 pending handshakes (at most 4 per remote address, an IPv6 client counted by its `/64`; loopback peers, which include every SSH-tunnel and local-proxy client, are bounded only by the pool, so a local process can keep it full and delay `hello`-authenticating browsers: see [ADR-0022](adr/0022-swarmd-authentication-and-exposure.md)), `hello` within 5 s after at most 4 pings or pongs (each ping queues a pong, so a socket that pings and never reads is closed instead of piling pongs up), a close before `hello` given 1 s to be written before the socket is dropped, 2 MiB per message, 8 concurrent `rpc` calls per connection. Unauthenticated sockets cannot take an authenticated client's slot. An authenticated connection is sent a WebSocket ping every 20 s (`Limits::ping_interval`; browsers answer it by themselves), one ping in flight at a time, each carrying an eight-byte id its pong must echo, and is dropped, without a close frame, once 60 s pass with no frame from it, its pong included (`ping_interval` plus `Limits::liveness_timeout`; an unanswered ping always gets 40 s for its pong from when it is written, which a slow batch can push past the 60 s mark, and a pong that arrives while the rest of its ping's batch is still being written counts from when that batch is written), or once one batch of frames to it takes longer than 40 s to write (`Limits::liveness_timeout`), so a client that vanished or stopped reading gives its slot back. A client whose link cannot carry one batch of up to 64 frames within 40 s (for example a slow link in the middle of a long `lastSeq` replay) is dropped the same way and resumes from its `lastSeq` when it reconnects. A client that vanished while every batch to it takes just under 40 s is dropped at most 180 s after its last frame, `ping_interval` plus four `liveness_timeout`s: its last pong's batch is written up to 40 s after that pong, the next tick comes up to 20 s later, that ping waits up to 40 s for the batch being written and up to 40 s for its own, and then gets 40 s for its pong.
- **`RemotePolicy` at the command boundary**: `read_file` / `write_file` are `Denied` over the wire and `read_config` / `write_config` are `SecretFiltered` (any key shaped like a credential is refused in both directions), so a remote client cannot exfiltrate the daemon token, API keys, or arbitrary files even though the command runs the same code the desktop shell does. See [API Reference: Who Can Call What](api.md#who-can-call-what).
- **The token and the API key are also off limits to the file commands locally.** `read_file` / `write_file` canonicalize the path and refuse `daemon-token`, its `.daemon-token.<rand>` temporary form, `swarm-config.json` and `swarm-secrets.json` (which hold, or held, the Anthropic API key) and every path under `codex-home/` (the Codex workers' homes) in the data directory, so even a local caller, such as an approved webview AI tool on the desktop sharing this data directory, cannot read or replace them through those commands. See [API Reference: File System Commands](api.md#file-system-commands).
- **The trust boundary it does not close**: an authenticated client can `spawn_worker` and `worker_input`, which is a shell as the daemon's user. Treat the token like an SSH private key.
- **Loopback-first, user-scoped, non-elevated** -- see above. The data directory is created (or tightened) to mode `0700` on Unix.

## Running and Stopping

`SIGINT` / `SIGTERM` (on Windows `Ctrl-C`) start a graceful shutdown: new connections stop, every client gets a `1001 Going Away` close, every worker is stopped the way `kill_worker` stops it (agent sessions shut down, but an editor or a server that an idle agent's command detached runs on; worktrees get their usual disposition, except that a kill still running when the 40 s `STOP_WORKERS_TIMEOUT` expires is abandoned, leaving that worker and its worktree unreconciled; see [ADR-0040](adr/0040-kill-stops-the-session-first.md); a Codex worker's private home that something still holds, on Windows the `git clone` of Codex's plugin catalog in its first ten seconds or so, is given up after 200 ms, where `kill_worker` tries for 5 s: its `auth.json` and `config.toml` are deleted first, and the next start deletes the rest), the event writer drains and records the exact head seq so the next start continues with no gap, and the data-directory lock is released. Apart from the event drain, the worst case is about 53.5 s: up to 5 s each for the HTTP and the WebSocket drain (`Limits::drain_timeout`), 40 s for the workers (a kill abandons an agent attach's handshake at once and waits only for session teardowns, a few seconds each, up to 10 s for an abandoned attach's CLI to be reaped, and a Codex worker's home release, up to 10 s more, and 200 ms to delete that home), and 3.5 s for any agent session still registered (2.5 s to stop, and at most 1 s to end in the log what it left open). An HTTP connection still open when its drain gives up (a partial request head, until its header-read timeout; a response its peer is not reading, until its write-stall timeout; or a request still being handled) is left to end on its own. The event drain has no timer, because every persistent event costs a disk flush ([ADR-0039](adr/0039-event-log-flushes-every-commit.md)) and a slow disk would turn a fixed budget into lost events: it waits until the writer has committed the last event accepted before the shutdown, so it lasts as long as that backlog's flushes (about 2 ms per persistent event on ext4, see [Event Log Persistence](performance.md#event-log-persistence)), and logs its progress every 5 s. Only a drain still running after 120 s (`DRAIN_CEILING`) gives up: it logs an error with the number of accepted events left unpersisted, and the next start skips to the seq reservation (a gap, never a reused seq). The systemd unit and the launchd plist wait 180 s before force-stopping: the 53.5 s before the drain plus its 120 s ceiling, with margin, so neither kills `swarmd` before it can log a drain that overran. On Windows only `Ctrl-C` gets the whole sequence. Closing the console starts it, but Windows ends the process after about 5 s, and signing out or shutting down normally ends `swarmd` with no signal, because Windows delivers those events only to services. Workers may then be left unreconciled and events not yet committed are lost; the next start skips to the seq reservation. The Windows Scheduled Task has no such window: `Stop-ScheduledTask` and `Stop-Process -Force` (what `install.ps1` and `uninstall.ps1` use) end the process without a graceful window (neither script waits for one: `install.ps1` and `uninstall.ps1` follow a hard stop with `WaitForExit(10000)`), so stopping the task is not a graceful shutdown.

To upgrade, re-run the install script; it replaces the binary and restarts the service. Uninstalling or upgrading never touches the data directory.

## Uninstalling

```sh
# Linux / macOS
./uninstall.sh                 # add --purge-binary to also remove the binary

# Windows
.\uninstall.ps1                # add -PurgeBinary to also remove the binary
```

Uninstalling removes the service (the systemd unit and drop-in, the LaunchAgent, or the Scheduled Task), stops the daemon, and (optionally) removes the binary. It **never** touches your Swarm data directory or event log.
