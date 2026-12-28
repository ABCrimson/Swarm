# Architecture

> The current-state reference for Swarm: how the system is put together **at this
> commit**. Why it is shaped this way, and what each part replaced, is in the decision records under
> [`docs/adr/`](adr/README.md); links below point at them. Wire contracts (command arguments, event
> payloads, `swarmd` frames) are in [api.md](api.md), the operator guide for the daemon is in
> [daemon.md](daemon.md), and the module docs (`//!`) in the Rust source are the finest-grained
> description of each component.

## Contents

- [System overview](#system-overview)
- [Repository layout](#repository-layout)
- [Backend](#backend)
  - [The command registry](#the-command-registry)
  - [Ordered Event Core](#ordered-event-core)
  - [Event catalogue](#event-catalogue)
  - [Workers and PTYs](#workers-and-ptys)
  - [Worktree Isolation](#worktree-isolation)
  - [Ship Chain](#ship-chain)
  - [Reading A Worktree](#reading-a-worktree)
  - [The Causal Record](#the-causal-record)
  - [Adapter Layer](#adapter-layer)
  - [Message Bus](#message-bus)
  - [Sessions, config and the data directory](#sessions-config-and-the-data-directory)
  - [Metrics](#metrics)
  - [Errors](#errors)
- [Desktop shell](#desktop-shell)
- [Runtime Modes](#runtime-modes)
- [Frontend](#frontend)
  - [Boot](#boot)
  - [Event bus and transport](#event-bus-and-transport)
  - [State](#state)
  - [Pages and components](#pages-and-components)
  - [Causality Graph](#causality-graph)
  - [AI chat paths](#ai-chat-paths)
  - [WebGPU background](#webgpu-background)
- [Security boundaries](#security-boundaries)
- [Known gaps](#known-gaps)

---

## System overview

Swarm supervises many coding agents at once. A **worker** is a shell on a real
pseudo-terminal, optionally given its own git worktree, optionally driving a provider agent (Claude
Code or Codex) over a structured protocol. Everything that happens is an **event** on one ordered
stream backed by a SQLite log, which the UI renders, a PR body cites, and a headless daemon replays to
remote clients.

It is a Tauri 3 desktop app (alpha, `tauri-runtime-wry`) with a React 19 frontend, and the same Rust
core also runs headless as `swarmd`:

```text
   ┌─────────────────────────── React 19 frontend (src/) ────────────────────────────┐
   │  pages · components · hooks · Zustand/Jotai stores · event bus · WebGPU canvas  │
   └───────────────┬────────────────────────────────┬────────────────────────────────┘
        Tauri IPC  │ invoke() / listen()            │ WebSocket /ws  (pnpm build:web)
   ┌───────────────┴───────────────┐ ┌──────────────┴───────────────┐
   │ swarm-desktop  (src-tauri/)   │ │ swarmd  (crates/swarmd)      │
   │ forwarders · plugins · window │ │ auth · replay · rpc · UI dir │
   └───────────────┬───────────────┘ └──────────────┬───────────────┘
                   └────────────────┬───────────────┘
                   ┌────────────────┴────────────────┐
                   │ swarm-core  (crates/swarm-core) │  Tauri-free
                   │ Runtime · Registry · engine · … │
                   └─────────────────────────────────┘
```

Principles that hold throughout:

1. **Rust owns the mutable state** (workers, sessions, the scheduler, the event log). The frontend is
   a projection of the event stream plus snapshot commands, never a second source of truth.
2. **One ordered stream.** Every backend event gets a `seq` from a single writer; consumers detect gaps
   and heal them from the log ([ADR-0003](adr/0003-single-writer-ordered-event-log.md)).
3. **Measured, not inferred.** Causality, ship evidence and capabilities are recorded or observed;
   nothing is guessed to make a view look complete
   ([ADR-0005](adr/0005-provenance-recorded-never-inferred.md)).
4. **Nothing blocks an async thread.** Git, PTY writes, SQLite and process reaping run on
   `spawn_blocking` or on named dedicated threads.
5. **Wire conventions.** Command names and event `type` tags are `snake_case`; payload and argument
   fields are `camelCase`; UI strings are Title Case.

## Repository layout

| Path | What it is |
| --- | --- |
| `crates/swarm-core/` | The Tauri-free domain library. No `tauri*` dependency (CI checks `cargo tree`). |
| `crates/swarmd/` | The headless daemon: `auth`, `cli`, `exposure` (the plaintext exposure gate), `ws`, `serve_ui`, `stall` (the HTTP write-stall watch), and per-user service units in `service/`. |
| `src-tauri/` | `swarm-desktop`, the Tauri shell: `lib.rs`, `startup.rs`, `lifecycle.rs`, `message_box.rs`, `quit_guard.rs`, `attention.rs`, `dialog_grants.rs`, `build.rs` (ACL manifest), `commands/{mod,native,command_list}.rs`, the test-only contract checks `capability_contract.rs`, `config_contract.rs` and `frontend_contract.rs`, `capabilities/default.json`, `tauri.conf.json`. |
| `src/` | The frontend. `boot.ts` → `main.tsx` → `App.tsx`; `components/`, `hooks/`, `lib/`, `store/`, `pages/`, `workers/elk.worker.ts`, `styles/`, `test/`. |
| `e2e/` | Playwright specs against the web build; no Tauri backend (the transcript, recorder, thread and rail specs stand one in at the IPC boundary, `e2e/tauri-ipc.ts`), and `serve-ui.spec.ts`, `thread.serve-ui.spec.ts` and `thread-history.serve-ui.spec.ts` drive the `--mode web` bundle against a stand-in for the `swarmd` socket (`e2e/swarmd-ws.ts`). `pictures.ts` (`pnpm pictures`) takes the site's pictures of the app the same way. Chromium by default locally, WebKit and Firefox as opt-in projects; CI runs the Chromium and WebKit projects with `--shuffle` ([e2e.md](e2e.md)). |
| `biome-plugins/` | The raw-OKLCH GritQL plugins, their fixtures and `check-raw-oklch.ts` (`pnpm check:raw-oklch`). |
| `scripts/`, `site/` | The React Compiler gate (`check-react-compiler.ts`), the first screen's weight gate (`check-first-screen.ts`), the mark's files (`make-mark.ts`, `pnpm mark`), `sync-reference-repos.ts` (pinned upstream sources into the gitignored `.repos/`) and the documentation site build. |
| `docs/` | This file, [api.md](api.md), [daemon.md](daemon.md), [adr/](adr/README.md), and the rest. |

The Rust workspace (`Cargo.toml`, `Cargo.lock`, `clippy.toml`, `deny.toml`, `rust-toolchain.toml`) is
at the repository root; run cargo from there. The frontend uses Node subpath imports
(`package.json` `imports`): `#components/*`, `#store/*`, `#lib/*`, `#hooks/*`, `#pages/*`,
`#styles/*`, `#test/*`.

---

## Backend

`swarm-core` modules:

| Module | Role |
| --- | --- |
| `runtime` | `Runtime::start` / `shutdown`: the one constructor both shells call. |
| `commands` | The command `Registry`, `RemotePolicy`, and one handler module per area. |
| `events`, `orchestration` | The `SwarmEvent` enum and `EventSink`; the single-writer `OrchestrationEngine` and its SQLite `EventLog`. |
| `worker` | `handle` (config, state), `lifecycle` (spawn, pause, resume, resize, input, kill), `pty`, `proc` (piped children and the NDJSON framer), `tree_kill` (starts a child with a process tree of its own, and ends that), `registry`. |
| `agent` | `adapter` (trait pair, capabilities), `claude_code`, `codex`, `snapshot` (a session as a list shows it, an open question and how it ends), `delivery` (how far a line to a provider got), `child_leases` (unreaped provider children a kill waits on), `scheduler`, `registry`. |
| `git` | `cli` (runner, probe), `repo`, `worktree`, `belongs` (whether a worktree still leads to its repository), `remote`, `ship/*`, `causal`, and `changes` with `sealed`, `index_file` and `inside` (a worktree compared without obeying its repository). |
| `session` | `manager` (in memory), `persist` (`sessions.json`). |
| `bus` | `channel` (topic registry), `router` (a send becomes an event). |
| `config`, `state_file`, `stores`, `paths`, `clock`, `error`, `lock`, `metrics`, `protocol`, `redact`, `secrets` | Settings file, atomic JSON files, the webview's three store files (settings, snapshots, templates), data-directory paths, epoch timestamps, `AppError`, the single-instance lock, sampling, `swarmd` frames, secret redaction and size capping for surfaced text, the API key's store (OS keychain, or `swarm-secrets.json`). |

**Start** (`Runtime::start`): take the single-instance lock ([ADR-0025](adr/0025-single-instance-lock.md));
open the event log and start the writer; build the worker registry, session manager, bus and router;
load `sessions.json`; apply the persisted `max_workers`; start a background task that probes git and
prunes worktrees of `default_repo_root`; start the metrics loop; build both adapters, the agent session
registry and the scheduler; apply the persisted `agent_concurrency`.
**Shutdown** (`Runtime::shutdown`, once, on exit): stop the metrics loop, mark every worker closing until the
end, so that nothing more is dispatched, end every message that waits for an agent, shut every live agent
session down (in-flight turns get their settlement) and wait until the scheduler is idle, all within the
caller's session budget (2.5 s in both shells; a slow log takes nothing from it, since an ending needs only to
be queued by then). A session that outlasts the budget, as a hung provider on a busy host can, ends its
questions and its turn in the log at once (`AgentSession::end_in_log`), and nothing its provider still does is
logged; that takes milliseconds, and at most 1 s if the scheduler hangs. Then drain the event writer and record the exact head seq. Closing the event sinks and queuing the
writer's shutdown barrier are one step under the sinks' lock, which every emit holds across its closed check and
its send, so an emit racing shutdown is either queued ahead of the barrier or refused at the sink; a record
found behind the barrier is logged at error level with its type tag, never emitted. The drain has no budget: it
returns once the writer has committed the last event accepted before it, however slow the disk's flushes are,
and only a 120 s `DRAIN_CEILING` ends it early, logged at error level with the number of accepted events left
unpersisted. `Runtime::shutdown` kills no PTY worker; `swarmd` stops them itself first (see [Runtime
Modes](#runtime-modes)).

### The command registry

Every handler's logic exists once, in `swarm_core::commands::*`, keyed by name in a `Registry` with a
declared `RemotePolicy` ([ADR-0021](adr/0021-command-registry-remote-policy.md)). The desktop shell
calls `Registry::dispatch`; `swarmd` calls `Registry::dispatch_remote`, which enforces the policy.
Arguments are one JSON object (omitted or `null` becomes `{}`; anything else is refused). There are
**41** registry commands, plus **8** native ones that exist only in the desktop shell
(`check_for_updates`, `open_worker_directory`, `send_notification` and the five `store_*` commands
over the webview's store files; `NATIVE_ONLY`).

| Area | Commands | Remote policy |
| --- | --- | --- |
| Workers | `spawn_worker`, `pause_worker`, `resume_worker`, `kill_worker`, `list_workers`, `worker_input`, `resize_worker`, `set_max_workers` | Allowed |
| Git and ship | `validate_repo_root`, `git_ship_preflight`, `git_stage_commit`, `git_push`, `ship_compare_url`, `ship_context`, `worker_changes`, `worker_file_diff` | Allowed |
| Sessions | `create_session`, `delete_session`, `list_sessions`, `get_session`, `session_add_worker`, `session_remove_worker` | Allowed |
| Provider agents | `agent_turn_started`, `agent_spawn`, `agent_send_turn`, `agent_cancel`, `agent_shutdown`, `agent_probe`, `agent_permission_respond`, `set_agent_concurrency`, `list_agent_sessions` | Allowed |
| Config | `read_config`, `write_config` | SecretFiltered |
| Files | `read_file`, `write_file` | Denied |
| Metrics, log, bus | `get_metrics`, `events_since`, `worker_events`, `startup_notices`, `bus_send`, `bus_list_channels` | Allowed |

`Allowed` includes `spawn_worker` and `worker_input`: an authenticated remote client runs commands as
the daemon's user. That is the product, not a gap. A contract test pins the `Denied` and
`SecretFiltered` sets by name, and the desktop shell's forwarder list is compared with `Registry::keys()`
and `NATIVE_ONLY`.

### Ordered Event Core

Every backend event passes through `OrchestrationEngine` ([ADR-0003](adr/0003-single-writer-ordered-event-log.md)):

```text
any thread/task ──EventSink::emit / emit_with / emit_awaiting_seq──▶ one FIFO channel
                                                                          │
                                         swarm-event-writer thread (the only seq writer)
                                          seq += 1; ts = now
                                          reserve seq block (past the reservation) ── fails ─▶ drop, no emit
                                          is_persistent(event)? ── yes ─▶ EventLog::append  (SQLite WAL)
                                                                            └─ fails ─▶ drop, no emit, system_log
                                          emit(DomainEvent)  ──▶ shell's closure ──▶ "swarm://events"
                                          head_seq = seq
                                          broadcast fanout (4096, lossy under lag)
                                          ack.send(seq)            (emit_awaiting_seq only)
```

- **Envelope:** `{ seq, ts, originWorker?, causeSeq?, type, payload }`; the optional fields are absent,
  not `null`.
- **Seqs** are unique and strictly increasing for the life of the data directory. The writer reserves
  them in blocks of 1024 in the log's `meta` table before issuing them, and that reservation is
  committed (flushed, see Durability below) before the first seq of the block is issued, so a process
  crash, an OS crash or a power loss (on storage that honours flushes) skips at most one block and
  never reuses a seq; a clean shutdown records the exact head. Persisted seqs therefore have gaps
  (ephemeral events consume seqs too).
- **Log:** `<data dir>/swarm-events.db`, SQLite in WAL mode with `synchronous=EXTRA` and `fullfsync`,
  schema version 2 on a `PRAGMA user_version` ladder whose rungs each run in a transaction:
  `events(seq PK, ts, type, payload, origin_worker, cause_seq) STRICT` with an index on `(type, seq)`,
  and `meta`. A database newer than the build is refused. The writer owns the only read-write
  connection; readers open their own read-only. A new file is set to `auto_vacuum = INCREMENTAL` before
  `journal_mode = WAL` (after WAL, or once a table exists, the pragma is a silent no-op); a log created
  without it keeps mode 0 and opens unchanged, since only a full `VACUUM` changes the mode. Nothing frees
  pages yet: no event is ever deleted until retention exists ([Roadmap](roadmap.md), W2.J).
- **Persistence by exclusion** ([ADR-0004](adr/0004-persistence-by-exclusion.md)): never persisted are
  `worker_output`, `system_metrics`, `system_log`, `agent_turn_delta`, and `worker_input` whose
  `source` is `terminal`. Everything else is appended before it is emitted.
- **Fails closed** ([ADR-0034](adr/0034-persist-before-emit-fails-closed.md); `engine.rs`, "Failing closed"): an event whose seq cannot be reserved, or whose
  append fails, reaches no delivery path (neither the shell's `emit` closure nor the fanout), does not
  move `head_seq`, and drops its `emit_awaiting_seq` ack so the awaiting caller sees an error. A failed
  reservation rolls the seq counter back and the next event retries. A failed append leaves a one-seq
  gap that one ephemeral `system_log` error event explains, and clients backfill an empty page and
  skip it. So an event a client saw live is always readable from the log
  (`test_failed_persist_emits_nothing_and_holds_the_head`).
- **Durability** ([ADR-0039](adr/0039-event-log-flushes-every-commit.md)): the writer connection runs
  `synchronous=EXTRA` (FULL's WAL sync after every commit, and the level SQLite documents as durable if WAL is
  ever refused) and `fullfsync=1` (macOS otherwise calls a plain fsync that leaves data in the drive cache), and
  `EventLog::open` fails if SQLite reports anything weaker. A committed event append and a committed seq
  reservation therefore survive a process crash, an OS crash and a power loss, on storage that honours
  fsync/flush. Not guaranteed: a drive or filesystem that acknowledges a flush it has not performed; an event
  whose append had not committed when the process died (it was never emitted either); ephemeral events, which
  are never stored. Persist-before-emit orders the log write before the emit; it is not one atomic transaction
  with the effect the event describes. A PTY write or a git push can happen with no event recorded if the
  process dies between the effect and the append. A message to an agent cannot: its `agent_turn_requested` is on
  disk before the message is queued, and only the turn's start and its ending can be missing. And an event can
  be recorded for an effect that then fails. Consumers must treat the log as the record of what was announced,
  not proof the effect completed. The cost is one flush per persistent event on the writer thread, and ephemeral
  events queued behind it wait too ([Event Log Persistence](performance.md#event-log-persistence)).
- **Replay:** `events_since(afterSeq, limit?)` returns persisted rows after a seq, ascending, capped at
  (and defaulting to) 5000 per call. Clients use it for gap backfill; `swarmd` for connection replay.
- **One thread:** `worker_events(workerId, beforeSeq?, afterSeq?, ...)` returns one worker's persisted rows, newest page
  first, bounded in rows, bytes and time, with a tool result over 32 KiB cut and marked. The thread view uses it
  for a thread that began before the loaded log, and shows it joined with what that log has
  ([A Thread That Began Before The Loaded Log](threads.md#a-thread-that-began-before-the-loaded-log)). No index names the worker, so it reads through the log and is
  never a read for each row of a list ([Reading One Thread](performance.md#reading-one-thread)).
- **Receipts:** a terminal outcome is its own event (`ship_settled`, `agent_turn_settled`,
  `agent_permission_resolved`), never a flag on a stream event; the frontend awaits it with `waitFor`.

#### Provenance: who populates it

`originWorker` is the **causer**, a payload's `workerId` the **subject**
([ADR-0005](adr/0005-provenance-recorded-never-inferred.md)). Only these paths stamp it:

| Path | `originWorker` | `causeSeq` |
| --- | --- | --- |
| Webview AI tool calls (`spawn_worker`, `kill_worker`, `run_command`, `write_file`) | the calling panel's worker | the turn's `agent_turn_started` seq |
| Every event of a provider agent's turn, from `agent_turn_dispatched` to `agent_turn_settled`, a tool result that comes later, and the settle of a message that never became a turn | none (a human) | the seq of the message's `agent_turn_requested` |
| A turn that Codex runs by itself (a thread goal), a Codex sub-agent's questions | none | none: they answer no message |
| `bus_message` | the sender | whatever the caller cites (`bus_send` takes an optional `causeSeq`) |
| Terminal keystrokes (`worker_input`, `source: terminal`) | none (a human) | none |
| `worker_input` with `source: automation` | none | none; no shipped caller |
| Palette and UI actions, session CRUD | none | none |
| Ship commits (`commit_created`) | none | none |

### Event catalogue

31 event types, one `snake_case` tag each (`SwarmEvent` in `events/emitter.rs`; `swarm_event_tags!`
keeps the tag list exhaustive). Payload fields are `camelCase`; each type's payload and whether it
persists are in [api.md](api.md#type-tags), and the rule itself is Persistence by exclusion under
[Ordered Event Core](#ordered-event-core).

`system_metrics` carries only measured values; nothing counts provider requests, so it has no request-rate field.

### Workers and PTYs

`WorkerRegistry` holds live workers in a `DashMap<Uuid, WorkerHandle>` (sharded locks) and the system
config (`max_workers`, default 64, range 1 to 256; `worktrees_root`) behind a `parking_lot::RwLock`.
`reserve()` admits a spawn against `max_workers` before anything is created and returns
`RegistryFull` when the registry is at capacity. State changes use `update_state_if`, a compare-and-set
under the entry's lock. Callers clone what they need (a PTY writer, the master) out of an entry before
any blocking call, so a blocked write can never stall a kill on the same shard.

A worker's state is `idle` (in the wire enum but never produced: a worker is `running` from
registration), `running`, `paused` (state only on every platform; no signal reaches the process), or
`error` (terminal: the shell exited on its own; the worker stays registered with its output and worktree
until it is killed).

The shell runs on a `portable-pty` pair (ConPTY on Windows). `spawn_pty` keeps the master for the
worker's life (it resizes the terminal and, on Windows, owns the pseudoconsole) and hands the slave to
the shell, then drops it. Three named threads per worker act only after `worker_spawned` is emitted:
`pty-<id8>` (blocking reads of up to 8 KiB, UTF-8 decoded across chunk boundaries), `pty-emit-<id8>`
(emits that text as `worker_output`, the first piece after a pause at once and the rest gathered for
8 ms per event) and `pty-exit-<id8>` (polls the shell; a shell that exits by itself moves the worker
to `error`). On Windows the first output is a cursor-position query (`ESC [ 6 n`) that the terminal
must answer before the shell renders, which xterm.js does once attached. Every window that shows the
worker answers, and a shell reads a second answer as typed text, so an answer names its question by the
`seq` of the output it stood in and `do_worker_input` writes only the first (`WorkerRegistry::claim_answer`).

ConPTY reprints its whole screen after a resize, and builds before 21376 do not reflow wrapped lines, so
xterm.js must know the build or an open terminal made taller loses scrollback. `worker_spawned` and
`list_workers` carry it as `windowsBuild`, and `useTerminal` sets `windowsPty` from that alone: the
daemon's host decides, not the system the browser runs on.

`kill_worker` stops the worker's provider session before it touches the worker, so no provider runs
against a checkout being removed:

1. It marks the worker closing in the `AgentSessionRegistry`. From then on a new session attach (`agent_spawn`),
   a new turn (`agent_send_turn`) and every session lookup for the worker (turn dispatch, `agent_cancel`,
   `agent_permission_respond`) fail with ``Worker `<id>` Is Closing`` (`AppError::WorkerClosing`). An attach
   still in its handshake is abandoned at once: its spawn future is dropped, which kills the CLI it started, and
   it emits no `agent_session_started`. The kill then waits for the attach permits that remain (each attach
   holds one from before its handshake until it registers its session), which is only an attach whose handshake
   finished as the mark rose: it cannot register its session, shuts the session down itself and reports no
   surviving worker, so the wait is that session's teardown. It waits for the send permits too: an
   `agent_send_turn` holds one from before its message is written down until it is queued. A message that a slow log
   still has not taken 250 ms after the mark is given up, and its ending follows its row.
2. It takes the worker's waiting messages out of the scheduler's queue and ends each with a cancelled
   `agent_turn_settled`, before the session is stopped: the end of the running turn would let the next one
   start. After step 1 every message written down for the worker is in that queue, was
   dispatched (its session or the scheduler ends it) or was refused.
3. It removes the worker's session, one a drained attach registered included, and shuts it down, so the provider
   and its process tree are stopped and reaped (stdin closed; then, if the provider still runs after its grace,
   a forced tree kill: `SIGKILL` to its process group on Unix, the end of its job object on Windows, which also
   ends the `node` beneath npm's `codex.cmd` and what a command in Git Bash started; a Claude CLI mid-turn gets
   no grace, so its tree is killed first and its stdin closed after, and it cannot exit 0 on that EOF instead).
   A kill also ends what a provider that exits by itself leaves running (`AgentSession::kill`). A failed
   shutdown is logged and never fails the kill. It then waits for any other shutdown of that session still
   running (an overlapping kill's, or `agent_shutdown`'s): a session leaves the registry only through
   `take_session`, which removes it and counts a `SessionStop`, or by being replaced in `AttachPermit::insert`,
   which counts a `SessionStop` for the replaced session and drops it when that session's background shutdown
   ends. Then it waits, up to 10 s, until every provider child started for the worker has been reaped: an
   abandoned attach's CLI is killed when its spawn future drops but reaped in the background, and it runs in
   the worktree step 4 removes. Each adapter holds a lease per child (`agent::child_leases`) from before the
   start is queued until after the reap.
4. It removes the worker from the registry, kills and reaps the shell, **then** releases the writer
   and master (on Windows dropping the master closes the pseudoconsole under the shell), then removes
   the worktree and emits `worktree_removed` and `worker_killed`. Only the shell is signalled.
5. It clears the closing mark; later calls for the worker get ``Worker `<id>` Not Found``.

When `kill_worker` returns, no provider session of the worker is registered, still handshaking or
still shutting down, and no message waits for it; a turn in flight is settled by the session's shutdown.
`Runtime::shutdown` stops each worker's session the same way (steps 1 to 3, without the wait for reaped
children) and does not kill the worker.

### Worktree Isolation

A spawn with `repoRoot` set and `isolation` of `worktree` (the default) runs in its own `git worktree`
([ADR-0007](adr/0007-worktree-per-worker-system-git.md), [ADR-0008](adr/0008-worktree-removal-never-forces.md)):

```text
spawn_worker(config)
  reserve capacity ─▶ belongs::begin_from(repoRoot): checkout, repository, shared directory ─▶ head_sha
  ─▶ git worktree add -b swarm/<slug>-<id8>  <worktrees_root>/<repo>-<hash8>/w-<id8>   (CREATE_TIMEOUT)
  ─▶ git worktree lock  (reason: the worker id)
  ─▶ spawn_pty(cwd = worktree) ─▶ register ─▶ emit worker_spawned, then worktree_created
  any step failing ─▶ roll back the shell, worktree and unchanged branch; the spawn fails (no fallback cwd)
    (a refused `git worktree add -b` deletes the branch it created with `git branch -d` when the tip is
     still the base; a timed-out add, or one whose post-checkout hook failed, also removes the
     directory and the worktree entry it created)

kill_worker(id)
  mark closing + wait for attaches ─▶ shut the provider session down
  ─▶ kill + reap shell ─▶ belongs::astray? stays_on_this_machine? (if not: nothing below runs, and all
     stays, locked)
  ─▶ git worktree unlock ─▶ git worktree remove   (never --force; REMOVE_TIMEOUT)
  disposition: removed | preserved_dirty (git refused: modified or untracked files)
    | preserved_astray (git would go to another repository or machine) | failed (anything else)
  removed and the branch tip == base_commit ─▶ git branch -d   (never -D)   else the branch stays
  emit worktree_removed, worker_killed
```

`worktrees_root` defaults to `~/.swarm/worktrees`. Every mutating call runs under `RepoLocks`, keyed by
the canonical repo toplevel, with one retry after 200 ms on lock contention. A startup `git --version`
probe requires 2.32 or newer (a `system_log` event reports otherwise, and `startup_notices` keeps it for clients that attach later), and a startup
`git worktree prune` runs against `default_repo_root` (for a worker's worktree, against its repository). With no `repoRoot` the spawn is unisolated, as
a plain shell at `cwd`. `WorkerConfig`: `name, shell, cwd, env, rows, cols, repoRoot, isolation`.

**A worktree must still belong to the repository it was made from** (`git/belongs.rs`). Git run there goes
where its `.git` file says, and the agent can write that file: to a repository whose hooks and configuration
git then obeys, or on Windows to a share, which is offered the user's login. So every command that runs git in
such a worktree asks first: Ship, `worker_changes`, `worker_file_diff`, the kill and the rollback of a spawn.
The answer compares the texts of three files with what Swarm knows by itself, the worktree's path and the
repository's shared directory, and opens nothing because a file names it: `<worktree>/.git`, a regular file, must
name an entry of the shared directory's `worktrees/`, and that entry's `gitdir` this worktree and its `commondir`
the shared directory. A new place where git runs in a worktree must call `astray`. The refusal says which of
them is wrong and how to mend it (the texts are in
[api.md](api.md#a-worktree-that-swarm-runs-no-git-in)). A repository that a person moved is
refused too, until something stands at its old path: its new place is written only in files that an agent can
write. A worker without a worktree of its own works in the person's folder, and is not asked about.

**A worker's worktree is no repository of another worker.** A person can choose one as the folder of a new
worker, so `belongs` knows every worktree that Swarm made, from the spawn and at a start from the log's
`worktree_created` rows. It asks the same question first, begins the new one at the commit checked out there,
and records the repository that the first worker has. So git never runs in the first worktree for the second
worker, whatever the first agent writes later.

Not covered: a `.git` that is swapped between this look and git's own is not seen. An agent that may write into
the repository's shared directory, which a commit of its own needs, can change the configuration and the hooks
there, as any program of the user can. Another repository that stands inside a worker's worktree is not one
that Swarm made: a person who chooses that very folder for a new worker has git obey it.

### Ship Chain

A finished worker becomes a real commit, a real push and a prefilled GitHub compare page, with no AI in
the mechanics ([ADR-0009](adr/0009-ship-chain-structural-guarantees.md)). The logic is
`swarm_core::git::ship`; `commands/git.rs` emits events and marshals arguments.

| Command | What it does |
| --- | --- |
| `git_ship_preflight(workerId, mode?)` | Read-only. `mode` is `all` (default) or `staged`. Nine refusal conditions become Title Case `blockers` and `canShip = false`: not the worktree's toplevel, primary checkout, detached `HEAD`, branch equals the base branch, protected branch (`main`, `master`, `develop`, `release/*`), no `origin`, an `origin` with more than one push URL, unresolved merge conflicts, nothing to ship. The remote and host it shows are `origin`'s push URL (`git remote get-url --push --all`), the one `git push origin` reaches. Also returns the deny-list preview, diff stat, ahead/behind and whether the host supports a compare URL, the commit checked out, the seal of what would be committed, and the commits that wait to be pushed with what the deny list finds in them: by name, or by branch and number when another branch of `origin` has them, which is this clone's word (`git/ship/elsewhere.rs`). |
| `git_stage_commit(workerId, shipId, message, mode, finalStep, expectedSeal?)` | Primary-checkout guard, live branch (detached refuses, before anything is staged), then one `git status --porcelain=v2 -z` snapshot (conflicts refuse), the deny list, the comparison with `expectedSeal` (`changed`), `git restore --staged` of denied paths, in `all` mode `git update-index --force-remove` of the files that are gone and `git add` of an explicit `:(top,literal)` path list, an index re-check and the second comparison, which takes no word of `git status` for what the index has of a file (the disk counts, or for a file that a sparse checkout leaves out its entry in the index), then `git commit --file=- --cleanup=whitespace --trailer=…`. With a seal a refusal puts the index back as it was (`git/ship/undo.rs`). Emits `ship_progress` and `commit_created` (naming the live branch). |
| `git_push(workerId, shipId, finalStep, expectedRemote?, expectedBranch?, expectedSha?)` | Primary-checkout guard, live branch (detached, protected `main`/`master`/`develop`/`release/*` and the base branch refuse), sha of the branch tip (another branch or sha than the expected one: `changed`); in one repo-lock hold, origin's push URLs (none: `noRemote`; more than one: `pushRejected`, since one push would go to all of them; a redacted URL other than `expectedRemote`: `pushRejected`; both refused before git runs), then `git push --no-follow-tags --no-recurse-submodules --end-of-options origin <sha>:refs/heads/<branch>` (the exact commit, non-force, and neither tags nor submodules, whatever `push.followTags` and `push.recurseSubmodules` say), then `git branch --set-upstream-to=refs/remotes/origin/<branch>`. Every successful push is recorded as the worker's push record (sha, remote ref, `origin/<branch>`), which `ship_compare_url` reads. When the event-log seq read succeeds it also records `last_shipped_seq` and `last_shipped_commit` (the only writer). |
| `ship_compare_url(workerId, shipId, title, body)` | `https://<host>/<owner>/<repo>/compare/<base>...<branch>?quick_pull=1&title=&body=`, capped at 6000 characters (the body is cut first, the title as a last resort, the path never). |

- Each command ends an attempt with exactly one `ship_settled`, on failure or on the call marked
  `finalStep` (`ship_compare_url` is always final). `nothingToCommit` from `git_stage_commit` settles
  nothing: the client recovers by pushing commits that already exist (rule **B2**, in `useShip`).
- Preflight is mode-aware: the deny-list preview and diff stat describe what `mode` would commit (rule
  **B3**; `setMode` refetches). The base branch is `origin/HEAD`, else `init.defaultBranch`, else
  `main`, never the primary checkout's current branch.
- **What is sent is what was shown.** Preflight answers a *seal*, the digest of what the commit would hold;
  a page reads the changes after it and gives it back with the button, and the commit is refused as `changed`
  once a file, the index, the head or the branch is another (`git/ship/seal.rs`). The push compares the branch
  and its tip in the same way, never takes them as what to push, and a caller that gives none of this ships
  what is there when it runs.
- **Ship runs no git in a worktree that left its repository** (`worktree_that_belongs`, see
  [Worktree Isolation](#worktree-isolation)): each command refuses it before anything else.
- **Ship asks the repository itself**, unlike [Reading A Worktree](#reading-a-worktree), because its filters,
  hooks and configuration make the commit. It ignores `git replace`, since a push sends the real object. On
  Windows no command looks at the worktree before the `.git` of each submodule and nested repository was read
  as text: one that names another machine stops the ship (`stays_on_this_machine`).
- **Ship starts no git in a submodule but to read its `HEAD`.** An agent can put any repository into that
  folder, and `git status` there would run the programs that it names. Every comparison has
  `--ignore-submodules=dirty` (`NOT_INTO_SUBMODULES`), so a submodule counts as changed when another commit is
  checked out in it, which is all that a commit takes, and never for its files. `submodule.<name>.ignore = all`
  and `diff.ignoreSubmodules = all`, which that option overrules, are asked for apart.
- **Deny list:** a credential-shaped name (the case-insensitive heuristic `name_deny_reason` in
  `git/ship/deny.rs`; the exact list is in api.md under `SkippedFile`); `secret` anywhere in the path but as the beginning of an ordinary word (`secretary`); a file over 5 MiB, measured on the bytes the commit would contain (the index blob in `staged` mode, via `git ls-files --stage` and `git cat-file --batch-check`; the working-tree file `all` mode is about to stage; the index blob again in the final check before `git commit`; the guard holds for what Swarm stages, before hooks run, because a pre-commit hook runs inside `git commit` and can stage a file it never measured); an untracked nested git repository, which `git add` would commit as a gitlink with no `.gitmodules`; an untracked `.claude/settings.json`; on Windows a name that opens another file, whose short name it is (`ENV~1`). Denied paths
  are returned as `skipped[]` with a Title Case reason and never committed. A deletion is not
  denied by its name, so a ship can remove a tracked secret.
- **Trailers:** `Swarm-Seq-Range: <from>..<to>` (omitted when unknown or degenerate) and the configured
  `Co-Authored-By` (`shipCoAuthoredBy`; dropped if it contains a newline). The range `(seqFrom, seqTo]`
  runs from the worker's last shipped seq, or its `worktree_created` row, to the log's current maximum.
  `last_shipped_*` live in memory only.
- **Errors** are `ShipError { kind, message, remedy, output }` objects ([ADR-0010](adr/0010-typed-ship-errors.md));
  remedies are `fetchAndRebase`, `reAuthenticate`, `configureIdentity`. `message` is a Title Case lead
  (one sentence; two in `ship_compare_url`'s leads for an unreadable or non-GitHub `origin`) that
  never quotes git; git's or a hook's own text (redacted), or the paths a refusal names,
  travels in `output`, an explicit `null` when there is none. A failed step's `ship_progress` detail is
  the lead.

**The git runner** ([ADR-0012](adr/0012-single-git-runner.md)) spawns every git child with an argv vector,
`-C <dir> -c core.longpaths=true`, `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`,
`GIT_OPTIONAL_LOCKS=0` and `LC_ALL=C`, with inherited `GIT_DIR`-style variables removed; stdout comes
back raw, stderr redacted then capped at 8 KB. A run in the private git directory of
[Reading A Worktree](#reading-a-worktree) also stops git at a number of bytes of output, and replaces every
inherited `GIT_*` variable with its own. Budgets:

| Budget | Value | Used for |
| --- | --- | --- |
| `READ_TIMEOUT` | 15 s | `rev-parse`, `config`, `remote get-url`, `symbolic-ref`, `worktree lock`/`unlock`/`prune`, `branch -d`, `--version` |
| `SCAN_TIMEOUT` | 60 s | `status`, `diff --numstat`, `show --numstat`, `rev-list --count`; one whole comparison of a worktree, its git calls and file reads together |
| `CREATE_TIMEOUT` | 120 s | `worktree add` |
| `MUTATE_TIMEOUT` | 600 s | `add`, `restore --staged`, `commit` (runs hooks) |
| `PUSH_TIMEOUT` | 600 s | `push` (runs `pre-push`) |
| `REMOVE_TIMEOUT` | 600 s | `worktree remove` |

On expiry the process tree is terminated (Unix: `SIGTERM` to the group, `SIGKILL` after 3 s; Windows:
the end of git's job object, which can leave a stale `index.lock`) and the error is a typed `GitTimeout`.
A git that ends by itself takes nothing along: its fsmonitor daemon, its credential cache and what a hook
put behind run on.

The frontend half is `useShip` (`src/hooks/useShip.ts`), a thin view over a pure `shipReducer`
(`idle`, `preflighting`, `previewing`, `running`, `settled`, `failed`). A module-level in-flight set,
checked synchronously, stops a double click starting two commits. The `ship_settled` listener is armed
**before** the triggering call, because the event path and the IPC response have no ordering guarantee;
once that call has resolved, a receipt that has not yet arrived is given 30 s of silence
(`SHIP_SETTLED_TIMEOUT_MS`) before the attempt counts as unconfirmed. An rpc whose reply or receipt is lost keeps
the flow running as Awaiting Confirmation and reconciles from the persisted ship events, bounded by `rpcDeadlineMs`,
then returns to idle for a preflight reload. The post-ship auto-open of the compare page runs only inside the Tauri bridge; failing to open it
there is a warning toast and never flips the outcome. The browser build opens nothing on its own: the
receipt's Open Compare Page button opens a tab with `window.open`. The default commit message is deterministic
(`src/lib/ship-message.ts`: a Conventional Commit inferred from the paths the staging mode would commit and the diff
stat), and each preflight regenerates it until the user edits it; a clean tree keeps the text, because the compare
page's title comes from it. Beside a page that shows the changes (`Shown`) the hook reads no preflight of its own: it
sends the seal, branch and head that page was read under, and what is typed is the thread's draft in `useCompose`.

### Reading A Worktree

`worker_changes` and `worker_file_diff` compare a thread's worktree with the commit it began at, for a page
that may be a browser elsewhere. The repository is the agent's, and git obeys a repository: its
configuration and attributes can name programs (`core.fsmonitor`, a clean filter, a textconv, an external
diff). A plain `git diff` runs the fsmonitor and the filters and writes the index, even with
`GIT_OPTIONAL_LOCKS=0`, `--no-ext-diff` and `--no-textconv`. So this read does not run in the repository's
git directory. It keeps five promises:

1. Nothing of the repository is run.
2. No file outside the worktree is read or told.
3. No other machine is contacted.
4. What was not compared is said, and never told as unchanged.
5. The answer, which may be an error, comes within the limits of time and memory named below.

They hold for every state of the worktree, the index, the refs and the repository's own configuration, but for
what "Not covered" names, and for every object store in which one name stands for one object, whatever is
missing from it. A store in which one name stands for two different objects is a forgery that git itself never
notices: it takes the one that it comes to first. The ways to use one that are known are closed, and beyond them
nothing is promised.

- **A private git directory** (`git/sealed.rs`), made in the system's temp directory for each read and
  removed after it: its own configuration, copies of the worktree's index and of the repository's
  `info/exclude` and `info/attributes`, and the repository's objects as an alternate. Git adds nothing there: an
  object that it would write and that is there gets the time of now, it or its pack, and keeps its content. Only
  settings that say how files are compared are carried over from the user's and the repository's
  configuration (`core.autocrlf`, `core.ignoreCase` and the like), and `core.excludesFile` only when the
  user or the system sets it.
- **The repository itself is asked** only where it is, for `HEAD`, for its object format and for those
  settings. No such question loads its index, because loading one can fetch a missing object, by a program
  that the configuration names. `git/index_file.rs` reads what has to be known of the index: the shared part
  of a split one, which entries are submodules, and that no entry's name leads out of the worktree or is
  written in another way than git's own (`d//f`), under which git would not find it. An index with such a name
  is refused, and so is a base commit with one.
- **Git is not led behind a link.** It looks for the files of a directory, and for its attributes, behind a link
  that stands in the directory's place, on Windows also on another machine. So names behind a link are taken
  out of the copied index, and those of the base are kept out of every `diff`; they are listed as withheld.
  Git's names are bytes. On Unix they are looked up as such. Windows has no name for bytes that are not UTF-8,
  and git makes one up, so git is not given such a name there, and the answer has it under `notCompared`.
- **Names are counted before git holds them.** Six small trees can stand for 10^12 files, by a folder of a
  sparse index or by the base, and git runs out of memory over them. So their names are listed first in a
  stream (`git ls-tree -r -z --name-only`), which keeps nothing, and is stopped at 512 MiB of index entries.
  Git may allocate no more than 256 MiB in one piece, beside what the index needs (`GIT_ALLOC_LIMIT`). In a
  store with two objects of one name git may list the one and expand the other, once it has looked for a missing
  object or read that of a file in between. So a folder of the index whose tree is missing is cut out of the
  copy before git loads it, and named under `notCompared`, because nobody can say what the index has there. And
  the copied index has no time (0) for a `diff`, which otherwise opens the files that are as new as the index
  while it walks through the base. Whatever is left, a git of these reads gets 4 GiB of memory, five times what
  it takes for a million files: on Linux by `RLIMIT_DATA`, elsewhere by a look at it four times a second, which
  stops it.
- **What is too large does not take the rest along.** Git needs a whole file in memory to convert its line ends,
  and gives up over one that is over its limit. Then the files of that size are taken out of the private index
  and named under `notCompared`. When the comparison itself fails, or takes more than half of the time that is
  left, the next one looks only for files that were renamed as they are, and the last one opens no file.
- **The copied index goes without its list of trees.** Git takes a directory listed there for unchanged,
  whatever its entries say, and the list is the agent's to write.
- **No other repository in the worktree is looked into.** To compare a submodule git opens the `.git` in its
  folder, which can lead to another machine; on Windows that offers the user's login there, and no option of
  `git diff` stops it. So every submodule is marked "assume unchanged" in the private index, a file that is a
  folder now is taken out of it, and `GIT_COMMON_DIR` names the private directory. What the index says of a
  submodule is still compared. Whether its folder is at that commit is not known, so the answer names it under
  `notCompared` unless the folder is empty. Git for Windows before 2.55 also goes where the `.git` file of an
  untracked folder leads, and has no switch against it. It is not asked for untracked files, and with it
  every list is `truncated` and says why (`whyTruncated`). What git then calls deleted is looked for, so a file
  that only left the index is not told as gone. One that left it and is ignored is told so with every git: ignored
  files are not looked at.
- **The repository's commit-graph is not read.** Git believes what that file says of the tree of a commit
  without looking at the commit, so it could give the base another tree.
- **Git never opens the worktree's file for the text that is shown.** `git/inside.rs` opens it without
  following a link anywhere in its path, and git gets its bytes on standard input. What a sparse checkout leaves
  out is not there to be opened: its patch is made of the object that the index has, which git compared. On
  Windows a short name (`ENV~1`) does not find the file it belongs to. A client's path is only compared with
  what git listed.
- **What Ship would refuse is named and not shown** (the deny list above, for both names of a renamed file). If
  a credential is gone from its path, the untracked files are compared with it, and when git could not
  compare them all, no added file is shown.
- **A read that did not finish says so**: an error, or a list marked `truncated`, never an empty list. Git
  leaves out what it cannot read and succeeds, so its warnings are read, and a file that it calls deleted is
  looked for. Over a tracked file that it cannot open it gives up, so such files are taken out of the private
  index and told as unread, and the comparison runs again.

Not covered:

- Git goes to wherever the repository's own files lead it, also to another machine, but for the worktree's `.git`
  and the `commondir` of its entry, which are [checked before](#worktree-isolation): `objects/info/alternates` and those of the alternates, the files that
  its configuration includes and that these include (`include.path`, `includeIf.<condition>.path`), the worktree
  and the storage of references that it names (`core.worktree`, `extensions.refStorage`), and a link in the
  place of any of them.
- Git believes the repository's objects. An overwritten object of a folder of the base can hide a change.
- A tracked file or a submodule that is not on the disk is taken for what the index has for it, and not for gone,
  when the index marks it "skip worktree" or the patterns of a sparse checkout leave it out (`git/sparse.rs`; the
  mark is lost by `git restore --staged`). Ship commits it so. Both are the agent's to set.
  Where the index has only a folder whose tree is missing, the folder is told as not compared.
- On Windows a symbolic link in the worktree can lead to a directory of another machine, if the user may make
  one. Git goes through it for an untracked folder whose `.git` is one or names a path through one.
- Git can be kept at work for the 60 s that a read may last. Outside Linux it can have more than its 4 GiB for
  the moment until it is looked at again.
- A program that runs at the same time can swap a directory for a link while git runs, or put a folder with a
  `.git` in the place of a file after the private index was refreshed. Git then goes there.
- A secret under a plain name is shown when it is a copy of or a hard link to a denied file, when it was
  renamed and more than half rewritten, when it was moved over a file that was there, or when the denied file
  was not in the commit the thread began at.
- Ignored files are not listed. A file rewritten with the same length and its old modification time counts
  as unchanged, as for `git status`. What is told of a file is what it was at some moment of the read.
- On Windows a directory that is swapped for a link and back again within one open is not noticed.

### The Causal Record

`ship_context(workerId)` ([ADR-0011](adr/0011-pr-body-evidence-before-prose.md)) is read-only and
`Allowed` remotely. It resolves the commit's `(seqFrom, seqTo]` range, reads the log with
`EventLog::events_for_worker_between` (worker and type filtered in SQL, newest first, up to 50,000 rows,
reporting truncation), and `git::causal::build_ship_context` groups `agent_turn_dispatched`, `agent_block`,
`agent_tool_call`, `agent_tool_result` and `agent_turn_settled` rows by `turnId` into turns with their tool
calls, plus the range's `commit_created` rows. A turn that a person stopped has the settle's `cancelled`, and
the record calls it "Stopped", not "Failed". A message that was never sent is ended by a settle too, and is
no turn: a settle that can be one (an error with a `requestId` and no cost, number of turns or duration) counts
only beside another row of its turn. At most 200 turns are kept
(`omittedTurnCount` counts the rest). A tool call's target comes from an allowlist of input keys (`path`, `file_path`, `filePath`, `command`, `cmd`,
`pattern`, `url`, `query`, `name`), cut at 200 characters, never file contents.

`src/lib/ship-causal.ts` composes the PR body: the deterministic Causal Record section first, an
optional model-written section after it, with `[seq N]` citations outside the range stripped. An empty
record says either "No Recorded Agent Turns" or that the worker's activity is not captured (webview chat
path); `ShipPreview.tsx` renders the table straight from `ShipContext`.

### Adapter Layer

Two provider adapters implement one trait pair ([ADR-0013](adr/0013-provider-adapter-trait-pair.md)):
`AgentAdapter` (`provider`, `capabilities`, `probe`, `spawn`) and `AgentSession` (`session_key`,
`snapshot`, `send_turn`, `await_turn_completion`, `cancel`, `respond_permission`, `shutdown`). `ProviderId` also
reserves `OpenCode`, `Gemini` and `WebviewAnthropic` (the TypeScript chat path) with no adapter.
`agent_spawn` and `agent_probe` pick the adapter by provider; the commands that act on a live
session reach its `Arc<dyn AgentSession>` through the
`AgentSessionRegistry` by worker id. `AgentSpawnSpec` is `workerId, cwd, inHome, model, resume, permissionMode`.

| | Claude Code ([ADR-0016](adr/0016-claude-code-control-protocol.md)) | Codex ([ADR-0017](adr/0017-codex-app-server-protocol.md)) |
| --- | --- | --- |
| Process | `claude -p --input-format stream-json --output-format stream-json`, one child per session | `codex app-server`, JSON-RPC 2.0 without the `jsonrpc` member, one child per session (the binary is found on absolute `PATH` entries only; on Windows the `codex.cmd` npm shim is resolved through `PATHEXT`) |
| Verified against | `claude` 2.1.280 and 2.1.281 (the protocol, turn frames); 2.1.296 (the settings sources, deny lists and `disable*Mode` settings keys of [ADR-0038](adr/0038-agent-provider-trust-model.md)); 2.1.318 (the settings sources and the `initialize`, `get_settings` and `get_binary_version` control requests); oldest accepted CLI 2.1.318 | codex-cli 0.181.0-alpha.18 (protocol, `VERIFIED_CODEX_VERSION`; schema snapshots of 0.180.0 and 0.181.0-alpha.18 under `crates/swarm-core/tests/fixtures/codex/schema/`, method names tested against both); 0.168.0-alpha.1, 0.172.0, 0.174.0-alpha.15, 0.180.0 and 0.181.0-alpha.18 (the private `CODEX_HOME` of [ADR-0038](adr/0038-agent-provider-trust-model.md)); 0.163.0-alpha.5 (repo-config trust measured); oldest accepted version 0.154.0, as the server states it in `initialize` (`codex/floor.rs`) |
| Handshake | `initialize` control request (30 s) opens every session | `initialize`, `initialized`, then `thread/start` or `thread/resume` (30 s) |
| A turn | user line stamped with the turn id as `uuid`; the `result` line settles it | `turn/start` (acknowledged within 30 s); `turn/completed` settles it |
| Permissions | `can_use_tool` over `--permission-prompt-tool stdio`; an unanswered ask is denied after 10 min | server requests `…/requestApproval`, answered by `respond_permission`; one about a turn that has ended is answered `-32602` without a row, and any other server request `-32601` |
| Cancel (**Graceful**) | `interrupt` control request; kill fallback after 5 s without an ack or a further 10 s without a result | `turn/interrupt`; the thread survives |
| Capabilities | partial deltas, resume, native cost, worktree aware, interactive permissions; no mid-turn steering | the same, except no native cost (token counts only) |
| Teardown | idle: close stdin, 3 s grace, then a process-tree kill if it still runs; busy: a process-tree kill at once, then stdin closed. A kill of the worker also ends what an idle CLI that exited by itself left running; a shutdown leaves it. The turn stays open until the reader has handled what the CLI wrote before it died (at most 1 s more), so that work is logged and a `result` in it settles the turn | close stdin, 1 s grace, then a process-tree kill. What a Codex that exited by itself left running (a command, the `git clone` of its plugin catalog) is ended too, but on Windows, where that would take an editor along which a command detached, only for a kill of the worker or when a turn or a command still ran; the turn stays open until the reader has handled what Codex wrote before it died (at most 0.5 s more), as for Claude Code |

- **Trust tiers** `restricted`, `standard` (default) and `write_enabled` are the only accepted
  `permissionMode` values ([ADR-0015](adr/0015-trust-tiers-closed-vocabulary.md)); `bypassPermissions`,
  `approvalPolicy: never` and `danger-full-access` cannot be constructed. Claude's deny list travels as
  inline `--settings` JSON with `--setting-sources ""` (no settings file loads; only the repo's
  `permissions.deny` strings are appended, and a Standard or Write-Enabled session also receives the
  working directory's `AGENTS.md` and `CLAUDE.md` as a counted system-prompt append,
  [ADR-0038](adr/0038-agent-provider-trust-model.md)), never as a
  file in the worktree; the Codex adapter refuses a session whose applied policy is looser than requested.
- **In the home folder no agent writes without a question** (`agent/work_folder.rs`), nor in a folder that contains
  it (a drive root, `/`, `/home`) or that cannot be compared with it. There Write-Enabled is refused for both providers
  before anything is spawned, and never lowered in silence. Claude Code's Standard asks for every write anyway. Codex's
  Standard gets the `read-only` sandbox, so on Linux and macOS a command that has to write is asked about twice: before
  it runs, and before it runs outside the sandbox. The folders are compared as they are on disk, whatever they are called. An adapter
  takes its folder only as a `WorkFolder`, so every session, a resumed one too, passes the same check. A worktree that
  Swarm made is not touched by it, nor is a folder below the home folder.
- **Where Codex asks about every command nothing reaches an allowed one unasked** (`codex/tier.rs` names the sources and
  what stays). Under `untrusted` the private `config.toml` turns `unified_exec_tty` off: no command gets a terminal that
  the model could type into after its Allow. A Codex that does not know the key would ignore it without a word, so one
  older than 0.154.0, or one that does not say its version, gets no session, and the probe says so before a start.
  The choice hangs on the approval policy that is sent and not on the tier or the folder. Under `on-request` commands
  keep their terminals, and the text for one that was let out of the sandbox is asked about, because the private
  `config.toml` turns `write_stdin_approval` on: Codex before 0.158.0 has it off and says nothing.
  In every tier `thread/start` leaves `cwd` out, because Codex trusts the project of a folder that is named
  there and loads its `.codex/` (`rules/` that let commands run unasked, hooks, MCP servers, settings above the private
  ones); the child runs in the folder, and the session is refused if the thread answers with another one. On Windows
  Codex has no sandbox, because the private `config.toml` names none, so the questions are all there is.
- **Exactly one `agent_turn_settled` for each message**, with its `requestId`. `send_turn` decides who writes
  it. `Ok` means that the session has written it or will, synthesised ("Process Exited Without A Receipt
  (<cause>)", the cause being the known teardown reason or the stderr tail) if the process ends first, or
  "The App Closed Before This Turn Ended" if the app closes its log before the process is dead. `Err`
  means that the session has written neither a start nor a settle and never will, so the caller ends the
  message (`settle_unsent`). `send_turn` on a busy session is `AgentSessionBusy`.
- **What an agent had said stays when its turn ends early.** A provider's completed item is the only line that
  holds a block whole, and an interrupted Codex, a crash, a kill and an app close leave the open item without
  one. Each session keeps what its open blocks streamed (`agent/unfinished.rs`, at most 1 MiB in all, redacted
  as it is written) and whoever writes the settle first writes them as `agent_block` rows marked `partial`. A
  completion that still comes in the teardown is written instead of the kept words. Claude Code, interrupted,
  sends the text itself as an ordinary message.
- **Only the result of a running call follows a turn's settle.** Codex runs a command in the background
  (`exec_command`), so its turn can complete first and the command end any number of turns later, under the id of
  the turn that began it. A call that is in the log without a result gets its `agent_tool_result` whenever it
  comes, up to the session's exit, with the cause its call has. Any other line about a turn that is over (a block,
  a delta, a new call, a rerouted model) is dropped, and a completed item is named in Swarm's own log. Each session
  remembers every turn that ended, so a late line begins none again. The chat's store and the Recorder put a late
  row in its place and do not take the turn for a running one.
- **A turn that Codex runs by itself is a turn.** For a thread goal Codex begins turns that no message asked
  for. Their start and settle carry no `requestId`, a person can stop them, and a message sent meanwhile is
  steered into the running one, which a second start says. When Codex begins another such turn before it
  completed the last, the last settles as failed ("Codex Began Another Turn Before This One Ended"), so each has
  its ending. `turn/start` carries the request id, and Codex gives
  it back with the message, so a goal's turn on a resumed thread is not taken for the message's.
- **A turn starts once in the log.** The adapter writes `agent_turn_dispatched` when it first has proof that the
  message is with the provider (the write to Claude Code finished, Codex acknowledged `turn/start`, or the
  provider's own output shows it), before any other event of the turn. A settle without a start is a
  message that never verifiably reached the provider. For Claude Code, which acknowledges nothing, a finished
  write means that the message is in the CLI's stdin, not that the CLI read it.
- **Exactly one `agent_permission_resolved` for each question**, before the settle of the turn it names. An
  answer in flight does not close its question: `Delivery` (`agent/delivery.rs`) says how far the line to the
  provider got, and both the row and the reply of `agent_permission_respond` follow it, so they agree when an
  answer races the end of its turn.
- **Two Codex questions that wait under one item id are both declined.** Codex keeps one waiting answer for each id, so
  the answer to one can run what the other asks about. `is_contested` (`agent/codex/reader.rs`) declines both, and
  every further one under that id until their calls have completed; the rows say `by: "provider"` with the reason in
  `note`. Codex also announces only one of two commands that share an id. The adapter writes the other one's
  `agent_tool_call` from its question or its completion, so that each result has its call.
- **Session state has three owners:** the provider CLI owns the conversation (Swarm keeps an opaque
  `SessionKey` and the cwd), the event log owns normalised history, the registry owns the live process.
- **Piped substrate** (`worker/proc.rs`, [ADR-0014](adr/0014-piped-stdio-for-json-providers.md)):
  `Stdio::piped()`, a bounded `mpsc(4096)`, `NdjsonFramer` with a 10 MiB line cap (`LineTooLong`), the last
  4 KiB of stderr kept for diagnostics. PTYs are for shells only.
- **Scheduler** ([ADR-0018](adr/0018-agent-turn-scheduler.md)): one app-wide `AgentScheduler`. A turn starts
  while fewer turns run than the cap (default 3, range 1 to 16, live via `set_agent_concurrency`; a
  decrease cancels no running turn) and its worker has no turn running; order is priority (`low`,
  `normal`, `high`, `critical`) then FIFO; at most 256 wait (`QueueFull`).
- **Record, then queue.** `agent_send_turn` takes a place in the queue (`try_reserve`), so a full queue refuses
  before anything is written; writes `agent_turn_requested` and waits until it is on disk, at most 5 s; then
  queues the message in its place. A message the log cannot take is never sent. One that was given up on
  carries its ending with it: if its row lands after all, the event writer itself puts the settle right behind
  it (`EventSink::emit_awaiting_seq_or`), also in the last drain of an app close, when no sink takes an event
  any more. A lock per worker
  (`AgentSessionRegistry::begin_send`) keeps two sends to it in the same order in the log and in the queue.
  Whoever takes a message out of the queue ends it: `kill_worker`, `agent_shutdown` and `Runtime::shutdown`
  withdraw a worker's messages before they stop its session, a send that a stop overtook withdraws its own, and
  the executor ends one that finds no session, that the session refuses or on which an adapter panics. The texts are in [api.md](api.md#receipts).
- Fixtures in `crates/swarm-core/tests/fixtures/` play real orderings from ESM fake CLIs.

### Message Bus

([ADR-0020](adr/0020-bus-routes-by-recording-events.md).) `bus_send(fromWorkerId, toWorkerId?, topic, payload, causeSeq?)`
calls `Router::send`, which registers the topic and records a `bus_message` event stamped with the
sender as `originWorker`. Nothing else delivers it; every frontend and remote client sees it on the
ordered stream and a replay sees it again. `MessageBus` is only a set of topic names, capped at 1024
(`bus_list_channels` returns it sorted). No UI calls `bus_send` yet.

### Sessions, config and the data directory

The data directory is Tauri's app data directory for the bundle identifier
`dev.crimson.swarm-orchestrator`, or `swarmd --data-dir`. A session is
`{ id, name, workerIds, createdAt, config }`.

| File | Owner | Contents |
| --- | --- | --- |
| `swarm-events.db` (+ `-wal`, `-shm`) | Rust | The event log. |
| `sessions.json` | Rust | `{"sessions": [...]}`; saved after every create, delete and membership change. |
| `swarm-config.json` | Rust | `max_workers`, `agent_concurrency`, `default_repo_root`, `shipCoAuthoredBy`, `thread_facts` (what a person did to each thread: title, pin, settled, snoozed, with the last act of each kind in each browser and its time, and how far it was read), namespaced `<store>:<key>` entries (a key an older build left here is moved to the secret store at startup and on access). Owner-only on Unix. |
| `swarm-secrets.json` | Rust | `anthropic_api_key`, written only by a process that found no OS keychain at its start; the next start that has one reads it back into the keychain's `swarm`/`anthropic_api_key` entry (one per OS user, [ADR-0026](adr/0026-rust-owns-config-and-sessions.md)) and deletes it from the file. Owner-only on Unix. |
| `codex-home/<worker id>/` | Rust | Each Codex worker's private `CODEX_HOME` (Swarm `config.toml` with Codex's built-in apps, remote-plugin, computer-use, browser (four features) and skill MCP-install features off, `write_stdin_approval` on, and the terminals of commands off too under Restricted and Standard, a copy of `auth.json`, Codex state); kept for `thread/resume` while the worker exists; `kill_worker` deletes it once the worker is gone (`CodexAdapter::remove_worker_home`; a kill that fails with the worker still registered keeps it); the next start deletes the homes of workers that are gone (`CodexAdapter::sweep_homes`) ([ADR-0038](adr/0038-agent-provider-trust-model.md)). |
| `daemon.lock`, `daemon.lock.json` | Rust | The single-instance lock and who holds it. |
| `daemon-token` | `swarmd` | The bearer token (`0600`, or a current-user DACL on Windows). |
| `swarm-settings.json`, `swarm-snapshots.json`, `swarm-templates.json` | webview, through the shell's `store_*` commands (swarm-core `stores`) | Preferences, session snapshots, templates. |

All JSON state files go through `state_file`: a malformed file is moved aside to
`<name>.corrupt-<unix ms>` (with `-1`, `-2` and so on when that name is taken, so no earlier copy is
replaced), an unreadable one is left alone, and writes are atomic and durable
([ADR-0026](adr/0026-rust-owns-config-and-sessions.md)). The three webview files are each one
pretty-printed JSON object (the format tauri-plugin-store wrote, so older installs' files load
unchanged), kept by swarm-core's `stores` module: one in-memory map per file, read on first use. The
desktop shell writes a file 100 ms after its last change, on a blocking thread, at once on
`store_save`, and at exit for each file with an unsaved change; a crash loses the changes since the
last completed save: normally those of the last 100 ms, more while changes keep arriving less than
100 ms apart, and after a failed save everything until the next change or the exit flush saves again. The webview names one of them (`settings`, `snapshots`,
`templates`), never a path, and the app registers no store plugin. A
`store_set` refuses a new key over 256 bytes and a write that would grow an entry or the file past its
store's bound (settings and templates: 32 MiB per entry, 64 MiB per file; snapshots: 256 MiB per
session, 1 GiB per file), with a typed `StoreError` whose message says what to delete. Only growth is
refused, so a file already over keeps its reads, deletes and same-size replacements. The bounds keep
the file parseable at launch; they are no defence against a compromised page, which holds `write_file`.
A file that is not a JSON object on its first read is moved aside to `<name>.corrupt-<unix ms>` before
the store opens empty, a file that cannot be read is left as it is and read again by the next command,
and a file set aside or a failed debounced write reaches the user as one toast through the shell's
`swarm://store-problem` event.
A refused snapshot is not saved, and no snapshot is deleted to make room: an automatic one shows a
toast, and new snapshots stay refused until sessions, and with them their snapshots, are deleted.

### Metrics

`metrics::start_metrics_loop` emits `system_metrics` every 500 ms (host CPU and RAM from a shared
`sysinfo` handle, plus the worker count; aggregation runs in `spawn_blocking`). `get_metrics` answers on
demand with the same host figures, the worker count per state, and each worker's CPU and memory summed
over its whole process tree.

### Errors

`AppError` (`thiserror`, serialised as its display string) has these variants: `WorkerNotFound`,
`WorkerClosing`, `PtySpawn`, `Ipc`, `Ai`, `Io`, `PermissionDenied`, `RegistryFull`, `Serialization`, `SessionNotFound`,
`ChannelClosed`, `EventLog`, `QueueFull`, `Config`, `Git`, `GitTimeout`, `ThreadRead`, `AgentSessionBusy`,
`AgentSessionStopped`, `LineTooLong`. Registry handlers return `Result<Value, Value>`; the error value is
usually a string.
The ship commands reject with a `ShipError` object, `{ kind, message, remedy, output }`
([ADR-0010](adr/0010-typed-ship-errors.md)), which the frontend wraps in `ShipCommandError`, and `agent_spawn` with `{ workerId, message }` once
its arguments parse. Both shells return the registry's value untouched, so desktop and daemon
report identical errors. The desktop-only `store_*` commands are not registry commands; they reject
with a `StoreError` object.

---

## Desktop shell

`swarm-desktop` ([ADR-0028](adr/0028-desktop-shell-registry-forwarders.md)) connects the core to a window:

- `lib.rs` installs the process's one Tokio runtime (threads named `swarm-tokio`) as Tauri's async runtime
  and builds `tauri::Builder::default().runtime(Wry::default())` with the plugins `fs`, `dialog`,
  `opener` (link-click handling off), `updater`, `notification`, `window-state` and the app's own `swarm-lifecycle`. Release builds log JSON at
  `info` to `swarm-desktop.log` in the app log directory (moved to `.log.1` at the next start once past 8 MiB); `RUST_LOG` overrides.
- In bundled builds only (`!tauri::is_dev()`), `single-instance` is the first plugin: a second launch hands over
  to the running instance, which shows, unminimizes and focuses `main` (`focus_main`), and exits 0. Dev
  builds leave it out because the instance is keyed by the bundle identifier the installed app shares, so a
  `pnpm tauri:dev` beside the installed app still starts and reports the held data directory.
- `window-state` restores and saves size, position, maximized, fullscreen and decorations
  (`StateFlags::all()` minus `VISIBLE`) in `.window-state.json` in the app config directory. Never
  visibility: `main` is declared hidden and `startup.rs` shows it, and a restored `visible` would show it
  before the app runs. The capability grants none of its commands; `config_contract.rs` pins the flags.
- `startup.rs` runs in `setup`: resolve the data directory, `Runtime::start` with an `emit` closure that
  forwards each envelope to the webview on `swarm://events` from the writer thread (each is posted to
  the main thread's unbounded event-loop queue, so a slow webview loses nothing and does not slow the writer;
  its backlog is held in memory), manage `Ctx`, `Registry`, the webview's store files
  (`WebviewStores`, once the runtime holds the data directory's lock) and the runtime, then show the main
  window (created hidden). A start failure is shown in a non-blocking dialog and the app exits.
- `message_box.rs`: the startup error and the quit question. On Linux they are GTK dialogs drawn here, not the
  dialog plugin's: without its `gtk3` feature the plugin runs `zenity`, and reports a missing `zenity` as the
  user declining, so a quit could never be confirmed. The webview has no message-box permission
  (`dialog:allow-open` and `dialog:allow-save` only) and asks with `ConfirmDialog` for the same reason.
- `commands/command_list.rs` is the one list of app command names (registry, then native). `commands/mod.rs` expands it through `commands!` into one forwarder per registry command (arguments in, registry JSON out, untouched); `build.rs` hands the same names to `tauri_build::AppManifest::commands`, which generates `allow-<command>`/`deny-<command>` for each. `commands/native.rs` holds `check_for_updates`, `open_worker_directory` and `send_notification`, and `commands/native/store.rs` the five `store_*` commands with their per-file debounced save.
- `lifecycle.rs`: the app's `swarm-lifecycle` plugin. Its `on_cleanup_before_exit` hook, which every exit path reaches (including `restart` on the main thread, which skips `RunEvent::Exit`), first saves each webview store file with an unsaved change, then runs `Runtime::shutdown` once (2.5 s for agent sessions and at most 1 s to end in the log what they left open, then the event drain, which waits for the writer's backlog) on a scoped helper thread through the Tokio handle captured at registration, so it is safe when `exit` runs it on a Tokio worker; then it drops the release-log guard so the teardown's own lines are flushed. See [ADR-0033](adr/0033-cleanup-hook-teardown-and-command-acl.md).
- `quit_guard.rs`: while the worker registry is not empty, closing `main`, a user's exit
  (`RunEvent::ExitRequested` with no code) and, on macOS, Cmd+Q / the app menu's Quit are held and a native
  dialog asks "Quit Swarm?" ("N Workers Will Be Stopped"). Every registered worker holds the
  quit; the message counts those whose shell has not exited (idle shells included, so it never says agents are
  running) and names exited workers only when no other is left. "Quit" closes `main`, so no window freezes on
  screen while the cleanup hook blocks the main thread; `exit(0)` is the fallback with no window. "Keep
  Running" changes nothing. Exits that carry a code (`exit`, `restart`, the startup failure) pass. A window
  still open at `RunEvent::Exit` is hidden before the hook (best effort on Linux, where hiding goes through
  the event loop). On macOS the menu is Tauri's default with the predefined Quit swapped for a plain
  `swarm-quit` item (same label, CmdOrCtrl+Q); if the default has no Quit, the app logs a warning once at
  startup. The Dock's Quit, logout and shutdown send `terminate:` straight to `NSApp` (tao implements no
  `applicationShouldTerminate:`), so they are not asked, but they still end in `cleanup_before_exit`. Windows
  and Linux have no app menu.
- `attention.rs`: the open permission questions, keyed by worker and request id. It follows the event stream
  alone (the `startup.rs` event callback) and no command, so an answer given in a browser counts like one given
  here. A question opens on an `agent_permission_request` with no suggested decision and closes on its
  `agent_permission_resolved`. `agent_session_exited` closes every question of its worker, in case the log could
  not take one's own ending; `agent_turn_settled` closes none, because a Codex sub-agent can still wait when the
  main turn is done. The number of distinct waiting workers is the dock badge on macOS and the launcher badge on
  Linux (not on Windows, where `set_badge_count` is unsupported), set only when it changes; when it rises while
  `main` is unfocused, the window requests the user's attention on every OS. No IPC, no permission, no event.
- `dialog_grants.rs`: mirrors dialog folder grants into the global fs scope so dot-entries are readable
  on macOS and Linux.

**Capabilities** (`capabilities/default.json`, [ADR-0030](adr/0030-tauri-3-alpha-capability-scoped-fs.md)):
from Tauri core only `core:event:allow-listen`, `core:event:allow-unlisten` and
`core:webview:allow-internal-toggle-devtools` (the injected inspector shortcut), never `core:default`
(pinned by `core_grants_are_events_and_the_devtools_shortcut`); one `allow-<command>` grant per app command the frontend calls (45 of the 49; the four registry commands with no frontend caller, `get_session`, `agent_shutdown`, `bus_send` and `bus_list_channels`, get none; nothing else is invocable; pinned by `app_commands_are_granted_one_by_one` against the `NOT_WIRED` list), `dialog:allow-open` and `dialog:allow-save` (no message box), and no `store:` permission (pinned by `no_store_plugin_permission_is_granted`); fs `read-file`, `read-dir`, `stat` and
`write-file` with **no static path scope** (only what the user picks in a dialog), `fs:deny-default` and
a deny list (app data, `.ssh`, `.gnupg`, `.aws`, `.azure`, `.kube`, `.docker`, `.config/gh`, `.claude`,
`.codex`, `.git-credentials`, `.netrc`, `.npmrc`, `.pypirc`, `.cargo/credentials.toml`,
`.cargo/credentials`, `.config/gcloud`, `AppData/Roaming/GitHub CLI`, `AppData/Roaming/gcloud`); opener `openUrl` for `https://*/*/*/compare/*` and no
`openPath` grant: a worker's worktree folder opens through the native `open_worker_directory`, by
worker id, so no file an agent writes under the worktrees can be opened from the webview. **CSP:** `default-src 'self'; script-src 'self'; style-src 'self'
'unsafe-inline'; img-src 'self'; connect-src ipc: http://ipc.localhost https://api.anthropic.com;
font-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'`. Updates
come from the GitHub releases `latest.json`, verified against the public key embedded in
`tauri.conf.json` ([updater-keys.md](updater-keys.md)). `devtools` is an opt-in cargo feature; debug
builds always have the inspector. `tracing` is another, off by default: it turns on the spans Tauri and
tauri-runtime-wry open around setup, IPC, event emission (`app::emit`) and script evaluation, which the
default log filters leave out (`RUST_LOG=tauri=trace,swarm_desktop=debug` enables their targets; their timings need a span-aware layer).

---

## Runtime Modes

One domain layer, two shells ([ADR-0001](adr/0001-tauri-free-core-two-shells.md),
[ADR-0002](adr/0002-swarmd-separate-binary.md)): the desktop app (Tauri IPC, a webview) and `swarmd`
(WebSocket, no webview), both built on `Runtime` and the same `Registry`. Both take the
`SingleInstanceLock` first ([ADR-0025](adr/0025-single-instance-lock.md)), so two processes never share a
data directory: `swarmd` exits 75, the desktop app shows a dialog. A second launch of a bundled desktop
app never gets that far: the single-instance plugin focuses the first one and the second exits 0.

**`swarmd`** (`crates/swarmd`; operator guide in [daemon.md](daemon.md); frames in `swarm_core::protocol`
and [api.md](api.md#wire-protocol-swarmd)):

- **Transport:** one authenticated WebSocket at `/ws` (default bind `127.0.0.1:8787`). Frames: `hello`
  (`lastSeq`, token), `ready`, bare `event` (a `DomainEvent`, no `frame` key), `replayEnd`, `rpc`,
  `rpcResult`. `--serve-ui <dir>` serves a `pnpm build:web` bundle from disk, compressed (zstd or gzip), with a strict CSP; it is not
  embedded in the binary.
- **Auth and exposure** ([ADR-0022](adr/0022-swarmd-authentication-and-exposure.md)): a 64-hex-character
  token in `<data dir>/daemon-token`; non-loopback `--bind` refused until an earlier loopback run minted
  it; a plaintext exposure gate on both connection ends (loopback always, RFC 1918 and `100.64.0.0/10`
  only with `--allow-plaintext-lan`, public and native IPv6 beyond `::1` never; a concrete `--bind` no
  connection could use exits 1); a `Host`/`Origin` allow-list on every request (`--allow-host` for proxies); a 5 s handshake
  deadline; 32 connections and 16 pending handshakes; a 2 MiB message cap; at most 512 HTTP
  connections, each closed if it sends no request head within 10 s or its socket accepts no write for
  60 s; an authenticated WebSocket pinged on a 20 s tick, one ping in flight at a time, and dropped
  once 60 s pass with no frame from it (a pong counting from no earlier than its ping's write) or,
  if later, 40 s after its unanswered ping is written, or when one batch of frames to it takes over
  40 s to write; refusal warnings
  throttled to one line a second per kind; the token only in the connect URL's fragment.
- **Delivery** ([ADR-0023](adr/0023-swarmd-one-ordered-lane.md)): each connection subscribes to the
  engine's broadcast fanout before reading the log head, replays `events_since` for a warm `hello`, heals
  lag by replaying again, and sends events on one ordered 4096-slot lane (ephemeral frames dropped past a
  512 watermark); `rpcResult` rides a separate 256-slot lane; at most 8 `rpc` calls run per connection.
- **Policy:** every `rpc` goes through `Registry::dispatch_remote`. An authenticated client can run
  commands as the daemon's user, so treat the token like an SSH key.
- **Shutdown:** SIGINT/SIGTERM closes clients with `1001`, stops every worker as `kill_worker` does (`stop_worker`, which leaves what an idle agent's command detached; each worktree gets its usual disposition; 40 s budget, `STOP_WORKERS_TIMEOUT`; a kill abandons an attach's handshake at once and waits only for session teardowns, the abandoned CLI's reap and a Codex worker's home release, so a kill still running when the budget expires is abandoned, leaving that worker and its worktree unreconciled, see [ADR-0040](adr/0040-kill-stops-the-session-first.md)), then runs `Runtime::shutdown`. The desktop app instead leaves workers to the OS on quit.
- **Service units** (`crates/swarmd/service/`): `systemd --user`, a launchd LaunchAgent, and on Windows a
  per-user **logon Scheduled Task**, not a Windows service ([ADR-0029](adr/0029-windows-daemon-logon-task.md)).
- CI checks that neither `swarm-core` nor `swarmd` depends on `tauri*`.

---

## Frontend

React 19 canary with the React Compiler (Oxc port, WASI fallback binding,
[ADR-0032](adr/0032-react-compiler-oxc-wasi.md)), Vite, Tailwind, Zustand + immer, Jotai, XYFlow + ELK,
xterm.js (WebGL), `modern-cmdk`, Sonner. Versions are in `package.json`. The lines of Diagnostics are SVG
of its own (`src/components/metrics/Trace.tsx`): there is no chart library. Nor is there an animation
library: entrances use `@starting-style` (`starting:`), exits an explicit exiting state, disclosures
`details-content:` with a `grid-template-rows` transition, and springs the `--ease-spring` `linear()` token.

**Styling.** `src/styles/tokens.css` is the token layer (OKLCH colours, easing); components use Tailwind
utilities, the `/N` alpha modifier or `oklch(from var(--color-…) l c h / a)`. The inline styles left set
only CSS custom properties for runtime values (widths, anchor names, stagger index, token colour), typed
without a cast by the `--*` key that `src/react-css.d.ts` adds to React's `CSSProperties`; a tsconfig whose
`include` does not reach `src` wholesale (`tsconfig.browser.json`) lists that file, or the keys fail.

A colour has its night value in the `@theme` of `tokens.css` and its day value under
`:root[data-theme="light"]`. `ShellColors` sets that attribute while the threads are on screen; the classic view
has no day side and stays dark, so a surface that both show must be right in either. `tokens.browser.test.tsx`
fails a colour without a day side, and measures what may stand on what in both themes.

The Biome GritQL plugins `biome-plugins/no-raw-oklch.grit` (TS/TSX) and `no-raw-oklch-css.grit` (CSS) fail
`biome ci` on a raw `oklch(` literal outside `tokens.css`. CSS has no exception. The known ones in TSX are the
classic view's, keyed on file and value; `pnpm check:raw-oklch` prints how many there are and proves the fixtures
still fail and no exception is stale. The xterm and WebGPU consumers (`useTerminal.ts`, `particles.ts`,
`postprocess.ts`) are outside the gate, because they need concrete colours. The Recorder's canvas is inside it:
`useInk` reads the tokens.

The bundle targets `esnext` and calls recent APIs (iterator helpers, `Error.isError`, `RegExp.escape`,
`JSON.rawJSON`) unguarded, so the webview must be WebKit 18.4 or Chromium 136 class or newer: WebView2 (Chromium) on
Windows, WKWebView on macOS, WebKitGTK on Linux ([ADR-0037](adr/0037-webkit-floor-and-macos-15-4.md)).
macOS 15.4 is the minimum system version (`bundle.macOS.minimumSystemVersion`). On Windows
`bundle.windows.minimumWebview2Version` makes both installers update an older WebView2: the NSIS
installer skips the update without an EdgeUpdate registry path and installs over the old runtime
when the user ignores a failed update, so that floor is not guaranteed there, while the MSI runs the
update as a checked custom action and fails its install when the update fails. `Temporal`, which
Safari and WKWebView before 27.3, WebKitGTK before 2.54 and WebView2 before 144 lack, is polyfilled at
boot.

### Boot

`index.html` loads `src/boot.ts`, which awaits `ensureTemporal()` and only then imports `main.tsx`
([ADR-0031](adr/0031-temporal-polyfill-boot-entry.md)): where the webview has no `Temporal`,
`temporal-polyfill` is installed (as its own chunk) before any module that uses it evaluates. In a browser that has
the page over plain http from another machine, `ensureRandomUUID()` fills in `crypto.randomUUID`, which only a secure
context has.
`main.tsx` preloads `swarm-settings.json` in the desktop shell and suspends on it with `use()`, so the
first render already shows persisted settings, then renders `App`. `App` connects the event bus and mounts
the app-wide subscriptions once (`useWorkerEvents`, `useAgentSessionEvents`,
`useProvenanceEvents`, `useSystemLogEvents`, `useSessionEvents`, `useMetrics`, `useAlerts`,
`useSettingsBridge`); the auto-snapshot loop and the store integrity check wait for the first idle period.

A list that is read before the event listener stands misses what is made between the two, so every snapshot waits
for `onAttached` in `src/lib/event-bus.ts`: once connected, and after every daemon replay. `useSessionEvents`
restores sessions from `list_sessions` once, recording `session_deleted` and worker-membership events that arrive
before the answer and replaying them over it before `hydrateSessions`, so a late snapshot never undoes them;
unmounting discards it, and a restore that failed is tried again at the next attach. One that worked is not, so a
page whose `lastSeq` is still 0 when its socket drops (before the first replay ended, or while the log is empty)
misses what happens to the sessions until it is back. `useWorkerEvents` reads
`list_workers` at every attach. The list adds the workers the store lacks, but none whose `worker_killed` was heard,
and takes away each one that the store held when the list was asked for and the list lacks: a daemon that was killed
has no workers when it is back and logged no `worker_killed`. Their shells end with their terminals, but on Windows
one that had only just been started can stay ([roadmap](roadmap.md#risks-and-open-decisions), Q2). Worktrees have no
list of their own (a worker's row names its worktree), and agent metadata exists only in the page that spawned the
worker.

`useAgentSessionEvents` reads `list_agent_sessions` at every attach too, with five more tries when that fails
and then a toast with a Retry, and `hydrate` in `src/store/agent-sessions.ts` merges it: the list is newer
than every event at or below its `asOfSeq`, and older than every event above it. swarmd sends an `rpcResult`
ahead of queued events, so an event the list already covers can still arrive after it; such an event adds its
row and neither starts a turn nor opens a question. A list can miss a session that was still being attached, so
the first event past the list from a session the store does not know reads the list again. A listed question can
lack its seq or a part of its input, such as a long patch. `src/hooks/useWholeRequest.ts` takes the seq from
the next lists and the input from `events_since`, and Allow is held until all of it is there, because Allow
runs the input the session holds and not the one on screen. `agent_permission_resolved` closes a question's row
in every window and says who or what ended it. A daemon of 0.14.1 or older sends none: until the turn settles,
only a list that no longer names the question closes its row there, so a row that has its deadline from a list
reads the list again once that has passed.

The chat gives each message an id (`clientRequestId`), and the log joins the rest: `agent_turn_requested`
repeats it beside the server's `requestId`, which the turn's start and its settle carry, and every other event of
the turn has the message's row as its `causeSeq`. The event writer drops a row that it cannot append and goes on,
so any of them can be missing: whichever comes first joins the turn to its message. The reply to the send names the
message too, for a row of its own that this page never gets. A session runs one turn at a time, one that Codex
runs by itself included, and answers its messages in the order the log recorded them. So once a turn is known to
have begun, whatever ran before it is over: a turn without an ending waits for no answer to its questions, and its
message, like every one recorded before the message that the new turn answers, shows Outcome Unknown and waits no
more. The ending of a message that never became a turn proves nothing of an earlier one, because it can be
cancelled while that one runs. Nor does a question that names its Codex thread and no message, while the page
does not know the session: a sub-agent may ask it. A session that ends leaves Outcome Unknown to every recorded
message without an ending, and a row that still comes for one corrects it. After a crash that row can take a
while: a message that waits in the scheduler's queue stays there until a slot is free, and only then ends as Not
Sent. The Recorder follows the same rules. What nobody can know stays open: while a session lives and no later
turn begins, a message whose ending the log lost still shows as working. Order decides only where the client or
a daemon gives no ids: the oldest message that waits here and that no recorded one names takes the next unknown
`turnId`, and a turn that finds none waiting is another client's. The rows of a turn that Codex runs by itself name
no message either, so order can give it one that is still on its way to the log: that message's own row, which
comes after them, takes it back. What the log says of a message stands above
what became of its send: one marked Not Sent, or Outcome Unknown after a lost reply, runs again on screen as
soon as the log has it, and a refusal that comes later changes nothing. When the list has no session for a
worker, nothing there takes a message or an answer any more, so a recorded message without an ending shows
Outcome Unknown until the log ends it. The list also leaves out a session that is closing, whose turn still
writes rows and its settle until its process is dead. So where the message's own row is not here either, nor the
reply to its send, only a list that names the session tells that a settle with no other row of its turn here
ended a message that was never sent. A question is known by its request id, its turn and its seq, because a
provider can ask again under the same id in the same turn. A tool call is not known by its `toolUseId` either: a
model service can give one id to several calls, also in one turn. A result belongs to a call of its own turn that has
the id and no result yet: the newest that names the same command or the same whole changes, else the newest that names
no other command and no other files (a Codex result names its own), else one that is not here. A question belongs to
the call it names among those that had begun, of which one about a patch means no command, nor the other way round:
one that still waited when it was asked before one that was over, then one with the command it names, then one that was
not denied before one that was, then one that no earlier question was about (a retry outside the sandbox asks
about the same one again), then the newest. A Codex question is never about a later call; Claude Code can ask before
its call is in the log, so there a call that comes later stands before one that was over. The threads, the Recorder
and the chat join them in the same way (`namedCall` and `openCall` in `src/lib/recorder/payload.ts`, `callOfResult` in
the store). None of that decides what stands beside Allow: a Codex question about a patch names only the id, so the
adapter, which knows what runs under it at that moment, puts the changes into the question (`asked_patch` in
`crates/swarm-core/src/agent/codex/reader.rs`), and declines it when patches that differ run there, or may run
(`lingering` in `state.rs`). A question that has no changes keeps Allow off.

`useSettingsBridge` only starts and stops `src/lib/settings-sync.ts`, which subscribes to the jotai store with
`store.sub` (a settings change re-renders no component), pushes persisted settings into the zustand stores and the backend,
and runs the once-on-launch update check. It pushes the
agent concurrency cap ("Streams At Once") to the backend and waits for the acknowledgement: Settings
shows "Applying…", and a failure or a 10 s timeout rolls the field back to the last acknowledged value with an
alert and Retry (a late acknowledgement is adopted, and an older push the backend acknowledges becomes the
rollback target). The reply is the cap in force and wins: if it differs from the request, the field shows it
and it is the acknowledged value. Only one `set_agent_concurrency` call is in flight, because the daemon
orders calls only from the moment each reaches its lock; a value requested meanwhile waits in a one-slot
queue (a newer request replaces it, so intermediate values are never sent) and goes out when the call
settles or its 10 s ack timeout fires, whichever comes first. A call released by its timeout can still reach
the daemon after a newer one (a reconnecting socket holds its frame), so when it settles late with a value other
than the latest, the sync sends the latest value again and the daemon ends on it. At launch, with a backend reachable, the field adopts the backend's `agent_concurrency`
(unset is 3); a backend value the field cannot show (11 to 16) is overwritten by pushing the field's value.
Dates and durations use `src/lib/time.ts` on `Temporal` and `Intl`; there is no date library.

### Event bus and transport

`src/lib/transport.ts` defines `Transport` with `tauriTransport` and `wsTransport`, chosen once at module
load by the Vite define `__SWARM_TRANSPORT__` (`"ws"` only for `pnpm build:web`)
([ADR-0024](adr/0024-transport-chosen-at-build-time.md)). `src/lib/tauri.ts` wraps every command with typed,
zod-validated functions on top; `isTauri()` means the Tauri bridge specifically, `hasTransport()` means
some backend is reachable, and `hasCapability(feature)` reads the transport's capability flags
(`workspaceBrowsing`, `nativeNotifications`, `autoUpdate`, `localAiChat`, `localStores`; all on for `tauriTransport`, all off for
`wsTransport`). Desktop-only controls gate on it: the remote build hides Graph Export / Import Workflow,
Open Project (the Workspace page says where files can be read) and New Tool (the Tools page says where tools can be written), and disables session file export and import, the snapshot and template controls (the local
store files), the update check and native-notification toggles, the
Settings API key field and Save API Key, the Ship preview's summary Generate / Regenerate (its text area stays
editable), and the spawn dialog's Webview Anthropic provider (the dialog starts on Claude Code) and folder picker, each showing
`DESKTOP_ONLY_REASON` ("Available In The Desktop App Only"). `checkForUpdates()` rejects with "Update Checks Need
The Desktop App" when it cannot run. The table is in [daemon.md](daemon.md#what-the-browser-build-offers).

`wsTransport` also wakes on `visibilitychange` (to visible), `pageshow` and `online`, because a sleeping
page throttles or freezes its timers and the link can die unseen (the idle watchdog, 5 s widening to at most 30 s,
and the 30 s rpc watchdog run on timers the sleeping page throttles). A pending reconnect timer is cleared and the connect runs at once with the backoff
reset; an open socket that delivers no frame within `WAKE_PROBE_MS` (1500 ms, three `system_metrics`
periods) is abandoned and reconnects. A transport stopped by `DaemonAuthError` ignores wakes.

`src/lib/event-bus.ts` subscribes to `swarm://events`, validates the envelope, dedupes by seq, and on a
seq gap buffers live events and backfills from `events_since` (pages of 5000; a buffered event
below a backfilled row is dispatched before it, and the rows past the newest buffered event are
left to the live lane: over swarmd the page arrives ahead of the event frames queued behind it,
which would otherwise arrive as already seen), retrying with doubling
delays (0.25 s upward, 6 attempts) before skipping an unfillable gap. An empty page means the gap was
ephemeral by design. A swarmd replay (`swarm://replay` start to end, from `wsTransport`) is the
exception: its gaps are ephemeral by design and are not backfilled, and `replayEnd.seq` becomes the
cursor. `onEvent(type, handler)` delivers payloads already parsed against the type's schema
in `src/lib/event-payloads.ts`; `onEvent("*", …)` receives every raw envelope; `waitFor(type, predicate?, ms?)` (typed) or
`waitFor(predicate, ms?)` (raw envelope) resolves on a receipt event.

Both transports hand `swarm://events` on through a `FrameQueue` (`src/lib/frame-queue.ts`): an event that
comes alone goes on at once, and those of a burst go on together, once a frame. Each is a task of its own on the
wire, and a store change outside a batch is a render of its own, so without the queue the page falls behind as
soon as a render takes longer than the next event takes to come. A pass takes a part of the frame, and a larger one
while what waits is late. Order holds: an answer to a command, a control
frame and the end of the socket are told after every event that came before them, and a hidden page holds
nothing back.

### State

Three tiers ([ADR-0027](adr/0027-three-tier-frontend-state.md)), and beside them what a person did to the threads and typed for them:

| Tier | Where | Examples |
| --- | --- | --- |
| Domain (Zustand 5, immer, `subscribeWithSelector`) | `src/store/` | `workers`, `sessions`, `agent-sessions`, `worker-agents`, `provenance`, `system`, `ai` (webview queue and accounting), `message-history`, `custom-tools`, `logs` |
| Ephemeral UI (Jotai) | `store/ui.ts` | selection, current page, panels, `causalityInspectorAtom`, `reducedMotionAtom` (starts from the OS setting and follows it), perf overlay |
| Persisted preferences (Jotai `atomWithSettings`) | `store/ui.ts`, `store/color-theme.ts` and `store/places.ts` over `store/persisted.ts` | theme, pane sizes, app settings, keybindings, selected model, which frame is open, open threads and how their list is drawn; `swarm-settings.json`, or the browser's own storage outside the desktop shell, validated per key |
| The threads' own (Zustand 5) | `src/store/`, loaded with the threads | `thread-facts` (title, pin, settled, snoozed, seen: the server's `thread_facts`, read when the threads open or the window is shown again, and written act by act), `answers` (one answer for each request, whichever surface gives it), `starts` (threads that are being started), `heard-turns`, `notices` |
| What is typed (Zustand 5) | `store/compose.ts` over `lib/page-store.ts` | the draft of each message box and the queue of each thread: the browser's own storage in both builds, never the server; one window sends a queue, the one that it names |

Stores holding `Map`/`Set` call immer's `enableMapSet()` at module load. Provenance ingest bypasses
immer.

### Pages and components

`PageHost` renders the nine pages (`dashboard`, `workers`, `recorder`, `sessions`, `metrics`, `logs`, `tools`,
`workspace`, `settings`) as lazy chunks, each kept mounted in an `<Activity>` once visited; navigation
through `useNavigate` animates with a `ViewTransition`. `AppShell` is a CSS grid (sidebar, top bar, page
area, status bar; below 640 px the sidebar is its icons, whatever `sidebarCollapsedAtom` says) over the particle background; its entrance is pure CSS (`@starting-style`). The
`CommandPalette` (`modern-cmdk`) is frecency-ranked.

In the threads a page is a place (`Place` in `src/store/places.ts`), like a thread, New Thread and Home: it
stands beside the list, is kept with the rest of what is open, and Back leads out of it. `FullView` renders
the seven of them (`swarm`, `recorder`, `diagnostics`, `sessions`, `tools`, `workspace`, `settings`), each a
lazy chunk, in an `<Activity>` once visited, and behind an error boundary of its own.
A page asks `useViewDoors` for the ways out; it gets null in the classic view, which has its own. Diagnostics
is made of the two parts that the classic view shows on Metrics and on Logs (`Measures`, `LogViewer`).

The classic view keeps its `PageHost` until it is taken away, so a page that was visited in both is mounted
twice, one of them hidden. An id in a page must therefore come from `useId`, and what both copies are to share
must be in a store and not in the component.

The Workers page is the centre of the classic view: a graph/list switch (`WorkerGraph`, XYFlow with ELK layout in
`workers/elk.worker.ts`), a detail panel with three tabs (`WorkerDetail`, `WorkerAIPanel`, `ShipPanel`),
`WorkerTerminal` (xterm.js with the WebGL addon; its canvas is opaque to screen readers, so the Terminal
Screen Reader Support setting turns on xterm's DOM mirror, `screenReaderMode`), `SpawnWorkerDialog` (a native modal `<dialog>` with
probed provider status and trust-tier copy), and `CausalityPanel`. The panel, the graph's menu and the
palette kill a worker only through `useRequestKill`, which asks in the app root's `KillWorkerDialog`. `WorkerDetail` also lists Related Workers
(Spawned By, Spawned, Caused By, from the provenance edges and a backward causality walk in
`src/lib/lineage.ts`) as a labelled list of buttons in one sub-list per relation, so the cause chain is reachable as text and by keyboard.
The settings API key field, the spawn dialog's saved project root and the workspace file tree read keyed module-level promise caches with `use()`, under a
Suspense boundary around only the reading field or row; `ui/Reveal` cross-fades that boundary with a
`ViewTransition`. The dialog's probe answers land in state instead, so its provider radios are never replaced and keep focus. The Recorder page draws the persisted event log over time, read-only
([recorder.md](recorder.md)). Other component groups: `ai/`,
`session/`, `metrics/`, `logs/`, `workspace/` (file tree and viewer, desktop only), `tools/` (custom
tool builder), `ship/`, `ui/`.

### Causality Graph

([ADR-0006](adr/0006-measured-causality-graph.md).) `src/store/provenance.ts` derives edges from stamped
envelopes through `useProvenanceEvents` (one `onEvent("*")` subscription): an envelope with an
`originWorker` becomes an edge of kind `spawn`, `kill`, `command` or `message`, keyed `from->to:kind`,
with a count and `lastSeq`/`lastTs`; a bounded `bySeq` ring of recent events backs the inspector;
`file_written` becomes a "Wrote N Files" badge on the origin worker. `selectVisibleEdges` hides edges
whose endpoint is gone without deleting them.

- Node data (`state`, `pid`, file-write count) is overlaid every render; only the topology fingerprint
  feeds ELK, so a repeated edge does not relayout.
- User-drawn edges are `kind: "manual"`, React state only, a separate legend group, and the only edges
  workflow export touches.
- `CausalityPanel` is a focus-trapped modal that walks `causeSeq` backward (`src/lib/causality-walk.ts`, which
  the Recorder's details share; the ring first, then
  `events_since` with `limit: 1`) up to 50 hops, and says "Cause Event Not Available (Ephemeral Or
  Pruned)" instead of presenting a cold trail as a root. The graph's Delete and zoom shortcuts are off
  while it is open.
- `src/lib/graph-ways.ts` gives every line a way of its own: a place at both its cards, a turn in the gap between
  two ranks, and a lane beside the cards it passes. That holds for ranks as ELK sets them; among cards that a
  person has moved into a gap a line may pass under one.
- On the Swarm page the lines have two sources. The provenance store knows what this window heard. A thread
  whose start it did not hear gets a line from the log's own record of who started it (`parent` of its row,
  `recordedStarts` in `WorkerGraph.tsx`), with `lastSeq` 0: no event that the window holds stands
  for it, so a press on it opens the thread and not a moment in it. A start that was heard is never drawn a second time.
- With no line to draw, a quiet hint says so, and claims no more than was read: while the log is not read, or
  read in part, it does not say that nothing is recorded.

### AI chat paths

([ADR-0019](adr/0019-webview-chat-beside-adapters.md).) A worker's AI panel shows one of two chats:

- **Webview chat** (`AIChat`, `src/lib/ai-chat.ts`, `src/lib/anthropic.ts`): the Anthropic SDK called from
  the webview (key read from the config before each request, beta surface with server-side refusal
  fallbacks, no sampling parameters). The tool loop lives outside React in `ai-chat.ts`, writing into
  `message-history`, so a turn survives tab switches. Built-in tools are `spawn_worker`, `kill_worker`,
  `run_command`, `read_file`, `write_file`, `get_metrics`, plus user-defined ones (`src/lib/tools.ts`,
  `custom-tools.ts`); input is validated against zod schemas before any side effect. The five tools that
  act on the machine (`spawn_worker`, `kill_worker`, `run_command`, `read_file`, `write_file`) also wait
  for the user's answer inside their own `execute` ([ADR-0035](adr/0035-ai-tool-approval-and-fs-scope.md)):
  Allow Once, Allow For Session (one grant per tool, worker and exact arguments; never offered for
  `write_file`) or Deny, in a prompt that shows one waiting call at a time with every validated field
  escaped. No button answers for a call's first 500 ms, or for 500 ms after the window comes back or a dialog or the command palette closes, and Allow stays off until every cut value has
  been expanded and the end of the arguments has been on screen (scrolled to, or fitting). Stopping a turn or killing its worker denies the turn's pending tool
  calls (the turn's abort signal does it). Each turn calls
  `agent_turn_started` and passes the seq as `causeSeq` on side-effecting tools. Queueing and
  concurrency are `store/ai.ts`, independent of the Rust scheduler.
- **Model catalogue** (`src/lib/models.ts`, [ADR-0036](adr/0036-model-catalogue-and-per-attempt-pricing.md)): Fable 5.2,
  Mythos 5.2 (gated behind Anthropic's verification programs), Opus 5.6, Sonnet 5.6 and Haiku 5.5, each with
  a 1M-token context window and 128K output. Haiku 5.5 alone has a long-prompt price tier (prompts over
  100K input tokens, counting cache reads and writes, bill the whole request at the higher rates); the
  others bill the full window at one rate. Cost is estimated per attempt: with server-side refusal fallbacks
  each `usage.iterations` entry is priced by the model that served it, using a pricing-only table for
  fallback targets the picker never offers; an attempt served by a model with no rates is priced at the requested model's rates, and only a requested model with no rates at all costs 0.
- **Agent chat** (`AgentChat`): shown when `agent-sessions` holds a session (`agent_spawn`) or a
  transcript for the worker, so it stays readable, and sends nothing, after the session ends until the
  worker is killed; renders the `agent_*` stream and answers permission requests (Allow/Deny only for
  requests with no `suggestedDecision`, gated on `interactive_permissions`). Those buttons arm as the
  webview prompt's do: nothing answers for a request's first 500 ms on screen, or for 500 ms after the
  window comes back or a dialog or the command palette closes, and here also after the row moved. Allow
  waits until the head of the request and the end of its arguments have been on screen.
- **Needs Approval marks** (`useWaitingWorkers`): the graph node, the list row, the sidebar and the top bar
  show which workers wait for an answer in either chat. The top bar is in the startup chunk, so the webview
  chat's pending calls live in the import-free `src/lib/tool-approvals.ts`; reading them through `tools.ts`
  would add the tool registry and its schemas to that chunk.

### WebGPU background

`ParticleBackground` (via `useWebGPU`) renders only when WebGPU exists, `particlesEnabled` is on and
reduced motion is off; otherwise it draws the plain background colour. `lib/webgpu.ts` initialises the
device with reason-specific failures and recovers a lost device. Why it cannot start is one line in the
log and one toast in the classic view, which leaves with the canvas: the threads have no such
background, so opening them takes the toast away. `lib/particles.ts` is a WGSL compute
shader (workgroup size 64; PCG respawn, damping, one gravity well per running worker, parameters from
live metrics) feeding an instanced additive billboard render; `lib/postprocess.ts` runs bloom
(threshold, dual Kawase blur) and then one final pass onto the canvas that adds the bloom and applies
chromatic aberration and the vignette. The canvas backing store holds at most 1920 × 1080 pixels in
total.

---

## Security boundaries

| Boundary | Enforcement |
| --- | --- |
| Remote clients of `swarmd` | Token, exposure gate, `Host`/`Origin` allow-list, non-loopback gate, `RemotePolicy` ([ADR-0021](adr/0021-command-registry-remote-policy.md), [ADR-0022](adr/0022-swarmd-authentication-and-exposure.md)). An authenticated client can run commands as the daemon's user. |
| Webview to OS | Capability file (per-command `allow-*` ACL, no static fs scope, deny list, opener URL scope) and CSP ([ADR-0030](adr/0030-tauri-3-alpha-capability-scoped-fs.md)). |
| `read_file` / `write_file` commands | Absolute paths, canonicalized (symlinks, 8.3 short names) before the scope and deny checks; reads limited to the data directory and `$HOME`, writes to the data directory and `~/.swarm`; `swarm-config.json` and `swarm-secrets.json` (the API key), every path under `<data dir>/codex-home/` (the Codex workers' homes), the daemon token and its temp form, and eighteen home credential stores (`~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.azure`, `~/.kube`, `~/.docker`, `~/.config/gh`, `~/.claude`, `~/.codex`, `~/.git-credentials`, `~/.netrc`, `~/.npmrc`, `~/.pypirc`, `~/.cargo/credentials`, `~/.cargo/credentials.toml`, `~/.config/gcloud`, `~/AppData/Roaming/GitHub CLI`, `~/AppData/Roaming/gcloud`) are never accessible; the app's own state files in the data directory (`swarm-events.db`, `sessions.json`, `daemon.lock`, `swarm-settings.json`, `swarm-snapshots.json`, `swarm-templates.json`, and names with those prefixes) are never writable; Windows writes refuse `:`, a trailing `.` or space and device names; `Denied` remotely ([ADR-0035](adr/0035-ai-tool-approval-and-fs-scope.md)). |
| Webview AI tools | Every tool that acts on the machine, `kill_worker` included, needs the user's per-call answer inside its own `execute`; session grants are exact to tool, worker and arguments ([ADR-0035](adr/0035-ai-tool-approval-and-fs-scope.md)). |
| Provider permissions | Closed trust tiers, no bypass modes ([ADR-0015](adr/0015-trust-tiers-closed-vocabulary.md)). |
| Git | No force push, no hook bypass, deny list, primary-checkout guard, secret redaction; no git in a worktree that left its repository ([Worktree Isolation](#worktree-isolation)); a thread's changes are read without obeying its repository ([Reading A Worktree](#reading-a-worktree)) ([ADR-0009](adr/0009-ship-chain-structural-guarantees.md), [ADR-0012](adr/0012-single-git-runner.md)). |
| Data files | Atomic writes, quarantine of damaged files, owner-only config and token ([ADR-0026](adr/0026-rust-owns-config-and-sessions.md)). |

See [SECURITY.md](../SECURITY.md) for the reporting policy.

## Known gaps

True at this commit and deliberately not hidden:

- Nothing counts provider requests, so `system_metrics` reports no request rate.
- The provenance store is session-scoped: it is never hydrated from the log. The Swarm page adds who started
  whom from the log and nothing else of it; the Recorder is the view that reads history. A relayout overwrites manual
  node drags.
- Killing a worker signals only its shell; a detached process can keep a worktree busy
  (`disposition: "failed"`). Only the configured default repo is pruned at startup.
- `swarmd` does not embed the UI, and a desktop window cannot attach to a running daemon.
- `OpenCode`, `Gemini` and `WebviewAnthropic` provider ids have no adapter; `bus_send`, `bus_list_channels`, `get_session` and
  `agent_shutdown` have no frontend caller and no desktop grant (`NOT_WIRED` in the desktop shell's
  `commands` module); only a `swarmd` client can call them.
- A hard link to a denied file inside a scope is not detected by `read_file`/`write_file`.
- Task-tool subagents of a Claude Code worker do not receive the repository's `AGENTS.md` and `CLAUDE.md` append (the CLI's `appendSubagentSystemPrompt` is not used).
- On macOS the Dock's Quit, logout and shutdown quit without the confirmation (tao has no
  `applicationShouldTerminate:` hook), and Windows shows no attention badge count (it would need an
  overlay icon).
