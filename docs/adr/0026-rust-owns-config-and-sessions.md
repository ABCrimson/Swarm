# ADR-0026: Rust owns config, sessions and the webview's store files

- **Status:** Accepted
- **Date:** 2026-08-15 (sessions off plugin-store), 2026-09-23 (damage handling, ownership split),
  2026-11-04 (the API key leaves `swarm-config.json`), 2026-12-02 (the webview's store files move
  from tauri-plugin-store into swarm-core, reached by name)

## Context

Sessions and settings were first persisted by `tauri-plugin-store`, which only exists in the desktop
shell. A daemon needs the same files, and the plugin has hazards: it keeps one in-memory instance per
path and applies the options of whichever caller loaded the file first, and it **re-saves every file
it has loaded when the app exits**. A frontend integrity check that opened `swarm-config.json` through
it therefore overwrote every config change made during the session (API key, max workers, agent
concurrency, project root) with the startup copy on a normal exit. Separately, a reader that treats an
unreadable or malformed file as empty makes the next read-modify-write silently drop every other value.

The webview's own files (settings, snapshots, templates) stayed on the plugin longer, and showed the
same hazards plus more. Its `load` command takes a path from IPC and resolves it against the app data
directory with no check (an absolute path replaces the base, `..` walks out of it), and its `save`
creates the parent directories and writes, so a `store:` grant let a compromised page read any JSON
file the process could read and write a JSON object to any path it could write, past the fs deny list.
It writes in place, so a crash mid-write left a cut-off file; it opens a file it cannot parse as empty,
so the next write destroyed it; its auto-save writes inside a Tokio task, blocking a worker for as long
as the file takes (up to 1 GiB of snapshots); and it saves again at exit on its own schedule.

## Decision

Two owners, no overlap:

- **Rust owns `swarm-config.json` and `sessions.json`.** `sessions.json` is `{"sessions": [...]}`, the
  shape the plugin wrote, so old files load unmodified. Both go through `state_file`: a missing,
  malformed and unreadable file are distinct outcomes, never "empty"; a malformed file is moved aside to
  `<name>.corrupt-<unix ms>` before any write; an unreadable one is left untouched and writes refuse;
  one bad session entry is skipped rather than failing the whole load. Writes are atomic and durable
  (fresh temp file, owner-only `0600` on Unix, fsync, rename over the target, fsync the directory).
  Config keys are written sorted; every read-modify-write cycle is serialised by a process-wide lock;
  a session save takes its snapshot inside the lock, so an older autosave can never overwrite a newer
  one. `swarm-config.json` holds `max_workers`, `agent_concurrency`, `default_repo_root`,
  `thread_facts` (what a person did to each thread, written by `src/store/thread-facts.ts`) and
  `shipCoAuthoredBy`, plus the frontend's namespaced `<store>:<key>` entries; `anthropic_api_key` goes
  through the same functions but lives in the secret store (amendment below).
- **Rust keeps the webview's `swarm-settings.json`, `swarm-snapshots.json` and
  `swarm-templates.json`; the webview chooses their keys and values.** swarm-core's `stores` module
  holds one in-memory map per file, read on first use through `state_file` (a malformed file is set
  aside and reported, an unreadable one is an error that leaves it untouched), and saves through the
  same atomic write, streamed. The files keep the plugin's format and location (one pretty-printed JSON
  object directly in the app data directory), so an install's files load unchanged. The webview reaches
  them only through five desktop-only commands (`store_get`, `store_set`, `store_delete`,
  `store_entries`, `store_save`; `swarm_core::commands::NATIVE_ONLY`; `src/lib/lazy-store.ts` wraps
  them), which take the file as a closed enum (`"settings"`, `"snapshots"`, `"templates"`) that names no
  Rust-owned file, never a path. The app registers no store plugin and the capability grants no
  `store:` permission. The shell does each command's file work on a blocking thread, writes a file
  100 ms after its last change, at once on `store_save`, and at exit from the lifecycle cleanup hook
  for each file with an unsaved change, and tells the webview on `swarm://store-problem` about a file
  set aside or a debounced save that failed. `store_set` refuses a new key over 256 bytes and only a write
  that grows an entry or the file past its bound (settings and templates 32 MiB and 64 MiB, snapshots
  256 MiB and 1 GiB), counted exactly in bytes as written, with a typed `{ kind, message }` error; no
  snapshot is deleted to make room. `swarm-config.json` is never a store: no command reaches it.
  Settings atoms are built by `atomWithSettings`, which reads a copy preloaded before first render,
  validates each key with its zod schema and falls back to the atom default on failure.

## Consequences

- Snapshots exist only in the desktop webview. The browser build served by `swarmd` keeps its settings
  in the browser's own storage, one JSON value per key, so they belong to that browser and not to the
  daemon; where storage is blocked or full they last as long as the page. The store files are opened
  only by the process that holds the data directory's instance lock.
- A crash, kill or power loss leaves each file whole, as its last completed save wrote it; the changes
  made since that save are lost: normally those of the last 100 ms, more while changes keep arriving
  less than 100 ms apart (each one moves the save), and after a failed save every change until the
  next change or the exit flush saves the file again.
- The `SecretFiltered` policy is the only remote access to config
  ([ADR-0021](0021-command-registry-remote-policy.md)).
- The integrity check (`store-integrity`) validates only keys something really persists, and never
  touches `swarm-config.json`.

## Amendment (2026-11-04): the API key leaves `swarm-config.json`

`anthropic_api_key` is kept in a secret store behind the trait `SecretStore`
(`crates/swarm-core/src/secrets/`): the OS keychain (the `keyring` crate, one native store per OS: Windows Credential
Manager, macOS Keychain, the Secret Service on Linux) under service `swarm`, user `anthropic_api_key`, or,
when `KeyringStore::open` finds no keychain (a headless `swarmd` with no Secret Service), the
owner-only `<data dir>/swarm-secrets.json` (`0600` on Unix). The config functions still read and write
the key, so `read_config` / `write_config` keep their shape and their `SecretFiltered` remote policy
([ADR-0021](0021-command-registry-remote-policy.md)); writing `null` or `""` deletes it. A key that an
older build left in `swarm-config.json` is moved to the store once at startup (a background blocking task
from `Runtime::start`), on the key's first read or write, and on any rewrite of the file; a store that
refuses it leaves the file as it was. A key the `swarm-secrets.json` fallback holds is moved into the keychain,
and deleted from the file, by the next process that has one (`config::adopt_file_secrets`, under `SECRET_LOCK`);
a keychain refusal leaves the file copy for a later pass. Every store call blocks and runs
off the Tokio workers; a value crosses the store API as a `SecretString`, whose own buffer is zeroed on
drop and whose `Debug` is redacted (transient copies are not: the file fallback's JSON parse and serialize
buffers, and the `Value::String` that `config` hands to the command layer); a failed keychain read is
cached for `FAILURE_TTL` (30 s), never for the process life.

The OS keychain holds one `swarm`/`anthropic_api_key` entry per OS user, shared by every data directory;
migrating a legacy key, or adopting a `swarm-secrets.json` key, from any data directory replaces it, and
clearing it clears it for all. Only `swarm-secrets.json` is per data directory.
