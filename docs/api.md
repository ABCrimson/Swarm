# API Reference

> The command, event and wire-protocol contract of the Swarm backend: 49 commands, one ordered event stream, two transports.

The backend is one Rust library, `swarm-core`, behind two shells. Both expose the same registry commands and the same event stream, over these transports (the desktop shell adds the [native commands](#native-commands-desktop-only)):

| Transport | Shell | Commands | Events |
|---|---|---|---|
| Tauri IPC | `swarm-desktop` (`src-tauri/`) | `invoke("command_name", { ...args })` from `@tauri-apps/api/core` | the single channel `swarm://events`, plus the shell's own [`swarm://store-problem`](#store-commands) |
| Authenticated WebSocket | `swarmd` (`crates/swarmd/`) | `rpc` frames on `/ws` | bare `event` frames on the same socket |

```typescript
import { invoke } from "@tauri-apps/api/core";
const result = await invoke("command_name", { arg1: value1 });
```

Application code never calls `invoke` or `listen` from `@tauri-apps/api` directly: `src/lib/transport.ts` picks the Tauri or the WebSocket transport at build time (`__SWARM_TRANSPORT__`), `src/lib/tauri.ts` holds the typed command wrappers (the `store_*` commands are wrapped in `src/lib/lazy-store.ts`), and `src/lib/event-bus.ts` is the only place that listens on `swarm://events` (application code subscribes through `onEvent()` and `waitFor()`); `src/lib/lazy-store.ts` alone listens on the shell's `swarm://store-problem`. See [Events](#events) for the envelope contract and [Wire Protocol (swarmd)](#wire-protocol-swarmd) for the socket.

---

## Table of Contents

- [Command Surface](#command-surface)
  - [Conventions](#conventions)
  - [Index](#index)
  - [Who Can Call What](#who-can-call-what)
- [Worker Commands](#worker-commands)
  - [spawn_worker](#spawn_worker)
  - [pause_worker](#pause_worker)
  - [resume_worker](#resume_worker)
  - [kill_worker](#kill_worker)
  - [list_workers](#list_workers)
  - [worker_input](#worker_input)
  - [resize_worker](#resize_worker)
  - [set_max_workers](#set_max_workers)
  - [Worktree Isolation Lifecycle](#worktree-isolation-lifecycle)
  - [validate_repo_root](#validate_repo_root)
- [Ship Commands](#ship-commands)
  - [git_ship_preflight](#git_ship_preflight)
  - [git_stage_commit](#git_stage_commit)
  - [git_push](#git_push)
  - [ship_compare_url](#ship_compare_url)
  - [ship_context](#ship_context)
  - [worker_changes](#worker_changes)
  - [worker_file_diff](#worker_file_diff)
- [Session Commands](#session-commands)
  - [create_session](#create_session)
  - [delete_session](#delete_session)
  - [list_sessions](#list_sessions)
  - [get_session](#get_session)
  - [session_add_worker](#session_add_worker)
  - [session_remove_worker](#session_remove_worker)
- [Agent Commands](#agent-commands)
  - [agent_turn_started](#agent_turn_started)
  - [agent_spawn](#agent_spawn)
  - [agent_send_turn](#agent_send_turn)
  - [agent_cancel](#agent_cancel)
  - [agent_shutdown](#agent_shutdown)
  - [agent_probe](#agent_probe)
  - [agent_permission_respond](#agent_permission_respond)
  - [set_agent_concurrency](#set_agent_concurrency)
  - [list_agent_sessions](#list_agent_sessions)
- [File System Commands](#file-system-commands)
  - [read_file](#read_file)
  - [write_file](#write_file)
- [Config Commands](#config-commands)
  - [read_config](#read_config)
  - [write_config](#write_config)
- [Metrics Commands](#metrics-commands)
  - [get_metrics](#get_metrics)
- [Bus Commands](#bus-commands)
  - [bus_send](#bus_send)
  - [bus_list_channels](#bus_list_channels)
- [Native Commands (Desktop Only)](#native-commands-desktop-only)
  - [check_for_updates](#check_for_updates)
  - [open_worker_directory](#open_worker_directory)
  - [send_notification](#send_notification)
  - [Store Commands](#store-commands)
- [Events](#events)
  - [The Envelope](#the-envelope)
  - [Type Tags](#type-tags)
  - [Unified Bus Event Contract](#unified-bus-event-contract)
  - [Persistence Policy](#persistence-policy)
  - [Failing Closed](#failing-closed)
  - [Receipts](#receipts)
  - [events_since](#events_since)
  - [worker_events](#worker_events)
  - [startup_notices](#startup_notices)
  - [Subscribing](#subscribing)
- [Wire Protocol (swarmd)](#wire-protocol-swarmd)
  - [Connecting](#connecting)
  - [Frames](#frames)
  - [Auth](#auth)
  - [Limits](#limits)
  - [Replay and backpressure](#replay-and-backpressure)
- [Built, Not Wired](#built-not-wired)

---

## Command Surface

### Conventions

- **One table.** `swarm_core::commands::Registry` maps each command name to an `async fn(Ctx, serde_json::Value) -> Result<Value, Value>` and a `RemotePolicy`. It holds **41** commands. Eight more, `check_for_updates`, `open_worker_directory`, `send_notification` and the five `store_*` commands over the webview's store files (`swarm_core::commands::NATIVE_ONLY`), exist only as `#[tauri::command]` wrappers in `swarm-desktop` because they need the webview or the OS; they are not reachable through `swarmd`. That makes **49** commands on the desktop, and **39** that a client of the daemon can call: all but the two `Denied` ones, `read_file` and `write_file`.
- **One macro on the desktop side.** `src-tauri/src/commands/mod.rs` declares one forwarder per registry command with the `commands!` macro, and its invoke handler routes those and the native commands, which are written by hand in `commands/native.rs` and `commands/native/store.rs`. The name list lives once in `src-tauri/src/commands/command_list.rs`, which `commands!` and `build.rs` (the ACL manifest, see [Who Can Call What](#who-can-call-what)) both `include!`, so a command cannot exist without its permission. Contract tests compare that list with `Registry::keys()` and `NATIVE_ONLY`, so a command added on one side only fails CI.
- **Arguments are one JSON object.** Both dispatchers normalize them first: omitted or `null` becomes `{}`, and anything other than an object (a positional array, a bare string) is rejected before any policy check or handler runs with `Invalid Arguments: Expected A JSON Object.` On the desktop an invoke whose body is raw bytes is refused before that as ``Invalid Arguments: "<command>" Takes A JSON Object, Not Raw Bytes.`` Field names are `camelCase`. A missing required field is reported as ``Invalid Arguments: missing field `name` ``. The native commands are plain `#[tauri::command]`s, so their argument errors are Tauri's own (``invalid args `<arg>` for command `<name>`: ...``).
- **Errors are values, mostly strings.** A failed registry command rejects with the registry's error `Value`. Almost always that is a plain string, the `Display` text of `swarm_core::error::AppError` (for example ``Worker `<uuid>` Not Found``, ``Registry At Capacity (64)``, ``Session `<uuid>` Not Found``, `AI Queue Full (256 Capacity)`). Three families carry structure instead: the ship commands reject with a [`ShipError`](#ship-commands) object and `agent_spawn` with `{ workerId, message }`, each once its arguments parse (arguments that do not deserialize get the string `Invalid Arguments: …`), and, outside the registry, the desktop-only `store_*` commands reject with a [`StoreError`](#store-commands) object `{ kind, message }`. An unknown command is the string ``Unknown Command: "<name>".``
- **Provenance arguments.** Commands that cause a side effect accept an optional `originWorker` (UUID of the causer) and `causeSeq` (the `seq` being reacted to). They are stamped onto the resulting event envelopes; the engine records them and never infers them. A malformed `originWorker` is rejected, never silently dropped.
- **Nothing blocks the runtime.** Every handler that touches a PTY, git, the filesystem or SQLite runs it on Tokio's blocking pool.

### Index

`Remote` is the command's `RemotePolicy` over `swarmd` (`Allowed`, `SecretFiltered` or `Denied`); see [Who Can Call What](#who-can-call-what).

| Command | Arguments | Result | Remote |
|---|---|---|---|
| [`spawn_worker`](#spawn_worker) | `config`, `originWorker?`, `causeSeq?` | worker id | Allowed |
| [`pause_worker`](#pause_worker) | `id`, provenance | `void` | Allowed |
| [`resume_worker`](#resume_worker) | `id`, provenance | `void` | Allowed |
| [`kill_worker`](#kill_worker) | `id`, provenance | `void` | Allowed |
| [`list_workers`](#list_workers) | none | `WorkerInfo[]` | Allowed |
| [`worker_input`](#worker_input) | `id`, `data`, `source`, `answers`, provenance | `void` | Allowed |
| [`resize_worker`](#resize_worker) | `id`, `rows`, `cols` | `void` | Allowed |
| [`set_max_workers`](#set_max_workers) | `max` | `number` | Allowed |
| [`validate_repo_root`](#validate_repo_root) | `path` | toplevel path | Allowed |
| [`git_ship_preflight`](#git_ship_preflight) | `workerId`, `mode?` | `ShipPreflight` | Allowed |
| [`git_stage_commit`](#git_stage_commit) | `workerId`, `shipId`, `message`, `mode`, `finalStep`, `expectedSeal?` | `CommitOutcome` | Allowed |
| [`git_push`](#git_push) | `workerId`, `shipId`, `finalStep`, `expectedRemote?`, `expectedBranch?`, `expectedSha?` | `PushOutcome` | Allowed |
| [`ship_compare_url`](#ship_compare_url) | `workerId`, `shipId`, `title`, `body` | URL | Allowed |
| [`ship_context`](#ship_context) | `workerId` | `ShipContext` | Allowed |
| [`worker_changes`](#worker_changes) | `workerId` | `WorkerChanges` | Allowed |
| [`worker_file_diff`](#worker_file_diff) | `workerId`, `path` | `FileDiff` | Allowed |
| [`create_session`](#create_session) | `name`, `config`, provenance | `Session` | Allowed |
| [`delete_session`](#delete_session) | `id`, provenance | `void` | Allowed |
| [`list_sessions`](#list_sessions) | none | `Session[]` | Allowed |
| [`get_session`](#get_session) | `id` | `Session` | Allowed |
| [`session_add_worker`](#session_add_worker) | `sessionId`, `workerId`, provenance | `void` | Allowed |
| [`session_remove_worker`](#session_remove_worker) | `sessionId`, `workerId`, provenance | `void` | Allowed |
| [`agent_turn_started`](#agent_turn_started) | `workerId`, `model`, `requestId` | `seq` | Allowed |
| [`agent_spawn`](#agent_spawn) | `config`, `provider`, `model?`, `trustTier?`, provenance | worker id | Allowed |
| [`agent_send_turn`](#agent_send_turn) | `workerId`, `prompt`, `clientRequestId?` | `{ requestId, seq }` | Allowed |
| [`agent_cancel`](#agent_cancel) | `workerId`, `turnId` | `void` | Allowed |
| [`agent_shutdown`](#agent_shutdown) | `workerId` | `void` | Allowed |
| [`agent_probe`](#agent_probe) | `provider?` | `ProbeReport` | Allowed |
| [`agent_permission_respond`](#agent_permission_respond) | `workerId`, `requestId`, `decision`, `note?` | `{ applied }` | Allowed |
| [`set_agent_concurrency`](#set_agent_concurrency) | `limit` | `number` | Allowed |
| [`list_agent_sessions`](#list_agent_sessions) | none | `AgentSessionList` | Allowed |
| [`read_config`](#read_config) | `key` | value or `null` | SecretFiltered |
| [`write_config`](#write_config) | `key`, `value` | `void` | SecretFiltered |
| [`read_file`](#read_file) | `path` | text | **Denied** |
| [`write_file`](#write_file) | `path`, `content`, provenance | `void` | **Denied** |
| [`get_metrics`](#get_metrics) | none | `MetricsSnapshot` | Allowed |
| [`events_since`](#events_since) | `afterSeq`, `limit?` | `StoredEvent[]` | Allowed |
| [`worker_events`](#worker_events) | `workerId`, `beforeSeq?`, `afterSeq?`, `types?`, `limit?`, `maxBytes?` | `WorkerEventsPage` | Allowed |
| [`startup_notices`](#startup_notices) | none | `SystemLogPayload[]` | Allowed |
| [`bus_send`](#bus_send) | `fromWorkerId`, `toWorkerId?`, `topic`, `payload`, `causeSeq?` | `0` | Allowed |
| [`bus_list_channels`](#bus_list_channels) | none | `string[]` | Allowed |
| [`check_for_updates`](#check_for_updates) | none | `UpdateCheckResult` | native, desktop only |
| [`open_worker_directory`](#open_worker_directory) | `workerId` | `void` | native, desktop only |
| [`send_notification`](#send_notification) | `title`, `body` | `void` | native, desktop only |
| [`store_get`](#store-commands) | `store`, `key` | value or `null` | native, desktop only |
| [`store_set`](#store-commands) | `store`, `key`, `value` | `void` | native, desktop only |
| [`store_delete`](#store-commands) | `store`, `key` | `boolean` | native, desktop only |
| [`store_entries`](#store-commands) | `store` | `[key, value][]` | native, desktop only |
| [`store_save`](#store-commands) | `store` | `void` | native, desktop only |

### Who Can Call What

Three independent layers decide whether a command call runs. Each is enforced in code and pinned by a test; the webview chat's tools add a fourth, described below.

1. **The Tauri ACL (desktop webview).** `src-tauri/build.rs` hands the command-name list to `tauri_build::AppManifest::commands`, which generates an `allow-<name>` / `deny-<name>` permission for every one of the 49 commands. `src-tauri/capabilities/default.json` grants 45 of those `allow-*` entries to the `main` window: every command except the four registry commands in [Built, Not Wired](#built-not-wired), which no frontend source calls (`app_commands_are_granted_one_by_one` checks the set against the `NOT_WIRED` list). It adds the `fs`, `dialog` and `opener` plugin permissions the page needs, and no `store:` permission (the app registers no store plugin): the webview reaches its store files through the [`store_*` commands](#store-commands) (`no_store_plugin_permission_is_granted`). From Tauri core it grants exactly `core:event:allow-listen`, `core:event:allow-unlisten` and `core:webview:allow-internal-toggle-devtools`, never `core:default`, so the page has no window, menu, tray, path, app, image or resources command. A command with no `allow-*` entry cannot be invoked by the webview at all. `capability_contract.rs` fails the build when the capability names a command that does not exist, omits one the frontend calls, grants a `NOT_WIRED` one, grants a bare non-`allow-` app permission, or grants any other `core:` permission (`core_grants_are_events_and_the_devtools_shortcut`). Those checks read `default.json` alone, so `default_json_is_the_only_capability` fails on any other entry under `capabilities/` and `config_contract.rs`'s `no_inline_capabilities` on a `capabilities` list in `tauri.conf.json`: tauri-build would compile either into the ACL. Any build through the Tauri CLI also leaves out every command the capability does not grant. tauri-cli sets `REMOVE_UNUSED_COMMANDS` whenever it loads a config with `build.removeUnusedCommands` on, so `pnpm tauri:build` and `pnpm tauri:dev` route only granted app and plugin commands (the `NOT_WIRED` four and the fs, opener, window, menu and updater commands the page has no grant for are not in the binary), and `packaged_builds_drop_ungranted_commands` keeps it on. Plain `cargo build` and `cargo test` do not set the variable and route every command, behind the same ACL.
2. **`RemotePolicy` (swarmd).** Every registry entry declares a policy, and `swarmd` dispatches every `rpc` through `Registry::dispatch_remote`, never `dispatch`. `Allowed` commands are reachable by any authenticated client (including `spawn_worker` and `worker_input`: running commands as the daemon's user is the product). `SecretFiltered` commands (`read_config`, `write_config`) are refused when the `key` argument looks like a credential (`is_secret_key`: split into words at `_`, `-`, `:`, `.`, spaces and camelCase; secret-shaped when the last word (skipping trailing version words such as `2` or `v2`, and ignoring trailing digits) is `key`, `apikey`, `token`, `secret`, `password`, `passwd`, `pat`, `credential` or `credentials`, or any word (trailing digits ignored) is `apikey`, `secret`, `password`, `passwd`, `credential` or `credentials`) with ``Remote Access To Secret-Shaped Config Keys Is Denied.``. `Denied` commands (`read_file`, `write_file`) never reach their handler: `"read_file" Is Not Available Over A Remote Connection.` The local `dispatch` path ignores the policy, because the desktop user is not the boundary it defends.
3. **The file scope (`read_file` / `write_file`).** Both commands canonicalize the path against the real filesystem (symlinks resolved), confine it to fixed scopes and refuse a deny list of credential files for every caller that reaches them (a remote call never does: layer 2 denies it first). See [File System Commands](#file-system-commands).

The webview chat's built-in tools in `src/lib/tools.ts` are a fourth gate in front of these commands. Every tool that acts on the machine (`run_command`, `spawn_worker`, `kill_worker`, `write_file`, `read_file`) waits for the user's answer inside its own `execute`, so no caller, the registry included, can run one unapproved; `get_metrics` and the user's custom tools (sandboxed Blob Workers with no backend side effect) are not gated. The prompt (`ToolApprovalPrompt`) offers **Allow Once**, **Allow For Session** and **Deny**:

- A session grant covers exactly one call shape, keyed by tool, the worker whose turn made the call, and the exact arguments (`run_command`: worker and command string; `read_file`: the path as given and the line limit; `write_file`: the path as given; `kill_worker`: the worker id; `spawn_worker`: the name). It lasts until the app reloads. Answering one pending call never releases another, and `write_file` never gets a session grant (the button is absent; each write is answered on its own).
- The prompt shows the oldest waiting call with every validated field escaped, and holds its buttons until the call can have been read; [ADR-0035](adr/0035-ai-tool-approval-and-fs-scope.md) records the rules.
- Stopping a turn or killing its worker denies the turn's pending tool calls (aborting the turn is what denies them, so the Stop button, a queue Cancel and `worker_killed` all do), and a denial returns to the model as an error result (`The User Denied <tool>. It Was Not Run.`).

---

## Worker Commands

### `spawn_worker`

Creates a new worker process with a PTY and registers it in the worker registry.

**Parameters:**

| Name           | Type           | Required | Description                                    |
|----------------|----------------|----------|------------------------------------------------|
| `config`       | `WorkerConfig` | Yes      | Worker spawn configuration                     |
| `originWorker` | `string`       | No       | UUID of the causer (e.g. the AI turn whose `spawn_worker` tool call triggered this spawn). Omitted (not `null`) for a human-initiated spawn -- absent deserializes as unattributed. |
| `causeSeq`     | `number`       | No       | `seq` of the event this spawn is reacting to (typically an `agent_turn_started` seq). |

**`WorkerConfig` object:**

| Field      | Type                     | Default            | Description                          |
|------------|--------------------------|---------------------|--------------------------------------|
| `name`     | `string`                 | required            | Human-readable display name. Omitting it fails with ``Invalid Arguments: missing field `name` `` |
| `shell`    | `string`                 | `""`               | Shell program (path or name on `PATH`, no arguments). Empty selects the platform default: the user's login shell on Unix (`$SHELL`, else the passwd entry, else `/bin/sh`); `pwsh.exe` when on `PATH`, else `powershell.exe`, on Windows |
| `cwd`      | `string`                 | `""`                | Initial working directory; empty is the home folder. Ignored when a worktree is actually created (see `isolation` below) -- the PTY's cwd becomes the new worktree path instead |
| `env`      | `Record<string, string>` | `{}`                | Additional environment variables     |
| `rows`     | `number`                 | `24`                | Initial PTY rows; see [`resize_worker`](#resize_worker) |
| `cols`     | `number`                 | `80`                | Initial PTY columns; see [`resize_worker`](#resize_worker) |
| `repoRoot` | `string \| null`         | `null`              | Root of the git repository to isolate this worker into. `null` (default) spawns a plain shell at `cwd` -- no git anywhere |
| `isolation`| `"worktree" \| "none"`   | `"worktree"`        | Isolation mode, effective only when `repoRoot` is present |

**Returns:** `string` -- UUID of the newly spawned worker.

**Worktree isolation (when `repoRoot` is given and `isolation` resolves to `"worktree"`):** resolves `repoRoot`'s git toplevel and `HEAD` sha (for a folder in another worker's worktree, the new branch starts at the commit checked out there, and the repository is the one that worker has, which the new worker's `repoRoot` then says), creates `~/.swarm/worktrees/<repo>-<hash8>/w-<id8>` on a fresh branch `swarm/<slug>-<id8>` starting at that sha, locks it (`git worktree lock --reason "swarm worker <uuid>"`), and spawns the PTY there instead of at `cwd`. Any failure in that pipeline (repo discovery, `HEAD` resolution, `git worktree add`/`lock`) hard-fails the whole command -- **no worker is created and no PTY is started**; there is no silent fallback to spawning unisolated at a shared `cwd`. If the shell itself then fails to start, the new worktree is removed and its branch deleted before the error is returned. Omitting `repoRoot` skips this entirely: the shell starts at `cwd`.

**Errors:**

| Error (string)                  | Condition                                |
|---------------------------------|------------------------------------------|
| `Git Error: ...`                | `repoRoot` given and repo discovery, `HEAD` resolution, or `git worktree add`/`lock` failed, or `git` is missing or older than the supported floor |
| One of the [refusals](#a-worktree-that-swarm-runs-no-git-in) | `repoRoot` is in the worktree of a worker, living or ended, that no longer belongs to its repository |
| `IO Error: could not resolve the home directory` | `repoRoot` given with worktree isolation, no configured worktrees root, and no resolvable home directory (the default root is `~/.swarm/worktrees`) |
| `PTY Spawn Failed: ...`         | Shell executable not found or PTY error  |
| `Registry At Capacity (N)`      | `max_workers` workers (default 64) already exist. Checked before anything is created: no worktree, branch or shell is left behind |
| ``Invalid UUID "<id>": ...``    | `originWorker` is not a valid UUID string. Nothing is created |

**Example:**

```typescript
const workerId = await invoke("spawn_worker", {
  config: {
    name: "Research Agent",
    shell: "powershell.exe",
    cwd: "C:/Projects",
    env: { TERM: "xterm-256color" },
    rows: 30,
    cols: 120,
  },
});
console.log("Spawned worker:", workerId);
```

**Example (worktree isolation):**

```typescript
const workerId = await invoke("spawn_worker", {
  config: {
    name: "Research Agent",
    repoRoot: "C:/Projects/swarm-orchestrator",
    // isolation: "worktree" is the default when repoRoot is present
  },
});
// Spawns the PTY in a fresh worktree, e.g.
// C:/Users/you/.swarm/worktrees/swarm-orchestrator-a1b2c3d4/w-e5f6a7b8
// on branch swarm/research-agent-e5f6a7b8.
```

**Emits:** `worker_spawned` envelope on `swarm://events` with payload `{ workerId, name, pid, isolation, windowsBuild }`. When isolated, also emits `worktree_created` -- see [Events](#events) below. Both envelopes carry `originWorker`/`causeSeq` when given -- the new worker's own id is the payload's `workerId` (the SUBJECT); `originWorker` is the CAUSER, and for a tool-driven spawn the two differ.

---

### `pause_worker`

Pauses a running worker by transitioning its state from `running` to `paused`. The check and the write are one atomic registry update, and the `worker_state` event is emitted after the entry is released.

**Parameters:**

| Name           | Type     | Required | Description              |
|----------------|----------|----------|--------------------------|
| `id`           | `string` | Yes      | UUID of the worker       |
| `originWorker` | `string` | No       | UUID of the causer. Omitted for a human-initiated pause. |
| `causeSeq`     | `number` | No       | `seq` this action is reacting to. |

**Returns:** `void`

**Errors:**

| Error (string)                                   | Condition                       |
|--------------------------------------------------|---------------------------------|
| ``Invalid UUID "<id>": ...``                     | `id` or `originWorker` is not a valid UUID string |
| ``Worker `<id>` Not Found``                      | No worker with the given ID     |
| `IPC Error: cannot transition worker <id> from <state> to paused (expected running)` | The worker is not `running` (already paused, or its shell exited) |

**Example:**

```typescript
await invoke("pause_worker", { id: "550e8400-e29b-41d4-a716-446655440000" });
```

**Emits:** `worker_state` envelope on `swarm://events` with payload `{ workerId, state: "paused" }`.

**Note:** Pausing is state-only on every platform. No `SIGSTOP`/`SIGCONT` (or Windows equivalent) reaches the shell or anything it started; the process keeps running and its output keeps flowing.

---

### `resume_worker`

Resumes a paused worker by transitioning its state back to `running`.

**Parameters:**

| Name           | Type     | Required | Description              |
|----------------|----------|----------|--------------------------|
| `id`           | `string` | Yes      | UUID of the worker       |
| `originWorker` | `string` | No       | UUID of the causer. Omitted for a human-initiated resume. |
| `causeSeq`     | `number` | No       | `seq` this action is reacting to. |

**Returns:** `void`

**Errors:**

| Error (string)                                   | Condition                       |
|--------------------------------------------------|---------------------------------|
| ``Invalid UUID "<id>": ...``                     | `id` or `originWorker` is not a valid UUID string |
| ``Worker `<id>` Not Found``                      | No worker with the given ID     |
| `IPC Error: cannot transition worker <id> from <state> to running (expected paused)` | The worker is not `paused` |

**Example:**

```typescript
await invoke("resume_worker", { id: "550e8400-e29b-41d4-a716-446655440000" });
```

**Emits:** `worker_state` envelope on `swarm://events` with payload `{ workerId, state: "running" }`.

---

### `kill_worker`

Terminates a worker process and removes it from the registry.

Removes the worker, kills its shell (unless the shell already exited) and waits for it to exit to prevent zombie processes (and, on Windows, to release any OS handle the shell held on the worktree directory as its cwd), then releases the PTY, and emits a killed event. A worker whose shell exited on its own (state `"error"`) is killed the same way.

Before killing, `try_wait` checks whether the shell already exited, so a reaped pid is never signalled. Otherwise `kill` is called, but its result is advisory: `portable-pty` 0.9.0's Windows `kill` always reports success and its Unix `kill` errors only when a signal cannot be delivered, so a failure is only logged and `try_wait` (polled for about 200 ms) decides whether the shell is gone; a shell still running then gets its terminal drained (a `pty-drain-<id8>` thread discards up to 1 MiB of unread output; macOS keeps a dying session leader until it is read); `wait` then reaps it either way. Only the shell is signalled. Its jobs normally go down with it (macOS revokes the terminal when the shell exits; Windows: closing the pseudoconsole, once the shell is reaped, closes every console client). On Linux only the foreground job is hung up with the shell: a background job can outlive it until its next output after the kill, when the output pump closes the terminal's last master handle and the terminal hangs up; a silent job keeps the terminal until it writes or exits. On every platform a process that detached from the terminal can survive, because the PTY layer uses no job object or process group.

If the worker was isolated into a git worktree, also unlocks and `git worktree remove`s it -- **never** with `--force`. git's own refusal on a dirty/untracked worktree is treated as a successful preserve, not an error: Swarm never deletes uncommitted work.

**Agent sessions come first:** before the worker is touched, it is marked closing in the `AgentSessionRegistry` -- from then on a new attach ([`agent_spawn`](#agent_spawn)), [`agent_send_turn`](#agent_send_turn), [`agent_cancel`](#agent_cancel) and [`agent_permission_respond`](#agent_permission_respond) for it fail with ``Worker `<id>` Is Closing`` -- and an attach still in its handshake is abandoned at once: the adapter's `spawn` future is dropped, which kills the CLI it started with its process tree, no `agent_session_started` is emitted for it, and that `agent_spawn` rejects with ``Worker `<id>` Is Closing``. The kill never waits out the adapter's 30 s handshake; it waits only for an attach whose handshake finished as the closing began, which shuts its own session down (bounded by the adapter's teardown), and for an `agent_send_turn` that is writing its message down (at most 5 s). The messages that wait for the worker are then taken out of the scheduler's queue and ended, each with an `agent_turn_settled` (`cancelled: true`, `The Worker Was Killed Before This Message Was Sent`). Then any attached session, including one an attach registered just before the closing, is removed and shut down, so the provider and its process tree are stopped and the provider is reaped; what an idle provider that exits by itself leaves running ends as well, unlike with [`agent_shutdown`](#agent_shutdown). That shutdown is best-effort: a failure is logged, not propagated, so an agent-session teardown hiccup never blocks the PTY worker's own kill. The kill then waits for any other shutdown of the worker's session still in progress (an overlapping `kill_worker`'s, or [`agent_shutdown`](#agent_shutdown)'s), and then, up to 10 s, until every Claude Code or Codex child started for the worker has been reaped, an abandoned attach's included, since that CLI runs in the worktree (a reap that outlives the bound is logged and the kill goes on). Only then are the shell and worktree torn down as above, and the closing mark is cleared (later calls get ``Worker `<id>` Not Found``). Once the worker is gone, its private Codex home (`<data dir>/codex-home/<id>`, with its `auth.json` copy and Codex threads) is deleted once every Codex child started in it has been reaped (waiting up to 10 s, then keeping the home), best-effort: a removal that something still blocks is tried again for up to 5 s, which the command waits for, a failure is logged, and the next start of Swarm deletes a home that is left, whose `auth.json` copy is gone by then; a kill that fails with the worker still registered keeps it. When the command resolves, no agent session of the worker is registered, still handshaking or still shutting down, no message waits for it, and no CLI started for it is left unreaped (unless a reap outlived the 10 s bound) ([ADR-0040](adr/0040-kill-stops-the-session-first.md)).

**Parameters:**

| Name           | Type     | Required | Description              |
|----------------|----------|----------|--------------------------|
| `id`           | `string` | Yes      | UUID of the worker       |
| `originWorker` | `string` | No       | UUID of the causer (e.g. the AI turn whose `kill_worker` tool call triggered this). Omitted for a human-initiated kill. |
| `causeSeq`     | `number` | No       | `seq` this action is reacting to. |

**Returns:** `void`

**Errors:**

| Error (string)                                   | Condition                       |
|--------------------------------------------------|---------------------------------|
| ``Invalid UUID "<id>": ...``                     | `id` or `originWorker` is not a valid UUID string |
| ``Worker `<id>` Not Found``                      | No worker with the given ID     |

**Example:**

```typescript
await invoke("kill_worker", { id: "550e8400-e29b-41d4-a716-446655440000" });
```

**Emits:** `worker_killed` envelope on `swarm://events` with payload `{ workerId }`. When the worker was isolated, also emits `worktree_removed` first -- see [Events](#events) below. Both carry `originWorker`/`causeSeq` when given.

---

### `list_workers`

Returns a list of all active workers as serializable info snapshots.

**Parameters:** None

**Returns:** `WorkerInfo[]`

**`WorkerInfo` object:**

| Field          | Type             | Description                        |
|----------------|------------------|------------------------------------|
| `id`           | `string` (UUID)  | Unique worker identifier           |
| `state`        | `string`         | `"running"`, `"paused"` or `"error"` (the shell exited on its own; the worker stays registered with its output and worktree until it is killed). `"idle"` is part of the wire enum for older persisted rows, but the backend never produces it |
| `name`         | `string`         | Human-readable display name        |
| `pid`          | `number \| null` | OS process ID, if available        |
| `startedAt`    | `number`         | Unix timestamp (seconds)           |
| `worktreePath` | `string \| null` | Absolute path of this worker's git worktree, if it was spawned with isolation |
| `branch`       | `string \| null` | Branch checked out in `worktreePath` (`swarm/<slug>-<id8>`), if isolated |
| `repoRoot`     | `string \| null` | Root of the repository the worktree was made from, if isolated |
| `baseCommit`   | `string \| null` | Commit the worktree began at, if isolated: what [`worker_changes`](#worker_changes) compares with |
| `lastShippedSeq` | `number \| null` | Log `seq` the most recent successful ship pushed through; `null` until the first successful `git_push` for this worker (in-memory only, see [`git_stage_commit`](#git_stage_commit)) |
| `lastShippedCommit` | `string \| null` | Commit sha of that ship |
| `windowsBuild` | `number \| null` | Build number of the Windows whose ConPTY runs the worker (e.g. `26300`); `null` when the host is another system |

**Example:**

```typescript
const workers = await invoke("list_workers");
// [{ id: "...", state: "running", name: "Agent 1", pid: 1234, startedAt: 1700000000, worktreePath: null, branch: null, repoRoot: null, baseCommit: null, lastShippedSeq: null, lastShippedCommit: null, windowsBuild: null }]
```

---

### `worker_input`

Sends input text to a worker's PTY stdin, then emits a stamped `worker_input` event recording that it happened.

`data` is a `string` (UTF-8 encoded before the write), not an array of bytes. The callers are the terminal (`src/hooks/useTerminal.ts`, through `openTerminalInput` in `src/lib/tauri.ts`, which keeps one call in flight per worker, coalesces keystrokes typed meanwhile into the next call, sends an answer to a program as a call of its own and splits a paste into calls of at most 65,536 UTF-16 code units) and the `run_command` AI tool (`src/lib/tools.ts`).

To press Enter send `\r`, the byte a terminal sends: a Windows shell leaves a line that ends in `\n` at its prompt.

**Parameters:**

| Name           | Type     | Required | Description                     |
|----------------|----------|----------|----------------------------------|
| `id`           | `string` | Yes      | UUID of the target worker       |
| `data`         | `string` | Yes      | Text to write to the PTY (UTF-8 encoded before the write) |
| `source`       | `string` | Yes      | `"terminal"` (human keystrokes), `"tool"` (an AI tool call), or `"automation"` (machine-issued input from app automation; the wire value is accepted and recorded, but nothing in the shipped app sends it today) |
| `originWorker` | `string` | No       | UUID of the causer. Omitted for `source: "terminal"` (the causer is a human, not a worker's turn). |
| `causeSeq`     | `number` | No       | `seq` this input is reacting to (typically an `agent_turn_started` seq). |
| `answers`      | `{ seq, index }` | No | Only with `source: "terminal"`: the question of a program that `data` answers. `seq` is that of the `worker_output` event the question ended in, `index` its place among the questions of that event, from 0. |

A program can ask its terminal something, such as where the cursor stands (`ESC [ 6 n`), and every terminal that shows the output answers. A shell reads a second answer as typed text, so the backend writes the first answer to each question. A later one, to the same question or to one before the newest answered, succeeds, is written nowhere and emits no event. What was answered is kept in memory until the worker is gone. A client may leave `answers` out: its input is then always written.

**Returns:** `void`

**Errors:**

| Error (string)                  | Condition                          |
|---------------------------------|------------------------------------|
| ``Invalid UUID "<id>": ...``    | `id` or `originWorker` is not a valid UUID string |
| ``Worker `<id>` Not Found``     | No worker with the given ID        |
| `IPC Error: ...`                | The worker's shell has exited (state `"error"`: `worker <id> has exited and accepts no input`), the worker has no PTY writer, or the write failed |
| `Invalid Arguments: ...`        | `source` is not one of the three values, or `answers` is malformed or comes with another source than `"terminal"` |

**Example:**

```typescript
// Terminal keystrokes (see openTerminalInput in src/lib/tauri.ts)
await invoke("worker_input", { id: workerId, data: "ls\r", source: "terminal" });

// The terminal's answer to the first cursor query in the worker_output event 4711
await invoke("worker_input", {
  id: workerId,
  data: "\u001b[1;1R",
  source: "terminal",
  answers: { seq: 4711, index: 0 },
});

// An AI tool call (see src/lib/tools.ts's run_command)
await invoke("worker_input", {
  id: workerId,
  data: "pnpm build\r",
  source: "tool",
  originWorker: callingWorkerId,
  causeSeq: turnSeq,
});
```

**Emits:** `worker_input` envelope on `swarm://events` with payload `{ workerId, bytes, source, preview? }` -- emitted only AFTER a successful PTY write. `preview` (at most 120 characters of the redacted text: recognized credentials masked, invisible code points dropped, CR and LF read as spaces; the literal `[preview withheld: line editing]` instead when the input contains any control other than CR or LF (BS, DEL, TAB, ESC, C1 controls), which the shell would read as an edited line) is present only for `source ∈ {tool, automation}`; `source == "terminal"` never carries a preview and the row is excluded from persistence entirely (see [Persistence Policy](#persistence-policy)) -- raw human keystrokes, and any secrets typed into a shell, are never archived.

---

### `resize_worker`

Resizes a worker's terminal. The shell sees the new size at once (`SIGWINCH` on Unix, a pseudoconsole resize on Windows); `useTerminal` calls this whenever xterm.js fits itself to its container, and once when the terminal mounts. Allowed in every state. Emits no event: the size is terminal state, not history.

**Parameters:**

| Name   | Type     | Required | Description                       |
|--------|----------|----------|-----------------------------------|
| `id`   | `string` | Yes      | UUID of the worker                |
| `rows` | `number` | Yes      | Terminal height in rows (1-65535) |
| `cols` | `number` | Yes      | Terminal width in columns (1-65535) |

**Returns:** `void`

**Errors:**

| Error (string)                  | Condition                                             |
|---------------------------------|-------------------------------------------------------|
| ``Invalid UUID "<id>": ...``    | `id` is not a valid UUID string                       |
| ``Worker `<id>` Not Found``     | No worker with the given ID                           |
| `IPC Error: ...`                | `rows` or `cols` is 0, the worker has no PTY, or the OS refused the resize |
| `Invalid Arguments: ...`        | `rows` or `cols` does not fit in 16 bits              |

**Example:**

```typescript
await invoke("resize_worker", { id: workerId, rows: 40, cols: 120 });
```

---

### `set_max_workers`

Sets how many workers may exist at once. The value is validated, persisted to `swarm-config.json` as `max_workers` (re-applied at startup), then applied to the live registry. Lowering it below the current worker count does not kill anyone; it only refuses further spawns. Overlapping calls are serialized: each holds the setting's lock across the write and the apply. Calls apply in the order they reach the setting's lock, and the file and the live cap always end on the same value. Each request runs as its own task, so two requests sent without waiting for the first reply can reach the lock in either order; wait for a reply before sending the next value to order them. The app keeps one `set_max_workers` in flight, queues only the newest value committed meanwhile, and shows and acknowledges the replied cap rather than the requested one.

**Parameters:**

| Name  | Type     | Required | Description                              |
|-------|----------|----------|--------------------------------------------|
| `max` | `number` | Yes      | New ceiling, `1..=256` (the default is 64) |

**Returns:** `number` -- the cap in force once this call has applied (read back from the registry under the lock).

**Errors:** ``Max Workers Must Be Between 1 And 256, Got <n>.`` for an out-of-range value (nothing is persisted), or `Config Error: ...` when the config file cannot be written.

---

### Worktree Isolation Lifecycle

Giving a worker its own `git worktree` is opt-in per spawn, via [`spawn_worker`](#spawn_worker)'s `repoRoot`/`isolation` fields. Without a `repoRoot`, git is never touched and the shell starts at `cwd`.

**Lifecycle:**

1. **Spawn** (`repoRoot` present, `isolation` resolves to `"worktree"`): resolve `repoRoot`'s git toplevel and `HEAD` sha -> `git worktree add -b swarm/<slug>-<id8> <path> <sha>` -> `git worktree lock --reason "swarm worker <uuid>"` -> spawn the PTY with `cwd = <path>`. Emits `worktree_created`.
2. **Kill**: wait for the PTY child to fully exit -> check that the worktree still belongs to its repository, and on Windows that nothing in it leads git to another machine -> `git worktree unlock` -> `git worktree remove` (**never** `--force`). Emits `worktree_removed` with the resulting `disposition`. On a `"removed"` disposition only, also attempts to delete the isolation branch -- see **Branch Cleanup** below.

**Disposition is classified honestly, not optimistically.** `worktree_removed.disposition` is one of:

| Disposition | Meaning |
|---|---|
| `"removed"` | `git worktree remove` succeeded -- the directory is gone. |
| `"preserved_dirty"` | git refused *specifically* because the worktree has uncommitted changes or untracked files (`"contains modified or untracked files"`). This is the **only** refusal of git's classified as preserved -- see the guarantee below. |
| `"preserved_astray"` | Git would go somewhere else, and so does not run in it: the worktree no longer belongs to the repository it was made from (see [below](#a-worktree-that-swarm-runs-no-git-in)), or on Windows a repository inside it leads to another machine (see [`git_ship_preflight`](#git_ship_preflight)). The worktree, its lock and its branch stay, `headCommit` is `null`, and `reason` says what to do. The kill succeeds. |
| `"failed"` | Anything else went wrong: the worktree was still locked (an unlock failure is treated as a failure in its own right and `remove` is never even attempted), a permission error killed the delete partway through, the path was already gone, or an unrecognized git error. `reason` carries the stderr excerpt. |

A still-locked worktree is not dirty, and a permission error can strike *after* git has already started deleting tracked files, so neither is reported as preserved. `"failed"` is the signal that something needs a human to look at it; `"preserved_dirty"` is reserved strictly for the one refusal of git's that means "your uncommitted work is intact, untouched, right where it was."

**The Preserve-On-Dirty Guarantee:** `git worktree remove` is invoked without `--force`, which is the entire mechanism -- git itself refuses to remove a worktree that has uncommitted changes or untracked files. Swarm never deletes a worktree's contents itself, and no code path anywhere in the git module can construct a `--force`/`-f` argument for `worktree remove` (enforced by a unit test on the argv builder, `git::worktree::tests::test_remove_args_never_contains_force`).

**A surviving child process can produce `"failed"`.** A process that detached from the terminal survives the kill, and on Linux so does a background job until its next output. The PTY layer (`portable-pty` 0.9) uses no Windows job object or Unix process group, so only the shell is signalled and its jobs normally end when the terminal closes (macOS revokes it when the shell exits; Windows closes the pseudoconsole; Linux hangs up the foreground job with the shell). A process that outlives the kill can hold the worktree directory open as its own cwd, which makes `git worktree remove` fail with a permission error. That is correctly reported as `disposition: "failed"` (never laundered into "preserved"), but the worktree is then stuck on disk until the surviving process exits, at which point a retry or manual cleanup is needed. Killing the shell's whole process tree is not implemented; an agent session's is killed (see [`agent_shutdown`](#agent_shutdown)).

**Branch Cleanup:** after a `"removed"` disposition (never any other), the isolation branch's tip is compared against the commit it was created from. If unchanged (the agent made no commits), the branch is deleted with `git branch -d` -- **never** `-D` (enforced the same way as the no-`--force` guarantee: `git::worktree::tests::test_branch_delete_args_never_contains_capital_d`). If the tip diverged (the agent committed real work), the branch is left in place -- deleting it would be data loss with extra steps. Either outcome is logged (`tracing`, not a `SwarmEvent` -- this is bookkeeping, not history) and never fails the kill itself.

**Failure policy:** no `repoRoot` -> an unisolated spawn at `cwd`, unconditionally. `repoRoot` present and the worktree-creation pipeline fails at any step -> the whole [`spawn_worker`](#spawn_worker) call fails -- no worker is registered and no PTY is started. There is no silent fallback to sharing a cwd across workers.

**Location:** worktrees live under `~/.swarm/worktrees/<repo>-<hash8>/w-<id8>` (`<repo>` a sanitized repo directory name, `<hash8>` an 8-hex-character tag derived from the repo's absolute path, `<id8>` the worker UUID's first 8 hex characters) -- already inside the [`write_file`](#write_file) scope (`~/.swarm`).

**Startup probe:** on launch, `Runtime::start` (so the desktop app and `swarmd` alike) runs `git --version` off the startup path and requires >= 2.32 (`swarm_core::git::cli::MIN_GIT_VERSION`; the floor is the newest git feature the ship chain uses, `git commit --trailer`). A missing or too-old git is never silently degraded -- it logs a warning and emits a `system_log` envelope (`level: "warn"`, message "Git Unavailable — Isolated Spawns Will Fail Until Git Is Installed Or Upgraded: <reason>") and keeps the same payload for [`startup_notices`](#startup_notices). The event is ephemeral and can go out before any client is connected (on `swarmd` it nearly always does), so `useSystemLogEvents` listens for it and `App` pulls the kept notices once the event stream is connected (`pullStartupNotices`), and the log shows it once. It does not mean workers spawn unisolated -- a `repoRoot`-bearing spawn still hard-fails per the failure policy above; this only makes that fact visible before the user hits it as a spawn error.

**Startup prune:** the same task also runs `git worktree prune` against the persisted `default_repo_root` config key, or when that is a worker's worktree against the repository of it (see the Project Root picker on the Workers page), logging the pruned count.

---

### A Worktree That Swarm Runs No Git In

Git goes where the `.git` file of a worktree says, and an agent can write that file. So Ship, `worker_changes`, `worker_file_diff`, the kill, and a spawn or [`validate_repo_root`](#validate_repo_root) for a folder in a worker's worktree first check that it still belongs to its repository, and otherwise refuse with one of these texts:

| Text | When |
|---|---|
| ``This Worktree No Longer Belongs To The Repository It Was Made From, So Swarm Runs No Git In It — Move Its `.git` Out Of The Worktree, Run `git worktree repair` In The Repository, Then Refresh.`` | Its `.git` is gone or leads elsewhere, and the repository still has a record of the worktree |
| ``The Repository Has Another Place On Record For This Worktree, So Swarm Runs No Git In It — Leave Its `.git` As It Is, Run `git worktree repair` In The Worktree, Then Refresh.`` | Its `.git` is right, and the record in the repository (`gitdir` of its entry) names another place, for example a copy of the worktree in which somebody ran `git worktree repair` |
| ``The Repository's Own Record Of This Worktree Is Gone Or Was Changed, And `git worktree repair` Does Not Mend That, So Swarm Runs No Git In It — Copy The Files You Need Out Of The Worktree, And Take What Was Committed From Its Branch.`` | The record in the repository is gone, or leads to another repository (`commondir`), or both ends were changed. Git has no command that mends this |
| ``Something Else Stands Where Swarm Made This Worktree, So Swarm Runs No Git There — Put The Folder Itself Back At That Path, Then Refresh.`` | A link or a file stands where the folder was |
| ``No Repository Is At The Path That This Worktree Was Made From, So Swarm Runs No Git In The Worktree — Move The Repository Back, Or Put A Link To It There, Then Refresh.`` | No repository is at the recorded path, because its folder was renamed, or because the path was a linked worktree that was removed since. That is refused also when git works in the worktree again after `git worktree repair`: only the worktree's own files say where the repository is now, and an agent can write them. A link at the old path is enough |

---

### `validate_repo_root`

Validates that a directory is inside a git repository -- used by the Workers page's Project Root picker to confirm a chosen directory *before* persisting it as `default_repo_root` config, instead of letting every subsequent isolated spawn hard-fail with a raw git error. Also used to revalidate the persisted value on load (a repo can be deleted or moved between sessions).

**Parameters:**

| Name   | Type     | Required | Description                          |
|--------|----------|----------|---------------------------------------|
| `path` | `string` | Yes      | Candidate directory (e.g. from a directory picker) |

**Returns:** `string` -- the repo's canonical toplevel absolute path (may differ from `path` if it was a subdirectory of the repo).

**Errors:**

| Error (string)  | Condition                                    |
|-----------------|-----------------------------------------------|
| `Git Error: ...` | `path` is not absolute (``Git Error: repository path must be absolute: "<path>"``), is not inside a git repository, `git` could not be spawned, or the operation timed out (``Git Error: `git <subcommand>` Timed Out After <n>s``) |
| One of the [refusals](#a-worktree-that-swarm-runs-no-git-in) | `path` is in the worktree of a worker, living or ended, that no longer belongs to its repository |

**Example:**

```typescript
try {
  const toplevel = await invoke("validate_repo_root", { path: "C:/Projects/swarm-orchestrator/src" });
  // toplevel === "C:/Projects/swarm-orchestrator"
} catch {
  // not a git repository -- show a Title Case toast, don't persist it
}
```

---

## Ship Commands

The ship chain turns a worker's finished work into a real commit, a real upstream push, and a browser open on a prefilled GitHub compare page: commit -> push -> compare page, with no AI in the loop. All git mutation logic lives in `swarm_core::git::ship` (tauri-free); these commands are thin IPC wrappers that add `spawn_blocking`, per-repo `RepoLocks::run_serialized` (inside `stage_and_commit`/`push` themselves -- see the module doc), and `ship_progress`/`ship_settled`/`commit_created` event emission.

**Ownership split:** the worktree feature (`git::worktree`, `worker::lifecycle`) owns worktree creation/branch-naming/removal; ship owns commit/push and is the *only* writer of `WorkerHandle.lastShippedSeq`/`lastShippedCommit` (via `WorkerRegistry::set_last_shipped`, called only after a successful `git_push`). There is no separate `WorktreeRegistry` -- `swarm_core::git::ship::worktree_info_for_worker` is the thin accessor ship consumes instead of reaching into `WorkerHandle`'s fields directly. See [architecture.md](architecture.md) for the design.

**Typed errors, not strings.** The mutating and preflight commands below reject with a structured `ShipError` object -- `{ kind, message, remedy, output }` -- instead of the plain-string convention the other commands use (these commands, too, reject with a plain string when their arguments do not parse (`Invalid Arguments: ...`) or their task panics; `ship_context` also does for an unreadable event log, and `validate_repo_root`, `worker_changes` and `worker_file_diff` always reject with a string). This is a **documented divergence**: the Ship tab titles the notice by `kind` and shows a hint and a command for `remedy` (a non-fast-forward `pushRejected` carries `fetchAndRebase`, shown as `git pull --rebase origin <branch>`, never an automatic force-push), which a bare string can't carry. `message` is the lead: Title Case, saying what happened and, when no remedy follows, what to do, in one sentence, or two in `ship_compare_url`'s leads for an unreadable or non-GitHub `origin`, whose second says the push is unaffected, with commands, remotes and branches in backticks; it never carries git's text or a worker id. `output` is git's or a hook's own output, or the failed call's own error text, redacted by `swarm_core::redact` (git's stderr is also capped there), or the paths a refusal names, one per line, capped; it is an explicit `null` when there is none, as `remedy` is, and a `ship_settled` row persisted before the field existed replays without the key, which `ShipError` and `ShipErrorSchema` read as `null`.

**`ShipErrorKind` values:** `workerNotFound`, `noWorktree`, `primaryCheckout`, `invalidBranch`, `noRemote`, `nonGitHubHost`, `nothingToCommit`, `identityMissing`, `hookFailed`, `pushRejected`, `changed` (the worktree or the branch is no longer what the caller showed, and nothing was committed or pushed), `authExpired`, `timeout`, `unknown`. `noUpstream` is deliberately absent -- a fresh isolation branch having no upstream yet is a normal *preflight state* (`ShipPreflight.upstream: null`), never an error.

**`ShipRemedy` values:** `fetchAndRebase`, `reAuthenticate`, `configureIdentity` -- a suggested next action, or `null` when there isn't one.

---

### `git_ship_preflight`

Computes the full ship preflight for a worker's worktree, evaluated for `mode` (defaults to `"all"` when omitted): branch/remote/tracking state, working-tree status, the deny-list preview (mode-aware -- a `"staged"` preview reflects only the index, matching what `git_stage_commit` would actually commit for that mode), and the `canShip`/`blockers` verdict. Read-only -- never mutates the working tree, emits no events.

**Refuses (via non-fatal `blockers`, `canShip: false` when any is present) rather than erroring:** toplevel mismatch (the worktree path no longer resolves to itself), primary checkout (`--git-common-dir == --git-dir`), detached `HEAD`, `branch == baseBranch`, a protected branch (`main`/`master`/`develop`/`release/*`), missing `origin` remote, an `origin` with more than one push URL (`git push origin` pushes to all of them, so no one host can be shown), unresolved merge conflicts, or nothing to ship at all (clean working tree **and** `ahead == 0`).

**Parameters:**

| Name       | Type     | Required | Description         |
|------------|----------|----------|----------------------|
| `workerId` | `string` | Yes      | UUID of the worker    |
| `mode`     | `"all" \| "staged"` | No | Staging mode to evaluate the preview for. Defaults to `"all"` |

**Returns:** `ShipPreflight`

**`ShipPreflight` object:**

| Field                 | Type               | Description                                                          |
|-----------------------|--------------------|--------------------------------------------------------------------------|
| `workerId`            | `string` (UUID)    | The worker this preflight was computed for                                |
| `branch`              | `string`           | Current branch checked out in the worktree                                |
| `baseBranch`          | `string`           | The remote's default branch (`origin/HEAD`, stripped of the `origin/` prefix) -> falls back to the repo's `init.defaultBranch` config -> falls back to `"main"`. **Never** the primary checkout's current `HEAD` -- a human can have any branch checked out there at any time |
| `remote`              | `string \| null`   | `origin`'s push URL, redacted (see `swarm_core::redact`): what `git remote get-url --push --all origin` prints, i.e. where `git push origin` sends after `remote.origin.pushurl` and `url.<base>.pushInsteadOf`, which can differ from the fetch URL. Every push URL, comma-separated, when there are several (a blocker then) |
| `host`                | `string \| null`   | Host parsed from the push URL (e.g. `"github.com"`); `null` without exactly one push URL, and for a URL whose host the parser will not guess (a `?`, `#` or second `@` in a URL authority) |
| `hostSupportsCompare` | `boolean`          | Whether `host` looks like GitHub/GHES -- the frontend disables *only* the "Open Compare Page" action when `false`, Commit Only / Commit + Push stay available |
| `upstream`            | `string \| null`   | Tracking ref (e.g. `"origin/swarm/x"`) -- `null` means no upstream yet, not an error |
| `ahead`               | `number`           | Commits ahead of `upstream`; when there's no upstream yet, a fallback count of commits reachable from `HEAD` but not from the worktree's recorded base commit |
| `behind`              | `number`           | Commits behind `upstream` (`0` when there's no upstream -- there's nothing to be behind) |
| `staged`              | `string[]`         | Paths with staged changes                                                 |
| `unstaged`            | `string[]`         | Paths with unstaged changes                                               |
| `untracked`           | `string[]`         | Untracked paths                                                           |
| `skipped`             | `SkippedFile[]`    | Deny-list preview for `mode` -- see below                                 |
| `diffStat`            | `DiffStat`         | `{ filesChanged, insertions, deletions }` estimate of what the commit would change for `mode`: the deny-filtered survivor set, plus a deletion that stays in the index although its path or its rename destination is in `skipped` |
| `canShip`             | `boolean`          | `true` only when `blockers` is empty                                      |
| `blockers`            | `string[]`         | Title Case reasons `canShip` is `false`                                   |
| `headSha`             | `string \| null`   | The commit checked out; `null` on a branch without one                    |
| `seal`                | `string`           | The digest of what a commit in `mode` would hold -- see below             |
| `gone`                | `string[]`         | What the commit takes away beside the files that are not skipped: a staged removal is committed whatever the deny list says of the name (`git rm --cached .env`, or the old name of a file that was renamed into one that is skipped) |
| `unpushed`            | `UnpushedCommit[]` | The newest 50 commits that a push would send now and no branch of `origin` has, newest first -- see below |
| `unpushedMore`        | `boolean`          | Whether more than those wait                                              |
| `unpushedElsewhere`   | `UnpushedElsewhere` | The commits that a push would send beside those, because another branch of `origin` has them and the thread's own does not -- see below |

**The seal** is one line of text, `<headSha>.<all\|staged>.<index>.<disk>`, the last two SHA-256 in hex. It covers the head, the mode, the name of the branch, the removals that are staged, what the index has for the files that would be committed and whether it marks them "assume unchanged" or "skip worktree", their attributes (`git check-attr --all`), which say what git makes of a file, and, in both modes, those files as they stand in the worktree: their bytes, on Unix whether they can be executed, a link's target, a submodule's commit. A file that the deny list keeps out is not covered and may go on changing. A caller that asks for the seal **first**, reads the changes after it, and gives it back as `expectedSeal` gets a commit of what it read, or a refusal. The bytes are compared as they are, before git converts them. So two changes of the configuration in between are not noticed: what the filter of a file does that already had one, of which [`worker_file_diff`](#worker_file_diff) shows nothing, and the line ends that `core.autocrlf` and `core.eol` ask for.

**`UnpushedCommit` object:** `{ sha, subject, message, files, withheld }` -- a commit that a push would send, by what the repository last heard of `origin`, which nobody asks here; also one that the agent made, and one that is older than the worktree. Listed is what is reachable from `headSha` and from no ref of `origin`; what another branch has is in `unpushedElsewhere`. When `origin` is pushed to another repository than it is fetched from (`pushurl`, `pushInsteadOf`), its refs say nothing of that place, and every commit of `headSha` is listed. Two addresses are one repository when they are alike in scheme, user of ssh, host, port (the default one counts as none) and whole path, or when they are the two that GitHub, GitLab.com, Bitbucket or Codeberg publishes for it, `https://<host>/<owner>/<name>` and `git@<host>:<owner>/<name>`, each with or without `.git`. Of any other pair, and of an address that cannot be read, the answer is no: the list is longer then, and no commit is hidden. `message` is the whole message, redacted, and cut in the middle when it is over 8 KB. `files` is how many files it changed, or `null` when this clone does not have its trees (`--filter=tree:0`): nothing is fetched to look into it, so nobody looked for what it holds, and a page does not offer the push. `withheld` is `SkippedFile[]` without the word "Skipped": the files in that commit whose name the deny list would have kept out, also when a later commit took them away, because a push sends every commit. A merge names what is in none of its parents. `git replace` is not followed here or in any question of a ship: a push sends the object itself.

**`UnpushedElsewhere` object:** `{ branches, moreBranches, waiting, withheld, allRead }` -- the commits of `headSha` that `origin/<branch>` lacks and another branch of `origin` has, as after a merge of `origin/develop`. **That it has them is the word of this clone, not of `origin`:** a ref can be out of date, and whoever works in the clone, the agent too, can write one. So a page tells them by branch and number ("63 Commits That origin/develop Has") and says whose word that is ("By What This Clone Says Of origin"), lets no number hold the push, and holds it for what they contain.

| Field          | Type                | Description                                                              |
| -------------- | ------------------- | ------------------------------------------------------------------------ |
| `branches`     | `{ branch, commits }[]` | `origin/<baseBranch>` first, with what the thread took over from it since it began (what the base had by then is not told); then the others, those with the most commits first, at most 50. They count what the base branch lacks, and a commit that two of them have is in both numbers. A name that stands for another of these refs (`origin/HEAD`) is left out |
| `moreBranches` | `number`            | How many more there are                                                  |
| `waiting`      | `number`            | The commits that the base branch lacks, each counted once                |
| `withheld`     | `{ sha, subject, branch, files }[]` | The newest 50 of all these commits with a file whose name the deny list would have kept out, also when a later commit took it away. `branch` is the first of `branches` that has the commit, or `null`; `files` is `SkippedFile[]` as in `UnpushedCommit.withheld` |
| `allRead`      | `boolean`           | Whether every one of them was looked through. The look ends after 10,000 commits, 16 MiB of names or 60 s, and at a commit whose trees this clone does not have; what it found until then is told, the numbers count no further, and a page holds the push |

When the push goes to another repository than the fetch, all of it is empty and `unpushed` has every commit. An older daemon does not send it.

**`SkippedFile` object:** `{ path: string, reason: string }` -- `reason` is one of `"Skipped — Looks Like A Credential"`, `"Skipped — Larger Than 5 MB"`, `"Skipped — Nested Git Repository"`, `"Skipped — Swarm Configuration File"` or `"Skipped — Another File's Short Name"`. Credential-shaped (case-insensitive, a heuristic) means a basename starting with `.env`, `id_rsa`, `id_ed25519`, `id_ecdsa` or `id_dsa`; ending in `.pem`, `.key`, `.p12`, `.pfx`, `.jks`, `.keystore` or `.kdbx`; exactly `.netrc`, `_netrc`, `.git-credentials` or `.pgpass`; containing `.tfstate`; a `credentials` or `credentials.toml` directly under a `.cargo` directory; or `secret` anywhere in the full relative path (catches a nested `config/secrets/api.yaml` even though its own filename does not mention it), unless it goes on as an ordinary word (`secretar…`, `secretion`, `secretive`, `secretor…`): `src/secretary.ts` ships, `secretary/secret.txt` does not. `.npmrc` and `.pypirc` are not on the list: the name cannot tell a token from registry settings; the size rule is any file over 5 MiB, measured on the bytes the commit would contain (the index blob in `staged` mode; in `all` mode the working-tree file about to be staged, and the index blob again right before `git commit`; the guard holds before hooks run, since a pre-commit hook runs inside `git commit` and can stage a file it never measured); the nested-repository rule is an untracked directory that is a git repository of its own (its path ends in `/`), which `git add` would record as a bare commit id with no `.gitmodules`, or refuse when it has no commit; the configuration-file rule is an *untracked* `.claude/settings.json` (Swarm never writes one into a worktree, so an untracked copy is an out-of-band write; a tracked or already-staged copy is the user's own file and ships like any other); the short-name rule is for Windows, where `ENV~1` can open `.env`: a path that opens a file which its directory lists under another name is skipped, because git would commit the text of that file. A deletion is not denied, whatever the name or size, unless such a name still opens another file: `git rm .env` ships, and after `git rm --cached .env` the commit stops tracking the file while the copy on disk stays (in `all` mode that copy is listed as skipped unless it is ignored).

**Errors:** `ShipError` with kind `workerNotFound` (`workerId` is not a valid UUID or names no worker), `noWorktree` (the worker exists but was spawned without worktree isolation), `timeout` (a git read or scan ran out of its budget) or `unknown` (`git status`, the commit count since the base commit, the list of the commits that wait, reading `origin`'s push URLs or, in `staged` mode, measuring the staged files' index blobs failed, for example because the worktree was deleted). It is `unknown` too, with one of [these texts](#a-worktree-that-swarm-runs-no-git-in), for a worktree that no longer belongs to the repository it was made from: git would obey the repository that it leads to, and so none is started there. `git_stage_commit`, `git_push` and `ship_compare_url` refuse with the same words. On Windows it is also `unknown` when a submodule or another repository inside the worktree leads git to another machine ("The Repository In `lib` Leads Git To Another Machine, `host` — Move Its `.git` Out Of The Worktree, Then Refresh."): git would go there to compare it and offer that machine the user's login, so nothing is read before the folder is put right. A path to a device other than a drive (`\\.\GLOBALROOT\…`) is taken for another machine, because it can be a share. `git_stage_commit` refuses the same way. Blockers are never errors.

**Example:**

```typescript
const preflight = await invoke("git_ship_preflight", { workerId, mode: "all" });
if (!preflight.canShip) {
  console.warn("Ship blocked:", preflight.blockers);
}
```

---

### `git_stage_commit`

Stages changed files (per `mode`) and commits, appending a `Swarm-Seq-Range: <seqFrom>..<seqTo>` trailer -- **omitted entirely** when the range is unknown (`seqFrom == 0 && seqTo == 0`) or degenerate (`seqTo < seqFrom`), never emitted as a lying `0..0` -- and, when the `shipCoAuthoredBy` config key is set to a trimmed, single-line (no embedded `\n`/`\r`) value, a `Co-Authored-By:` trailer. `--no-verify` is not constructible anywhere in the argv builder -- hooks always run. The message is committed with `--cleanup=whitespace`, so a `commit.cleanup=strip` config never deletes its `#` lines. git places the trailers before any trailing `#` lines, so a message that ends in a `#` line ends with that line, not with its trailers.

In `mode: "staged"`, the deny list is **enforced**, not just previewed: any denied path already in the index is unstaged via `git restore --staged` (under the same per-repo serialization as every other mutation) before the commit runs; if the unstage itself fails, the commit is hard-aborted with a truthful error rather than risk committing the secret anyway.

With `expectedSeal`, nothing is committed that was not shown. The seal is compared before the first change to the index; when everything is staged, the head, the branch, the files and the index are compared again, and then what would be committed with what was shown; and `asShown` says of the finished commit whether it is still that one. A difference is `changed`, and the caller reads the changes again. **What counts is what [`worker_changes`](#worker_changes) shows:** of a file that is on the disk, the disk; of one that is rightly not there, because the index marks it "skip worktree" or the patterns of a sparse checkout leave it out, the entry of the index, as after `git cherry-pick -n` or a merge in a sparse checkout; every other file that is not there is a deletion. (Git before 2.41 cannot say what the patterns leave out. Then the mark alone counts, for the page and for the commit.) A file outside of a sparse checkout that is on the disk is sent like any other (`git add --sparse`). A file that is staged otherwise than it is on disk is `unknown` and named, because to read again changes nothing: `git status` calls such a file unchanged when it is marked "assume unchanged" or "skip worktree", or when its size and time are the ones that the index remembers. The message names the way on: the mark to take away (`git update-index --no-assume-unchanged`), to save the file once more, or, when git sees the difference and only the index was to be sent, to ship everything or to commit what is staged by hand. None of them loses a text. Also `unknown` is a file that git stores in more than 5 MB and that is smaller on disk, as with a clean filter or `working-tree-encoding`: only what is staged can be measured, so the preflight does not skip it, and it has to be committed by hand or moved out of the worktree, and the next commit then deletes one that git has already. And so is a file that stands where the folder of a file would be that is left out, because `git add` would take that one out of the index: it has to be moved. **After a refusal the index is as it was**, also when a hook said no: what was staged or unstaged for the commit is taken back, and what somebody else staged meanwhile at another path stays, without its marks: a file that was only announced then (`git add -N`) is staged as an empty one. Three things git cannot take back: the objects that `git add` and `git write-tree` made, which nothing names and `git gc` takes away in time; what a hook did to files on disk; and the index itself when another program holds it just then (`index.lock`), which `output` tells. When somebody committed meanwhile the index is left as that commit has it. Without `expectedSeal`, as from an older client, the command commits what the worktree holds when it runs, and a refusal leaves staged what it staged.

Emits `ship_progress` for the `"staging"` then `"commit"` step (staging ends `ok`, with the skipped-file count, before the commit and its hooks start; a failure before that is reported on `"staging"`), `commit_created` on success, and the terminal `ship_settled` receipt -- **except** when the failure is `nothingToCommit`, which is not automatically terminal (see [`git_push`](#git_push) below): the frontend may recover by pushing an already-committed, unpushed change instead of treating this as the end of the ship attempt.

**Parameters:**

| Name        | Type            | Required | Description                                            |
|-------------|-----------------|----------|----------------------------------------------------------|
| `workerId`  | `string`        | Yes      | UUID of the worker                                        |
| `shipId`    | `string`        | Yes      | Correlation ID for this ship attempt (client-generated, e.g. `crypto.randomUUID()`) |
| `message`   | `string`        | Yes      | Commit message (before trailers are appended)              |
| `mode`      | `"all" \| "staged"` | Yes | `"all"`: commit every changed file minus the deny list. The survivors that still differ from the index are staged by explicit path (`git add --pathspec-from-file=- --pathspec-file-nul`, the paths on stdin, never `-A`); a change that is only staged is already in the index, and `git add` refuses the path of a staged deletion. `"staged"`: commit the index, with denied paths actively unstaged first (see above) |
| `finalStep` | `boolean`       | Yes      | `true` for "Commit Only" (no push/compare follows)          |
| `expectedSeal` | `string \| null` | No   | The `ShipPreflight.seal`, of the same `mode`, under which the changes were shown; only compared. Omitted or `null`, the commit is not bound to what was shown |

**Returns:** `CommitOutcome`

**`CommitOutcome` object:**

| Field         | Type            | Description                                    |
|---------------|-----------------|--------------------------------------------------|
| `sha`         | `string`        | The new commit's sha                              |
| `filesChanged`| `number`        | From `git show --numstat` on the actual commit    |
| `insertions`  | `number`        |                                                    |
| `deletions`   | `number`        |                                                    |
| `seqFrom`     | `number`        | Start of the `Swarm-Seq-Range` trailer (the values used even when the trailer itself was omitted) |
| `seqTo`       | `number`        | End of the `Swarm-Seq-Range` trailer               |
| `skipped`     | `SkippedFile[]` | Files the deny list caught (and, in `"staged"` mode, actively unstaged)  |
| `asShown`     | `boolean \| null` | Whether the commit is what was shown: the files, but for what a filter or a setting for line ends makes of them (see the seal), its one parent, the branch and the message. A hook that only adds whole lines behind the message, a ticket or a sign-off, leaves it `true`; one that changes a file or a word of the message makes it `false`, and so does a commit or a checkout of the agent that came in between. The commit stays either way. `null` without `expectedSeal` |
| `message`     | `string \| null` | The message as git kept it, redacted, with what a hook added; `null` without `expectedSeal`, and when it could not be read |

**`seqFrom`/`seqTo` resolution:** `seqFrom` is the worker's `lastShippedSeq` if it has shipped before (in-memory only -- see the note below), else its `worktree_created` event's own `seq` (an indexed lookup against the event log), else `0`. `seqTo` is the log's current max `seq`, snapshotted *before* the commit -- the `commit_created` event's own `seq` is always `> seqTo`, correctly excluding "the record of shipping" from the range it describes.

**`lastShippedSeq` is in-memory only.** It lives on the `WorkerHandle` and is never persisted to disk. Workers do not outlive the process either, so there is no restart in which a worker keeps its worktree but loses the marker; a worker without one falls back to the (indexed, cheap) `worktree_created` lookup, which covers the worktree's whole lifetime in the commit's `Swarm-Seq-Range` trailer.

**Errors:**

| Error kind          | Condition                                                                   |
|----------------------|------------------------------------------------------------------------------|
| `workerNotFound` / `noWorktree` | `workerId` is malformed or names no worker, or the worker was spawned without worktree isolation |
| `primaryCheckout`    | The pre-mutation guard fired: the worker's path is the repository's primary checkout, is not the top of a linked worktree, or could not be verified as one (`output` is git's redacted reason); a guard query that runs out of its budget is `timeout` instead |
| `invalidBranch`      | `HEAD` is detached, so the commit would land on no branch (resolved live, as `git_push` does); refused before anything is staged |
| `nothingToCommit`    | The index is empty after the deny list and staging (every candidate file was skipped, or there are no changes), or `git commit` itself reports nothing to commit -- **not automatically terminal**, see above |
| `identityMissing`    | `git commit` failed because `user.name`/`user.email` aren't set (remedy `configureIdentity`) |
| `changed`            | `expectedSeal` no longer holds: a file, the index, the commit or the branch is another than when the seal was taken. Nothing was committed |
| `hookFailed`         | Any other failed `git commit`: a `pre-commit` or `commit-msg` hook (hooks always run, since `--no-verify` is never constructible) or a signing failure. `output` is git's redacted stderr, else its sanitized stdout |
| `timeout`            | A git invocation exceeded its budget (`MUTATE_TIMEOUT`, 600 s, for `add`, `restore --staged` and `commit`; `SCAN_TIMEOUT`, 60 s, or `READ_TIMEOUT`, 15 s, for the scans and reads, the guard's included) |
| `unknown`            | `shipId` is not a UUID, a worktree that no longer belongs to its repository or a repository inside it that leads git to another machine (for both see [`git_ship_preflight`](#git_ship_preflight)), unresolved merge conflicts, with `expectedSeal` a file that would be staged and cannot be read as a file of the worktree (no permission, or behind a junction) or that is staged otherwise than it is on disk, a failed unstage of denied paths, `git update-index` or `git add` (`output` is git's stderr), a file that is over 5 MB as git stores it, or without `expectedSeal` any denied path that is still staged right before the commit (`output` lists the paths, one per line), or any other failure |

**Example:**

```typescript
const outcome = await invoke("git_stage_commit", {
  workerId,
  shipId: crypto.randomUUID(),
  message: "feat: add feature file",
  mode: "all",
  finalStep: true, // "Commit Only" -- no push follows
});
console.log("Committed:", outcome.sha, "skipped:", outcome.skipped);
```

**Emits:** `ship_progress` (`step: "staging"`, `running` then `ok`, then `step: "commit"`, `running` then `ok`; a failure is an `error` row on the step it happened in), `commit_created` with payload `{ workerId, sha, branch, seqFrom, seqTo }` (`branch` is the branch checked out when the commit was made, resolved live, never the branch recorded at spawn), and (conditionally, see above) `ship_settled`.

---

### `git_push`

Pushes the worker's branch: `git push --no-follow-tags --no-recurse-submodules --end-of-options origin <sha>:refs/heads/<branch>` -- **fixed argv**. The first two options overrule `push.followTags` and `push.recurseSubmodules` in somebody's configuration, which would send tags and the commits of submodules that no preview has named. In the same repo-lock hold as the push, and before git runs, `origin`'s push URLs are read: none is `noRemote`, more than one is `pushRejected` ("Remote `origin` Has {n} Push URLs, So One Push Would Go To All Of Them — Keep One Push URL, Then Refresh Preflight."), and with `expectedRemote` a redacted push URL other than it is `pushRejected` ("The `origin` Push URL Changed After The Preview, So Nothing Was Pushed — Refresh Preflight To Review The New Destination."). The source is the resolved commit id (the branch tip), so the push carries exactly the commit that was read even if the branch moves meanwhile, and an id never starts with `+`. `--end-of-options` keeps an option-shaped branch an operand, and the fully qualified destination makes a leading `+` part of the literal ref name, so a branch named `+main` cannot force-update `main`. No force token is constructible anywhere in the argv builder (`--force`/`-f`/`--force-with-lease` cannot be reached). The upstream is then recorded with `git branch --set-upstream-to=refs/remotes/origin/<branch>`, since git records one only for a branch source. Both the branch and the sha pushed are resolved **live**, server-side, at push time -- this command takes **no** commit sha to send. `expectedBranch` and `expectedSha` are compared with the branch checked out now and its tip, and only refuse: a difference is `changed` ("The Branch Moved After You Read It, So Nothing Was Pushed — Read The Changes Again, Then Ship.") before anything is sent. Every successful push is recorded in the worker registry (sha, remote, remote ref, `origin/<branch>`) by the push itself, independent of the event log, and the compare page and its receipt read that record, never the caller. When the event-log seq read also succeeds, the command records `lastShippedSeq`/`lastShippedCommit` via `WorkerRegistry::set_last_shipped` -- the ship chain is the only writer of those two fields; if the read fails they are left unchanged (a warning is logged) while the push record is still written. The push record is per worker, so interleaved ship attempts on one worker share the latest push.

**This is what lets a worker with already-committed, unpushed work go straight to `git_push`.** If `git_stage_commit` fails with `nothingToCommit` but `ShipPreflight.ahead > 0` (e.g. an earlier "Commit Only" already committed real work that was never pushed), the frontend calls `git_push` directly -- no fresh commit is required, because this command resolves the tip of whatever branch is checked out, live, rather than trusting a value from a preceding `git_stage_commit` call.

Emits `ship_progress` for the `"push"` step, and -- when `finalStep` is `true` (the "Commit + Push" action) or the push failed -- the terminal `ship_settled` receipt.

**Parameters:**

| Name        | Type      | Required | Description                                                      |
|-------------|-----------|----------|--------------------------------------------------------------------|
| `workerId`  | `string`  | Yes      | UUID of the worker                                                   |
| `shipId`    | `string`  | Yes      | Correlation ID matching the preceding `git_stage_commit` call (if any) |
| `finalStep` | `boolean` | Yes      | `true` for "Commit + Push" (no compare-page step follows)             |
| `expectedRemote` | `string \| null` | No | The previewed `ShipPreflight.remote`; under the repo lock, before git runs, origin's redacted push URL must equal it, or `pushRejected`. Omitted or `null`, the destination is not bound to a preview |
| `expectedBranch` | `string \| null` | No | The branch that was shown; must be the one checked out, or `changed`. Omitted or `null`, not compared |
| `expectedSha` | `string \| null` | No | The commit that was shown, `ShipPreflight.headSha` or the `CommitOutcome.sha` of this attempt; must be the tip of the branch, or `changed`. Omitted or `null`, not compared |

**Returns:** `PushOutcome` -- `{ pushedRef: string, remote: string, remoteRef: string, sha: string }` (e.g. `{ pushedRef: "origin/swarm/agent-abcd1234", remote: "origin", remoteRef: "refs/heads/swarm/agent-abcd1234", sha: "..." }`). `sha` is the tip of the branch checked out at push time (`refs/heads/<branch>`), resolved server-side, and the commit the remote ref now points at (the push carries it). The frontend's `PushOutcomeSchema` reads `pushedRef` and `sha` and ignores `remote` and `remoteRef`.

**Errors:**

| Error kind       | Condition                                                              | Remedy            |
|-------------------|--------------------------------------------------------------------------|--------------------|
| `workerNotFound` / `noWorktree` | `workerId` is malformed or names no worker, or the worker was spawned without worktree isolation | -- |
| `primaryCheckout` | The pre-mutation guard fired: the worker's path is the repository's primary checkout, is not the top of a linked worktree, or could not be verified as one (`output` is git's redacted reason); a guard query that runs out of its budget is `timeout` instead | --                 |
| `invalidBranch`   | Detached `HEAD`, a protected branch (`main`, `master`, `develop`, `release/*`) or the base branch -- resolved live | -- |
| `noRemote`        | No `origin` remote configured                                             | --                 |
| `pushRejected`    | Non-fast-forward rejection -- `origin` has commits the local branch doesn't, with git's stderr as `output` -- or, before git runs, `origin` has more than one push URL or its push URL no longer matches `expectedRemote` | `fetchAndRebase` for a non-fast-forward (`git pull --rebase`, re-preview, ship again -- **never** an automatic force-push); `null` for several push URLs and when origin changed |
| `changed`         | The branch checked out is not `expectedBranch`, or its tip is not `expectedSha`; nothing was sent | -- |
| `authExpired`     | Authentication failed (expired/missing credentials, `GIT_TERMINAL_PROMPT=0` surfacing what would have been an interactive prompt), with git's stderr as `output` | `reAuthenticate`  |
| `timeout`         | The underlying git invocation exceeded its timeout budget                 | --                 |
| `unknown` | `shipId` is not a UUID, the worktree no longer belongs to its repository (see [`git_ship_preflight`](#git_ship_preflight)), the branch tip is not a commit id, any other push failure (git's stderr as `output`), or reading the live branch or the `origin` remote failed | -- |

**Example:**

```typescript
try {
  const push = await invoke("git_push", { workerId, shipId, finalStep: true, expectedRemote: preflight.remote });
  console.log("Pushed:", push.pushedRef, push.sha);
} catch (err) {
  // err is a ShipError object: { kind, message, remedy, output }
  if (err.kind === "pushRejected") {
    // surface err.remedy ("fetchAndRebase" for a non-fast-forward; null for several push URLs or a changed origin: re-preview)
    // and err.output (git's stderr for a non-fast-forward; null for the two refusals made before git runs)
  }
}
```

**Emits:** `ship_progress` (`step: "push"`), and (conditionally) `ship_settled` with `commitSha`/`pushedRef` set.

**Client-side timeout discipline:** every wait is bounded, and the bounds come from one place. `rpcDeadlineMs(cmd)` in `src/lib/transport.ts` is how long `wsTransport.invoke` waits for an `rpcResult`. For a command that runs budgeted git calls it bounds the whole operation: the summed budgets of the git calls it runs, each counted once (a lock-contention retry and the ship-lock wait are not counted), plus `RPC_DEADLINE_MARGIN_MS`; a look at the files themselves that has the budget of a scan counts as one. That is `git_stage_commit` (24 scans, 4 mutations, 16 reads: the union over the staging modes and over a call with and without `expectedSeal`, since no single one runs every call; each submodule that changed costs one read more for each look at the files, and all of them two more for each `git status`, which the sum does not hold), `git_push` (the push and 7 reads, the last being the `--set-upstream-to` bookkeeping that runs under the read budget), `git_ship_preflight` (15 scans, 9 reads), `ship_compare_url` (4 reads), and `worker_changes` and `worker_file_diff` (one read for the wait for a place, and one scan, which bounds the whole comparison); every other command gets `DEFAULT_RPC_DEADLINE_MS`. The `GIT_*_BUDGET_MS` constants equal the backend budgets below, and a test reads `git/cli.rs` to keep them equal. The per-repo ship lock wait is in none of the sums, so an expired deadline means the outcome is unknown, not that the command failed. The daemon sets no deadline of its own on an `rpc`; a ship mutation runs to completion even after the connection that sent it closes. A command's own error rejects as-is (a real failure). A reply that misses its deadline (`RpcTimeoutError`) or a socket that closes while the call is pending (`RpcConnectionLostError`) means the frame was sent and the outcome is unknown (`isOutcomeUnknown`), whereas a failure before the frame is sent (not connected, handshake, auth) means the command never reached the daemon. An `rpc` is sent only after `ready`, so a 4401 close during the handshake rejects with `DaemonAuthError`, a definite failure, and the transport never retries a refused token. A refusal on a socket the reconnect loop opened (a tab that was connected when the daemon restarted with a new token), which no caller awaits, goes to the transport's own `swarm://refused` channel instead, where `App` raises the same Live Updates Unavailable toast the first load's refusal does. Opening a fresh `#t=` link in the same tab is a fragment navigation with no reload: the transport's `hashchange` listener stores and scrubs the new token for the next reconnect, and reloads a page whose token was refused with the fragment still in its URL, so the reloaded page stores and scrubs it at startup (where `sessionStorage` throws, it keeps it in memory) and connects with it. Two watchdogs keep a long deadline from hiding a dead link, both resting on the daemon's `system_metrics` event every 500 ms: while any `rpc` is pending, the rpc watchdog abandons a socket that delivered no frame in the last `DEFAULT_RPC_DEADLINE_MS`, and while the socket is ready and has a `swarm://events` listener, the idle watchdog abandons one that delivered no frame in its window, which starts at `IDLE_SILENCE_MS` (5 s). A browser reports nothing of a message still in transit, and the heartbeats queue behind it, so a live link carrying one message that takes longer than the window to arrive looks dead too: each idle trip doubles the next socket's window, up to `DEFAULT_RPC_DEADLINE_MS` (5, 10, 20, 30 s), so such a message, if it is a persisted event, gets through after at most three reconnects, re-carried by the replay. Only a persisted event is re-carried: an `rpcResult` or ephemeral event a trip cut off is lost, and its retry runs at the window in force then. A widened socket keeps its window until the first check after its `replayEnd` that sees a frame, at most one window after the replay that re-carries the slow message; a link that dies before then is noticed within two widened windows (up to 60 s). From then on it watches at 5 s again, so a dead link is still noticed 5 to 10 s after its last frame and the socket after it starts at 10 s. A message that takes longer than 30 s to arrive trips every socket. Without waiting for the socket's `close` event, which a half-open socket may never deliver in time, the transport rejects the pending calls with `RpcConnectionLostError` and starts the reconnect, whose `hello` replays the log from `lastSeq`. `src/hooks/useShip.ts` records this attempt's `ship_progress` rows and `ship_settled` receipt from before the first invoke, because the receipt can arrive before the invoke resolves. The receipt may arrive after the final step's invoke has resolved, so its silence is measured from that moment and `SHIP_SETTLED_TIMEOUT_MS` (30 s) of it is not a failure. Neither is an invoke that ends with an unknown outcome: in both cases the flow is never marked failed. It stays `running` as an "Awaiting Confirmation" step, with no buttons, and a second ship request for the worker is dropped with an info toast, so a retry cannot duplicate the mutation. It reconciles from the daemon's persistent events for up to `rpcDeadlineMs` of the final step's command (after the 30 s of silence, when the reply was ok): a `ship_settled` receipt settles or fails the flow; a terminal `ship_progress` row for the lost command without a receipt allows `SHIP_SETTLED_TIMEOUT_MS` more for the receipt. A person can end the wait sooner (`stopAwaiting`) in a thread's Changes, which offers that while the daemon is heard and no step of the lost command is. If none arrives the flow returns to `idle` with a warning toast, and `ShipPanel` reloads the preview through a loud preflight, so no ship button shows until a current preview has loaded. The backend's git budgets cover the git work itself: `MUTATE_TIMEOUT` (`add`, `restore --staged`, `commit`, which runs the user's hooks) and `PUSH_TIMEOUT` (network transfer plus the `pre-push` hook) are 600 s each, `SCAN_TIMEOUT` 60 s, `READ_TIMEOUT` 15 s, `CREATE_TIMEOUT` (`git worktree add`) 120 s and `REMOVE_TIMEOUT` 600 s. A git step that runs out of budget rejects the invoke with a `timeout` ShipError, so a slow but successful commit or push is never reported as a timeout.

---

### `ship_compare_url`

Builds the GitHub-style compare URL for a worker's worktree, prefilled with a PR title/body via `quick_pull=1` query parameters, capped at 6000 total characters. If the untruncated URL would exceed the cap, `body` is shortened first (with a visible truncation marker); if even an *empty* body still doesn't fit, `title` is clamped too as a last resort -- only the compare path itself (host/owner/repo/base/branch) is never truncated. The branch is the one the worker's latest recorded push pushed (see [`git_push`](#git_push)), so a rename since then cannot retarget the page; a worker with no push on record falls back to the branch checked out now. Supports `https`/`ssh`/GHES remote URL shapes, read from `origin`'s push URL (where the branch was pushed, as in [`git_ship_preflight`](#git_ship_preflight)); a non-GitHub-shaped host (`gitlab.com`, `bitbucket.org`, etc.), or an `origin` with more than one push URL, is rejected (`nonGitHubHost`) rather than producing a broken URL.

The frontend is expected to pre-check `ShipPreflight.hostSupportsCompare` and disable the "Open Compare Page" action entirely for a non-GitHub remote -- this command's own `nonGitHubHost` error is the defensive fallback for a stale preflight, not the primary UX.

Always the true final step of the "Commit + Push + Open Compare Page" action -- emits the terminal `ship_settled` receipt on both success and failure.

**Parameters:**

| Name        | Type      | Required | Description                                             |
|-------------|-----------|----------|-------------------------------------------------------------|
| `workerId`  | `string`  | Yes      | UUID of the worker                                            |
| `shipId`    | `string`  | Yes      | Correlation ID matching the preceding `git_stage_commit`/`git_push` calls |
| `title`     | `string`  | Yes      | PR title (URL query value; only clamped if even an empty body doesn't fit the cap) |
| `body`      | `string`  | Yes      | PR body (URL query value, truncated first if the URL would exceed the cap) |

**Returns:** `string` -- the compare URL.

**Errors:**

| Error kind      | Condition                                                       |
|------------------|--------------------------------------------------------------------|
| `workerNotFound` / `noWorktree` | `workerId` is malformed or names no worker, or the worker was spawned without worktree isolation |
| `invalidBranch`  | Detached `HEAD`                                                     |
| `noRemote`       | No `origin` remote configured                                       |
| `nonGitHubHost`  | The push URL's host isn't one a GitHub-style compare URL applies to (e.g. GitLab, Bitbucket), or `origin` has more than one push URL |
| `timeout` | Reading the live branch (no push on record) or the `origin` remote exceeded its timeout budget |
| `unknown` | `shipId` is not a UUID, the worktree no longer belongs to its repository (see [`git_ship_preflight`](#git_ship_preflight)), or any other failure, including reading the live branch (no push on record) or the `origin` remote |

**Example:**

```typescript
const url = await invoke("ship_compare_url", {
  workerId,
  shipId,
  title: "Add Feature File",
  body: "Adds feature.txt.",
});
await openUrl(url); // import { openUrl } from "@tauri-apps/plugin-opener"
```

**Emits:** `ship_progress` (`step: "compare"`), then `ship_settled` with `prUrl` set and `commitSha`/`pushedRef` taken from the same push record the URL was built from (both `null` when no push is on record). The command takes neither from the caller.

---

### `ship_context`

Read-only: the causal record for a worker's current ship range — the evidence half of the PR body `src/lib/ship-causal.ts` composes (see [architecture.md](architecture.md) for the design). Resolves `(seqFrom, seqTo]` via the exact same algorithm `git_stage_commit` uses (`lastShippedSeq ?? worktree_created seq .. current max`), then fetches that worker's `agent_turn_dispatched`/`agent_block`/`agent_tool_call`/`agent_tool_result`/`agent_turn_settled`/`commit_created`/`agent_turn_started` rows in range via `EventLog::events_for_worker_between` — filtered by `workerId` AND type IN the SQL itself (not a range-wide fetch filtered afterward — see `eventsTruncated` below for why that distinction is load-bearing), newest-first with the oldest rows dropped on overflow. Emits no events (a query, not a mutation).

**Parameters:**

| Name       | Type     | Required | Description         |
|------------|----------|----------|----------------------|
| `workerId` | `string` | Yes      | UUID of the worker    |

**Returns:** `ShipContext`

**`ShipContext` object:**

| Field                          | Type              | Description                                                          |
|--------------------------------|-------------------|------------------------------------------------------------------------|
| `workerId`                     | `string` (UUID)   | The worker this context was computed for                                |
| `seqFrom`                      | `number`          | Start of the resolved range (exclusive)                                 |
| `seqTo`                        | `number`          | End of the resolved range (inclusive)                                   |
| `turns`                        | `CausalTurn[]`    | Turns in range, oldest first, capped at 200 (newest kept on overflow — see `omittedTurnCount`) |
| `commits`                      | `CausalCommit[]`  | `commit_created` rows for this worker in range — ordinarily empty at preview time, populated on a re-preview after an earlier "Commit Only" step |
| `omittedTurnCount`             | `number`          | How many turns were dropped to respect the 200-turn cap — `0` when nothing was dropped |
| `eventsTruncated`              | `boolean`         | `true` when the underlying SQL row fetch itself hit its cap — turns older than what's visible may exist beyond what `omittedTurnCount` alone can count. Folded into the same disclosure `omittedTurnCount` renders (`src/lib/ship-causal.ts`'s `renderTruncationNote`) — never a second, easy-to-miss signal |
| `hasUncapturedWebviewActivity` | `boolean`         | `true` when this worker had `agent_turn_started` (webview chat) activity in range that produced no `CausalTurn` — distinguishes "genuinely no activity" from "activity this query structurally cannot see" (see `emptyRecordMessage`) |

**`CausalTurn` object:** `{ turnId: string, status: "ok" | "error" | null, cancelled?: boolean, toolCalls: CausalToolCall[] }` — `status` is `null` when no `agent_turn_settled` was observed in range (the turn was still open at `seqTo`, or settled outside the window). `cancelled` is `true` when that settle says that a person stopped the turn, which is no failure although its `status` is `"error"`, and absent otherwise. A message that never became a turn is none here, although it too is ended by an `agent_turn_settled`: a settle that can be one (an error with a `requestId` and no cost, number of turns or duration) counts only when another row of its turn is in range.

**`CausalToolCall` object:** `{ seq: number, name: string, target: string | null, ok: boolean | null }` — `target` is a best-effort extraction from the call's `input`, via an allowlist of path/command-shaped fields (`path`, `file_path`, `filePath`, `command`, `cmd`, `pattern`, `url`, `query`, `name`) capped at 200 characters — **never** a raw `input`/`content` field, which can legitimately carry file contents. `ok` is `null` until a matching `agent_tool_result` is seen in range — never defaulted to `true`.

**`CausalCommit` object:** `{ sha: string, branch: string, seqFrom: number, seqTo: number }` — mirrors the commit's own `Swarm-Seq-Range` trailer.

**Errors:** `ShipError` with kind `workerNotFound` when `workerId` is not a valid UUID or names no worker, or `noWorktree` when the worker was spawned without worktree isolation (as `git_ship_preflight` rejects them). A worker that exists and has never shipped is not an error: its range starts at its `worktree_created` row (or `0`). An unreadable event log or a task panic rejects with a plain string (it is never papered over with an empty record).

**Example:**

```typescript
const context = await invoke("ship_context", { workerId });
if (context.turns.length === 0) {
  // emptyRecordMessage(context) — render one of two honest messages,
  // depending on context.hasUncapturedWebviewActivity.
}
```

**Emits:** nothing.

---

### `worker_changes`

Read-only: the files that differ between a worker's worktree and the commit it began at (`baseCommit` in [`list_workers`](#list_workers)). It holds everything that differs from that commit, whoever changed it: committed, staged, unstaged and untracked files, and also what came into the worktree by a merge or a rebase. It answers for a worker that has ended as long as its worktree is still there. Emits no events.

Nothing in the repository is obeyed, and git writes into a directory of the read's own. In the repository no more than the time of an object or of a pack can change, and its content does not. [Reading A Worktree](architecture.md#reading-a-worktree) says what the read promises and what it does not cover.

**Parameters:**

| Name       | Type     | Required | Description |
|------------|----------|----------|-------------|
| `workerId` | `string` | Yes      | UUID of the worker |

**Returns:** `WorkerChanges`

| Field        | Type             | Description |
|--------------|------------------|-------------|
| `baseCommit` | `string`         | The commit the worktree began at |
| `headCommit` | `string \| null` | The commit it is at now; `null` on a branch that has none |
| `files`      | `ChangedFile[]`  | By path, at most 2000 |
| `notCompared` | `NotCompared[]` | What may differ and was not looked at, by path, at most 2000: `{ path, why }`. It names each submodule whose folder is not empty, with `why` `A Submodule, With A History Of Its Own`, and on Windows each file of the base or the index whose name Windows does not have, as one that is not UTF-8, with `why` `Its Name Is Not Possible On Windows` (in the `path` of these, `U+FFFD` stands for what is not UTF-8). With `why` `It Is Too Large To Be Compared Here` it names each tracked file of about 256 MiB or more, but only when git had to convert the line ends of one of them to compare it (`core.autocrlf`, a `text` attribute): it needs the whole file in memory for that, and may not have so much. With `why` `Its Content Is Not On This Machine` it names a folder for which a sparse index has one entry and whose tree is missing: nobody can say which files the index has there, so none of the base's is listed as deleted or as a `previousPath`. A file that is on the disk there is listed as `untracked`, one of the base as `modified` also when its text is as it was, unless an ignore file names it |
| `truncated`  | `boolean`        | `true` when more files differ, or may differ, than are listed: there were more than 2000 of either list, git's listing went over 4 MiB, the untracked files could not be listed in 15 s (or in half of the time that was left, when that is less), or a directory could not be read, or git is Git for Windows before 2.55, which is not asked for untracked files |
| `whyTruncated` | `string \| null` | Words for a person, when there is something they can do about it: `New Files Are Only Listed With Git 2.55 Or Newer` with a Git for Windows before that. `null` otherwise, also when `truncated` is `true` for another reason |

**`ChangedFile` object:**

| Field          | Type             | Description |
|----------------|------------------|-------------|
| `path`         | `string`         | Path in the worktree, with `/` between its parts |
| `previousPath` | `string \| null` | Its path at the base, for a renamed file |
| `status`       | `string`         | `"added"`, `"modified"`, `"deleted"` or `"renamed"`. A new file at a path whose old file was renamed is `"added"`. A file that only left the index (`git rm --cached`) is `"modified"` with `untracked`, also when its text is as it was, and `"deleted"` when an ignore file names it: ignored files are not looked at |
| `insertions`, `deletions` | `number \| null` | Lines. `null` means **not counted**, never none: as for a binary or withheld file, for one that the base has and the index does not, for the untracked files past the 32 MiB that are read for one list, and for every file that git knows when it gave up over one that is too large for it, or took too long |
| `binary`       | `boolean`        | Whether the file is no text |
| `untracked`    | `boolean`        | Not in the index: git does not know the file yet or any more, or it stands in the place of a submodule |
| `withheld`     | `string \| null` | Why its content is not shown; `null` when [`worker_file_diff`](#worker_file_diff) can be asked for it |

**`withheld`** is one of:

| Reason | The file |
|--------|----------|
| `Looks Like A Credential` | has a name that Ship refuses (see `SkippedFile` under [`git_ship_preflight`](#git_ship_preflight)), now or at the base. A deleted one is withheld too |
| `Larger Than 5 MB` | is over 5 MiB, now or at the base |
| `Swarm Configuration File` | is an untracked `.claude/settings.json` |
| `Nested Git Repository` | is an untracked directory with a repository of its own (its `path` ends in `/`) |
| `A Submodule, With A History Of Its Own` | is a submodule, listed when the index has another commit for it than the base, when one of the two does not have it, when it is unmerged, or when its folder is gone (but for one that a sparse checkout leaves out). Its folder is not looked into: see `notCompared` |
| `Kept By A Git Filter, Which Is Not Run Here` | has a `filter` attribute, as with Git LFS |
| `Behind A Link, Which Is Not Followed` | is below a directory that is a symbolic link or a junction. A file that was moved away from there is listed as deleted and as new, not as renamed |
| `It Could Not Be Read` | is there and could not be looked at or opened, by itself or because of its directory. Git takes a file it cannot look at for deleted, so its `status` can say that. It is never the `previousPath` of another file, because nobody can know that |
| `Its Content Is Not On This Machine` | is one that a sparse checkout leaves out, and the object that the index has for it is missing, as in a partial clone; nothing is fetched |
| `Its Name Cannot Be Shown Exactly` | has a name that is not UTF-8 |
| `Too Many Files Changed To Rule Out A Renamed Credential` | is new, and could be a renamed credential: one was deleted and git did not compare it with every new file, because there are too many or because it took more than half of the time that was left, or git's listing was cut |
| `Could Be A Credential From Behind A Link` | is new, and a credential of the base is behind a link now, where git does not look: this could be it |

**What an empty `files` does not say.** Whether the folder of a submodule is at the commit that the index has for it is not known, because only the submodule's own repository could say it, and that can be on another machine: `notCompared` names these. Ignored files are not looked at. A tracked file or a submodule that is not on the disk because it is marked "skip worktree", or because the patterns of a sparse checkout leave it out (git 2.41 or newer says so), is taken for what the index has for it: it is listed when that differs from the base, and its patch shows that; otherwise it counts as unchanged. When a sparse index has one entry for its whole folder and the tree of that is missing, `notCompared` names the folder instead. A file that was rewritten with the same length and given its old modification time counts as unchanged, as it does for `git status`. What is told of a file is what it was at some moment of the read. A read that could not be finished is never an empty list: it is an error, or `truncated` is `true`.

**Errors:** plain strings.

| Error | When |
|-------|------|
| ``Worker `<uuid>` Not Found`` | Neither the registry nor the log knows the worker |
| `This Thread Has No Worktree Of Its Own, So There Is Nothing To Compare.` | It was spawned without isolation |
| `This Thread's Worktree Is Gone, So Its Files Cannot Be Compared.` | The folder was removed |
| One of the [refusals](#a-worktree-that-swarm-runs-no-git-in) | The worktree no longer belongs to the repository it was made from, or that is not at its path |
| `This Thread's Folder Is No Longer A Git Worktree, So Its Files Cannot Be Compared.` | The folder is there and git does not know it as the top of a worktree |
| `The Commit This Thread Began At Is No Longer In The Repository, So Its Files Cannot Be Compared.` | The base commit is gone |
| `Some Of This Thread's First Files Are Not On This Machine, So Its Files Cannot Be Compared.` | An object of the base is missing, as in a partial clone; nothing is fetched |
| `This Thread's Repository Stands For Too Many Files, So They Cannot Be Compared.` | The names in the index or in the base, with what git keeps beside each, are over 512 MiB together (about four million files), or the names in the index that the base does not have are over 256 MiB together, with about 160 bytes counted beside each (some 1.2 million files). A few small objects of a repository can stand for that many, so they are counted before git has to hold them |
| `Too Many Reads Are Running. Try Again.` | Two comparisons were running and neither ended within 15 s |
| ``Git Error: `git <command>` Timed Out After <n>s`` | The comparison did not end within 60 s, or git did not say within 15 s where the repository is |
| `Git Error: ...`, `IO Error: ...` | Git or the disk failed otherwise, git needed more than 4 GiB of memory, or the index is one that is not read: it is damaged, a link or over 512 MiB, is split and has an entry for a whole folder, which git does not write, or names a file outside the worktree or in a way that git does not write (`d//f`). A base commit with such a name is not compared either |

**Example:**

```typescript
const changes = await invoke("worker_changes", { workerId });
for (const file of changes.files) {
  if (file.withheld === null) {
    const { patch } = await invoke("worker_file_diff", { workerId, path: file.path });
  }
}
```

---

### `worker_file_diff`

Read-only: the patch of one file that [`worker_changes`](#worker_changes) lists, made in the same way. Emits no events.

**Parameters:**

| Name       | Type     | Required | Description |
|------------|----------|----------|-------------|
| `workerId` | `string` | Yes      | UUID of the worker |
| `path`     | `string` | Yes      | The file's `path` exactly as the list has it. It is compared with what git found and never opened as given, so another spelling, an absolute path or one with `..` finds nothing |

**Returns:** `FileDiff`

| Field       | Type      | Description |
|-------------|-----------|-------------|
| `patch`     | `string`  | Git's unified patch of the one file, with three lines of context; bytes that are not UTF-8 are replaced. For a binary file it says only that the two differ, and for a symbolic link it shows where the link points |
| `truncated` | `boolean` | Whether the patch goes on: it is cut after a line, at 1 MiB or 20,000 lines |

**Errors:** those of `worker_changes`, and:

| Error | When |
|-------|------|
| `This File Does Not Differ From Where The Thread Began.` | The list has no such path, and names no folder above it |
| `Not Shown: <reason>.` | The file is withheld, with a reason of the table above, or it is in a folder that is, as everything in a `Nested Git Repository` is, or `notCompared` names the path or a folder above it |
| `Not Shown: Not Every File Could Be Listed, And This One Was Not Found.` | The path was not found, and the listing is `truncated` |
| `Not Shown: It Is No Longer A File Of This Worktree.` | What stands at the path now is no file that can be opened |

---

## Session Commands

Sessions are named groups of workers. The set lives in memory and is saved to `<data-dir>/sessions.json` after every mutation (`session::persist`). Restored sessions start with an empty `workerIds`, because no worker outlives the process. Unlike the event log, this save is best effort: a failed write (or a panicked save task) is logged and reported as an ephemeral error-level `system_log` event (target `swarm_core::session`, message starting "Sessions Could Not Be Saved — Changes Will Be Lost On Restart:"), and never turns an already-applied, already-emitted mutation into an error.

At startup a file that is not a JSON object with a `sessions` array is moved to `sessions.json.corrupt-<unix ms>` and the app starts with no sessions; a single entry that does not parse is skipped, after the whole file is copied to a name of the same form; a file that cannot be read stays as it is, and saves are refused until it can be. Each case leaves an error-level [startup notice](#startup_notices) (target `swarm_core::session`) that names the kept file or the error, which `pullStartupNotices` shows on the Logs page and as a toast.

### `create_session`

Creates a new session with the given name and configuration.

**Parameters:**

| Name           | Type     | Required | Description                        |
|----------------|----------|----------|-------------------------------------|
| `name`         | `string` | Yes      | Human-readable session name        |
| `config`       | `object` | Yes      | Arbitrary JSON configuration       |
| `originWorker` | `string` | No       | UUID of the causer. `None` in practice today -- no caller passes it yet (session CRUD is exclusively user-initiated in the shipped app). |
| `causeSeq`     | `number` | No       | `seq` this action is reacting to.  |

**Returns:** `Session`

**`Session` object:**

| Field       | Type            | Description                        |
|-------------|------------------|------------------------------------|
| `id`        | `string` (UUID) | Unique session identifier          |
| `name`      | `string`        | Session name                       |
| `workerIds` | `string[]`      | UUIDs of workers in this session   |
| `createdAt` | `number`        | Unix timestamp (seconds)           |
| `config`    | `object`        | Arbitrary JSON configuration       |

**Errors:**

| Error (string)                 | Condition                                   |
|--------------------------------|----------------------------------------------|
| ``Invalid UUID "<id>": ...``    | `originWorker` is not a valid UUID string    |

**Example:**

```typescript
const session = await invoke("create_session", {
  name: "Research Session",
  config: { label: "research", maxTokens: 4096 },
});
console.log("Created session:", session.id);
```

**Emits:** `session_created` envelope on `swarm://events` with payload `{ sessionId, name }`.

**Side effect:** saves the session set to `sessions.json` (best effort, see [Session Commands](#session-commands)).

---

### `delete_session`

Deletes a session by ID.

**Parameters:**

| Name           | Type     | Required | Description              |
|----------------|----------|----------|--------------------------|
| `id`           | `string` | Yes      | UUID of the session      |
| `originWorker` | `string` | No       | UUID of the causer. `None` in practice today, same as `create_session`. |
| `causeSeq`     | `number` | No       | `seq` this action is reacting to. |

**Returns:** `void`

**Errors:**

| Error (string)                 | Condition                        |
|--------------------------------|----------------------------------|
| ``Invalid UUID "<id>": ...``    | `id` or `originWorker` is not a valid UUID string |
| ``Session `<id>` Not Found``   | No session with the given ID     |

**Example:**

```typescript
await invoke("delete_session", { id: session.id });
```

**Emits:** `session_deleted` envelope on `swarm://events` with payload `{ sessionId }`.

**Side effect:** saves the remaining sessions to `sessions.json`.

---

### `list_sessions`

Returns a list of all active sessions.

**Parameters:** None

**Returns:** `Session[]`

**Example:**

```typescript
const sessions = await invoke("list_sessions");
```

---

### `get_session`

Gets a single session by ID.

**Parameters:**

| Name | Type     | Required | Description              |
|------|----------|----------|--------------------------|
| `id` | `string` | Yes      | UUID of the session      |

**Returns:** `Session`

**Errors:**

| Error (string)                 | Condition                        |
|--------------------------------|----------------------------------|
| ``Invalid UUID "<id>": ...``    | `id` is not a valid UUID string  |
| ``Session `<id>` Not Found``   | No session with the given ID     |

**Example:**

```typescript
const session = await invoke("get_session", { id: "550e8400-..." });
```

**Wiring:** no frontend caller, and the desktop webview is not granted it; the app lists sessions with `list_sessions`. A `swarmd` client can call it (see [Built, Not Wired](#built-not-wired)).

---

### `session_add_worker`

Registers a worker against a session's `workerIds` list.

**Parameters:**

| Name           | Type     | Required | Description                        |
|----------------|----------|----------|-------------------------------------|
| `sessionId`    | `string` | Yes      | UUID of the target session          |
| `workerId`     | `string` | Yes      | UUID of the worker to add           |
| `originWorker` | `string` | No       | UUID of the causer                  |
| `causeSeq`     | `number` | No       | `seq` this action is reacting to    |

**Returns:** `void`

**Errors:**

| Error (string)                 | Condition                                |
|--------------------------------|-------------------------------------------|
| ``Invalid UUID "<id>": ...``    | `sessionId`, `workerId` or `originWorker` is not a valid UUID |
| ``Session `<id>` Not Found``   | No session with the given ID exists       |

**Example:**

```typescript
await invoke("session_add_worker", {
  sessionId: session.id,
  workerId,
});
```

The worker is not checked against the worker registry; the session just records the id. Re-adding a current member is a no-op: it emits nothing and saves nothing.

**Emits:** `session_worker_added` envelope with payload `{ sessionId, workerId }`, only when membership actually changed (carrying `originWorker`/`causeSeq` when given).

**Side effect:** saves the updated session list to `sessions.json`.

---

### `session_remove_worker`

Removes a worker from a session's `workerIds`. The app calls it when a member worker goes away, so the list does not grow forever. Removing a worker that is not a member still succeeds and still emits, so a listener that believes the worker is a member converges either way; only a missing session errors.

**Parameters:**

| Name           | Type     | Required | Description                        |
|----------------|----------|----------|-------------------------------------|
| `sessionId`    | `string` | Yes      | UUID of the session                 |
| `workerId`     | `string` | Yes      | UUID of the worker to remove        |
| `originWorker` | `string` | No       | UUID of the causer                  |
| `causeSeq`     | `number` | No       | `seq` this action is reacting to    |

**Returns:** `void`

**Errors:** as [`session_add_worker`](#session_add_worker).

**Emits:** `session_worker_removed` envelope with payload `{ sessionId, workerId }`.

**Side effect:** saves the updated session list to `sessions.json`.

---

## Agent Commands

Two kinds of AI conversation exist side by side:

- **Provider agents** (Claude Code and Codex): the backend spawns the provider's CLI (`claude -p --input-format stream-json`, `codex app-server`) next to a PTY worker, drives it over piped stdio and normalizes its protocol into the `agent_*` events. `agent_spawn`, `agent_send_turn`, `agent_cancel`, `agent_shutdown`, `agent_probe`, `agent_permission_respond`, `set_agent_concurrency` and `list_agent_sessions` serve these. Adapters are chosen by provider id in one place (`with_adapter!` in `commands/agent.rs`); the commands that act on a live session (`agent_send_turn`, `agent_cancel`, `agent_permission_respond`, `agent_shutdown`) reach it through the `AgentSessionRegistry`, keyed by worker id.
- **The webview chat** (`src/lib/anthropic.ts`): `@anthropic-ai/sdk` streams directly from the webview to the Anthropic API, and its machine-acting tools call the commands in this document. The backend only learns of a turn through `agent_turn_started`.

Provider ids on the wire are `snake_case`: `claude_code` and `codex` have adapters; `open_code`, `gemini` and `webview_anthropic` are reserved names that parse but have none (`Provider Not Supported By The Backend: <name>.`); any other string fails argument parsing.

### `agent_turn_started`

A narrow intake for the webview chat path. `runTurn` in `src/lib/ai-chat.ts` calls it once per turn, before the first streaming round, and keeps the returned seq in the turn's `ToolProvenance`. Every tool-driven side effect the turn runs afterwards (`spawn_worker`, `kill_worker`, `worker_input`, `write_file`) cites that seq as its `causeSeq`.

This is how the "the engine records provenance, it never infers it" invariant holds for AI turns: the frontend cannot cite a cause that does not exist in the log, so this command makes one exist deterministically, with no polling and no timeout-bound `waitFor` correlation. It waits for the writer's acknowledgement (`EventSink::emit_awaiting_seq`) for at most 5 seconds.

**Parameters:**

| Name        | Type     | Required | Description                                     |
|-------------|----------|----------|--------------------------------------------------|
| `workerId`  | `string` | Yes      | UUID of the worker whose chat panel started this turn |
| `model`     | `string` | Yes      | Model identifier for this turn                  |
| `requestId` | `string` | Yes      | Client-generated correlation ID (the chat item id) |

**Returns:** `number` -- the `seq` the writer assigned the `agent_turn_started` event, which is a persisted seq by construction.

**Errors:**

| Error (string)                  | Condition                                  |
|---------------------------------|---------------------------------------------|
| ``Invalid UUID "<id>": ...``    | `workerId` is not a valid UUID string      |
| `Event Writer Unavailable.`     | The acknowledgement channel closed without a seq: the engine is shutting down, the writer thread is gone, or the event could not be saved ([Failing Closed](#failing-closed)) |
| `Agent Turn Started Timed Out.` | No acknowledgement within 5 seconds        |

**Example:**

```typescript
// The raw IPC calls behind runTurn (src/lib/ai-chat.ts), which goes through agentTurnStarted in src/lib/tauri.ts, before round 0:
const turnSeq = await invoke<number>("agent_turn_started", {
  workerId,
  model: modelId,
  requestId: itemId,
});
// runTurn keeps the seq in the turn's ToolProvenance; every tool call cites it as causeSeq:
await invoke("worker_input", {
  id: workerId,
  data: "pnpm build\r",
  source: "tool",
  originWorker: workerId,
  causeSeq: turnSeq,
});
```

**Emits:** `agent_turn_started` envelope with payload `{ workerId, model, requestId }`. Unattributed (`originWorker`/`causeSeq` both absent): the turn's own start is caused by a human, like every other user-initiated action.

---

### `agent_spawn`

Spawns a worker through the same path as [`spawn_worker`](#spawn_worker) (`do_spawn_worker`, worktree isolation included) and attaches a provider session to it in one call. The PTY worker and the agent session are independent resources that share only the worker id and the working directory: the PTY keeps backing the plain terminal view, while the session drives the AI conversation through [`agent_send_turn`](#agent_send_turn). The provider is refused before any side effect when it has no adapter.

**Parameters:**

| Name        | Type                                    | Required | Description |
|-------------|------------------------------------------|----------|--------------|
| `config`    | `WorkerConfig`                           | Yes      | Same shape [`spawn_worker`](#spawn_worker) takes. For an isolated worker the session runs in the new worktree, not in `cwd`. A config without a worktree and with no `cwd`, or a blank one, stands in the home folder of the user that runs the server, the shell and the session alike; it is resolved before anything is spawned. A `cwd` that is named must be absolute and an existing directory, or the session fails to attach (below) |
| `provider`  | `string`                                 | Yes      | `"claude_code"` or `"codex"` |
| `model`     | `string`                                 | No       | Model alias or id; omitted defers to the adapter's default |
| `trustTier` | `"restricted" \| "standard" \| "write_enabled"` | No | Spawn-time trust dial, the same three tokens for both providers, mapped onto each one's own mechanism (below). Omitted means `"standard"`; any other string fails the spawn closed, so a provider's raw mode names (`bypassPermissions`, `acceptEdits`) and Codex's `never` / `danger-full-access` cannot be requested |
| `originWorker` | `string` | No | Causal attribution, same convention as `spawn_worker` |
| `causeSeq`     | `number` | No | Causal attribution, same convention as `spawn_worker` |

**Trust tiers:**

| Tier | Claude Code | Codex |
|---|---|---|
| `restricted` | `--restricted`, `--permission-mode dontAsk`, the writing tools (`Write`, `Edit`, `NotebookEdit`, the worktree tools including `Agent(isolation:*)`, `DesignSync`), the outbound ones (`WebSearch`, `PushNotification`), the ones that reach other sessions (`SendMessage`, `ListAgents`) and `ScheduleWakeup` on the deny list: read-only exploration | `untrusted` approvals + `read-only` sandbox |
| `standard` | `--permission-mode manual`: reads run, anything needing approval is asked of the human, the worktree tools (including `Agent(isolation:*)`), the ones that reach other sessions (`SendMessage`, `ListAgents`) or start later turns (`ScheduleWakeup`, `Monitor`) and a few destructive Bash patterns denied (the patterns are a convenience fence; the human is the gate) | `untrusted` approvals + `workspace-write` sandbox |
| `write_enabled` | `--permission-mode acceptEdits`: edits and the commands `mkdir`, `touch`, `rm`, `rmdir`, `cp` and `sed` in the working directory run unasked (so do PowerShell's `Set-Content`, `Add-Content`, `Clear-Content` and `Remove-Item` where that tool is on); other commands, `mv` included from Claude Code 2.1.340, are asked; the same denials apply | `on-request` approvals + `workspace-write` sandbox |

**In the home folder nothing is written without a question.** This holds for a session whose folder is the home folder of the user that runs the server, or contains it (a drive root, `/`, `/home`), named or not. On Windows that is the profile folder (`USERPROFILE`): a `HOME` that names another folder, as for Git Bash, is not looked at, and that other folder is one like any other. The two are compared as they are on disk, so a link, a junction, another case, an 8.3 name or a share of the same drive is the same folder; one that cannot be read, or that is relative, counts as one that contains it. There `write_enabled` is refused for both providers (below), never lowered, and `standard` runs Codex with `untrusted` approvals and the `read-only` sandbox, so each patch and command is asked about, and on Linux and macOS one that has to write is asked about again before it runs outside the sandbox. The session's `trustTier` stays `"standard"`. A worktree and a folder below the home folder are not touched by it; a repository whose root is the home folder is, unless the worker gets a worktree.

**What Codex asks about.** Under `untrusted` (`restricted` and `standard`) each command and each patch is asked about, in every folder. No command gets a terminal there (`unified_exec_tty = false` in the worker's `config.toml`), because what the model types into one later would not be asked about; a program that needs one cannot be used, and a long-running command goes on without. Under `on-request` (`write_enabled`) commands keep their terminals. There, on Linux and macOS, commands in the sandbox and patches in the folder run unasked, and one that wants out of the sandbox is asked about, as is each text that is typed into it later (`write_stdin_approval = true` in that `config.toml`; Codex has it on by itself only from 0.158.0). On Windows Codex has no sandbox (that `config.toml` names none): it asks about each command and each patch in every tier, an allowed command can write anywhere, and under `write_enabled` nobody is asked about what is typed into it later.

**A repository's `.codex/` is not loaded**, in any tier. Codex trusts the project of a `thread/start` that names its folder, so Swarm names none, starts the server in the folder and refuses a session whose thread works in another one ("Codex Works In ... And Not In ..."). On Windows that is what a Codex installed through npm does in a network folder (`\\server\share`), where `cmd.exe` cannot stand: give the folder a drive letter.

Permission gating never rests on `allowedTools` (it widens what runs unasked rather than narrowing it).

Standard and Write-Enabled Claude Code sessions receive the working directory's `AGENTS.md` and `CLAUDE.md` (each cut at 32 KiB) appended to the system prompt; Restricted sessions do not.

**Returns:** `string` -- the UUID of the new worker. The session's `sessionKey`, resolved model and capabilities arrive in the `agent_session_started` event, not in this result.

**Errors:** arguments that do not parse (a malformed `config`, a `provider` outside the snake_case provider ids, a `trustTier` that is neither a string nor `null`) reject with the plain string `Invalid Arguments: ...` before anything is spawned. Every later failure rejects with an object `{ workerId: string | null, message: string }`.

| `workerId` | `message` | Condition |
|---|---|---|
| `null` | `Provider Not Supported By The Backend: <name>.` | `provider` is a reserved name with no adapter. Nothing was spawned |
| `null` | ``Invalid UUID "<id>": ...`` | `originWorker` is not a valid UUID. Nothing was spawned |
| `null` | `No Folder Was Named, And The Home Folder Could Not Be Resolved: ...`, `... And The Home Folder Is Not An Absolute, Existing One: "..."` or `... And The Name Of The Home Folder Is Not Text: "..."` | The config gets no worktree and names no `cwd`, and there is no home folder that an agent can stand in. Nothing was spawned |
| `null` | `Permission Denied: Write-Enabled Changes Files Without Asking, So It Is Refused In The Home Folder. Choose Another Folder, Or The Standard Or Restricted Tier.`; for another folder `... Refused In "<cwd>", Which Contains The Home Folder. ...` or `... Which Could Not Be Compared With The Home Folder (<why>). ...` | `trustTier` is `"write_enabled"`, and the config gets no worktree and names the home folder, one around it, one that cannot be read, or none. Nothing was spawned |
| `null` | the `spawn_worker` error text | The PTY worker spawn itself failed (registry full, worktree creation failed, ...) |
| `null` | ``Worker `<id>` Not Found`` | The worker was killed before its session's attach, so no session started and no worker remains |
| `null` | ``Worker `<id>` Is Closing`` | A [`kill_worker`](#kill_worker) began before or during the attach. A handshake still running is abandoned at once and its CLI killed, with no `agent_session_started`; a session whose handshake finished as the kill began is shut down (its `agent_session_started` followed by `agent_session_exited`) before the kill proceeds. No worker remains |
| the new worker's id | the adapter's own error, verbatim | The session failed to attach (binary missing, `Agent Session Needs An Absolute, Existing Working Directory (Got "...")`, handshake timeout, an unknown `trustTier`, a Codex that states a version older than 0.154.0 or none (`Swarm Needs Codex 0.154.0 Or Newer. ...`, before it hears of a thread), Codex applying a policy more permissive than requested or working in another folder, ...). **The PTY worker still exists and is usable as a plain terminal**; it is not rolled back |

**Emits:** `worker_spawned` (and `worktree_created` if isolated) from the underlying spawn, then `agent_session_started` once the adapter's `spawn()` resolves (never for a handshake a kill abandoned). `payload.capabilities` tells the frontend what the session can honestly do (see [`agent_permission_respond`](#agent_permission_respond) and [`agent_cancel`](#agent_cancel)).

---

### `agent_send_turn`

Sends one message to `workerId`'s attached session. The message is written down first, as an `agent_turn_requested` event, and queued on the `AgentScheduler` only once that row is on disk; the scheduler gates concurrent turns across every session ([`set_agent_concurrency`](#set_agent_concurrency)). It resolves once the message is in the log and in the queue, not once its turn starts or completes. The transcript renders from the live `agent_*` stream: `agent_turn_dispatched` says that the message is handed to the provider and names its turn, and one `agent_turn_settled` with the message's `requestId` ends it. Every event of that turn carries the message's `seq` as `causeSeq`.

**Parameters:**

| Name       | Type     | Required | Description |
|------------|----------|----------|--------------|
| `workerId` | `string` | Yes      | UUID of the worker whose attached session should receive this message |
| `prompt`   | `string` | Yes      | The message. It goes to the provider as it was typed; the log keeps it redacted and cut (see [Persistence Policy](#persistence-policy)) |
| `clientRequestId` | `string` | No | The caller's own id for the message, at most 128 bytes. The `agent_turn_requested` event repeats it, so a client finds its own message among those of other clients |

**Returns:** `{ requestId: string, seq: number }` -- the message's id, made by the server, and the seq of its `agent_turn_requested`.

**Errors:** nothing is sent to the provider for any of them. The last three can leave the message in the log, each time with its ending; the others record nothing.

| Error (string)                  | Condition |
|---------------------------------|-----------|
| ``Invalid UUID "<id>": ...``    | `workerId` is not a valid UUID string |
| `The Client Request Id Is Too Long.` | `clientRequestId` is longer than 128 bytes |
| ``Worker `<id>` Not Found``     | `workerId` has no attached agent session (the PTY worker may still exist) |
| `AI Queue Full (256 Capacity)`  | The scheduler's bounded queue (`AGENT_TURN_QUEUE_CAPACITY`) is full. The place is taken before the message is written down |
| `Event Log: The Message Could Not Be Recorded, So It Was Not Sent` | The log cannot take the row |
| ``Worker `<id>` Is Closing``    | A [`kill_worker`](#kill_worker) for this worker is in progress, or the app is closing. One that begins while the message is on its way to a slow log gives it 250 ms more; a row that lands later is followed by its ending |
| `Event Log: The Log Took Too Long, So The Message Was Not Sent` | The row was not on disk within 5 s. Should it land after all, its ending follows it |
| `Channel Closed: ...`           | The scheduler has stopped (the server is going away) after the row was written. The message's ending is written too |

Messages to one worker are written down and queued in the same order, whichever clients send them. A caller that disconnects before the reply stops nothing: the message is still queued, or ended. The scheduler runs at most one turn per worker at a time, so a second message for a busy worker waits in the queue instead of reaching the session. A message that never becomes a turn is ended too; [Receipts](#receipts) lists how.

---

### `agent_cancel`

Cancels `workerId`'s in-flight turn. `turnId` comes from the turn's `agent_turn_dispatched`, the first of its events, or from [`list_agent_sessions`](#list_agent_sessions). A message that still waits in the queue has no turn yet, so nothing can cancel it alone; [`agent_shutdown`](#agent_shutdown) and [`kill_worker`](#kill_worker) end those that wait. Both adapters report `cancelGranularity: "graceful"`: the provider's own in-band cancel stops the turn and **keeps the session**.

- **Claude Code** sends an `interrupt` control request and withdraws the turn's pending permission asks. The CLI aborts the turn and writes its result, which settles as `agent_turn_settled { status: "error", error: "Turn Cancelled", cancelled: true }`. Only if the CLI does not acknowledge within 5 s, or the turn does not settle within 10 s after that, is the process killed (a synthesized settlement and `agent_session_exited` follow).
- **Codex** sends `turn/interrupt`; the turn settles with the `interrupted` status as an `error` settlement and the thread stays open. A refused interrupt races a turn finishing on its own, so the turn still gets 10 s to settle; only a turn that never settles, or an unanswered interrupt, shuts the session down.

A stale, already-settled or already-cancelling `turnId` is a benign no-op.

**Parameters:**

| Name       | Type     | Required | Description |
|------------|----------|----------|--------------|
| `workerId` | `string` | Yes      | UUID of the worker whose session should cancel |
| `turnId`   | `string` | Yes      | The turn to cancel |

**Returns:** `void`

**Errors:** an invalid UUID, ``Worker `<id>` Not Found`` when `workerId` has no attached agent session (the PTY worker may still exist), or ``Worker `<id>` Is Closing`` while a [`kill_worker`](#kill_worker) for it is in progress (the kill's session shutdown settles the turn).

**Emits:** nothing for a stale, settled or already-cancelling `turnId`. For an in-flight turn, each of its open questions ends with an `agent_permission_resolved`, and that turn's one `agent_turn_settled` follows. Claude Code's questions are withdrawn at once (`by: "turn_cancelled"`, unless an answer was already being written); Codex's end with the turn, as `"turn_cancelled"` when the cancel stopped it and as `"turn_ended"` when it finished first. The settle says `status: "error"` and `cancelled: true` when the cancel stopped it, or the turn's own status (`"ok"`) when it finished before the interrupt landed. `agent_session_exited` follows only if the session itself had to be torn down.

---

### `agent_shutdown`

Shuts down `workerId`'s attached agent session (idempotent), removes it from the registry and ends the messages that wait for it. A [`kill_worker`](#kill_worker) racing it waits for this shutdown to finish before it touches the worker. An idle Claude Code session closes stdin and lets the CLI exit (its process tree is killed after a 3 s grace); a busy one has its tree killed at once. A Codex session closes stdin too, and its tree is killed after a 1 s grace. What a CLI that was killed still ran ends with it, commands in Git Bash included; so does what a Codex that was in a turn, or had a command running, still ran. Two get away: a Unix program with a session of its own (`setsid`), and on Windows what another service starts on request, as WMI does. (Windows refuses a program that asks to break away from its job, so it may not start.) What an idle CLI that exited by itself left running runs on, such as an editor that a command detached; on Unix a Codex takes along all but a program with a session of its own. A [`kill_worker`](#kill_worker) ends what an idle CLI left, too, unless the session was already over. Does **not** kill the PTY worker; [`kill_worker`](#kill_worker) does the reverse and also tears down any attached session. A worker with no attached session is a benign no-op.

**Parameters:**

| Name       | Type     | Required | Description |
|------------|----------|----------|--------------|
| `workerId` | `string` | Yes      | UUID of the worker whose session should shut down |

**Returns:** `void`

**Errors:** an invalid UUID only.

**Emits:** `agent_session_exited`, preceded by an `agent_permission_resolved` (`by: "session_closed"`) for each open question and by the `agent_turn_settled` of a turn in flight: synthesized (`status: "error"`, `costUsd` and `usage` `null`, `cancelled: true`), or as the provider reported it if it finished the turn before it was dead. Each message that waited gets an `agent_turn_settled` (`cancelled: true`, `The Session Was Stopped Before This Message Was Sent`).

**Wiring:** no frontend caller, and the desktop webview is not granted it; `kill_worker` shuts a session's agent down. A `swarmd` client can call it (see [Built, Not Wired](#built-not-wired)).

---

### `agent_probe`

Checks whether `provider`'s CLI is installed, new enough and signed in, without starting a session. Claude Code: a throwaway `initialize` handshake in a fresh private directory under the temp directory, bounded by 15 s, requiring `claude` 2.1.318 or newer (a CLI whose version is missing or unreadable is refused too). Codex: `codex --version` and `codex login status -c cli_auth_credentials_store=file`, each bounded by 5 s, and beside them a throwaway `codex app-server` in a private `CODEX_HOME` of its own (no login in it, no project, deleted afterwards), which answers `initialize` within 15 s. The version in that answer has to be 0.154.0 or newer, and one that is missing or unreadable is refused; it comes from the program that would run the session, which `codex --version` need not be, and it is the `version` that is reported. The login check looks at the file login (`auth.json`) and `CODEX_ACCESS_TOKEN` only, because a worker's private `CODEX_HOME` cannot read an OS-keyring login; when it finds none, a plain `codex login status`, bounded by another 5 s, tells a keyring login from no login. Never reports a credential.

**Parameters:**

| Name       | Type     | Required | Description |
|------------|----------|----------|--------------|
| `provider` | `string` | No       | `"claude_code"` or `"codex"`. Omitted (or `null`) means `"claude_code"`, so the argument-less `{}` call stays valid |

**Returns:** `ProbeReport`

```typescript
{ available: boolean; version: string | null; detail: string | null }
```

An unusable provider is reported with `available: false` and a `detail` (and its `version` when the CLI answered one, `null` otherwise), never as an error; `detail` is human-readable (`Claude Code CLI Not Found On PATH: ...` (also when no absolute `PATH` entry holds the binary), `Claude Code 2.1.318 Or Newer Required`, `Swarm Needs Codex 0.154.0 Or Newer. The Codex It Found Is ...` (or `Does Not Say Its Version`, with how to update it), `Codex Did Not Start: ...`, `Claude Code CLI Not Signed In`, `Not Signed In — Run \`codex login\` In A Terminal`, `Signed In Through The OS Keyring, Which Workers Cannot Read — ...` (Codex, with the config change that fixes it), `... Probe Timed Out`). The Claude Code probe removes its directory afterwards and loads no settings file. A usable provider reports the sign-in as it observed it (Claude Code: `Signed In (<the CLI's own plan name>)`, `Signed In`, `Using An API Key (<source>)`, `Signed In With A Token (<source>)` or `Signed In Via <provider>`; Codex: its own `login status` line, or `Sign-In State Unknown: ...` when that status call cannot start, cannot be read or does not answer).

**Errors:** a provider with no adapter rejects with `Provider Not Supported By The Backend: <name>.`; an unknown provider string fails argument parsing.

---

### `agent_permission_respond`

Answers a pending [`agent_permission_request`](#type-tags) by `requestId`. **Both** adapters report `interactivePermissions: true`, and both are real round-trips:

- **Claude Code**: the session starts the CLI with `--permission-prompt-tool stdio`, so anything the trust tier neither allows nor denies arrives as a `can_use_tool` control request that blocks the CLI until this command answers it. An ask nobody answers within 10 minutes is denied, as is one flagged as needing the user's own interaction (such as `AskUserQuestion`), which is reported as a denial at once.
- **Codex**: the `item/commandExecution/requestApproval`, `item/fileChange/requestApproval` and `item/permissions/requestApproval` server requests are answered with a JSON-RPC response; every other server request gets `-32601`.

Not every `agent_permission_request` is a question. One with `suggestedDecision: "deny"` **reports a decision already made** (a deny-list hit, `dontAsk`, the redirection guard, or Swarm refusing an ask that needs the CLI's own dialog) and needs no answer; answering it applies nothing. Branch on `suggestedDecision`, and on `capabilities.interactivePermissions`, before offering Allow/Deny buttons.

**Parameters:**

| Name        | Type                    | Required | Description |
|-------------|--------------------------|----------|--------------|
| `workerId`  | `string`                 | Yes      | UUID of the worker whose session should answer |
| `requestId` | `string`                 | Yes      | The pending request's id, from `agent_permission_request.requestId` |
| `decision`  | `"allow" \| "deny"`      | Yes      | The human's (or a policy's) answer |
| `note`      | `string`                 | No       | What to tell the agent with a denial, at most 4,096 bytes once trimmed; a blank one counts as none. It is redacted before it is sent and before it is saved, because Claude Code repeats it in a tool result, which the log keeps. Codex takes none |

**Returns:** `{ applied: boolean }` -- `true` when this answer is the one the log records in the question's `agent_permission_resolved` (`by: "user"`), which happens once for each question. `false`, and no error, when the question was not open: it was answered (here or by another client), timed out, withdrawn, cut off with its turn or session, only ever a report, or never asked. A double click or a late answer therefore cannot fail.

**Errors:**

| Error (string) | Condition |
|---|---|
| ``Invalid UUID "<id>": ...`` | `workerId` is not a valid UUID string |
| `A Note Goes With A Denial Only.` | A `note` came with `"allow"` |
| `The Note Is Longer Than 4,096 Bytes.` | The trimmed `note` is too long |
| `AI Error: Codex Takes No Note With An Answer` | A `note` for a Codex session, whose protocol has no field for one. Nothing was sent |
| ``Worker `<id>` Not Found`` | `workerId` has no attached agent session (the PTY worker may still exist) |
| ``Worker `<id>` Is Closing`` | A [`kill_worker`](#kill_worker) for this worker is in progress |
| `IPC Error: ...` | The answer could not be written to the provider's stdin. The question is still open, and can be answered again, unless its turn or its session has ended |
| `IPC Error: The Answer Is Still On Its Way To Codex` | Codex did not take the answer within 10 s. It is not withdrawn: the question's `agent_permission_resolved` says how it ended |

**Emits:** `agent_permission_resolved` once the answer is written.

**Example:**

```typescript
const { applied } = await invoke<{ applied: boolean }>("agent_permission_respond", {
  workerId,
  requestId: "100", // from the agent_permission_request event
  decision: "deny",
  note: "Use The Staging Database Instead",
});
```

---

### `set_agent_concurrency`

Sets how many agent turns may execute at the same time. Validated, persisted to `swarm-config.json` as `agent_concurrency` (re-applied at startup), then applied to the live scheduler, in that order, so a failed write never leaves the scheduler enforcing a cap the file disagrees with. Overlapping calls are serialized: each holds the setting's lock across the write and the apply. Calls apply in the order they reach the setting's lock, and the file and the live cap always end on the same value. Each request runs as its own task, so two requests sent without waiting for the first reply can reach the lock in either order; wait for a reply before sending the next value to order them. The app's settings bridge does this: it keeps one `set_agent_concurrency` in flight, queues only the newest value requested meanwhile, and shows and acknowledges the replied cap rather than the requested one.

**Parameters:**

| Name    | Type     | Required | Description |
|---------|----------|----------|--------------|
| `limit` | `number` | Yes      | `1..=16` (`MIN_AGENT_CONCURRENCY..=MAX_AGENT_CONCURRENCY`) |

**Returns:** `number` -- the cap in force once this call has applied (read back from the scheduler under the lock).

**Errors:** ``Agent Concurrency Must Be Between 1 And 16, Got <n>.`` (nothing is persisted), or `Config Error: ...`.

---

### `list_agent_sessions`

Every live agent session, what each one is doing and what it is asking, and the turn slots. It answers from memory, so it is what a client reads after a cold attach, when no event is replayed to it (`src/lib/agent-attach.ts`).

**Returns:**

| Field | Type | Description |
|-------|------|--------------|
| `asOfSeq` | `number` | The log head read **before** the sessions were asked: each session is at least as new as the event with this seq. Apply events above it; an event at or below it may still arrive after this reply, because `swarmd` sends an `rpcResult` ahead of queued events. A session still being attached can be missing although its `agent_session_started` is at or below this seq, so a missing session is neither ended nor proof that none is starting: list again on the first event past this seq from a session you do not know |
| `turns` | `{ limit, running, queued }` | The concurrency cap, the turns holding a slot and the turns waiting. A reading, not a subscription |
| `sessions` | `AgentSessionSnapshot[]` | Oldest first. The fields of [`agent_session_started`](#type-tags), then `trustTier` (`"restricted"`, `"standard"`, `"write_enabled"`), `startedAtMs`, `turn` (`{ turnId, startedAtMs, cancelling }` or `null`) and `openPermissions` |

`model` follows a session-wide `agent_model_changed` and not one for a single turn. A session whose worker is being killed is not listed. One whose process has ended leaves the list once its adapter has seen the end of the provider's output, which another process that inherited its stdout can delay; until then it is listed with the turn and the questions it had, and no answer reaches the provider.

Each entry of `openPermissions` is a question [`agent_permission_respond`](#agent_permission_respond) can answer: `{ requestId, seq, turnId, toolUseId, tool, input, inputTruncated, message, askedAtMs, expiresAtMs }`. `toolUseId` is the call it is about, as its event names it (`null` for Codex, whose `input` has it as `itemId`). `expiresAtMs` is when Claude Code's session denies it unanswered; Codex waits for good (`null`). Two fields say that the entry is not the whole request:

- **`inputTruncated: true`**: `input` was cut to 64 KiB of JSON (small fields first, then as much of a string as fits), or `message` to its first 4 KiB. Allow runs the input the session holds, not this one, so read the event, which has both whole, before offering it: `events_since { afterSeq: seq - 1, limit: 1 }`.
- **`seq: null`**: the event is not in the log yet, or never will be (its write failed). Read the list again.

A Codex `fileChange` request has the whole patch in `input.changes`, which its event describes ([`agent_permission_request`](#type-tags)); a list that had to cut it leaves it out and says `inputTruncated`. Where the event has no `changes` either, nothing says what Allow would allow, so offer only Deny: do not look for the patch among the calls, whose ids can repeat.

**Errors:** none of its own.

---

## File System Commands

`read_file` and `write_file` are the Rust commands behind the `read_file` / `write_file` AI tools (`src/lib/tools.ts`, which ask the user first; see [Who Can Call What](#who-can-call-what)). They are **`Denied` over `swarmd`** (never reachable remotely) and, on the desktop, confined to fixed scopes by `FsScopes` in `crates/swarm-core/src/commands/fs.rs`. The webview's own `fs` plugin permission is a separate mechanism with no allow-list path scope: it reads, lists, stats and writes only what the user picks in an open or save dialog, minus a static deny scope that holds even inside a dialog grant: the app data directory (`$APPDATA/**`) and the usual credential stores (`~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.azure`, `~/.kube`, `~/.docker`, `~/.config/gh`, `~/.claude`, `~/.codex`, `~/.git-credentials`, `~/.netrc`, `~/.npmrc`, `~/.pypirc`, `~/.cargo/credentials.toml`, `~/.cargo/credentials`, `~/.config/gcloud`, `~/AppData/Roaming/GitHub CLI`, `~/AppData/Roaming/gcloud`) (`src-tauri/capabilities/default.json`).

**Scopes.** Every path must be absolute. Reads may touch the app data directory and the home directory; writes only the app data directory and `~/.swarm`.

**How a path is checked.** The path is normalized lexically (`.` and `..` resolved without touching disk), then canonicalized against the real filesystem, and the scope and deny checks run on the real path:

- A read canonicalizes the file itself. A write canonicalizes the parent directory and, when the target already exists (any entry type), the target too, so a symlink, a Windows 8.3 short name (`SWARM-~1.JSO`) or a case variant lands on the real file the write would replace. A dangling link inside a scope is refused.
- On Windows a path on a network share that holds no scope root (`\\server\share\...`), or in a device namespace (`\\.\...`, `\\?\Volume{...}`), gets the scope error before it is canonicalized, because canonicalizing opens the path and so contacts the server it names. Server and share names compare without case.
- Otherwise the lexical form is only used to pick the error once canonicalization fails: a path outside every scope gets the scope error whether or not it exists, so a missing path elsewhere on disk cannot be told from an existing one.
- **Deny list**, applied to the canonical path for reads and writes alike: in the app data directory, `swarm-config.json` and `swarm-secrets.json` (the Anthropic API key, or a copy an older build left) and `daemon-token`, plus anything named with those as a prefix (`swarm-config.json.corrupt-<ms>` and `swarm-secrets.json.corrupt-<ms>` backups, the daemon's `.daemon-token.<rand>` mint-time temp file; leading dots are ignored and case does not matter), and every path under `<data dir>/codex-home/` (the Codex workers' private homes, each holding a copy of the operator's `auth.json`; canonical prefix match), and under the home directory the credential stores `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.azure`, `~/.kube`, `~/.docker`, `~/.config/gh`, `~/.claude`, `~/.codex`, `~/.git-credentials`, `~/.netrc`, `~/.npmrc`, `~/.pypirc`, `~/.cargo/credentials.toml`, `~/.cargo/credentials`, `~/.config/gcloud`, `~/AppData/Roaming/GitHub CLI`, `~/AppData/Roaming/gcloud` (the same home entries as the webview's fs deny scope). The error is ``This Path Holds Credentials And Is Never Accessible.`` A hard link to a secret is not detected.
- **App state (writes).** A write whose canonical target is a file directly in the app data directory named with the prefix `swarm-events.db`, `sessions.json`, `daemon.lock`, `swarm-settings.json`, `swarm-snapshots.json` or `swarm-templates.json` (leading dots ignored, any case) is refused: ``This Path Holds The App's Own State And Is Never Writable.``
- **Windows file names (writes).** A write is refused when the file name contains `:` (an NTFS alternate data stream such as `swarm-config.json:x` or `::$DATA`), ends in `.` or a space (Win32 strips them, aliasing the name without them), or has a reserved device stem (`CON`, `PRN`, `AUX`, `NUL`, `COM1`-`COM9`, `LPT1`-`LPT9`, and the superscript forms `COM¹` `COM²` `COM³` `LPT¹` `LPT²` `LPT³`, with or without an extension): ``Cannot Write "<path>": The File Name Is Not Allowed.`` The helper is platform-independent and tested everywhere; only Windows applies it.

### `read_file`

Reads a UTF-8 regular file of at most 16 MiB at an absolute path.

**Parameters:**

| Name   | Type     | Required | Description             |
|--------|----------|----------|---------------------------|
| `path` | `string` | Yes      | Absolute path to read   |

**Returns:** `string` -- the file's full text content.

**Errors (strings):**

| Error                        | Condition                                    |
|-------------------------------|-----------------------------------------------|
| `Read Requires An Absolute Path.` | `path` is not absolute                    |
| `Read Access Is Limited To The App Data And Home Directories.` | The canonical path falls outside both scopes |
| ``File Not Found: "<path>".`` | The file does not exist (reported only for in-scope paths) |
| `This Path Holds Credentials And Is Never Accessible.` | The canonical path is on the deny list |
| ``The Operating System Denied Access To "<path>".`` | The OS itself refused (in-scope path, OS-level permission error) |
| ``Cannot Read "<path>": Not A Regular File.`` | The canonical path is a directory, FIFO, device or other non-regular file |
| ``Cannot Read "<path>": The File Is Larger Than 16 MiB.`` | The file exceeds 16 MiB (checked on the stat and again on the bytes read) |
| ``Failed To Read "<path>": ...`` | Any other I/O failure, including a file that is not UTF-8 |
| ``"read_file" Is Not Available Over A Remote Connection.`` | The call arrived through `swarmd` |

**Example:**

```typescript
const content = await invoke<string>("read_file", { path: "/home/user/notes.txt" });
```

**Emits:** Nothing -- a read is not a causally interesting side effect.

---

### `write_file`

Writes a file at an absolute path, creating or overwriting it, then emits a stamped, persisted `file_written` event. The file is written to the canonical path it resolves to; the event carries the normalized path as given.

**Parameters:**

| Name           | Type     | Required | Description                        |
|----------------|----------|----------|-------------------------------------|
| `path`         | `string` | Yes      | Absolute path to write             |
| `content`      | `string` | Yes      | Text content to write              |
| `originWorker` | `string` | No       | UUID of the causer (e.g. the AI turn whose `write_file` tool call triggered this write). |
| `causeSeq`     | `number` | No       | `seq` this write is reacting to.   |

**Returns:** `void`

**Errors (strings):**

| Error                         | Condition                                    |
|--------------------------------|-----------------------------------------------|
| `Write Requires An Absolute Path.` | `path` is not absolute                   |
| `Write Requires A File Path.` | The normalized path has no file name (for example `/` or `C:\`) |
| `Write Access Is Limited To The App Data And .swarm Directories.` | The canonical path falls outside both scopes |
| `This Path Holds Credentials And Is Never Accessible.` | The canonical target is on the deny list |
| `This Path Holds The App's Own State And Is Never Writable.` | The canonical target is one of the app's own state files directly in the data directory (`swarm-events.db`, `sessions.json`, `daemon.lock`, `swarm-settings.json`, `swarm-snapshots.json`, `swarm-templates.json`, or a name with one of them as a prefix; leading dots ignored, any case) |
| ``Cannot Write "<path>": The File Name Is Not Allowed.`` | Windows only: an alternate data stream, a trailing dot or space, or a device name |
| ``Cannot Write "<path>": Dangling Symbolic Link.`` | The target is a symbolic link whose destination does not exist |
| ``Cannot Write "<path>": Parent Directory Does Not Exist.`` | The parent directory doesn't exist (nothing is created) |
| ``The Operating System Denied Access To "<path>".`` | The OS itself refused the write |
| ``Failed To Write "<path>": ...`` | Any other I/O failure |
| ``Invalid UUID "<id>": ...``   | `originWorker` is present but not a valid UUID |

**Example:**

```typescript
await invoke("write_file", {
  path: "/home/user/.swarm/notes.txt",
  content: "Hello, Swarm.",
  originWorker: callingWorkerId,
  causeSeq: turnSeq,
});
```

**Emits:** `file_written` envelope with payload `{ path, bytes }`, carrying `originWorker`/`causeSeq` when given.

---

## Config Commands

Read and write the app's persisted key/value configuration, a single JSON object at `<data-dir>/swarm-config.json`. Writes are atomic and keep every other key. A file that is not a JSON object, an empty one included, is an error to every read, never an unset key: the backend starts with its defaults and leaves an error-level [startup notice](#startup_notices) (target `swarm_core::config`), and a ship commit goes ahead without its configured co-author and says so in an error-level `system_log`. The app then shows the default agent concurrency in Settings, and refuses a spawn from the command palette, a template or the chat's `spawn_worker` that names no `repoRoot`: without the saved project root the worker would run outside any worktree. The New Thread page names the reason and starts nothing until a folder is chosen, unless a thread in the log names the folder it begins with. The refusals end when a setting is saved (a New Thread page that is already open reads the settings again when asked), and the new file names no project root until one is chosen in the Spawn Worker dialog. On a write, such a file is moved aside (`swarm-config.json.corrupt-<ms>`; an empty one is written over) and a fresh config started; a file that exists but cannot be read is never overwritten. Keys the backend itself reads or writes include `max_workers`, `agent_concurrency`, `default_repo_root` and `shipCoAuthoredBy`. It only keeps `thread_facts`, one object with a row for each thread that the app reads and writes whole (title, pin, settled, snoozed, how far it was read). The Anthropic API key (`anthropic_api_key`) goes through these commands but is kept in the OS keychain (service `swarm`, one entry per OS user), or in owner-only `<data-dir>/swarm-secrets.json` while no keychain can be reached (the next start that has one reads it back into the keychain); `null` or `""` deletes it, and a copy an older build left in `swarm-config.json` is moved out at startup and on access.

Over the `swarmd` WebSocket both commands are **`SecretFiltered`**: a secret-shaped key (see [Who Can Call What](#who-can-call-what)) is refused before the handler runs, in both directions, so a remote client can neither read the API key nor plant a credential the desktop app would trust. The desktop webview is not filtered: it legitimately reads `anthropic_api_key` to call the Anthropic API itself.

### `read_config`

**Parameters:** `{ key: string }`

**Returns:** the stored value (any JSON value), or `null` if the key is unset or there is no config file yet.

**Errors:** `Config Error: Failed To Read <path>: ...` when the file exists but cannot be read (locked, permission denied) or is not a JSON object (`It Is Not A JSON Object`, or `It Is Empty`). For `anthropic_api_key` (desktop only, since `swarmd` refuses the key) that error comes only when its store has no key, since a build from before the store may have left it in the file, and the store has its own: `Config Error: OS Keychain Could Not Read The Secret: ...`, `Config Error: OS Keychain Holds A Secret That Is Not UTF-8` or `Config Error: OS Keychain Holds A Secret It Cannot Decode`, or, with no keychain, `Config Error: Failed To Read <path>: ...` for `swarm-secrets.json`. A failed keychain read is answered with the same error for 30 s without asking the OS again (`FAILURE_TTL`); a successful write of the key ends that early. The message carries path and I/O context, never a value.

---

### `write_config`

**Parameters:** `{ key: string, value: <any JSON value> }`. For `anthropic_api_key` the value must be a string or `null` (`""` or `null` deletes it); anything else fails with `Config Error: anthropic_api_key Must Be A String Or Null`.

**Returns:** `void`

**Errors:** `Config Error: ...` when the existing file cannot be read (it is left untouched), a malformed file cannot be moved aside, or the new file cannot be written. For `anthropic_api_key`, also when its store refuses the write, or the move of a copy left in `swarm-config.json` or `swarm-secrets.json` fails: `Config Error: OS Keychain Could Not Write The Secret: ...`, `Config Error: OS Keychain Could Not Delete The Secret: ...`, or `Config Error: Failed To <action> <path>: ...` for either file. The message carries path and I/O context, never a value.

---

## Metrics Commands

### `get_metrics`

Returns a snapshot of host usage, the worker count per state, and each worker's process-tree usage.

**Parameters:** None

**Returns:** `MetricsSnapshot`, a JSON object combining system, aggregate worker, and per-worker metrics.

| Field          | Type            | Description                              |
|----------------|-----------------|-------------------------------------------|
| `cpuPercent`   | `number`        | Global CPU usage percentage, via `sysinfo` |
| `memoryMb`     | `number`        | Used system memory in megabytes, via `sysinfo` |
| `memoryTotalMb` | `number`       | Installed system memory in megabytes, via `sysinfo` |
| `totalWorkers` | `number`        | Total registered workers                 |
| `running`      | `number`        | Workers in `running` state               |
| `paused`       | `number`        | Workers in `paused` state                |
| `idle`         | `number`        | Workers in `idle` state (always `0`: the backend never produces that state) |
| `errored`      | `number`        | Workers in `error` state                 |
| `perWorker`    | `PerWorkerMetric[]` | Per-worker process metrics (see below) |

**`PerWorkerMetric` object:**

| Field         | Type             | Description                                         |
|---------------|------------------|------------------------------------------------------|
| `workerId`    | `string` (UUID)  | UUID of the worker                                  |
| `pid`         | `number \| null` | OS process ID of the worker's shell, if it has one  |
| `cpuPercent`  | `number`         | CPU usage of the shell and every process descended from it, in percent of one core (`0` if no PID or the shell is gone, and on the first call: usage is a delta between refreshes) |
| `memoryBytes` | `number`         | Resident memory of the shell and every process descended from it, in bytes (`0` if no PID or the shell is gone) |

**Example:**

```typescript
const metrics = await invoke("get_metrics");
console.log(`${metrics.running}/${metrics.totalWorkers} workers running`);
for (const w of metrics.perWorker) {
  console.log(`${w.workerId}: ${w.cpuPercent.toFixed(1)}% CPU, ${w.memoryBytes} bytes`);
}
```

**Note:** This is the pull-based complement to the push-based `system_metrics` event (emitted every 500 ms; ephemeral -- it consumes a seq but is never persisted). Both read from the same `SharedSystem` (one `sysinfo::System` behind a `parking_lot::Mutex`), so CPU deltas come from a single source of truth. `system_metrics` carries only measured values: nothing counts provider requests, so there is no request-rate field, and Requests In The Last Minute on Diagnostics (`Measures.tsx`) counts the webview chat's own requests alone.

---

## Bus Commands

The message bus lets workers address each other (or everyone) by topic. It does not deliver messages itself: every `bus_send` becomes a `bus_message` event on the ordered stream, stamped with the sender as `originWorker`, so every frontend and remote client sees it live and a replay sees it again. A multi-stage hand-off is a chain of `causeSeq` links. The `MessageBus` keeps only the registry of topic names in use, bounded at 1024. No shipped UI surface calls these two commands, and the desktop webview is not granted them; a `swarmd` client can call both. See [Built, Not Wired](#built-not-wired).

### `bus_send`

Records a message from one worker to another (or to every listener) on a topic.

**Parameters:**

| Name           | Type                | Required | Description                                          |
|----------------|---------------------|----------|--------------------------------------------------------|
| `fromWorkerId` | `string`            | Yes      | UUID of the sending worker                              |
| `toWorkerId`   | `string \| null`    | No       | UUID of the target worker. Omit/`null` to broadcast     |
| `topic`        | `string`            | Yes      | Topic channel to send on; a new name registers it       |
| `payload`      | `unknown` (JSON)    | Yes      | Arbitrary JSON payload                                  |
| `causeSeq`     | `number \| null`    | No       | The `seq` of the event that caused this send (e.g. an `agent_turn_started` or `agent_tool_call` a handoff is reacting to), stamped as the `bus_message` envelope's `causeSeq` |

**Returns:** `0`: the bus delivers nothing itself (every send is a `bus_message` event on the ordered stream), so there are no bus-level receivers. The number keeps the result type stable.

**Errors (strings):**

| Error         | Condition                                    |
|---------------|------------------------------------------------|
| ``Invalid UUID "<id>": ...`` | `fromWorkerId` or `toWorkerId` is not a valid UUID |
| `Too Many Bus Topics: The Limit Is 1024.` | `topic` is new and the registry is full; nothing is recorded |
| `Event Writer Unavailable.` | The event was dropped (the engine is shut down, or the writer could not persist it, see [Failing Closed](#failing-closed)); nothing is delivered |
| `Bus Send Timed Out.` | The event was not recorded within five seconds. It stays queued and may still be recorded and delivered, so a retry can duplicate the hand-off |

**Example:**

```typescript
await invoke("bus_send", {
  fromWorkerId: workerA,
  toWorkerId: workerB, // omit for broadcast
  topic: "task:result",
  payload: { status: "done", output: "..." },
  causeSeq: null,
});
```

**Emits:** `bus_message` envelope with payload `{ messageId, fromWorker, toWorker, topic, payload }`. The envelope's `originWorker` is `fromWorker`; `causeSeq` is this call's `causeSeq`, when given. The sender is not checked against the worker registry.

---

### `bus_list_channels`

Lists the bus topics in use, sorted.

**Parameters:** None

**Returns:** `string[]`

**Example:**

```typescript
const topics = await invoke("bus_list_channels");
```

---

## Native Commands (Desktop Only)

`swarm_core::commands::NATIVE_ONLY`: desktop only, no registry entry, not reachable through `swarmd`.

### `check_for_updates`

Asks the endpoint configured in `plugins.updater` (`tauri.conf.json`: the repository's `releases/latest/download/latest.json`) whether a newer release exists. **Check only:** the app tells the user an update is available and never downloads or installs it. (The plugin verifies a downloaded update's minisign signature, and with `requireSignedVersion` the version it signs; the app does not download today.)

**Parameters:** None (the `AppHandle` is injected automatically)

**Returns:** `UpdateCheckResult`, a JSON object whose absent fields are omitted entirely:

| Field       | Type                | Description                                  |
|-------------|---------------------|------------------------------------------------|
| `available` | `boolean`           | Whether the endpoint announces a newer version |
| `version`   | `string` (optional) | Version of the available update               |
| `body`      | `string` (optional) | Release notes, if any                          |
| `date`      | `string` (optional) | Publication date as the manifest states it (RFC 3339) |

**Errors (string):** the updater's message when it is not configured or the check fails (network error, no answer within 30 s, malformed manifest).

**Example:**

```typescript
const update = await invoke("check_for_updates");
if (update.available) {
  console.log(`Update ${update.version} available:`, update.body);
}
```

The signing keypair, the `plugins.updater.pubkey` value and the release flow are described in [Updater Keys](updater-keys.md).

---

### `open_worker_directory`

Opens a worker's worktree folder in the system file manager, through `tauri-plugin-opener`'s Rust API on the native side. The webview names the worker, never a path, and has no `opener:allow-open-path` grant at all: an agent can write any file into its worktree (a `run.bat`), and a path scope over the worktrees would let the webview have the OS open, and so run, it. The path opened is the one the registry recorded when the worktree was created, and only while it is a real directory (`symlink_metadata().is_dir()`: not a file, and not a symlink or Windows junction).

**Parameters:**

| Name       | Type     | Required | Description        |
|------------|----------|----------|--------------------|
| `workerId` | `string` | Yes      | UUID of the worker |

**Returns:** `void`

**Errors (string):** the registry's worker-not-found message, `This Worker Has No Worktree.`, `Refusing To Open The Worktree: It Is Not A Directory.`, `Could Not Read The Worktree: <io error>`, or the opener's message when the OS cannot open the folder.

**Example:**

```typescript
await invoke("open_worker_directory", { workerId });
```

---

### `send_notification`

Shows a native OS notification through `tauri-plugin-notification`. Fire-and-forget: `Ok` means the notification was handed to the OS, not that it was displayed (the user may have muted the app).

**Parameters:**

| Name    | Type              | Required | Description                        |
|---------|-------------------|----------|--------------------------------------|
| `title` | `string`          | Yes      | Notification title                   |
| `body`  | `string`          | Yes      | Notification body text               |

**Returns:** `void`

**Errors (string):** the plugin's message when the notification cannot be built, e.g. the executable path cannot be read to derive the Windows app id.

**Example:**

```typescript
await invoke("send_notification", {
  title: "Worker finished",
  body: "Research Agent completed its task.",
});
```

---

### Store Commands

`store_get`, `store_set`, `store_delete`, `store_entries` and `store_save` are the webview's key-value API over its three store files, which `src/lib/lazy-store.ts` wraps as `settingsStore`, `snapshotsStore` and `templatesStore`. Each takes `store`, one of `"settings"`, `"snapshots"` or `"templates"`, and never a path: any other value fails argument parsing (``invalid args `store` for command `store_get`: unknown variant …``) before the command runs. The files are `swarm-settings.json`, `swarm-snapshots.json` and `swarm-templates.json` directly in the app data directory, each one pretty-printed JSON object, the format earlier releases wrote through tauri-plugin-store, so an install's files load unchanged. swarm-core's `stores` module keeps them: it reads a file into one in-memory map on its first use, and a save replaces the file atomically (a sibling `<file>.tmp`, flushed to disk, renamed over the file), so a crash or power loss leaves the old file or the new one. The shell runs each command on a blocking thread and decides when a file is written: 100 ms after its last change (a change made while a save runs waits for that save and is written 100 ms later), at once on `store_save` (the debounced save then finds nothing to write), and at exit, on every exit path, for each file holding a change not yet on disk, before the runtime shuts down. A crash or kill loses the changes made since the last completed save: normally those of the last 100 ms, more while changes keep arriving less than 100 ms apart (each one moves the save), and after a failed save (`saveFailed` below) every change until the next change or the exit flush saves the file. The shell opens the files only once swarm-core holds the data directory's instance lock; before that, or when the start failed, every command fails with `io` (`The Store Files Are Not Open: Swarm Did Not Start.`). The app registers no store plugin, so the webview has no command that takes a path to a store.

| Command | Parameters | Returns |
|---------|------------|---------|
| `store_get` | `store`, `key: string` | The value stored under `key`, or `null` when there is none |
| `store_set` | `store`, `key: string`, `value: JSON` | `void`; the file is written after the debounce |
| `store_delete` | `store`, `key: string` | `true` when the key was present |
| `store_entries` | `store` | Every `[key, value]` pair |
| `store_save` | `store` | `void`; writes the file now |

**Errors (`StoreError` object):** `{ kind, message }`, where `message` is a Title Case sentence for the user and `kind` is one of `keyTooLong`, `entryTooLarge`, `fileTooLarge` or `io`; `src/lib/lazy-store.ts` rethrows it as a `StoreError` (an `Error` with `kind`). `store_set` refuses a new key over 256 bytes (`keyTooLong`), and a write that would grow one entry (its key and value as the file holds them) or the whole file, as written, past its store's bound: 32 MiB per entry and 64 MiB per file for `settings` and `templates`, 256 MiB per entry and 1 GiB per file for `snapshots` (`entryTooLarge`, `fileTooLarge`; the message names the file and what to delete, such as ``swarm-snapshots.json Would Grow Past 1 GiB, So The Snapshot Was Not Saved. Delete Sessions You No Longer Need; Their Snapshots Go With Them.``). Nothing is stored then. Only growth is refused: a file or entry already over its bound (an older install's) still reads, deletes, and takes a write that does not make it larger, such as a session's 51st snapshot replacing its oldest of the same size or more. Every command reports `io` when the file cannot be read on its first use (permissions, another program holding it): the file stays as it is, and the next command reads it again. `store_save` reports `io` when the file cannot be written; the file on disk then stays whole, and the change stays in memory.

**Problems (`swarm://store-problem`):** the shell tells the webview, on its own Tauri event (not a domain event: neither ordered nor persisted), about two things the user must know. `{ kind: "setAside", store, keptAs }`: on its first read the file was not a JSON object (cut off, edited by hand, not UTF-8), so it was renamed to `keptAs` (`<file>.corrupt-<unix ms>`, beside it) and the store opened empty, instead of opening empty over it and losing it to the next write; a missing, empty or whitespace-only file opens empty with nothing set aside. `{ kind: "saveFailed", store, message }`: a debounced write failed (disk full, the file locked); the change stays in memory and the next change or the exit flush tries again. `src/lib/lazy-store.ts` subscribes before it sends its first command, so it sees a problem found on a file's first read, and shows one toast per problem (`Saved Settings Could Not Be Read`, `Could Not Save Snapshots: <message>`), each under a fixed id so a repeat replaces it.

`createSnapshot` (`src/lib/snapshots.ts`) keeps up to 50 snapshots per session, until the session is deleted: a session's 51st snapshot replaces its oldest. When `store_set` refuses a session's list, the snapshot is not saved and nothing is deleted: the session keeps every snapshot it had, a manual snapshot shows `Failed To Create Snapshot`, and an automatic one shows one `Auto-Snapshot Failed` toast, which the next failure replaces.

**Example:**

```typescript
await invoke("store_set", { store: "settings", key: "swarm:ui:theme", value: "dark" });
const theme = await invoke("store_get", { store: "settings", key: "swarm:ui:theme" });
```

---

## Events

Every backend event -- worker lifecycle, session lifecycle, agent streaming, metrics, logs, bus messages, ship receipts -- travels on a **single** channel as a seq-ordered envelope: `swarm://events` on Tauri (`swarm_core::orchestration::EVENT_CHANNEL`), and bare `event` frames on the `swarmd` WebSocket. There are no per-domain channels; the one other Tauri event, the desktop shell's [`swarm://store-problem`](#store-commands), is not a domain event. `src/lib/event-bus.ts` also listens on `swarm://replay`, which no shell emits: `wsTransport` makes it from each socket's `ready` (`{ phase: "start" }`) and `replayEnd` (`{ phase: "end", seq }`) frames, and over Tauri IPC it delivers nothing. No other channel is part of the contract. The event set is the `SwarmEvent` enum in `crates/swarm-core/src/events/emitter.rs`: **31** types.

### The Envelope

```json
{ "seq": 42, "ts": 1752099600123, "type": "worker_spawned", "payload": { "workerId": "...", "name": "...", "pid": 1234, "isolation": "worktree", "windowsBuild": null } }
```

A stamped envelope additionally carries `originWorker`/`causeSeq`:

```json
{ "seq": 57, "ts": 1752099601000, "originWorker": "b2c3...", "causeSeq": 55, "type": "worker_spawned", "payload": { "workerId": "a1b2...", "name": "Sub-Agent", "pid": 5678, "isolation": "none", "windowsBuild": null } }
```

| Field          | Type                | Description                                                          |
|----------------|---------------------|------------------------------------------------------------------------|
| `seq`          | `number`            | Monotonic sequence number assigned by the single-writer engine. Wire order == seq order; never reused (not even across restarts, crashes or power loss, on storage that honours flushes: the engine reserves blocks of seqs in the log and flushes each reservation before issuing from it), never reordered. |
| `ts`           | `number`            | Unix timestamp in milliseconds, assigned by the writer thread.        |
| `originWorker` | `string` (optional) | UUID of the worker whose action **caused** this event, when known. Absent (not `null`) when unattributed -- present only when the engine was given an explicit causer to record. |
| `causeSeq`     | `number` (optional) | `seq` of the event this one is causally reacting to, when known. On the events of a provider agent's turn it is the seq of the `agent_turn_requested` that the turn answers; on what a webview chat's tools do, the seq of that turn's `agent_turn_started`. |
| `type`         | `string`            | Event type tag, `snake_case` (e.g. `"worker_spawned"`).               |
| `payload`      | `object`            | The event's data, `camelCase` fields -- shape depends on `type`.       |

`seq` is assigned by one dedicated writer thread (`OrchestrationEngine`) that every backend call routes through via `EventSink`, so there is a single, total order across every event type.

**The subject-vs-causer rule:** a payload's own `workerId` field is the **SUBJECT** of the event -- whose worker spawned, whose PTY got input, whose file was written. `originWorker` on the envelope is the **CAUSER** -- who made it happen. For a human-driven action (clicking Spawn on the Workers page, typing into a terminal) the two are typically unrelated or `originWorker` is simply absent; for a tool-driven action (an AI turn's `spawn_worker` / `kill_worker` / `worker_input` / `write_file` tool call) `originWorker` is the panel worker whose turn issued the call, while the payload's `workerId` is the worker that got spawned, killed or written to -- **and that difference is the causal edge** the provenance graph is built from. The engine records this attribution; it never infers it (see `EventSink::emit_with` in `crates/swarm-core/src/events/emitter.rs`).

### Type Tags

A field marked `?` is left out when it has no value. These fields are always sent and are `null` when they have no value: `worker_spawned.pid` and `windowsBuild`; `bus_message.toWorker` (a broadcast); `worktree_created.sessionId`; `worktree_removed.headCommit` and `reason`; `ship_progress.detail`; `ship_settled.commitSha`, `pushedRef`, `prUrl` and `error`; `agent_turn_settled.error`, `costUsd`, `usage` and `numTurns`; `agent_model_changed.turnId` (no turn was running); `agent_session_exited.exitCode` and `signal`. `worker_spawned.isolation` is always set today and is missing only on rows logged before worktree isolation existed; `worker_spawned.windowsBuild` is missing on rows logged before that field existed.

| Type                  | Payload                                                        | Persisted |
|-----------------------|-----------------------------------------------------------------|-----------|
| `worker_spawned`      | `{ workerId, name, pid, isolation, windowsBuild }` -- `isolation` is `"worktree"` or `"none"`; `windowsBuild` is the build number of the Windows whose ConPTY runs the worker, `null` when the host is another system | Yes       |
| `worker_killed`       | `{ workerId }`                                                   | Yes       |
| `worker_output`       | `{ workerId, data }`                                             | No (ephemeral) |
| `worker_state`        | `{ workerId, state }` -- `state` is `"running"`, `"paused"` or `"error"` (the shell exited on its own) | Yes       |
| `worker_input`        | `{ workerId, bytes, source, preview? }` -- `source` is `"terminal"`, `"tool"`, or `"automation"`; `preview` (at most 120 characters of the redacted text, or `[preview withheld: line editing]` when the input contains any control other than CR or LF (BS, DEL, TAB, ESC, C1 controls)) is present only for `source ∈ {tool, automation}` -- see [Persistence Policy](#persistence-policy) | Only when `source != "terminal"` |
| `session_created`     | `{ sessionId, name }`                                            | Yes       |
| `session_deleted`     | `{ sessionId }`                                                  | Yes       |
| `session_worker_added` | `{ sessionId, workerId }` -- emitted by [`session_add_worker`](#session_add_worker) only when membership actually changed | Yes |
| `session_worker_removed` | `{ sessionId, workerId }` -- emitted by [`session_remove_worker`](#session_remove_worker); persisted so a backfilling client reconstructs the same membership a live listener observed | Yes |
| `system_metrics`      | `{ cpuPercent, memoryMb, memoryTotalMb, workerCount, timestamp }` -- every 500 ms | No (ephemeral) |
| `system_log`          | `{ level, message, target, timestamp }` -- backend notices such as the git startup probe or a failed `sessions.json` save | No (ephemeral) |
| `bus_message`         | `{ messageId, fromWorker, toWorker, topic, payload }` -- `originWorker` on the envelope is stamped from `fromWorker` | Yes       |
| `worktree_created`    | `{ workerId, sessionId, repoRoot, worktreePath, branch, baseCommit }` -- its own `seq` is the range start for "what changed" queries | Yes |
| `worktree_removed`    | `{ workerId, worktreePath, branch, disposition, headCommit, reason }` -- `disposition` is `"removed"`, `"preserved_dirty"`, `"preserved_astray"`, or `"failed"` | Yes |
| `ship_progress`       | `{ shipId, workerId, step, status, detail }` -- `step` is free-form (`"staging"`, `"commit"`, `"push"`, `"compare"`); `status` is `"running"`, `"ok"`, or `"error"`; a failed step's `detail` is the failure's lead (`ShipError.message`), never git's text | Yes |
| `ship_settled`        | `{ shipId, workerId, commitSha, pushedRef, prUrl, status, error }` -- terminal receipt, at most once per `shipId`; `error` is a `ShipError` object (`{ kind, message, remedy, output }`, see [Ship Commands](#ship-commands)) when `status == "error"`, and a row persisted before `output` existed replays without the key, which `ShipError` and `ShipErrorSchema` read as `null` | Yes |
| `commit_created`      | `{ workerId, sha, branch, seqFrom, seqTo }` -- mirrors the commit's own `Swarm-Seq-Range` trailer | Yes |
| `file_written`        | `{ path, bytes }` -- emitted by [`write_file`](#write_file) only; a read emits nothing | Yes |
| `agent_turn_started`  | `{ workerId, model, requestId }` -- a turn of the webview chat began: the causal root its tool-driven side effects cite as `causeSeq` (see [`agent_turn_started`](#agent_turn_started)) | Yes |
| `agent_session_started` | `{ workerId, provider, sessionKey, model, cwd, inHome?, capabilities, trustTier?, resumed? }` -- `inHome` is `true` when `cwd` is the home folder of the user that runs the server, which is no project, and is missing otherwise, `trustTier` is the tier the session runs under (`"restricted"`, `"standard"` or `"write_enabled"`; missing on rows of 0.14.1 and older), `resumed` is `true` when the session continues an earlier conversation; `capabilities` is `{ partialDeltas, resume, nativeCost, permissionModes, cancelGranularity, interruptMidturn, worktreeAware, interactivePermissions }` | Yes |
| `agent_turn_requested` | `{ workerId, requestId, clientRequestId?, prompt?, promptBytes?, truncated? }` -- a person's message to a provider agent, written by [`agent_send_turn`](#agent_send_turn) before the message is queued. `requestId` is the server's id for it, `clientRequestId` the sender's own. `prompt` is the text of the message, redacted and then cut at 256 KiB; `promptBytes` is the length of the redacted text before the cut, in UTF-8 bytes; `truncated` is `true` when something was cut and absent otherwise. A row of a build that kept no text has none of the three | Yes |
| `agent_turn_dispatched` | `{ workerId, turnId, requestId? }` -- the message is handed to the provider and the turn has an id. Written by the adapter once the message is written to Claude Code, or once Codex has acknowledged it; earlier, if the provider's own output proves it first. Claude Code acknowledges nothing, so there it does not say that the CLI read the message: a CLI that hangs can leave a short one in its pipe. Before every other event of the turn, and once for each turn, with one exception: a turn that Codex runs by itself (a thread goal) has one without `requestId`, and a message that Codex steers into that turn adds a second one, which names the message. The settle of such a turn has a `requestId` only when a message joined it. A Codex sub-agent's turn has neither | Yes |
| `agent_turn_delta`    | `{ workerId, turnId, blockIndex, kind, text, restart? }` -- one streamed sub-message chunk within a turn. `restart` is `true`, with an empty `text`, when Claude Code makes its request again after a part of the answer had streamed: what the turn has streamed and no `agent_block` holds is void, and the answer streams from its start. Absent otherwise | **No (ephemeral)** |
| `agent_block`         | `{ workerId, turnId, blockIndex, kind, content, partial? }` -- durable counterpart to `agent_turn_delta`; replay reconstructs full turns from these rows, only the typing animation is lost. `partial` is `true` when the provider never completed the block, because its turn ended first (a stop, a kill, a crash, an app close, or a completion without the item) or Codex went on to another item under the same id, and absent otherwise: `content` is then `{ text }` or `{ thinking }` with the words that had streamed by then, redacted, at most 1 MiB for all such blocks of a session, and the row stands before the turn's settle. An item is written once, whole or `partial`, never both; two of Codex's that share an id share a `blockIndex` too. Claude Code writes the text of an answer it is interrupted in by itself, as a block without `partial`: there the settle's `cancelled` is the only sign that it may be cut | Yes |
| `agent_tool_call`     | `{ workerId, turnId, toolUseId, name, input }`                   | Yes |
| `agent_tool_result`   | `{ workerId, turnId, toolUseId, isError, content }` -- `toolUseId` correlates with the originating `agent_tool_call`; where several calls of a turn share it, a Codex `content` names its own `command` or its own `changes`, which are those of its call. The one event of a turn that can follow its `agent_turn_settled`: Codex can leave a command running when its turn ends | Yes |
| `agent_permission_request` | `{ workerId, turnId, requestId, toolUseId?, tool, input, suggestedDecision?, denialSubclass?, message?, expiresAtMs? }` -- `toolUseId` is the `toolUseId` of the `agent_tool_call` it is about (Claude Code; a subagent's call has no such event); Codex names the call in `input.itemId` instead. `input` is what the provider sent, but for Codex's `fileChange`, which names only the item: Swarm's adapter adds `changes`, the whole patch (`path`, `kind`, `diff` of each file) of the call that runs under that id in that turn, as its `agent_tool_call` has it. It has none for a subagent's question, when no such call runs, and in rows of 0.14.1 and older; a `changes` that Codex sends itself stands. A `reason` on a `fileChange`, or an `approvalId` that begins with `sandbox-retry:` on a `commandExecution`, is Codex's question to run the call again outside its sandbox: it had begun and failed there, although the result of a patch then denied says `declined`. Two shapes. **Pending** (no `suggestedDecision`): the provider is blocked until [`agent_permission_respond`](#agent_permission_respond) answers `requestId`; `message` is why the provider asks, or the title of its dialog, when it says so (Claude Code) and absent otherwise (a plain ask of Claude Code's, and Codex, whose `input.reason` can be why Codex asks or what the model wrote to justify leaving the sandbox, and does not say which: do not show it as Codex's word). What Claude Code sends as the description of a call is never the `message`, as it may be in rows of 0.14.1 and older. For a command it is the agent's own words about it, and `input.description` holds them; for a Write it is the file's name, which `input.file_path` ends in; for an MCP tool it is what its server says of the tool, and Swarm does not pass that on; `denialSubclass` is absent; `expiresAtMs` is when Swarm denies it unanswered (Unix ms, Claude Code), and absent when nothing does (Codex). **Report** (`suggestedDecision: "deny"`, Claude Code only): a denial already made, with `denialSubclass` one of `"mode"` / `"ungranted_write"` / `"redirection_guard"` (absent when unclassified) and `message` the provider's text, or `Not Supported By The Swarm Host` when Swarm refused an ask that needs the CLI's own dialog; nothing is left to answer | Yes |
| `agent_permission_resolved` | `{ workerId, turnId, requestId, decision?, by, note? }` -- a question ended, written by the adapter exactly once for each question, before the settle of the turn it names and before `agent_session_exited`. `by` is `"user"` (a person's answer was written to the provider), `"timeout"` (nobody answered, and Swarm denied it), `"turn_cancelled"` (a person stopped the turn; for Codex the settle then says `cancelled` too, for Claude Code the question ends when Stop is pressed, whatever the turn still comes to), `"provider"` (the provider withdrew it; with a `note`, Swarm declined it by itself, because Codex could take the answer for that of another question, or because patches that differ run under the one id that it names), `"turn_ended"` or `"session_closed"`. `decision` (`"allow"` or `"deny"`) is present exactly when `by` is `"user"`; `note` is what the person wrote with a denial, redacted, or why Swarm declined | Yes |
| `agent_turn_settled`  | `{ workerId, turnId, status, error, costUsd, usage, durationMs, numTurns, cancelled?, requestId? }` -- terminal receipt, exactly once per message, and for a turn that Codex runs by itself, and synthesized on ungraceful child exit too; `status` is `"ok"` or `"error"`. `cancelled` is `true` when a person stopped it (Stop, a kill, closing the app) and absent otherwise, a crash included; `requestId` is the message it ends. A message that never became a turn is ended by one under a `turnId` that no other row names (see [Receipts](#receipts)) | Yes |
| `agent_model_changed` | `{ workerId, turnId, from, to, scope, reason }` -- the provider answers with another model than `agent_session_started.model`. `scope` is `"session"` (a Claude Code refusal fallback: every later turn too) or `"turn"` (a Codex `model/rerouted`: `turnId` alone, the session's model is unchanged); `reason` is the provider's own text | Yes |
| `agent_session_exited` | `{ workerId, exitCode, signal }`                                | Yes |

### Unified Bus Event Contract

`bus_message` envelopes are delivered through exactly one path: [`bus_send`](#bus_send) records the event itself, synchronously, the moment a message is sent (`Router::send` in `crates/swarm-core/src/bus/router.rs`). Each message therefore reaches every client **exactly once**, in one consistent shape, and appears in a replay; no active subscriber is required and there is no second delivery primitive that could drift out of sync with this one.

### Persistence Policy

`worker_output`, `system_metrics`, `system_log` and `agent_turn_delta` are high-frequency telemetry: they still flow through the ordered stream and each consumes a `seq`, but they are **never written to the log**. They cannot be backfilled after a gap and will not appear in [`events_since`](#events_since) -- treat them as best-effort, live-only. What a provider agent had streamed when its turn ended is saved all the same, as an `agent_block` that says `partial`. While the turn runs only the server has them, and nothing gives them to a client that attaches in the middle of it: the replay and [`list_agent_sessions`](#list_agent_sessions) hold none, so such a client has an incomplete text until the block is written. These words are lost: those of a block that still streams when Swarm itself crashes; those of a try that Claude Code gives up to make its request again (an `agent_turn_delta` with `restart` says so); and what goes past the bounds of one session, 1 MiB for all its open blocks together and, for Codex, 64 open items.

**`worker_input` has a field-level carve-out on top of the variant-level rule above:** `source == "terminal"` rows (raw human keystrokes) are also excluded from persistence, even though the `worker_input` type itself persists for `source ∈ {tool, automation}`. A per-keystroke durable row would both flood the log and archive whatever the user typed into a shell -- including secrets -- so terminal input is deliberately ephemeral: it reaches the wire (and consumes a `seq`) but is never written to `swarm-events.db`.

Every other type persists to the SQLite event log (`<data-dir>/swarm-events.db`, WAL mode) before it is emitted ([Failing Closed](#failing-closed)), so it survives a gap or a restart and can be replayed via `events_since`. That includes the three rows that frame a provider agent's turn. `agent_turn_requested` holds the text of the message: passed through the redactor, which knows common token shapes and nothing else (not recognised are a token that a line break splits in two and a URL password that holds a raw `/`, `?`, `#` or space), then cut at 256 KiB (`truncated`, with the whole size in `promptBytes`). The provider gets the message as it was typed. No event is ever deleted. `agent_turn_dispatched` holds the ids of the turn and of its message. `agent_permission_resolved` holds who or what ended a question, the answer, and a denial's note, trimmed and redacted. Persisted rows carry nullable `origin_worker` / `cause_seq` columns added by a `PRAGMA user_version` migration ladder; rows written before that migration have both `NULL`, the truthful historical value.

### Failing Closed

A persistent event is appended to the log before anything is delivered, and a seq nobody can prove durable is never shown. The writer (`crates/swarm-core/src/orchestration/engine.rs`) fails closed on both write failures:

- **Seq reservation fails** (the writer reserves seqs in blocks; it retries once). The event is dropped whole: no delivery, no head move, and the seq counter is rolled back so the next event retries the reservation. One error line is logged per outage.
- **The append fails.** Nothing is emitted on either delivery path (not the shell's `emit` closure, not the swarmd fanout), `head_seq` does not move, and the event's `emit_awaiting_seq` receiver (what [`agent_turn_started`](#agent_turn_started) and [`agent_send_turn`](#agent_send_turn) wait on for their seq) resolves to an error, the same signal as a shut-down engine. The failed seq stays a gap, and one ephemeral `system_log` error event (`Event <seq> (<type>) Could Not Be Saved And Was Dropped: ...`) takes the next seq so a client sees the gap explained. A client treats a gap as ephemeral and backfills an empty page from [`events_since`](#events_since).

So every persistent event a client has seen live is readable from the log. Ephemeral events are not appended, so they cannot fail this way. If even the explanatory `system_log` cannot get a seq, only the tracing line remains and the head is unchanged.

### Receipts

Some request/response flows use a dedicated terminal event (a "receipt") instead of a boolean flag buried in a stream event, so callers have one unambiguous signal to await:

- **`agent_turn_settled`** -- exactly once per message to a provider agent, on success AND on ungraceful child exit (a caller mid-turn when the provider process is killed still gets a terminal event, with `costUsd` and `usage` honestly `null` rather than fabricated). Its `requestId` names the message. The session writes it for a message that became a turn. A message that never did is ended by whoever took it out of the queue or found that it cannot run, with `status: "error"`, `durationMs: 0` and a `turnId` that no other row names:

  | `error` | `cancelled` | When |
  |---|---|---|
  | `The Worker Was Killed Before This Message Was Sent` | `true` | [`kill_worker`](#kill_worker) found it waiting |
  | `The Session Was Stopped Before This Message Was Sent` | `true` | [`agent_shutdown`](#agent_shutdown) found it waiting |
  | `The App Closed Before This Message Was Sent` | `true` | The desktop app was closing. `swarmd` kills its workers when it stops, so there the first row applies |
  | `No Live Session For This Worker: ...` | `true` | Its turn came, and a stop had taken the session meanwhile |
  | `Turn Rejected: ...` | `true` only when a person had closed the session before it refused | The session refused it, for example because the message could not be written to the provider, or because Codex never acknowledged it |
  | `The Provider Adapter Failed: This Message Was Not Taken` | absent | A bug in Swarm: the adapter panicked while it took the message. The app goes on |
  | `The Log Took Too Long, So The Message Was Not Sent` | absent | Its `agent_turn_requested` landed after `agent_send_turn` had given up on it. The event writer itself puts this ending right behind the row |
  | `The Worker Was Closed Before This Message Was Sent` | `true` | The same, for a message that a kill or a closing app overtook on its way to a slow log |
  | `Channel Closed: ...` | absent | The scheduler had stopped when it was to be queued |

  A crash of Swarm itself, or a log that stalls past the 120 s that the last drain of a close may take, can leave a message without its ending, and so can a log that refuses the row. Nothing writes it later.
- **`agent_permission_resolved`** -- exactly once per question, whether a person answered it or not, before the settle of the turn it names. The crash and the stalled log named above can leave a question without one, and so can a log that refuses the row.
- **`ship_settled`** -- emitted at most once per `shipId`, after the last `ship_progress` row: on success of the chosen action's final step and on any failure, except a `nothingToCommit` failure of `git_stage_commit` (see [`git_stage_commit`](#git_stage_commit)), a call whose arguments do not deserialize or whose `shipId` is not a UUID (a malformed `workerId` with a valid `shipId` still settles, under the nil worker id), and a panicked backend task. `src/hooks/useShip.ts` awaits it from whichever of `git_stage_commit`, `git_push` or `ship_compare_url` is the chosen action's final step (`finalStep: true`, or the compare call). Its recorder subscribes (`onEvent`) *before* the first call that might emit it and starts the `SHIP_SETTLED_TIMEOUT_MS` wait only after that call resolves: event delivery and the IPC response are two independent transport paths with no ordering guarantee between them, so the subscription must already be in place when the event fires. Like `ship_progress`, the receipt is persistent, so a client whose rpc reply was lost (`isOutcomeUnknown`) learns the outcome from the replay after it reconnects. The flow stays `running` while it waits: a receipt settles or fails it; if no receipt arrives within `rpcDeadlineMs` of the final step's command (plus `SHIP_SETTLED_TIMEOUT_MS` after a lost call's terminal `ship_progress` row, or the 30 s of silence after an ok reply), the flow returns to `idle` and the panel reloads the preview.

The frontend's `waitFor` (in `src/lib/event-bus.ts`) is the general primitive for receipts: `waitFor(type, predicate?, timeoutMs?)` resolves the first event of that `type` whose payload passed its schema (typed), and `waitFor(predicate, timeoutMs?)` resolves the first envelope matching `predicate` (raw, unvalidated payload); both reject on timeout (default 5000 ms).

### `events_since`

```typescript
const events = await invoke("events_since", { afterSeq: 100 });
```

Returns **persisted** envelopes with `seq > afterSeq`, ascending, in the same shape a live envelope has. Used by the frontend to backfill after a detected sequence gap (`connectEventBus` in `src/lib/event-bus.ts`) and to read history for the Recorder page (`src/lib/recorder/feed.ts`), and by `swarmd` (which reads the same log directly) to replay history to a reconnecting client. Ephemeral types (`worker_output`, `system_metrics`, `system_log`, `agent_turn_delta`, and `worker_input` rows with `source == "terminal"`) never appear in the result, by construction. An engine with no database file has no history and returns an empty page; a configured database file that is missing is an error.

**Parameters:**

| Name       | Type     | Required | Description |
|------------|----------|----------|--------------|
| `afterSeq` | `number` | Yes      | Return events with a greater `seq` |
| `limit`    | `number` | No       | Page size, default and maximum 5000 (`PAGE_LIMIT`); a larger value is silently clamped, not rejected |

The limit counts rows, not bytes: the text of a message (`agent_turn_requested`) is at most 256 KiB of a row, and what a tool was given or returned is not cut at all. `swarmd` sends a page as one frame, however large: 100 messages of 256 KiB make one of about 26 MB, and of more where JSON escapes the text (about 35 MB when it is full of quotes and line breaks). Its write deadline is 40 s, so over a link slower than about 5 Mbit/s such a page of 26 MB is never delivered: the daemon drops the connection, and asking again for the same page ends the same way. A client may also refuse the frame by a cap of its own (16 MiB is a common default). Swarm's own browser build has this limit too, and an earlier one: its backfill always asks for full pages, and it gives up on a reply after 30 s, which takes about 7 Mbit/s for 26 MB. Another client on a slow link asks with a smaller `limit` and pages with `afterSeq`.

`limit` exists for single-row backward hops (`events_since({ afterSeq: causeSeq - 1, limit: 1 })`) as well as bulk backfill, which always wants the largest page.

```typescript
// A single-row backward hop
const [priorEvent] = await invoke("events_since", { afterSeq: causeSeq - 1, limit: 1 });
```

Callers page by re-invoking with the last-seen `seq` as the new `afterSeq` while a full (5000-row) page keeps coming back:

```typescript
let cursor = afterSeq;
for (;;) {
  const page = await invoke<DomainEvent[]>("events_since", { afterSeq: cursor });
  for (const e of page) handle(e);
  if (page.length < 5000) break;
  cursor = page[page.length - 1].seq;
}
```

### `worker_events`

```typescript
const page = await invoke("worker_events", { workerId });
// { events: [...], nextBefore: 48211, asOfSeq: 60412 }
```

Returns one worker's **persisted** envelopes, the newest page first, in the shape [`events_since`](#events_since) gives them. A row is the worker's when its payload's `workerId` names it; a row that only has the worker as `originWorker` is not in it. The thread view reads a thread with it that began before the part of the log the page has loaded (`src/lib/thread/history.ts`). It answers for a worker that has ended too, and an engine with no database file returns an empty last page. Emits no events.

**Parameters:**

| Name        | Type       | Required | Description |
|-------------|------------|----------|-------------|
| `workerId`  | `string`   | Yes      | UUID of the worker |
| `beforeSeq` | `number`   | No       | Return events with a smaller `seq`; without it, from the newest one down |
| `afterSeq`  | `number`   | No       | Return events with a larger `seq`: what came since the last one a client has, without reading the log below it |
| `types`     | `string[]` | No       | Only events of these [type tags](#type-tags), at most 64. An empty list matches nothing |
| `limit`     | `number`   | No       | Most events in the page, default and maximum 5000 (`PAGE_LIMIT`); a larger value is clamped, and 0 counts as 1 |
| `maxBytes`  | `number`   | No       | Most payload bytes in the page, default and maximum 1 MiB (`PAGE_BYTES`); a larger value is clamped. One event that is larger still comes, alone |

**Returns:** `{ events, nextBefore, asOfSeq }`

| Field        | Type             | Description |
|--------------|------------------|-------------|
| `events`     | `StoredEvent[]`  | Oldest first inside the page |
| `nextBefore` | `number \| null` | `beforeSeq` for the next page down; `null` when there is none |
| `asOfSeq`    | `number`         | The newest `seq` in the log when the page was read. Without `beforeSeq`, every event of the worker up to it is in this page or below it |

**An empty page is not the end.** A page also ends when it has looked for 1 s, and may have found nothing by then. Only `nextBefore: null` is the end: `afterSeq` was reached, or the worker's `worker_spawned`, or, for a worker whose `worker_spawned` the log does not hold, the log's first row. So when all pages are read without `types` and `afterSeq` and the oldest event is not a `worker_spawned`, the beginning is not in this log. An id that the log does not know has only empty pages.

**A long tool result comes cut.** An `agent_tool_result` whose `content` holds more than 32 KiB of text keeps the first 32 KiB (`TOOL_RESULT_CAP`), and its payload then says `truncated: true`. A Codex item keeps its `command` and `changes` whole, because they name the call that the result belongs to. `events_since({ afterSeq: seq - 1, limit: 1 })` brings the same row whole. The thread view says "Only The First 32 KB Are Here" under a cut one.

```typescript
// One thread, read back to its first event
const events = [];
let beforeSeq: number | undefined;
for (;;) {
  const page = await invoke("worker_events", { workerId, beforeSeq });
  events.unshift(...page.events);
  if (page.nextBefore === null) break;
  beforeSeq = page.nextBefore;
}
```

The log has no index on the worker, so a call without `types` reads through every row of the stretch it covers: use it for one opened thread, never for each row of a list ([Reading One Thread](performance.md#reading-one-thread)). A call for `worker_spawned` alone reads the rows of that type only, and names a thread that began long ago (`src/lib/thread/names.ts`).

**Errors:** plain strings. `Invalid Arguments: ...`, also `Invalid Arguments: At Most 64 Event Types`; ``Invalid UUID "<workerId>": ...``; `Too Many Reads Are Running. Try Again.` when four of these reads run and none ends within 10 s; and the text of a log that cannot be read.

### `startup_notices`

```typescript
const notices = await invoke("startup_notices");
```

Returns the problems the runtime found while it started, oldest first, as `system_log` payloads (`{ level, message, target, timestamp }`): `Runtime::start` keeps each one for the life of the process, because `system_log` events are never replayed and no client is connected that early. Every call returns the same list; an empty array means the start was clean. A notice that is also emitted live is stored first, so a client that subscribes and then calls this misses none, and sees the same `timestamp` and `message` in both.

**Parameters:** none.

### Subscribing

Application code does not listen on `swarm://events` itself -- it goes through `src/lib/event-bus.ts` (the shell's other event, `swarm://store-problem`, is `src/lib/lazy-store.ts`'s alone), which validates every envelope with zod, drops duplicates (`seq <= lastSeq`), and on a detected gap buffers live events, backfills through `events_since` (over swarmd, only on the live lane: a reconnect's replay up to `replayEnd` is trusted as is), and merges them in by seq: a buffered event below a backfilled row goes out before it (it is ephemeral, or a row already seen), the rest are flushed seq-sorted afterwards, and the rows past the newest buffered event are not dispatched but left to the live lane, since over swarmd the page can overtake ephemeral frames still queued there, which would then arrive as already seen. An empty backfill page means the rest of the gap was ephemeral and is skipped; a failed backfill is retried with exponential backoff and given up on after a bounded number of attempts. It exposes:

```typescript
import { connectEventBus, onEvent, waitFor } from "#lib/event-bus";

// Once, at app bootstrap:
await connectEventBus();

// Worker output (high frequency -- PTY data)
onEvent("worker_output", (e) => {
  const { workerId, data } = e.payload;
  terminal.write(data);
});

// System metrics (every 500ms)
onEvent("system_metrics", (e) => {
  const { cpuPercent, memoryMb, memoryTotalMb, workerCount, timestamp } = e.payload;
  updateMetricsChart({ cpuPercent, memoryMb, memoryTotalMb, workerCount, timestamp });
});

// Bus messages -- delivered unconditionally, no subscription call needed
onEvent("bus_message", (e) => {
  const { topic, payload } = e.payload;
  console.log(`[${topic}]`, payload);
});

// A receipt: await a specific ship_settled instead of polling
const settled = await waitFor("ship_settled");
```

Typed handlers receive the payload parsed by the schema for its event type (`EVENT_PAYLOAD_SCHEMAS` in `src/lib/event-payloads.ts`); an envelope whose payload does not match is logged and not delivered to typed handlers.

---

## Wire Protocol (swarmd)

Everything above describes the Tauri IPC transport (`invoke` / `listen` over `@tauri-apps/api`). `swarmd`, the headless daemon, exposes the SAME registry commands (every command in this document except the [Native Commands](#native-commands-desktop-only) -- `swarm_core::commands::NATIVE_ONLY` -- so 41) and the SAME envelope shape, over one authenticated WebSocket at `/ws`. Frame types are defined once, serde-only, in `swarm_core::protocol` (`crates/swarm-core/src/protocol.rs`, `PROTOCOL_VERSION` 1); the browser-side client is `src/lib/transport.ts`'s `wsTransport`. The server side is `crates/swarmd/src/ws.rs`; running and installing the daemon is covered in [The swarmd Daemon](daemon.md).

### Connecting

```text
1. Open a WebSocket to  ws://<host>:<port>/ws  (wss:// behind a TLS proxy)
2. Send  hello  as the FIRST frame, within 5 seconds, or the server closes the socket
3. Receive  ready  (handshake ack)
4. If hello.lastSeq was non-null: receive zero or more  event  frames (replay), then  replayEnd
   If hello.lastSeq was null (cold attach): receive  replayEnd  immediately, no replay
5. Live: event frames continue arriving; send  rpc  at any time, receive matching  rpcResult
```

Reconnects are just a new socket, from step 1 -- the client treats the replay between `ready` and `replayEnd` as authoritative and never backfills its seq gaps (they are ephemeral events); `event-bus.ts` backfills only gaps on the live lane after `replayEnd`, whose `seq` becomes its cursor. `lastSeq` stays valid across a daemon restart that keeps the same log file, because seqs never repeat in it (on storage that honours flushes, [ADR-0039](adr/0039-event-log-flushes-every-commit.md)). After `swarm-events.db` is deleted or restored from a backup, a client's `lastSeq` can lie past the head: `wsTransport` then finds `ready.serverSeq` below the `lastSeq` it sent and reloads the page, whose new document attaches cold.

The same listener serves nothing but `/ws`, plus the optional static web bundle at `/` when the daemon runs with `--serve-ui DIR` (`pnpm build:web` builds it with `__SWARM_TRANSPORT__` set to `"ws"`; responses carry a strict CSP with `connect-src 'self'` and `frame-ancestors 'none'`, and hidden path segments are 404).

### Frames

Every frame is one JSON text WebSocket message. Five carry a `"frame"` tag; the sixth (`event`) is deliberately BARE:

| Frame | Direction | Wrapped? | Shape |
|-------|-----------|----------|-------|
| `hello` | client -> server | `{"frame":"hello", ...}` | `{ lastSeq: number \| null, token?: string \| null }` |
| `ready` | server -> client | `{"frame":"ready", ...}` | `{ serverSeq: number, version: number, caps: { maxFrameBytes, maxConnections, replayPageSize } }` -- `serverSeq` is the head seq at attach; the caps are the server's limits (below) |
| `event` | server -> client | **bare** -- no `"frame"` key | The exact `DomainEvent` envelope shape from [Events](#events) (`{ seq, ts, originWorker?, causeSeq?, type, payload }`) |
| `replayEnd` | server -> client | `{"frame":"replayEnd", ...}` | `{ seq: number }` -- the replay burst (possibly empty) for THIS hello is over; a client is live only after the `replayEnd` of its CURRENT `hello` |
| `rpc` | client -> server | `{"frame":"rpc", ...}` | `{ id: string, cmd: string, args?: object }` -- `cmd` is any registry command name; omitted or `null` `args` mean none |
| `rpcResult` | server -> client | `{"frame":"rpcResult", ...}` | `{ id: string, ok: boolean, result?: unknown, error?: unknown }` -- correlated to the `rpc` frame by `id`; exactly one of `result`/`error` is present, mirroring `Result<Value, Value>` (the error is a string, or a structured value for the commands that have one) |

A receiver distinguishes an `event` frame from every control frame by the ABSENCE of a `"frame"` key -- a `DomainEvent` never has one, and every control frame always does. This is the exact demux `wsTransport`'s `message` handler performs. A malformed `rpc` frame whose `id` is readable is answered with `Malformed RPC Frame: ...`; one whose `id` is not is ignored (logged server-side). A second `hello` on an established connection is ignored too.

### Auth

There is no unauthenticated mode and no flag that enables one. Four checks run, in this order:

1. **Plaintext exposure gate, on every request** and again in the `/ws` upgrade before it takes any admission permit. Each connection is judged by both of its ends: loopback is always served, private IPv4 (RFC 1918, `100.64.0.0/10`) only with `--allow-plaintext-lan`, anything else never ([Daemon: Reaching the Daemon Off-Box](daemon.md#reaching-the-daemon-off-box)). A refused connection gets `403` with `Plaintext Connections Over A Private LAN Need --allow-plaintext-lan.` or `Plaintext Connections Are Served Only On Loopback And Private IPv4 Networks.`
2. **Host and Origin allow-list, on every request** (the `--serve-ui` routes as well as `/ws`). WebSocket upgrades are exempt from CORS, and a DNS-rebinding page can make a browser send requests to a loopback daemon under an attacker's host name, so the `Host` header (required; the authority of an absolute-form request target counts) and an `Origin` header (when the client sends one) must each name this daemon, or the request is refused with `403` and the reason. A name is accepted when it is: the concrete local address the TCP connection arrived on, as an IP literal with the same port (what makes `--bind 0.0.0.0` usable: a LAN client's `Host: 192.168.1.5:8787` names the interface it reached); any loopback spelling (`localhost`, `127.0.0.0/8`, `::1`) with the same port, when the connection arrived on loopback; or an operator-supplied `--allow-host NAME[:PORT]` entry (a reverse proxy or MagicDNS name; an entry without a port matches any port). Every other DNS name is rejected.
3. **Admission.** A valid `Authorization: Bearer <token>` header on the upgrade takes a connection slot directly. Any other upgrade takes a slot from a separate, smaller pool of pending handshakes (at most 4 per client address, an IPv6 client counted by its `/64`; loopback peers have only the pool), so sockets that never authenticate cannot occupy an authenticated client's slot. A full daemon or pool refuses the upgrade with `503`, as does a daemon that is shutting down (`Daemon Shutting Down.`).
4. **The token.** `hello.token` (or the Bearer header) must match the daemon's 256-bit token, constant-time compared. The token is minted once per data directory (`getrandom`, 64 hex characters) and persists at `<data_dir>/daemon-token` across restarts, created atomically and already private (mode `0600` on Unix; on Windows a DACL reduced to the current user's SID). A client authenticating through `hello` takes its slot after the token is checked, or is closed with `1013 Try Again Later` if the daemon filled up meanwhile.

Close codes: `1008 Policy Violation` (no `hello` within 5 s, a first message that is not a valid `hello`, or more than 4 pings or pongs before it), `4401` (a missing or wrong token), `1013` (daemon full), `1011 Internal Error` (the replay could not read the log: the client reconnects and retries rather than believing it is caught up), `1001 Going Away` (the daemon is shutting down). A close before the connection is established gets 1 s to be written; a client that is not reading then loses the socket without it. Messages, and single frames, are capped at 2 MiB from the first byte, authenticated or not.

An authenticated connection is sent a WebSocket ping every 20 s, never a second one while the first is unanswered, and is dropped without a close frame (the client sees `1006`) once 60 s pass with no frame from it, its pong included (the 60 s is the ping interval plus the 40 s liveness timeout; an unanswered ping always gets 40 s for its pong from when it is written, which a slow batch can push past the 60 s mark, and a pong that arrives while the rest of its ping's batch is still being written counts from when that batch is written), or once one batch of frames to it (up to 64, and none is added once they hold 256 KiB) takes longer than 40 s to write; reconnect with `lastSeq` as after any drop. Each ping's application data is an eight-byte big-endian counter, and only a pong that echoes it answers that ping, as RFC 6455 requires and as browsers and tungstenite do by themselves; any other pong counts only as a frame heard.

The daemon prints its connect URL with the token ONLY in the fragment, and only to a terminal; under a service manager it logs the address and the command that prints the URL (`swarmd connect-url`):

```text
Swarm Daemon Listening On http://127.0.0.1:8787/#t=<token>
```

The browser client (the `pnpm build:web` bundle; the desktop build leaves a `#t=` fragment alone) reads the fragment when `src/lib/transport.ts` initializes, persists it to `sessionStorage` (with an in-memory fallback), and scrubs it from the URL and its history entry (`history.replaceState`). A tab whose token was refused reloads with the fresh fragment still in its URL, and the reloaded page reads and scrubs it the same way at module init. Until that script runs, on a first load or after such a reload, the fragment is visible in the address bar, and a page that fails to boot before then leaves it there. Being a fragment, not a query param, it is never sent to the server or logged by an intermediary proxy.

Past authentication, every `rpc` goes through `Registry::dispatch_remote`, which applies each command's `RemotePolicy` (see [Who Can Call What](#who-can-call-what)): `read_file` / `write_file` are `Denied` outright, `read_config` / `write_config` are `SecretFiltered`, and everything else is `Allowed`. A contract test pins both sets.

**The trust boundary this does NOT close:** an authenticated remote client gets arbitrary command execution on the daemon's host. [`spawn_worker`](#spawn_worker) takes `shell` / `env` / `cwd` and starts a real process; [`worker_input`](#worker_input) writes raw bytes to that process's stdin. This is not an oversight -- running commands on the host IS the product (a worker is a PTY-backed shell, and driving it remotely is the whole point). The token is the ONLY thing standing between "an authenticated Swarm user" and "a shell as the user running `swarmd`" -- treat it exactly like an SSH private key: never commit it, never paste it into a chat, and assume anyone who has it can do anything that user can do. `RemotePolicy` narrows WHICH commands are reachable at all (no filesystem browsing, no secret-key access) but does not, and cannot, sandbox what an *allowed* command can do once invoked.

### Limits

| Limit | Value |
|---|---|
| Authenticated connections (`maxConnections`) | 32 |
| Pending (pre-`hello`) handshakes / per client address | 16 / 4 |
| Message and frame size (`maxFrameBytes`) | 2 MiB |
| Time to send `hello` | 5 s |
| In-flight `rpc` calls per connection | 8 |
| Replay page size (`replayPageSize`) | 5000 |
| Shutdown drain | up to 5 s for requests, again up to 5 s for sockets and in-flight RPCs |

### Replay and backpressure

`lastSeq` in `hello` resumes exactly where a disconnected client left off: the server pages `events_since(lastSeq, 5000)` from the log until a short page arrives, sending each row as an `event` frame, then sends `replayEnd`. The connection subscribes to the engine's fanout BEFORE reading the head seq, so nothing published in between is missed, and a seq filter drops whatever a replay already delivered. `lastSeq: null` is a cold attach -- no replay at all; the client hydrates via the snapshot commands (`list_workers`, `list_sessions`, `list_agent_sessions`, ...), exactly like a fresh desktop launch. A `lastSeq` past the log head (the log was deleted or restored) is treated the same way: no replay, and `replayEnd.seq` is the head.

`ready`, `replayEnd`, and every `event` frame (replayed or live) share ONE bounded (4096) FIFO lane per connection -- this is what guarantees wire order matches seq order; splitting them across lanes would let a live event race a replay page and deliver frames out of seq order. Persistent events always enqueue, blocking the CONNECTION (never the engine) if the lane is momentarily full. Ephemeral events (`worker_output`, `system_metrics`, `system_log`, `agent_turn_delta`, terminal-source `worker_input`) are dropped once 512 frames are queued, so an ephemeral flood can never starve a persistent frame's send -- but anything that DOES get enqueued keeps its FIFO position. A slow link degrades to a choppy terminal and sparse metrics, never a stale or wrong application state.

`rpcResult` frames (no seq, no ordering relationship to the event stream) and close frames ride a separate bounded (256) control lane that the writer serves before the event lane (only a liveness ping, which has a one-slot lane of its own, goes ahead of it), so a PTY flood cannot delay an RPC result -- the command that would stop the flood among them. Concurrently in-flight `rpc` tasks are capped per connection (8): above the cap, a new `rpc` frame gets an immediate `rpcResult` with `ok: false` and `Too Many Concurrent RPC Calls On This Connection.` rather than spawning an unbounded number of handler tasks. The daemon imposes no deadline on an `rpc`. The client-side `wsTransport.invoke` bounds every outstanding `rpc` by `rpcDeadlineMs(cmd)` (`src/lib/transport.ts`: for the git-backed ship commands and the two comparisons of a worktree, the summed budgets of the git calls the command runs plus a margin; `DEFAULT_RPC_DEADLINE_MS` for everything else), so a wedged call fails loud instead of hanging. A call whose `rpcResult` misses its deadline rejects with `RpcTimeoutError`, and one still pending when the socket closes rejects with `RpcConnectionLostError`; both mean the outcome is unknown, not that the command failed, and a late `rpcResult` inside the deadline is accepted normally. Because the daemon emits `system_metrics` every 500 ms, the client abandons a silent socket: the rpc watchdog one with a pending `rpc` that delivered no frame for `DEFAULT_RPC_DEADLINE_MS`, so a dead link is noticed within about two such periods regardless of a long command's deadline, and the idle watchdog one that is ready, has a `swarm://events` listener and delivered no frame in its window (`IDLE_SILENCE_MS`, 5 s, doubled for the next socket after each idle trip up to `DEFAULT_RPC_DEADLINE_MS`, because a message still in transit is invisible to the page and holds the heartbeats behind it; a widened socket watches at 5 s again once its replay has ended and a check sees a frame); the reconnect then replays the log from `lastSeq`.

A connection that falls behind the server's broadcast fanout sees `RecvError::Lagged` internally -- the server heals it by re-running the identical `events_since` paging from its own last-sent cursor, transparently to the client (no "lag" frame exists; it looks like an ordinary, possibly-larger replay burst). Healing is repeatable.

---

## Built, Not Wired

Implemented and tested in Rust, but with no frontend caller in the shipped app (or with a placeholder value). They are the backend half of features that are not connected yet, and their examples above document what the Rust side does *if* called. The four commands below are listed in `NOT_WIRED` (`src-tauri/src/commands/mod.rs`), which two contract tests read: `frontend_invokes_every_wired_command` requires that no frontend source names one (a command that gains a caller must leave the list), and `app_commands_are_granted_one_by_one` requires that the desktop webview's capability grants none of them, so the desktop app cannot invoke them. They stay in the registry, where a `swarmd` client can call them under their `Allowed` policy.

| Piece | Status |
|-------|--------|
| [`bus_send`](#bus_send), [`bus_list_channels`](#bus_list_channels) | Fully routed (`bus_message` reaches every client), but no UI surface invokes either. |
| [`get_session`](#get_session), [`agent_shutdown`](#agent_shutdown) | Registry commands with no frontend caller: the app lists sessions with `list_sessions`, and `kill_worker` shuts a session's agent down. |
| Provider ids `open_code`, `gemini`, `webview_anthropic` | Reserved wire names with no Rust adapter: `agent_spawn` and `agent_probe` refuse them with `Provider Not Supported By The Backend: <id>.` The webview chat path (`webview_anthropic`) lives in TypeScript and cannot implement the session trait. |
| `WorkerState` `idle`, `worker_input` `source: "automation"` | Wire values the backend accepts but nothing produces today. |
