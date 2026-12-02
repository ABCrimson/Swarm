//! The webview's three store files, reached through commands that name a
//! file from a closed set ([`StoreFile`]) and never a path.
//!
//! tauri-plugin-store keeps the files, but the webview holds none of its
//! `plugin:store|*` commands: the plugin's `load` takes a path from IPC and
//! resolves it against the app data directory with no check (an absolute
//! path replaces the base, `..` walks out of it), and its `save` creates the
//! parent directories and writes, so that grant could read any file the
//! process can read that parses as JSON and write a JSON object to any path
//! it can write. Here Rust opens each file with the plugin's
//! [`StoreBuilder`] under its fixed name, which the plugin resolves against
//! the app data directory: `<app data>/swarm-settings.json`,
//! `swarm-snapshots.json` and `swarm-templates.json`, the files, location
//! and format (one pretty-printed JSON object) the webview's `LazyStore`
//! handles used, so stored data loads unchanged.
//!
//! [`StoreBuilder::build`] returns the instance the plugin already holds for
//! a path (in its managed state, reached through the app handle), so every
//! command shares one in-memory store per file. The shell writes the files
//! itself, never the plugin, whose writes truncate the file in place, so a
//! crash, kill or power loss mid-write left a cut-off file that opened
//! empty. Each store is opened with the plugin's auto-save off (it would
//! also write inside a Tokio task, blocking a worker thread for as long as
//! the whole file takes, up to 1 GiB of snapshots); the shell writes a
//! change [`SAVE_DEBOUNCE`] after the file's last change, on a blocking
//! thread ([`schedule_save`]), and every write replaces the file atomically
//! ([`write_atomic`]). At exit, [`exit_plugin`] writes what is still
//! pending and closes the stores before the plugin's own exit save, which
//! then finds none to write.
//!
//! The plugin opens a file it cannot parse as empty, and the next write
//! would replace it, so [`open`] moves such a file aside first. That, and a
//! scheduled write that fails, reaches the webview as a [`StoreProblem`]
//! on [`STORE_PROBLEM_EVENT`].
//!
//! Each file and each of its entries is bounded ([`StoreFile::limits`]),
//! and only growth past a bound is refused. The bounds keep each file small
//! enough for the next launch to read and parse whole, and stop a runaway
//! caller before it gets there; they are no defence against a compromised
//! page, which holds the fs plugin's `write_file`. A refusal reaches the
//! webview as a [`StoreError`] with a typed `kind`.

use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File};
use std::io::{self, Write as _};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde::de::IgnoredAny;
use serde::ser::{SerializeMap, Serializer};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::plugin::{Builder, TauriPlugin};
use tauri::{AppHandle, Emitter as _, RunEvent};
use tauri_plugin_store::{Store, StoreBuilder, StoreExt, resolve_store_path};

/// The files the webview persists, by the name the `store_*` commands
/// take (`"settings"`, `"snapshots"`, `"templates"`). Any other name,
/// a path included, fails argument deserialization before a command runs.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum StoreFile {
    /// `swarm-settings.json`: persisted UI preferences and custom tools.
    Settings,
    /// `swarm-snapshots.json`: session snapshots, one key per session.
    Snapshots,
    /// `swarm-templates.json`: user-created session templates.
    Templates,
}

impl StoreFile {
    /// Every store file. A new variant fails to compile in the match
    /// below until it is listed here too.
    const ALL: [Self; 3] = {
        const fn _exhaustive(file: StoreFile) {
            match file {
                StoreFile::Settings | StoreFile::Snapshots | StoreFile::Templates => {}
            }
        }
        [Self::Settings, Self::Snapshots, Self::Templates]
    };

    /// The file's name in the app data directory.
    pub const fn file_name(self) -> &'static str {
        match self {
            Self::Settings => "swarm-settings.json",
            Self::Snapshots => "swarm-snapshots.json",
            Self::Templates => "swarm-templates.json",
        }
    }

    /// How large the file and each of its entries may grow.
    const fn limits(self) -> &'static Limits {
        match self {
            Self::Settings | Self::Templates => &SMALL_FILE_LIMITS,
            Self::Snapshots => &SNAPSHOT_LIMITS,
        }
    }

    /// What one entry of the file is, for the user.
    const fn entry_noun(self) -> &'static str {
        match self {
            Self::Settings => "The Setting",
            Self::Snapshots => "The Snapshot",
            Self::Templates => "The Template",
        }
    }

    /// What the user can do when the file is at its bound.
    const fn remedy(self) -> &'static str {
        match self {
            Self::Settings => "Remove Custom Tools You No Longer Use.",
            Self::Snapshots => "Delete Sessions You No Longer Need; Their Snapshots Go With Them.",
            Self::Templates => "Delete Templates You No Longer Use.",
        }
    }
}

/// How large a store may grow, in bytes of the file as written (the
/// plugin's pretty-printed JSON). [`admit`] refuses only growth past a
/// bound: a write that leaves an entry and the file no larger than before
/// passes even when they are already over.
struct Limits {
    /// A key's length.
    key: usize,
    /// One entry: its key and value as the file holds them ([`entry_len`]).
    entry: usize,
    /// The whole file.
    file: usize,
}

/// The longest key the webview writes is `swarm:snapshots:<uuid>` (52
/// bytes).
const KEY_LIMIT: usize = 256;

/// `swarm-settings.json` and `swarm-templates.json` hold UI preferences,
/// custom tools and session templates: a few KiB of settings and
/// user-typed text. 32 MiB per entry and 64 MiB per file are far above
/// that and still quick to parse at every launch.
const SMALL_FILE_LIMITS: Limits = Limits {
    key: KEY_LIMIT,
    entry: 32 << 20,
    file: 64 << 20,
};

/// `swarm-snapshots.json` holds one entry per session: its up to 50
/// snapshots, each copying the session's workers with up to 10,000 UTF-16
/// units of terminal output apiece, which JSON can grow up to sixfold (a
/// control character escapes to six bytes). Measured at that output cap
/// (serde_json 1.0.154), one session's 50 snapshots take 1.00 MiB with one
/// worker of coloured terminal output, 4.40 MiB with five and 17.14 MiB
/// with twenty; output made only of control characters takes 57.84 MiB
/// with twenty. An entry may take 256 MiB, over four times that worst
/// case. Nothing bounds the number of sessions, and their snapshots stay
/// until the session is deleted, so the file may take 1 GiB: about 230
/// sessions of five such workers.
const SNAPSHOT_LIMITS: Limits = Limits {
    key: KEY_LIMIT,
    entry: 256 << 20,
    file: 1 << 30,
};

/// A `store_*` failure, sent to the webview as `{ "kind": "fileTooLarge",
/// "message": "…" }` like swarm-core's `ShipError`: the page branches on
/// `kind`, never on the wording, and shows `message`, a Title Case
/// sentence that says what happened and, for a refusal, what to do.
#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct StoreError {
    kind: StoreErrorKind,
    message: String,
}

/// Why a `store_*` command failed.
#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum StoreErrorKind {
    /// The key is longer than its store's bound; nothing was stored.
    KeyTooLong,
    /// The entry would grow past its store's bound; nothing was stored.
    EntryTooLarge,
    /// The file would grow past its store's bound; nothing was stored.
    FileTooLarge,
    /// The file could not be opened or written, or the command's task
    /// failed.
    Io,
}

impl StoreError {
    /// A [`StoreErrorKind::Io`] failure of `what`, logged.
    fn io(what: &str, error: impl std::fmt::Display) -> Self {
        tracing::warn!(%error, "{what} failed");
        Self {
            kind: StoreErrorKind::Io,
            message: error.to_string(),
        }
    }
}

/// The length of each store file as written, by its resolved path, from
/// its first `store_set` on. Holding the lock serializes every write's size
/// check and change, so two concurrent writes cannot both pass the file
/// bound.
static WRITES: parking_lot::Mutex<BTreeMap<PathBuf, usize>> =
    parking_lot::Mutex::new(BTreeMap::new());

/// How long after a file's last change it is written: the plugin's own
/// auto-save default.
const SAVE_DEBOUNCE: Duration = Duration::from_millis(100);

/// The Tauri event that tells the webview about a [`StoreProblem`].
/// `#lib/lazy-store` listens before it sends its first command, so it
/// sees every one, the problems found while opening a file included.
pub const STORE_PROBLEM_EVENT: &str = "swarm://store-problem";

/// Something about a store file the user should know, sent as
/// `{ "kind": "setAside", "store": "settings", "keptAs": "…" }` or
/// `{ "kind": "saveFailed", "store": "settings", "message": "…" }`.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum StoreProblem {
    /// The file did not parse; it was renamed to `kept_as` (a name in the
    /// same directory) and the store opened empty.
    SetAside { store: StoreFile, kept_as: String },
    /// A scheduled write failed; the change stays in memory, and the next
    /// change or the exit flush tries again.
    SaveFailed { store: StoreFile, message: String },
}

/// Sends `problem` to the webview.
fn report<R: tauri::Runtime>(app: &AppHandle<R>, problem: &StoreProblem) {
    if let Err(error) = app.emit(STORE_PROBLEM_EVENT, problem) {
        tracing::warn!(%error, "reporting a store problem failed");
    }
}

/// Held across the first open of a store file, so the file is checked
/// (and moved aside) once.
static OPENING: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

/// Where each store file's writes stand, by its resolved path.
static CHANGES: parking_lot::Mutex<BTreeMap<PathBuf, Changes>> =
    parking_lot::Mutex::new(BTreeMap::new());

/// Held across every write of a store file, so the writes happen one at a
/// time in the order they read the store, and the exit flush waits for a
/// write in progress.
static WRITING: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

/// One store file's changes and writes.
#[derive(Debug, Default)]
struct Changes {
    /// The number of its latest change or `store_save`. A scheduled save
    /// that finds a later number leaves the write to the change or save
    /// that took it.
    latest: u64,
    /// The latest number a write has put on disk.
    written: u64,
    /// Set by the exit flush: no write follows it.
    closed: bool,
    /// How many times the file was written.
    #[cfg(test)]
    writes: u64,
}

/// The value stored under `key`, or `null` when there is none.
///
/// # Errors
///
/// [`StoreErrorKind::Io`] when the file cannot be opened.
#[tauri::command]
#[tracing::instrument(level = "debug", skip_all, fields(file = store.file_name()))]
pub async fn store_get<R: tauri::Runtime>(
    app: AppHandle<R>,
    store: StoreFile,
    key: String,
) -> Result<Option<Value>, StoreError> {
    blocking(move || Ok(open(&app, store)?.0.get(key))).await
}

/// Stores `value` under `key`; the file is written after
/// [`SAVE_DEBOUNCE`].
///
/// # Errors
///
/// [`StoreErrorKind::KeyTooLong`], [`StoreErrorKind::EntryTooLarge`] or
/// [`StoreErrorKind::FileTooLarge`] when the write would grow past the
/// store's [`Limits`] (nothing is stored then), [`StoreErrorKind::Io`]
/// when the file cannot be opened.
#[tauri::command]
#[tracing::instrument(level = "debug", skip_all, fields(file = store.file_name()))]
pub async fn store_set<R: tauri::Runtime>(
    app: AppHandle<R>,
    store: StoreFile,
    key: String,
    value: Value,
) -> Result<(), StoreError> {
    blocking(move || {
        let (file, path) = open(&app, store)?;
        {
            let mut lengths = WRITES.lock();
            let length = lengths
                .entry(path.clone())
                .or_insert_with(|| file_len(&file.entries()));
            let old = file.get(&key).map(|old| entry_len(&key, &old));
            *length = admit(
                store,
                store.limits(),
                &key,
                entry_len(&key, &value),
                old,
                *length,
            )?;
            file.set(key, value);
        }
        schedule_save(app, store, file, path);
        Ok(())
    })
    .await
}

/// Removes `key`; `true` when it was present, and the file is then written
/// after [`SAVE_DEBOUNCE`].
///
/// # Errors
///
/// [`StoreErrorKind::Io`] when the file cannot be opened.
#[tauri::command]
#[tracing::instrument(level = "debug", skip_all, fields(file = store.file_name()))]
pub async fn store_delete<R: tauri::Runtime>(
    app: AppHandle<R>,
    store: StoreFile,
    key: String,
) -> Result<bool, StoreError> {
    blocking(move || {
        let (file, path) = open(&app, store)?;
        let deleted = {
            let mut lengths = WRITES.lock();
            // Measured only once a `store_set` has counted the file.
            let old = lengths
                .contains_key(&path)
                .then(|| file.get(&key).map(|old| entry_len(&key, &old)))
                .flatten();
            let deleted = file.delete(&key);
            if let Some(old) = old
                && let Some(length) = lengths.get_mut(&path)
            {
                *length -= old;
            }
            deleted
        };
        if deleted {
            schedule_save(app, store, file, path);
        }
        Ok(deleted)
    })
    .await
}

/// Every key and value in the file, as `[key, value]` pairs.
///
/// # Errors
///
/// [`StoreErrorKind::Io`] when the file cannot be opened.
#[tauri::command]
#[tracing::instrument(level = "debug", skip_all, fields(file = store.file_name()))]
pub async fn store_entries<R: tauri::Runtime>(
    app: AppHandle<R>,
    store: StoreFile,
) -> Result<Vec<(String, Value)>, StoreError> {
    blocking(move || Ok(open(&app, store)?.0.entries())).await
}

/// Writes the file now; a save an earlier change scheduled is dropped,
/// since this one writes that change too.
///
/// # Errors
///
/// [`StoreErrorKind::Io`] when the file cannot be opened or written (disk
/// full, an unwritable app data directory).
#[tauri::command]
#[tracing::instrument(level = "debug", skip_all, fields(file = store.file_name()))]
pub async fn store_save<R: tauri::Runtime>(
    app: AppHandle<R>,
    store: StoreFile,
) -> Result<(), StoreError> {
    blocking(move || {
        let (file, path) = open(&app, store)?;
        next_change(&path);
        save(&file, &path, None).map_err(|error| StoreError::io("saving a store", error))
    })
    .await
}

/// Runs `op` off the async worker threads: the first open of a file reads
/// it, and `store_save` writes it.
async fn blocking<T: Send + 'static>(
    op: impl FnOnce() -> Result<T, StoreError> + Send + 'static,
) -> Result<T, StoreError> {
    tauri::async_runtime::spawn_blocking(op)
        .await
        .map_err(|error| StoreError::io("a store task", error))?
}

/// The plugin's store for `file`, loaded from disk on first use, with its
/// resolved path. Before that first load, a file that does not parse is
/// moved aside ([`set_aside_if_malformed`]).
fn open<R: tauri::Runtime>(
    app: &AppHandle<R>,
    file: StoreFile,
) -> Result<(Arc<Store<R>>, PathBuf), StoreError> {
    let path = resolve_store_path(app, file.file_name())
        .map_err(|error| StoreError::io("opening a store", error))?;
    if let Some(store) = app.get_store(file.file_name()) {
        return Ok((store, path));
    }
    let _opening = OPENING.lock();
    if app.get_store(file.file_name()).is_none() {
        set_aside_if_malformed(app, file, &path)
            .map_err(|error| StoreError::io("reading a store", error))?;
    }
    let store = StoreBuilder::new(app, &path)
        .disable_auto_save()
        .build()
        .map_err(|error| StoreError::io("opening a store", error))?;
    Ok((store, path))
}

/// Moves the file at `path` to `<name>.corrupt-<unix ms>` when it is not a
/// JSON object, keeping its bytes, and reports where it went. The plugin
/// would open it empty and the next write would replace it. A missing,
/// empty or whitespace-only file holds nothing to lose and stays. This
/// reads the file once more than the plugin's load does, on its first
/// open only.
///
/// # Errors
///
/// The file exists but cannot be read (permissions, a Windows sharing
/// violation while another program holds it) or moved aside. The store is
/// then not opened, so no write can replace the file, and the next command
/// tries again.
fn set_aside_if_malformed<R: tauri::Runtime>(
    app: &AppHandle<R>,
    file: StoreFile,
    path: &Path,
) -> io::Result<()> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    if bytes.trim_ascii().is_empty()
        || serde_json::from_slice::<HashMap<String, IgnoredAny>>(&bytes).is_ok()
    {
        return Ok(());
    }
    let aside = path.with_added_extension(format!("corrupt-{}", swarm_core::clock::unix_millis()));
    fs::rename(path, &aside)?;
    tracing::warn!(
        path = %path.display(),
        kept_as = %aside.display(),
        "a store file did not parse and was set aside"
    );
    let kept_as = aside
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    report(
        app,
        &StoreProblem::SetAside {
            store: file,
            kept_as,
        },
    );
    Ok(())
}

/// Numbers a change or save of the file at `path`, superseding every save
/// scheduled before it.
fn next_change(path: &Path) -> u64 {
    let mut changes = CHANGES.lock();
    let file = changes.entry(path.to_owned()).or_default();
    file.latest += 1;
    file.latest
}

/// Writes `store` once [`SAVE_DEBOUNCE`] has passed with no later change or
/// save of `path`. The timer is a Tokio task; the write runs on a blocking
/// thread. A failed write is logged and reported to the webview
/// ([`StoreProblem::SaveFailed`]), and the next change or the exit flush
/// tries again.
fn schedule_save<R: tauri::Runtime>(
    app: AppHandle<R>,
    file: StoreFile,
    store: Arc<Store<R>>,
    path: PathBuf,
) {
    let change = next_change(&path);
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(SAVE_DEBOUNCE).await;
        if CHANGES.lock().get(&path).map(|file| file.latest) != Some(change) {
            return;
        }
        let saved =
            tauri::async_runtime::spawn_blocking(move || save(&store, &path, Some(change))).await;
        let message = match saved {
            Ok(Ok(())) => return,
            Ok(Err(error)) => error.to_string(),
            Err(error) => error.to_string(),
        };
        tracing::warn!(%message, file = file.file_name(), "saving a store failed");
        report(
            &app,
            &StoreProblem::SaveFailed {
                store: file,
                message,
            },
        );
    });
}

/// Writes `store` to `path`: always for `store_save` (`change` is `None`),
/// and for a scheduled save only while `change` is still the file's latest.
/// Nothing is written once the exit flush has closed the file. The store is
/// read after its change number, under [`WRITING`], so the file a write
/// leaves holds at least that change, and no earlier read is written over a
/// later one.
fn save<R: tauri::Runtime>(store: &Store<R>, path: &Path, change: Option<u64>) -> io::Result<()> {
    let _writing = WRITING.lock();
    let number = {
        let mut changes = CHANGES.lock();
        let file = changes.entry(path.to_owned()).or_default();
        if file.closed || change.is_some_and(|change| change != file.latest) {
            return Ok(());
        }
        file.latest
    };
    write_atomic(path, &store.entries())?;
    let mut changes = CHANGES.lock();
    let file = changes.entry(path.to_owned()).or_default();
    file.written = file.written.max(number);
    #[cfg(test)]
    {
        file.writes += 1;
    }
    Ok(())
}

/// Replaces the file at `path` with `entries` as the plugin writes them
/// (one pretty-printed JSON object), so a crash, kill or power loss leaves
/// either the old file or the complete new one: it writes `<path>.tmp`,
/// flushes it to disk and renames it over `path` (which replaces the file
/// on Windows too), then on Unix flushes the directory entry. The layout
/// of swarm-core's `state_file::write_atomic`, streamed instead of
/// buffered, since a snapshots file can be 1 GiB.
fn write_atomic(path: &Path, entries: &[(String, Value)]) -> io::Result<()> {
    let tmp = path.with_added_extension("tmp");
    let result = replace_via(&tmp, path, entries);
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

fn replace_via(tmp: &Path, path: &Path, entries: &[(String, Value)]) -> io::Result<()> {
    let dir = path.parent().filter(|dir| !dir.as_os_str().is_empty());
    if let Some(dir) = dir {
        fs::create_dir_all(dir)?;
    }
    let mut writer = io::BufWriter::new(File::create(tmp)?);
    serde_json::to_writer_pretty(&mut writer, &Entries(entries))?;
    writer.flush()?;
    let file = writer
        .into_inner()
        .map_err(io::IntoInnerError::into_error)?;
    file.sync_all()?;
    drop(file);
    fs::rename(tmp, path)?;
    if cfg!(unix)
        && let Some(dir) = dir
    {
        File::open(dir)?.sync_all()?;
    }
    Ok(())
}

/// A store's entries, serialized as the one JSON object the file holds.
struct Entries<'a>(&'a [(String, Value)]);

impl Serialize for Entries<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(self.0.len()))?;
        for (key, value) in self.0 {
            map.serialize_entry(key, value)?;
        }
        map.end()
    }
}

/// The plugin that writes every store file's pending change when the app
/// exits and closes the stores. Register it before tauri-plugin-store:
/// plugins see `RunEvent::Exit` in registration order, and the store
/// plugin's own exit save, which writes each open store in place, then
/// finds none open. It runs again from `cleanup_before_exit`, which the
/// exits that skip the event loop (`restart` on the main thread) still
/// reach, before Tauri clears the resources table; the second run finds
/// nothing to do.
pub fn exit_plugin<R: tauri::Runtime>() -> TauriPlugin<R> {
    Builder::new("swarm-stores")
        .on_event(|app, event| {
            if matches!(event, RunEvent::Exit) {
                flush_at_exit(app);
            }
        })
        .on_cleanup_before_exit(flush_at_exit)
        .build()
}

/// Writes each open store file whose latest change is not on disk, waiting
/// for a write in progress, then closes the file to every later write and
/// unregisters its store. A failed write is logged; the file keeps its
/// last complete content.
fn flush_at_exit<R: tauri::Runtime>(app: &AppHandle<R>) {
    let _writing = WRITING.lock();
    for file in StoreFile::ALL {
        let Ok(path) = resolve_store_path(app, file.file_name()) else {
            continue;
        };
        let pending = {
            let mut changes = CHANGES.lock();
            let state = changes.entry(path.clone()).or_default();
            state.closed = true;
            state.latest != state.written
        };
        let Some(store) = app.get_store(file.file_name()) else {
            continue;
        };
        if pending {
            match write_atomic(&path, &store.entries()) {
                Ok(()) =>
                {
                    #[cfg(test)]
                    if let Some(state) = CHANGES.lock().get_mut(&path) {
                        state.writes += 1;
                    }
                }
                Err(error) => {
                    tracing::error!(%error, file = file.file_name(), "saving a store at exit failed");
                }
            }
        }
        store.close_resource();
    }
}

/// Checks a write to `file` of an entry `new` bytes long under `key`
/// against `limits`, where `old` is the length of the entry it replaces
/// and `length` the file's; returns the file's length after the write.
/// Only growth is refused: an entry or a file already over its bound
/// takes a write that does not make it larger.
fn admit(
    file: StoreFile,
    limits: &Limits,
    key: &str,
    new: usize,
    old: Option<usize>,
    length: usize,
) -> Result<usize, StoreError> {
    let refuse = |kind, message| Err(StoreError { kind, message });
    if key.len() > limits.key {
        return refuse(
            StoreErrorKind::KeyTooLong,
            format!("A Store Key Is At Most {} Bytes.", limits.key),
        );
    }
    let old = old.unwrap_or(0);
    let grows = new > old;
    if grows && new > limits.entry {
        return refuse(
            StoreErrorKind::EntryTooLarge,
            format!(
                "{} Would Take More Than {} Of {}, So It Was Not Saved.",
                file.entry_noun(),
                size(limits.entry),
                file.file_name()
            ),
        );
    }
    let after = length - old + new;
    if grows && after > limits.file {
        return refuse(
            StoreErrorKind::FileTooLarge,
            format!(
                "{} Would Grow Past {}, So {} Was Not Saved. {}",
                file.file_name(),
                size(limits.file),
                file.entry_noun(),
                file.remedy()
            ),
        );
    }
    Ok(after)
}

/// `bytes` in GiB or MiB when it is a whole number of them, else in bytes.
fn size(bytes: usize) -> String {
    if bytes >= 1 << 30 && bytes.is_multiple_of(1 << 30) {
        format!("{} GiB", bytes >> 30)
    } else if bytes >= 1 << 20 && bytes.is_multiple_of(1 << 20) {
        format!("{} MiB", bytes >> 20)
    } else {
        format!("{bytes} Bytes")
    }
}

/// The bytes the entry `key: value` takes in the file as written: its
/// pretty-printed line and the two bytes that part it from the next (a
/// comma and a newline). The plugin writes `{`, each line after a newline
/// (and a comma from the second on), then a newline and `}`, so a file is
/// 2 bytes plus the sum over its entries (`{}` for none), and a one-entry
/// map is its line plus 4.
fn entry_len(key: &str, value: &Value) -> usize {
    json_len(|writer| serde_json::to_writer_pretty(writer, &Entry { key, value })) - 2
}

/// The length of the file holding `entries`, as the plugin writes it.
fn file_len(entries: &[(String, Value)]) -> usize {
    2 + entries
        .iter()
        .map(|(key, value)| entry_len(key, value))
        .sum::<usize>()
}

/// A map of the one entry `key: value`.
struct Entry<'a> {
    key: &'a str,
    value: &'a Value,
}

impl Serialize for Entry<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(1))?;
        map.serialize_entry(self.key, self.value)?;
        map.end()
    }
}

/// The number of bytes `write` produces, without keeping them.
fn json_len(write: impl FnOnce(&mut Counter) -> serde_json::Result<()>) -> usize {
    let mut counter = Counter(0);
    // Writing to a `Counter` cannot fail, and a `Value` always serializes.
    let _ = write(&mut counter);
    counter.0
}

/// An [`io::Write`] sink that only counts bytes.
struct Counter(usize);

impl io::Write for Counter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0 += buf.len();
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::path::Path;

    use serde_json::json;
    use tauri::test::{MockRuntime, mock_builder, mock_context, noop_assets};
    use tauri::utils::config::AppDirectoriesOverride;
    use tauri::{Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
    use tauri_plugin_store::resolve_store_path;

    use super::*;
    use crate::test_support::{TempDir, invoke, temp_dir};

    /// A mock app wired like the real one (the store plugin and the app's
    /// invoke handler) whose app data directory is a temporary directory,
    /// so no test touches the real one.
    struct Harness {
        webview: WebviewWindow<MockRuntime>,
        app: tauri::App<MockRuntime>,
        // Last: dropped after the app. A test leaves no save scheduled
        // (it waits for it or calls `store_save`), so none recreates the
        // removed directory.
        data_dir: TempDir,
    }

    impl Harness {
        fn new(name: &str) -> Self {
            let data_dir = temp_dir(&format!("store-{name}"));
            let mut context = mock_context(noop_assets());
            context.config_mut().app.app_directories_override =
                Some(AppDirectoriesOverride::Root(data_dir.to_path_buf()));
            let app = mock_builder()
                .plugin(tauri_plugin_store::Builder::new().build())
                .invoke_handler(crate::commands::handler())
                .build(context)
                .unwrap();
            let webview =
                WebviewWindowBuilder::new(&app, crate::MAIN_WINDOW, WebviewUrl::default())
                    .build()
                    .unwrap();
            Self {
                webview,
                app,
                data_dir,
            }
        }

        fn invoke(&self, command: &str, args: Value) -> Result<Value, Value> {
            invoke(&self.webview, command, args)
        }

        fn path(&self, file: StoreFile) -> std::path::PathBuf {
            self.data_dir.join(file.file_name())
        }
    }

    /// The parsed JSON object in `path`.
    fn read_file(path: &Path) -> HashMap<String, Value> {
        serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
    }

    /// The commands take exactly the three names; a file name, a path or
    /// any other spelling is not a store.
    #[test]
    fn store_names_are_a_closed_set() {
        for (name, file) in [
            ("settings", StoreFile::Settings),
            ("snapshots", StoreFile::Snapshots),
            ("templates", StoreFile::Templates),
        ] {
            assert_eq!(
                serde_json::from_value::<StoreFile>(json!(name)).unwrap(),
                file
            );
        }
        for refused in [
            json!("Settings"),
            json!("swarm-settings.json"),
            json!("../swarm-settings.json"),
            json!("C:/Users/u/.claude/settings.json"),
            json!("/home/u/.claude/settings.json"),
            json!("secrets"),
            json!("config"),
            json!("sessions"),
            json!("daemon-token"),
            json!(""),
            json!(0),
            json!(null),
        ] {
            assert!(
                serde_json::from_value::<StoreFile>(refused.clone()).is_err(),
                "{refused} was accepted"
            );
        }
    }

    /// No store is a file the Rust side owns in the same app data
    /// directory: the API key fallback, the config, the session list, the
    /// event log, swarmd's token and the single-instance lock.
    #[test]
    fn no_store_is_a_rust_owned_file() {
        let owned = [
            swarm_core::secrets::SECRETS_FILE,
            swarm_core::runtime::EVENT_LOG_FILE,
            "swarm-config.json",
            "sessions.json",
            "daemon-token",
            "daemon.lock",
            "daemon.lock.json",
        ];
        for file in StoreFile::ALL {
            let name = file.file_name();
            assert!(
                owned.iter().all(|owned| !name.eq_ignore_ascii_case(owned)),
                "{file:?} is the Rust-owned {name}"
            );
        }
    }

    /// Over IPC an unknown or path-like store name fails argument parsing,
    /// so no command body runs and no file is opened or created.
    #[test]
    fn an_unknown_or_path_like_store_is_refused() {
        let harness = Harness::new("refused");
        for store in ["../../.claude/settings", "C:/Windows/win.ini", "cache"] {
            for (command, args) in [
                ("store_get", json!({ "store": store, "key": "k" })),
                (
                    "store_set",
                    json!({ "store": store, "key": "k", "value": 1 }),
                ),
                ("store_delete", json!({ "store": store, "key": "k" })),
                ("store_entries", json!({ "store": store })),
                ("store_save", json!({ "store": store })),
            ] {
                let error = harness.invoke(command, args).unwrap_err();
                assert!(
                    error.as_str().is_some_and(|message| message
                        .starts_with(&format!("invalid args `store` for command `{command}`"))),
                    "{command}: {error}"
                );
            }
        }
        assert_eq!(std::fs::read_dir(&*harness.data_dir).unwrap().count(), 0);
    }

    /// Each store resolves to its fixed name directly inside the app data
    /// directory, the path the webview's `LazyStore("swarm-….json")` loaded.
    #[test]
    fn the_three_files_resolve_inside_the_app_data_directory() {
        let harness = Harness::new("resolve");
        let app_data = harness.app.path().app_data_dir().unwrap();
        assert_eq!(app_data, *harness.data_dir);
        let names: Vec<&str> = StoreFile::ALL.iter().map(|file| file.file_name()).collect();
        assert_eq!(
            names,
            [
                "swarm-settings.json",
                "swarm-snapshots.json",
                "swarm-templates.json"
            ]
        );
        for file in StoreFile::ALL {
            assert_eq!(
                resolve_store_path(harness.app.handle(), file.file_name()).unwrap(),
                app_data.join(file.file_name())
            );
        }
    }

    /// A file the plugin wrote before loads unchanged, and every command
    /// reads or changes it; the saved file is the plugin's pretty-printed
    /// JSON object.
    #[test]
    fn a_round_trip_keeps_the_file_format() {
        let harness = Harness::new("round-trip");
        let path = harness.path(StoreFile::Settings);
        let existing = json!({ "swarm:ui:theme": "dark", "swarm:ui:paneSizes": { "main": 60 } });
        std::fs::write(&path, serde_json::to_vec_pretty(&existing).unwrap()).unwrap();

        let mut entries = harness
            .invoke("store_entries", json!({ "store": "settings" }))
            .unwrap();
        entries
            .as_array_mut()
            .unwrap()
            .sort_by_key(|entry| entry[0].to_string());
        assert_eq!(
            entries,
            json!([["swarm:ui:paneSizes", { "main": 60 }], ["swarm:ui:theme", "dark"]])
        );

        let tools = json!([{ "id": "t1", "name": "lint" }]);
        harness
            .invoke(
                "store_set",
                json!({ "store": "settings", "key": "swarm:tools:custom", "value": tools }),
            )
            .unwrap();
        assert_eq!(
            harness.invoke(
                "store_get",
                json!({ "store": "settings", "key": "swarm:tools:custom" })
            ),
            Ok(tools.clone())
        );
        assert_eq!(
            harness.invoke(
                "store_get",
                json!({ "store": "settings", "key": "missing" })
            ),
            Ok(Value::Null)
        );
        assert_eq!(
            harness.invoke(
                "store_delete",
                json!({ "store": "settings", "key": "swarm:ui:theme" })
            ),
            Ok(json!(true))
        );
        assert_eq!(
            harness.invoke(
                "store_delete",
                json!({ "store": "settings", "key": "swarm:ui:theme" })
            ),
            Ok(json!(false))
        );
        harness
            .invoke("store_save", json!({ "store": "settings" }))
            .unwrap();

        let expected = HashMap::from([
            ("swarm:ui:paneSizes".to_owned(), json!({ "main": 60 })),
            ("swarm:tools:custom".to_owned(), tools),
        ]);
        assert_eq!(read_file(&path), expected);
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(
            text.starts_with("{\n  \"") && text.ends_with("\n}"),
            "not the plugin's pretty-printed JSON: {text}"
        );
        // The other files are separate stores.
        assert_eq!(
            harness.invoke("store_entries", json!({ "store": "templates" })),
            Ok(json!([]))
        );
        assert!(!harness.path(StoreFile::Templates).exists());
    }

    /// A change reaches the disk on its own after the debounce, as the
    /// whole file: no `store_save` is needed.
    #[test]
    fn a_change_is_written_after_the_debounce() {
        let harness = Harness::new("debounce");
        let path = harness.path(StoreFile::Templates);
        harness
            .invoke(
                "store_set",
                json!({ "store": "templates", "key": "swarm:templates", "value": [1] }),
            )
            .unwrap();
        harness
            .invoke(
                "store_set",
                json!({ "store": "templates", "key": "other", "value": 2 }),
            )
            .unwrap();
        let expected = HashMap::from([
            ("swarm:templates".to_owned(), json!([1])),
            ("other".to_owned(), json!(2)),
        ]);
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        // A read can land mid-write: only a complete file that parses counts.
        let written = || {
            std::fs::read(&path)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<HashMap<String, Value>>(&bytes).ok())
        };
        while written().as_ref() != Some(&expected) {
            assert!(
                std::time::Instant::now() < deadline,
                "the change was not written"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// A file already over its bounds (an install from before them, or
    /// keys written by an older build) keeps working: every entry reads,
    /// a replacement that does not grow its entry or the file is stored,
    /// and a delete removes an entry whose key or size is over.
    #[test]
    fn a_file_over_its_bounds_keeps_reads_deletes_and_non_growing_writes() {
        let harness = Harness::new("over-bound");
        let path = harness.path(StoreFile::Settings);
        // Two entries over the 32 MiB entry bound make a file over 64 MiB.
        let big = |fill: &str| fill.repeat(33 << 20);
        let long_key = "k".repeat(300);
        let existing = json!({ "a": big("a"), "b": big("b"), long_key.as_str(): 1 });
        std::fs::write(&path, serde_json::to_vec_pretty(&existing).unwrap()).unwrap();

        let entries = harness
            .invoke("store_entries", json!({ "store": "settings" }))
            .unwrap();
        assert_eq!(entries.as_array().map(Vec::len), Some(3));
        // The same length: neither the entry nor the file grows.
        assert_eq!(
            harness.invoke(
                "store_set",
                json!({ "store": "settings", "key": "a", "value": big("c") })
            ),
            Ok(Value::Null)
        );
        assert_eq!(
            harness.invoke(
                "store_delete",
                json!({ "store": "settings", "key": long_key })
            ),
            Ok(json!(true))
        );
        assert_eq!(
            harness.invoke("store_delete", json!({ "store": "settings", "key": "b" })),
            Ok(json!(true))
        );
        harness
            .invoke("store_save", json!({ "store": "settings" }))
            .unwrap();
        assert_eq!(
            read_file(&path),
            HashMap::from([("a".to_owned(), json!(big("c")))])
        );
    }

    /// A key over the bound is refused over IPC with its typed kind, and
    /// nothing is stored.
    #[test]
    fn an_oversized_key_is_refused() {
        let harness = Harness::new("long-key");
        let key = "k".repeat(KEY_LIMIT + 1);
        assert_eq!(
            harness.invoke(
                "store_set",
                json!({ "store": "snapshots", "key": key, "value": 1 })
            ),
            Err(json!({ "kind": "keyTooLong", "message": "A Store Key Is At Most 256 Bytes." }))
        );
        assert_eq!(
            harness.invoke("store_entries", json!({ "store": "snapshots" })),
            Ok(json!([]))
        );
        assert!(!harness.path(StoreFile::Snapshots).exists());
    }

    /// The key, each entry and the whole file are bounded, the file as the
    /// plugin would write it after the change, and only growth past a
    /// bound is refused.
    #[test]
    fn writes_are_bounded_and_only_growth_is_refused() {
        let limits = Limits {
            key: 4,
            entry: 20,
            file: 40,
        };
        let admit = |key: &str, new, old, length| {
            admit(StoreFile::Snapshots, &limits, key, new, old, length)
                .map_err(|error| (error.kind, error.message))
        };
        assert_eq!(admit("abcd", 20, None, 2), Ok(22));
        assert_eq!(
            admit("abcde", 1, None, 2),
            Err((
                StoreErrorKind::KeyTooLong,
                "A Store Key Is At Most 4 Bytes.".to_owned()
            ))
        );
        assert_eq!(
            admit("k", 21, None, 2),
            Err((
                StoreErrorKind::EntryTooLarge,
                "The Snapshot Would Take More Than 20 Bytes Of swarm-snapshots.json, So It Was \
                 Not Saved."
                    .to_owned()
            ))
        );
        // A replacement counts the new entry in place of the old one.
        assert_eq!(admit("a", 12, Some(10), 30), Ok(32));
        assert_eq!(
            admit("b", 3, None, 38),
            Err((
                StoreErrorKind::FileTooLarge,
                "swarm-snapshots.json Would Grow Past 40 Bytes, So The Snapshot Was Not Saved. \
                 Delete Sessions You No Longer Need; Their Snapshots Go With Them."
                    .to_owned()
            ))
        );
        // Already over: an entry or a file that does not grow passes.
        assert_eq!(admit("a", 30, Some(30), 90), Ok(90));
        assert_eq!(admit("a", 25, Some(30), 90), Ok(85));
        assert_eq!(
            admit("a", 10, Some(9), 90).map_err(|e| e.0),
            Err(StoreErrorKind::FileTooLarge)
        );
        assert_eq!(
            admit("a", 31, Some(30), 40).map_err(|e| e.0),
            Err(StoreErrorKind::EntryTooLarge)
        );
    }

    /// The running length is the length of the bytes the plugin's default
    /// serializer writes, for no entry, one, and several.
    #[test]
    fn the_file_length_measures_the_written_file() {
        let entries = [
            (
                "x".to_owned(),
                json!({ "nested": [1, 2, { "deep": "é\u{1b}" }], "empty": {}, "list": [] }),
            ),
            ("y".to_owned(), json!(null)),
            ("\u{2500}\"key".to_owned(), json!("\u{1b}[31m\u{2500}")),
            ("n".to_owned(), json!([[], [{}], 1.5])),
        ];
        for count in 0..=entries.len() {
            let some = &entries[..count];
            let written: HashMap<String, Value> = some.iter().cloned().collect();
            assert_eq!(
                file_len(some),
                serde_json::to_vec_pretty(&written).unwrap().len(),
                "{count} entries"
            );
        }
    }

    /// Over IPC the kept length follows every set, replacement and delete,
    /// and equals the file the next save writes.
    #[test]
    fn the_kept_length_follows_sets_and_deletes() {
        let harness = Harness::new("length");
        let path = harness.path(StoreFile::Templates);
        std::fs::write(&path, br#"{"old": [1, 2, 3], "gone": "x"}"#).unwrap();
        let set = |key: &str, value: Value| {
            harness
                .invoke(
                    "store_set",
                    json!({ "store": "templates", "key": key, "value": value }),
                )
                .unwrap();
        };
        set("a", json!({ "b": [1, "\u{1b}"] }));
        set("old", json!("shorter"));
        set("c", json!(null));
        harness
            .invoke(
                "store_delete",
                json!({ "store": "templates", "key": "gone" }),
            )
            .unwrap();
        harness
            .invoke("store_save", json!({ "store": "templates" }))
            .unwrap();
        let kept = WRITES.lock().get(&path).copied();
        assert_eq!(kept, Some(std::fs::read(&path).unwrap().len()));
    }

    /// A refusal over IPC carries its kind, and the message says what to
    /// do; nothing is stored.
    #[test]
    fn a_full_file_refuses_growth_with_a_typed_error() {
        let harness = Harness::new("full");
        // Only the kept length is consulted, so a pretend-full file needs
        // no gigabyte on disk.
        let path = harness.path(StoreFile::Snapshots);
        harness
            .invoke("store_entries", json!({ "store": "snapshots" }))
            .unwrap();
        WRITES.lock().insert(path, SNAPSHOT_LIMITS.file);
        let error = harness
            .invoke(
                "store_set",
                json!({ "store": "snapshots", "key": "swarm:snapshots:s", "value": [1] }),
            )
            .unwrap_err();
        assert_eq!(error["kind"], json!("fileTooLarge"));
        assert_eq!(
            error["message"],
            json!(
                "swarm-snapshots.json Would Grow Past 1 GiB, So The Snapshot Was Not Saved. \
                 Delete Sessions You No Longer Need; Their Snapshots Go With Them."
            )
        );
        assert_eq!(
            harness.invoke("store_entries", json!({ "store": "snapshots" })),
            Ok(json!([]))
        );
    }

    #[test]
    fn the_bounds_per_store() {
        let bounds = |file: StoreFile| {
            let limits = file.limits();
            (limits.key, size(limits.entry), size(limits.file))
        };
        let small = (256, "32 MiB".to_owned(), "64 MiB".to_owned());
        assert_eq!(bounds(StoreFile::Settings), small);
        assert_eq!(bounds(StoreFile::Templates), small);
        assert_eq!(
            bounds(StoreFile::Snapshots),
            (256, "256 MiB".to_owned(), "1 GiB".to_owned())
        );
    }

    /// How many times the shell has written the file at `path`.
    fn writes(path: &Path) -> u64 {
        CHANGES.lock().get(path).map_or(0, |file| file.writes)
    }

    /// Polls `done` every 10 ms for up to 10 s.
    fn wait_for(what: &str, done: impl Fn() -> bool) {
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while !done() {
            assert!(std::time::Instant::now() < deadline, "{what}");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// Two changes inside the debounce are one write holding both, and no
    /// second write follows.
    #[test]
    fn changes_inside_the_debounce_are_written_once() {
        let harness = Harness::new("coalesce");
        let path = harness.path(StoreFile::Settings);
        let set = |key: &str| {
            harness
                .invoke(
                    "store_set",
                    json!({ "store": "settings", "key": key, "value": 1 }),
                )
                .unwrap();
        };
        set("a");
        std::thread::sleep(Duration::from_millis(20));
        set("b");
        wait_for("the changes were not written", || writes(&path) == 1);
        std::thread::sleep(SAVE_DEBOUNCE * 3);
        assert_eq!(writes(&path), 1);
        assert_eq!(
            read_file(&path),
            HashMap::from([("a".to_owned(), json!(1)), ("b".to_owned(), json!(1))])
        );
    }

    /// `store_save` writes at once and drops the save the change scheduled.
    #[test]
    fn store_save_supersedes_the_scheduled_save() {
        let harness = Harness::new("supersede");
        let path = harness.path(StoreFile::Templates);
        harness
            .invoke(
                "store_set",
                json!({ "store": "templates", "key": "t", "value": [1] }),
            )
            .unwrap();
        harness
            .invoke("store_save", json!({ "store": "templates" }))
            .unwrap();
        assert_eq!(writes(&path), 1);
        let written = std::fs::read(&path).unwrap();
        std::thread::sleep(SAVE_DEBOUNCE * 3);
        assert_eq!(writes(&path), 1);
        assert_eq!(std::fs::read(&path).unwrap(), written);
    }

    /// The store problems the shell reports to the webview, as JSON.
    fn problems(app: &tauri::App<MockRuntime>) -> Arc<parking_lot::Mutex<Vec<Value>>> {
        use tauri::Listener as _;
        let seen = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let sink = Arc::clone(&seen);
        app.listen(STORE_PROBLEM_EVENT, move |event| {
            sink.lock()
                .push(serde_json::from_str(event.payload()).unwrap());
        });
        seen
    }

    /// A scheduled write that fails (here the temp file's path is a
    /// directory) is reported to the webview, leaves the change in memory
    /// and no temp file, and the next change writes both.
    #[test]
    fn a_failed_write_is_reported_and_retried_by_the_next_change() {
        let harness = Harness::new("retry");
        let seen = problems(&harness.app);
        let path = harness.path(StoreFile::Settings);
        let tmp = path.with_added_extension("tmp");
        std::fs::create_dir(&tmp).unwrap();
        harness
            .invoke(
                "store_set",
                json!({ "store": "settings", "key": "a", "value": 1 }),
            )
            .unwrap();
        wait_for("the failure was not reported", || !seen.lock().is_empty());
        let reported = seen.lock()[0].clone();
        assert_eq!(
            (&reported["kind"], &reported["store"]),
            (&json!("saveFailed"), &json!("settings"))
        );
        assert!(
            reported["message"]
                .as_str()
                .is_some_and(|message| !message.is_empty())
        );
        assert!(!path.exists());
        assert!(
            harness
                .invoke("store_save", json!({ "store": "settings" }))
                .is_err_and(|error| error["kind"] == json!("io"))
        );
        std::fs::remove_dir(&tmp).unwrap();
        harness
            .invoke(
                "store_set",
                json!({ "store": "settings", "key": "b", "value": 2 }),
            )
            .unwrap();
        wait_for("the retry was not written", || path.is_file());
        assert_eq!(
            read_file(&path),
            HashMap::from([("a".to_owned(), json!(1)), ("b".to_owned(), json!(2))])
        );
        assert!(!tmp.exists(), "the temp file was left");
    }

    /// A file that does not parse (cut off mid-write by an older build, or
    /// edited by hand) is moved aside with its bytes before the store opens
    /// empty, so the next write cannot destroy it, and the webview is told
    /// once where it went.
    #[test]
    fn a_malformed_file_is_set_aside_and_reported() {
        let harness = Harness::new("malformed");
        let seen = problems(&harness.app);
        let path = harness.path(StoreFile::Settings);
        std::fs::write(&path, b"{\"a\": ").unwrap();
        harness
            .invoke(
                "store_set",
                json!({ "store": "settings", "key": "k", "value": 1 }),
            )
            .unwrap();
        harness
            .invoke("store_save", json!({ "store": "settings" }))
            .unwrap();

        let aside: Vec<_> = std::fs::read_dir(&*harness.data_dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .filter(|name| name.starts_with("swarm-settings.json.corrupt-"))
            .collect();
        let [kept_as] = aside.as_slice() else {
            panic!("set aside: {aside:?}");
        };
        assert_eq!(
            std::fs::read(harness.data_dir.join(kept_as)).unwrap(),
            b"{\"a\": "
        );
        assert_eq!(
            read_file(&path),
            HashMap::from([("k".to_owned(), json!(1))])
        );
        assert_eq!(
            *seen.lock(),
            [json!({ "kind": "setAside", "store": "settings", "keptAs": kept_as })]
        );
    }

    /// A missing or empty file holds nothing to lose: it opens empty with
    /// nothing set aside; a file that exists but cannot be read (here a
    /// directory) is not opened at all, so no write can replace it.
    #[test]
    fn only_a_malformed_file_is_set_aside() {
        let harness = Harness::new("aside-only");
        let seen = problems(&harness.app);
        std::fs::write(harness.path(StoreFile::Templates), b" \n").unwrap();
        std::fs::create_dir(harness.path(StoreFile::Settings)).unwrap();
        for store in ["snapshots", "templates"] {
            assert_eq!(
                harness.invoke("store_entries", json!({ "store": store })),
                Ok(json!([]))
            );
        }
        assert!(
            harness
                .invoke("store_entries", json!({ "store": "settings" }))
                .is_err_and(|error| error["kind"] == json!("io"))
        );
        assert!(harness.path(StoreFile::Settings).is_dir());
        assert_eq!(std::fs::read_dir(&*harness.data_dir).unwrap().count(), 2);
        assert!(seen.lock().is_empty());
    }

    /// A write replaces the file through a sibling temp file, which it
    /// leaves behind neither on success nor over a stale one.
    #[test]
    fn a_write_replaces_the_file_through_a_temp_file() {
        let harness = Harness::new("atomic");
        let path = harness.path(StoreFile::Snapshots);
        let tmp = path.with_added_extension("tmp");
        std::fs::write(&path, b"{\"old\": 1}").unwrap();
        std::fs::write(&tmp, b"stale").unwrap();
        harness
            .invoke(
                "store_delete",
                json!({ "store": "snapshots", "key": "old" }),
            )
            .unwrap();
        harness
            .invoke("store_save", json!({ "store": "snapshots" }))
            .unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{}");
        assert!(!tmp.exists());
    }

    /// The exit flush writes a change whose scheduled save has not run yet,
    /// closes the file so that save writes nothing afterwards, and closes
    /// the store, so the plugin's own exit save (which writes in place)
    /// finds it gone.
    #[test]
    fn the_exit_flush_writes_pending_changes_and_closes_the_files() {
        let harness = Harness::new("exit");
        let settings = harness.path(StoreFile::Settings);
        let templates = harness.path(StoreFile::Templates);
        harness
            .invoke(
                "store_set",
                json!({ "store": "settings", "key": "a", "value": 1 }),
            )
            .unwrap();
        // Opened and written already: nothing is pending for it at exit.
        harness
            .invoke(
                "store_set",
                json!({ "store": "templates", "key": "t", "value": 1 }),
            )
            .unwrap();
        harness
            .invoke("store_save", json!({ "store": "templates" }))
            .unwrap();

        flush_at_exit(harness.app.handle());

        assert_eq!(writes(&settings), 1);
        assert_eq!(
            read_file(&settings),
            HashMap::from([("a".to_owned(), json!(1))])
        );
        assert_eq!(writes(&templates), 1);
        for file in StoreFile::ALL {
            assert!(
                harness.app.get_store(file.file_name()).is_none(),
                "{file:?} is open"
            );
        }
        std::thread::sleep(SAVE_DEBOUNCE * 3);
        assert_eq!(writes(&settings), 1);
        // A second run (cleanup_before_exit after RunEvent::Exit) does nothing.
        flush_at_exit(harness.app.handle());
        assert_eq!((writes(&settings), writes(&templates)), (1, 1));
    }
}
