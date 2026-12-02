//! The webview's three key-value files in the data directory:
//! `swarm-settings.json`, `swarm-snapshots.json` and
//! `swarm-templates.json`, each one JSON object written pretty-printed
//! (two-space indent, the format earlier releases wrote through
//! tauri-plugin-store, so an install's files load unchanged).
//!
//! A caller names a file only by [`StoreFile`], a closed set: no name a
//! page sends can become a path. [`Stores`] keeps one in-memory map per
//! file, read on the file's first use through `state_file::read_object`.
//! A file that is not a JSON object is renamed aside
//! (`<file>.corrupt-<unix ms>`, `state_file::quarantine`), reported as
//! [`StoreProblem::SetAside`] through the callback given to
//! [`Stores::new`], and the store opens empty; a file that exists but
//! cannot be read is a [`StoreErrorKind::Io`] error, stays as it is, and
//! the next call tries again. A save replaces the file atomically
//! (`state_file::write_atomic_with`: `<file>.tmp`, flushed to disk, then
//! renamed over it), streaming the JSON instead of building it in memory.
//!
//! The API is synchronous, and a call can read or write a whole file (up
//! to 1 GiB of snapshots), so an async caller runs it on a blocking
//! thread. One `Stores` serves every caller, shared behind an `Arc`. Each
//! file has its own read-write lock, so reads run alongside a save of the
//! same file; saves of one file take turns.
//!
//! When to write is the caller's choice. Every change advances the
//! file's change counter ([`Stores::changes`]), and [`Stores::save`]
//! writes only a file that holds a change not yet on disk
//! ([`Stores::is_dirty`]). A debounce notes the counter after a change
//! and saves once it has not moved for the delay; at exit,
//! [`Stores::flush`] saves every dirty file.
//!
//! Each key, each entry and each file is bounded ([`StoreFile::limits`]),
//! counted in bytes of the file as written. Only growth past a bound is
//! refused, so a file already over one keeps its reads, its deletes and
//! every write that does not make an entry or the file larger. The bounds
//! keep each file small enough to read and parse whole at the next
//! launch and stop a runaway caller before it gets there. Nothing is ever
//! deleted to make room.

use std::fmt::Display;
use std::fs;
use std::io;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use parking_lot::{Mutex, RecursiveRwLock};
use serde::ser::{SerializeMap, Serializer};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::state_file::{self, StoredObject};

/// The files the webview persists, by the name a caller passes
/// (`"settings"`, `"snapshots"`, `"templates"`). Any other name, a path
/// included, fails to deserialize.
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
    pub const ALL: [Self; 3] = {
        const fn _exhaustive(file: StoreFile) {
            match file {
                StoreFile::Settings | StoreFile::Snapshots | StoreFile::Templates => {}
            }
        }
        [Self::Settings, Self::Snapshots, Self::Templates]
    };

    /// The file's name in the data directory.
    #[must_use = "a file name is only useful once joined to a directory"]
    pub const fn file_name(self) -> &'static str {
        match self {
            Self::Settings => "swarm-settings.json",
            Self::Snapshots => "swarm-snapshots.json",
            Self::Templates => "swarm-templates.json",
        }
    }

    /// How large the file and each of its entries may grow.
    #[must_use = "the limits only matter when a write is checked against them"]
    pub const fn limits(self) -> Limits {
        match self {
            Self::Settings | Self::Templates => SMALL_FILE_LIMITS,
            Self::Snapshots => SNAPSHOT_LIMITS,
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

/// How large a store may grow, in bytes of the file as written.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    /// A key's length.
    pub key: usize,
    /// One entry: its key and value as the file holds them, with the two
    /// bytes that part it from the next.
    pub entry: usize,
    /// The whole file.
    pub file: usize,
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

/// A store failure, sent to the webview as `{ "kind": "fileTooLarge",
/// "message": "…" }` like `ShipError`: the page branches on `kind`, never
/// on the wording, and shows `message`, which for a refusal is a Title
/// Case sentence that says what happened and what to do.
#[derive(Clone, Debug, Serialize, PartialEq, Eq, thiserror::Error)]
#[error("{message}")]
pub struct StoreError {
    kind: StoreErrorKind,
    message: String,
}

/// Why a store call failed.
#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum StoreErrorKind {
    /// A new key is longer than its store's bound; nothing was stored.
    KeyTooLong,
    /// The entry would grow past its store's bound; nothing was stored.
    EntryTooLarge,
    /// The file would grow past its store's bound; nothing was stored.
    FileTooLarge,
    /// The file could not be read, set aside or written, or the caller's
    /// task failed.
    Io,
}

impl StoreError {
    /// A [`StoreErrorKind::Io`] failure whose message is `error`'s text:
    /// for a caller whose own task around a store call failed.
    #[must_use = "an error is only useful once returned"]
    pub fn io(error: impl Display) -> Self {
        Self {
            kind: StoreErrorKind::Io,
            message: error.to_string(),
        }
    }

    /// Why the call failed.
    #[must_use = "the kind is what a caller branches on"]
    pub const fn kind(&self) -> StoreErrorKind {
        self.kind
    }

    /// What to tell the user.
    #[must_use = "the message is what the user is shown"]
    pub fn message(&self) -> &str {
        &self.message
    }

    /// An I/O failure of `what` on `file`, logged with its context.
    fn io_on(file: StoreFile, what: &str, error: &io::Error) -> Self {
        tracing::warn!(%error, file = file.file_name(), "{what} a store file failed");
        Self::io(error)
    }
}

/// Something about a store file the user should know, sent as
/// `{ "kind": "setAside", "store": "settings", "keptAs": "…" }` or
/// `{ "kind": "saveFailed", "store": "settings", "message": "…" }`.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum StoreProblem {
    /// The file was not a JSON object; it was renamed to `kept_as` (a
    /// name in the same directory) and the store opened empty. [`Stores`]
    /// reports this itself.
    SetAside {
        /// The store whose file was set aside.
        store: StoreFile,
        /// The file's new name.
        kept_as: String,
    },
    /// A save the caller scheduled failed; the change stays in memory,
    /// and the next save tries again. The caller reports this one.
    SaveFailed {
        /// The store that was not saved.
        store: StoreFile,
        /// The save's error message.
        message: String,
    },
}

/// The three store files of one data directory.
pub struct Stores {
    dir: PathBuf,
    settings: Slot,
    snapshots: Slot,
    templates: Slot,
    on_problem: Box<dyn Fn(&StoreProblem) + Send + Sync>,
}

/// One file: its map once read, and the turn its saves take.
#[derive(Default)]
struct Slot {
    /// Read-preferring: a read waits only while a change holds the lock,
    /// never for a change queued behind a save's read lock (a task-fair
    /// `RwLock` would park it for the whole save). A change waits for the
    /// reads holding the lock; the webview reads now and then, never
    /// back to back, so a change is not starved.
    data: RecursiveRwLock<Option<Loaded>>,
    /// Held across a save, so two saves never share the temp file and
    /// each writes a state no older than the one before it.
    saving: Mutex<()>,
}

/// A file's entries, read from disk and changed since.
struct Loaded {
    map: Map<String, Value>,
    /// The file's length as written ([`file_len`]), counted at the first
    /// change and kept up to date by each change after it.
    length: Option<usize>,
    /// How many changes the map has taken since it was read.
    changes: u64,
    /// The latest change a save has put on disk. Written only by a save,
    /// which holds the file's `saving` lock and a read lock (so `changes`
    /// cannot move under it); an atomic because the read lock is shared.
    saved: AtomicU64,
}

impl Loaded {
    fn new(map: Map<String, Value>) -> Self {
        Self {
            map,
            length: None,
            changes: 0,
            saved: AtomicU64::new(0),
        }
    }

    fn length(&mut self) -> usize {
        *self.length.get_or_insert_with(|| file_len(&self.map))
    }

    fn is_dirty(&self) -> bool {
        // The locks around every write of `changes` and `saved` order
        // them; the atomic itself needs no ordering of its own.
        self.changes != self.saved.load(Ordering::Relaxed)
    }
}

impl Stores {
    /// The store files in `dir`, none read yet. `on_problem` receives each
    /// [`StoreProblem::SetAside`], on the thread whose call found the
    /// damaged file, after that file's lock is released.
    pub fn new(
        dir: impl Into<PathBuf>,
        on_problem: impl Fn(&StoreProblem) + Send + Sync + 'static,
    ) -> Self {
        Self {
            dir: dir.into(),
            settings: Slot::default(),
            snapshots: Slot::default(),
            templates: Slot::default(),
            on_problem: Box::new(on_problem),
        }
    }

    /// Where `file` lives.
    #[must_use = "a path is only useful once used"]
    pub fn path(&self, file: StoreFile) -> PathBuf {
        self.dir.join(file.file_name())
    }

    /// The value stored under `key`.
    ///
    /// # Errors
    ///
    /// [`StoreErrorKind::Io`] when the file cannot be read or set aside.
    pub fn get(&self, file: StoreFile, key: &str) -> Result<Option<Value>, StoreError> {
        self.read(file, |loaded| loaded.map.get(key).cloned())
    }

    /// Every key and value in the file.
    ///
    /// # Errors
    ///
    /// [`StoreErrorKind::Io`] when the file cannot be read or set aside.
    pub fn entries(&self, file: StoreFile) -> Result<Vec<(String, Value)>, StoreError> {
        self.read(file, |loaded| {
            loaded
                .map
                .iter()
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect()
        })
    }

    /// Stores `value` under `key`; one change.
    ///
    /// # Errors
    ///
    /// [`StoreErrorKind::KeyTooLong`], [`StoreErrorKind::EntryTooLarge`] or
    /// [`StoreErrorKind::FileTooLarge`] when the write would grow past the
    /// file's [`Limits`] (nothing is stored then), [`StoreErrorKind::Io`]
    /// when the file cannot be read or set aside.
    pub fn set(&self, file: StoreFile, key: String, value: Value) -> Result<(), StoreError> {
        self.write(file, |loaded| {
            let length = loaded.length();
            let old = loaded.map.get(&key).map(|old| entry_len(&key, old));
            let after = admit(
                file,
                &file.limits(),
                &key,
                entry_len(&key, &value),
                old,
                length,
            )?;
            loaded.map.insert(key, value);
            loaded.length = Some(after);
            loaded.changes += 1;
            Ok(())
        })
    }

    /// Removes `key`; `true`, and one change, when it was present.
    ///
    /// # Errors
    ///
    /// [`StoreErrorKind::Io`] when the file cannot be read or set aside.
    pub fn delete(&self, file: StoreFile, key: &str) -> Result<bool, StoreError> {
        self.write(file, |loaded| {
            let Some(old) = loaded.map.remove(key) else {
                return Ok(false);
            };
            if let Some(length) = &mut loaded.length {
                *length -= entry_len(key, &old);
            }
            loaded.changes += 1;
            Ok(true)
        })
    }

    /// How many changes `file` has taken since it was read; 0 before its
    /// first use. A debounce saves once this has stopped moving.
    #[must_use = "the counter is only useful when compared"]
    pub fn changes(&self, file: StoreFile) -> u64 {
        self.slot(file)
            .data
            .read()
            .as_ref()
            .map_or(0, |loaded| loaded.changes)
    }

    /// Whether `file` holds a change no save has written.
    #[must_use = "the dirty state is only useful when acted on"]
    pub fn is_dirty(&self, file: StoreFile) -> bool {
        self.slot(file)
            .data
            .read()
            .as_ref()
            .is_some_and(Loaded::is_dirty)
    }

    /// Writes `file` when it holds a change not yet on disk, creating the
    /// data directory if needed; `true` when it wrote. Reads of the file
    /// proceed meanwhile; its changes wait for the write.
    ///
    /// # Errors
    ///
    /// [`StoreErrorKind::Io`] when the file cannot be written (disk full,
    /// an unwritable directory). The old file is then left whole and the
    /// store stays dirty.
    pub fn save(&self, file: StoreFile) -> Result<bool, StoreError> {
        let slot = self.slot(file);
        let _saving = slot.saving.lock();
        let data = slot.data.read();
        let Some(loaded) = data.as_ref().filter(|loaded| loaded.is_dirty()) else {
            return Ok(false);
        };
        fs::create_dir_all(&self.dir)
            .and_then(|()| {
                state_file::write_atomic_with(&self.path(file), |writer| {
                    serde_json::to_writer_pretty(writer, &loaded.map).map_err(io::Error::from)
                })
            })
            .map_err(|error| StoreError::io_on(file, "Writing", &error))?;
        loaded.saved.store(loaded.changes, Ordering::Relaxed);
        Ok(true)
    }

    /// Saves every dirty file, for an exit; each file that failed, with
    /// its error. A failed file keeps its last complete content on disk.
    #[must_use = "a failed save at exit loses changes and should be logged"]
    pub fn flush(&self) -> Vec<(StoreFile, StoreError)> {
        StoreFile::ALL
            .into_iter()
            .filter_map(|file| self.save(file).err().map(|error| (file, error)))
            .collect()
    }

    fn slot(&self, file: StoreFile) -> &Slot {
        match file {
            StoreFile::Settings => &self.settings,
            StoreFile::Snapshots => &self.snapshots,
            StoreFile::Templates => &self.templates,
        }
    }

    /// Runs `read` on `file`'s map, reading the file first if this is its
    /// first use.
    fn read<T>(&self, file: StoreFile, read: impl FnOnce(&Loaded) -> T) -> Result<T, StoreError> {
        if let Some(loaded) = &*self.slot(file).data.read() {
            return Ok(read(loaded));
        }
        self.write(file, |loaded| Ok(read(loaded)))
    }

    /// Runs `change` on `file`'s map under its write lock, reading the
    /// file first if this is its first use, then reports a file that was
    /// set aside once the lock is released.
    fn write<T>(
        &self,
        file: StoreFile,
        change: impl FnOnce(&mut Loaded) -> Result<T, StoreError>,
    ) -> Result<T, StoreError> {
        let mut problem = None;
        let result = {
            let mut data = self.slot(file).data.write();
            match data.take() {
                Some(loaded) => Ok(loaded),
                None => self.load(file, &mut problem),
            }
            .and_then(|loaded| change(data.insert(loaded)))
        };
        if let Some(problem) = problem {
            (self.on_problem)(&problem);
        }
        result
    }

    /// Reads `file` from disk. A file that is not a JSON object is set
    /// aside and `problem` says where it went.
    fn load(
        &self,
        file: StoreFile,
        problem: &mut Option<StoreProblem>,
    ) -> Result<Loaded, StoreError> {
        let path = self.path(file);
        let stored = state_file::read_object(&path)
            .map_err(|error| StoreError::io_on(file, "Reading", &error))?;
        let map = match stored {
            StoredObject::Missing => Map::new(),
            StoredObject::Object(map) => map,
            StoredObject::Malformed => {
                let aside = state_file::quarantine(&path)
                    .map_err(|error| StoreError::io_on(file, "Setting aside", &error))?;
                tracing::warn!(
                    path = %path.display(),
                    kept_as = %aside.display(),
                    "a store file was not a JSON object and was set aside"
                );
                *problem = Some(StoreProblem::SetAside {
                    store: file,
                    kept_as: aside
                        .file_name()
                        .map(|name| name.to_string_lossy().into_owned())
                        .unwrap_or_default(),
                });
                Map::new()
            }
        };
        Ok(Loaded::new(map))
    }

    /// The kept file length, for tests to check against a full
    /// serialization.
    #[cfg(test)]
    fn ledger(&self, file: StoreFile) -> Option<usize> {
        self.slot(file).data.read().as_ref()?.length
    }
}

/// Checks a write to `file` of an entry `new` bytes long under `key`
/// against `limits`, where `old` is the length of the entry it replaces
/// and `length` the file's; returns the file's length after the write.
/// Only growth is refused: an entry or a file already over its bound
/// takes a write that does not make it larger, and only a new key is
/// held to the key bound.
fn admit(
    file: StoreFile,
    limits: &Limits,
    key: &str,
    new: usize,
    old: Option<usize>,
    length: usize,
) -> Result<usize, StoreError> {
    let refuse = |kind, message| Err(StoreError { kind, message });
    if old.is_none() && key.len() > limits.key {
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
/// comma and a newline). A file is `{`, each line after a newline (and a
/// comma from the second on), then a newline and `}`, so its length is 2
/// plus the sum over its entries (`{}` for none), whatever their order,
/// and a one-entry map is its line plus 4.
fn entry_len(key: &str, value: &Value) -> usize {
    json_len(|writer| serde_json::to_writer_pretty(writer, &Entry { key, value })) - 2
}

/// The length of the file holding `map`, as a save writes it.
fn file_len(map: &Map<String, Value>) -> usize {
    2 + map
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
    use std::assert_matches;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::Arc;
    use std::time::Duration;

    use parking_lot::Mutex;
    use serde_json::{Map, Value, json};

    use super::*;
    use crate::test_support::temp_dir;

    /// Stores over `dir` that record every problem they report.
    fn open(dir: &Path) -> (Stores, Arc<Mutex<Vec<StoreProblem>>>) {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&seen);
        let stores = Stores::new(dir, move |problem: &StoreProblem| {
            sink.lock().push(problem.clone());
        });
        (stores, seen)
    }

    /// `entries` as one JSON object, compared regardless of order.
    fn object(entries: Vec<(String, Value)>) -> Map<String, Value> {
        entries.into_iter().collect()
    }

    /// The JSON object the file at `path` holds.
    fn on_disk(path: &Path) -> Map<String, Value> {
        serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
    }

    /// The length of the file `entries` make, by a full serialization.
    fn full_len(entries: Vec<(String, Value)>) -> usize {
        serde_json::to_vec_pretty(&object(entries)).unwrap().len()
    }

    fn file_names(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }

    /// A store file as tauri-plugin-store wrote it (`serde_json::to_vec_pretty`
    /// of its `HashMap<String, Value>`: two-space indent, non-ASCII as UTF-8,
    /// no trailing newline), so an install's existing files load unchanged.
    const PLUGIN_FIXTURE: &str = r#"{
  "swarm:ui:paneSizes": {
    "main": 60,
    "side": 40.5
  },
  "swarm:ui:theme": "dark",
  "swarm:tools:custom": [
    {
      "id": "t1",
      "name": "Lint \"All\"",
      "env": {}
    }
  ],
  "swarm:ui:collapsed": [],
  "swarm:ui:output": "\u001b[31m─ ok\n",
  "swarm:ui:flag": null
}"#;

    fn plugin_fixture_entries() -> Map<String, Value> {
        object(vec![
            (
                "swarm:ui:paneSizes".to_owned(),
                json!({ "main": 60, "side": 40.5 }),
            ),
            ("swarm:ui:theme".to_owned(), json!("dark")),
            (
                "swarm:tools:custom".to_owned(),
                json!([{ "id": "t1", "name": "Lint \"All\"", "env": {} }]),
            ),
            ("swarm:ui:collapsed".to_owned(), json!([])),
            (
                "swarm:ui:output".to_owned(),
                json!("\u{1b}[31m\u{2500} ok\n"),
            ),
            ("swarm:ui:flag".to_owned(), Value::Null),
        ])
    }

    #[test]
    fn test_the_three_stores_and_their_files() {
        assert_eq!(
            StoreFile::ALL,
            [
                StoreFile::Settings,
                StoreFile::Snapshots,
                StoreFile::Templates
            ]
        );
        for (name, file, file_name) in [
            ("settings", StoreFile::Settings, "swarm-settings.json"),
            ("snapshots", StoreFile::Snapshots, "swarm-snapshots.json"),
            ("templates", StoreFile::Templates, "swarm-templates.json"),
        ] {
            assert_eq!(
                serde_json::from_value::<StoreFile>(json!(name)).unwrap(),
                file
            );
            assert_eq!(serde_json::to_value(file).unwrap(), json!(name));
            assert_eq!(file.file_name(), file_name);
        }
        let (dir, _cleanup) = temp_dir("stores");
        let (stores, _) = open(&dir);
        for file in StoreFile::ALL {
            assert_eq!(stores.path(file), dir.join(file.file_name()));
        }
    }

    /// Only the three names deserialize; a file name, a path or any other
    /// spelling is not a store, so it never reaches a file.
    #[test]
    fn test_store_names_are_a_closed_set() {
        for refused in [
            json!("Settings"),
            json!("SETTINGS"),
            json!("swarm-settings.json"),
            json!("../swarm-settings.json"),
            json!("settings/../secrets"),
            json!("C:/Users/u/.claude/settings.json"),
            json!("/home/u/.claude/settings.json"),
            json!("secrets"),
            json!("config"),
            json!("sessions"),
            json!("daemon-token"),
            json!(""),
            json!(0),
            json!(null),
            json!({ "settings": true }),
        ] {
            assert!(
                serde_json::from_value::<StoreFile>(refused.clone()).is_err(),
                "{refused} was accepted"
            );
        }
    }

    /// No store is a file the Rust side owns in the same data directory.
    #[test]
    fn test_no_store_is_a_rust_owned_file() {
        let owned = [
            crate::config::CONFIG_FILE,
            crate::secrets::SECRETS_FILE,
            crate::session::persist::SESSIONS_FILE,
            crate::runtime::EVENT_LOG_FILE,
            crate::runtime::DAEMON_TOKEN_FILE,
            crate::lock::LOCK_FILE,
            crate::lock::INFO_FILE,
        ];
        for file in StoreFile::ALL {
            let name = file.file_name();
            assert!(
                owned.iter().all(|owned| !name.eq_ignore_ascii_case(owned)),
                "{file:?} is the Rust-owned {name}"
            );
        }
    }

    /// The shapes the webview parses (`#lib/lazy-store`).
    #[test]
    fn test_errors_and_problems_serialize_as_the_webview_reads_them() {
        let error = admit(
            StoreFile::Snapshots,
            &StoreFile::Snapshots.limits(),
            "k",
            2,
            None,
            1 << 30,
        )
        .unwrap_err();
        assert_eq!(
            serde_json::to_value(&error).unwrap(),
            json!({
                "kind": "fileTooLarge",
                "message": "swarm-snapshots.json Would Grow Past 1 GiB, So The Snapshot Was Not \
                            Saved. Delete Sessions You No Longer Need; Their Snapshots Go With Them."
            })
        );
        assert_eq!(error.to_string(), error.message());
        assert_eq!(
            serde_json::to_value(StoreError::io("disk full")).unwrap(),
            json!({ "kind": "io", "message": "disk full" })
        );
        assert_eq!(
            serde_json::to_value(StoreProblem::SetAside {
                store: StoreFile::Settings,
                kept_as: "swarm-settings.json.corrupt-1".to_owned(),
            })
            .unwrap(),
            json!({ "kind": "setAside", "store": "settings", "keptAs": "swarm-settings.json.corrupt-1" })
        );
        assert_eq!(
            serde_json::to_value(StoreProblem::SaveFailed {
                store: StoreFile::Templates,
                message: "disk full".to_owned(),
            })
            .unwrap(),
            json!({ "kind": "saveFailed", "store": "templates", "message": "disk full" })
        );
    }

    /// Every operation in a temp directory; the saved file is one
    /// pretty-printed JSON object, and a fresh `Stores` reads it back.
    #[test]
    fn test_a_round_trip_keeps_every_value_in_the_pretty_format() {
        let (dir, _cleanup) = temp_dir("stores");
        let (stores, problems) = open(&dir);
        let tools = json!([{ "id": "t1", "name": "lint", "args": ["--fix", "\u{1b}[31m"] }]);
        let settings = StoreFile::Settings;
        stores
            .set(settings, "swarm:tools:custom".to_owned(), tools.clone())
            .unwrap();
        stores
            .set(settings, "swarm:ui:theme".to_owned(), json!("dark"))
            .unwrap();
        stores
            .set(settings, "gone".to_owned(), Value::Null)
            .unwrap();
        assert_eq!(
            stores.get(settings, "swarm:tools:custom").unwrap(),
            Some(tools.clone())
        );
        assert_eq!(stores.get(settings, "missing").unwrap(), None);
        assert!(stores.delete(settings, "gone").unwrap());
        assert!(!stores.delete(settings, "gone").unwrap());
        assert_eq!(stores.save(settings), Ok(true));

        let expected = object(vec![
            ("swarm:tools:custom".to_owned(), tools),
            ("swarm:ui:theme".to_owned(), json!("dark")),
        ]);
        let path = dir.join("swarm-settings.json");
        assert_eq!(on_disk(&path), expected);
        let text = fs::read_to_string(&path).unwrap();
        let reparsed: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(text, serde_json::to_string_pretty(&reparsed).unwrap());
        assert!(
            text.starts_with("{\n  \"") && text.ends_with("\n}"),
            "{text}"
        );

        let (again, _) = open(&dir);
        assert_eq!(object(again.entries(settings).unwrap()), expected);
        // The other files are separate stores, never created by this one.
        assert_eq!(again.entries(StoreFile::Templates).unwrap(), []);
        assert_eq!(file_names(&dir), ["swarm-settings.json"]);
        assert_eq!(*problems.lock(), []);
    }

    /// A file tauri-plugin-store wrote loads unchanged, and loading it
    /// writes nothing.
    #[test]
    fn test_a_file_in_the_plugins_format_loads_unchanged() {
        let (dir, _cleanup) = temp_dir("stores");
        let path = dir.join("swarm-settings.json");
        fs::write(&path, PLUGIN_FIXTURE).unwrap();
        let (stores, problems) = open(&dir);
        assert_eq!(
            object(stores.entries(StoreFile::Settings).unwrap()),
            plugin_fixture_entries()
        );
        assert_eq!(
            stores.get(StoreFile::Settings, "swarm:ui:output").unwrap(),
            Some(json!("\u{1b}[31m\u{2500} ok\n"))
        );
        assert!(!stores.is_dirty(StoreFile::Settings));
        assert_eq!(stores.save(StoreFile::Settings), Ok(false));
        assert_eq!(fs::read_to_string(&path).unwrap(), PLUGIN_FIXTURE);
        assert_eq!(*problems.lock(), []);

        // A change keeps every other entry as it was.
        stores
            .set(
                StoreFile::Settings,
                "swarm:ui:theme".to_owned(),
                json!("light"),
            )
            .unwrap();
        assert_eq!(stores.save(StoreFile::Settings), Ok(true));
        let mut expected = plugin_fixture_entries();
        expected.insert("swarm:ui:theme".to_owned(), json!("light"));
        assert_eq!(on_disk(&path), expected);
    }

    /// A missing, empty or whitespace-only file holds nothing to lose: it
    /// opens empty, nothing is set aside and nothing is written.
    #[test]
    fn test_a_missing_or_blank_file_opens_empty() {
        let (dir, _cleanup) = temp_dir("stores");
        fs::write(dir.join("swarm-snapshots.json"), "").unwrap();
        fs::write(dir.join("swarm-templates.json"), " \n").unwrap();
        let (stores, problems) = open(&dir);
        for file in StoreFile::ALL {
            assert_eq!(stores.entries(file).unwrap(), [], "{file:?}");
            assert!(!stores.is_dirty(file));
        }
        assert_eq!(
            file_names(&dir),
            ["swarm-snapshots.json", "swarm-templates.json"]
        );
        assert_eq!(*problems.lock(), []);
    }

    /// A file that is not a JSON object (cut off, not UTF-8, or another
    /// JSON value) is renamed aside with its bytes, reported once, and the
    /// store opens empty; the next save writes a fresh file.
    #[test]
    fn test_a_malformed_file_is_quarantined_and_reported() {
        let (dir, _cleanup) = temp_dir("stores");
        let damaged: [(StoreFile, &[u8]); 3] = [
            (StoreFile::Settings, b"{\"a\": "),
            (StoreFile::Snapshots, &[0xff, 0xfe, b'{']),
            (StoreFile::Templates, b"[1, 2]"),
        ];
        for (file, bytes) in damaged {
            fs::write(dir.join(file.file_name()), bytes).unwrap();
        }
        let (stores, problems) = open(&dir);
        for (file, bytes) in damaged {
            assert_eq!(stores.entries(file).unwrap(), [], "{file:?}");
            let prefix = format!("{}.corrupt-", file.file_name());
            let kept: Vec<String> = file_names(&dir)
                .into_iter()
                .filter(|name| name.starts_with(&prefix))
                .collect();
            let [kept_as] = kept.as_slice() else {
                panic!("{file:?} set aside as {kept:?}");
            };
            assert_eq!(fs::read(dir.join(kept_as)).unwrap(), bytes);
            assert!(!dir.join(file.file_name()).exists());
            assert!(problems.lock().contains(&StoreProblem::SetAside {
                store: file,
                kept_as: kept_as.clone(),
            }));
        }
        assert_eq!(problems.lock().len(), 3);

        stores
            .set(StoreFile::Settings, "k".to_owned(), json!(1))
            .unwrap();
        assert_eq!(stores.save(StoreFile::Settings), Ok(true));
        assert_eq!(
            on_disk(&dir.join("swarm-settings.json")),
            object(vec![("k".to_owned(), json!(1))])
        );
        // Reported once: the store is open now.
        assert_eq!(problems.lock().len(), 3);
    }

    /// A file that exists but cannot be read (here a directory in its
    /// place, which fails for root too) is an I/O error for every call;
    /// nothing is loaded, moved or written, and the next call tries again.
    #[test]
    fn test_an_unreadable_file_is_an_error_and_stays_untouched() {
        let (dir, _cleanup) = temp_dir("stores");
        let path = dir.join("swarm-settings.json");
        fs::create_dir(&path).unwrap();
        let (stores, problems) = open(&dir);
        let settings = StoreFile::Settings;
        let io = |result: Result<(), StoreError>| {
            assert_matches!(result, Err(error) if error.kind() == StoreErrorKind::Io);
        };
        io(stores.get(settings, "k").map(drop));
        io(stores.set(settings, "k".to_owned(), json!(1)));
        io(stores.delete(settings, "k").map(drop));
        io(stores.entries(settings).map(drop));
        assert!(!stores.is_dirty(settings));
        assert_eq!(stores.save(settings), Ok(false));
        assert_eq!(stores.flush(), []);
        assert!(path.is_dir());
        assert_eq!(file_names(&dir), ["swarm-settings.json"]);
        assert_eq!(*problems.lock(), []);

        fs::remove_dir(&path).unwrap();
        fs::write(&path, r#"{"k": 1}"#).unwrap();
        assert_eq!(stores.get(settings, "k").unwrap(), Some(json!(1)));
    }

    #[test]
    fn test_the_bounds_per_store() {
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

    /// The messages, and growth-only refusal, on small bounds.
    #[test]
    fn test_admit_refuses_only_growth() {
        let limits = Limits {
            key: 4,
            entry: 20,
            file: 40,
        };
        let admit = |key: &str, new, old, length| {
            admit(StoreFile::Snapshots, &limits, key, new, old, length)
                .map_err(|error| (error.kind(), error.message().to_owned()))
        };
        assert_eq!(admit("abcd", 20, None, 2), Ok(22));
        assert_eq!(
            admit("abcde", 1, None, 2),
            Err((
                StoreErrorKind::KeyTooLong,
                "A Store Key Is At Most 4 Bytes.".to_owned()
            ))
        );
        // A key already stored (an older install's) takes a write that
        // does not grow its entry.
        assert_eq!(admit("abcde", 9, Some(10), 30), Ok(29));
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

    /// Each store's real bounds, at the boundary byte: the bound itself
    /// passes, one byte past it is refused, and over a bound only growth
    /// is refused.
    #[test]
    fn test_each_bound_holds_at_its_boundary() {
        for file in StoreFile::ALL {
            let limits = file.limits();
            let admit = |key: &str, new, old, length| {
                admit(file, &limits, key, new, old, length).map_err(|error| error.kind())
            };
            assert_eq!(admit(&"k".repeat(256), 10, None, 2), Ok(12));
            assert_eq!(
                admit(&"k".repeat(257), 10, None, 2),
                Err(StoreErrorKind::KeyTooLong)
            );
            assert_eq!(admit("k", limits.entry, None, 2), Ok(2 + limits.entry));
            assert_eq!(
                admit("k", limits.entry + 1, None, 2),
                Err(StoreErrorKind::EntryTooLarge)
            );
            assert_eq!(admit("k", 100, None, limits.file - 100), Ok(limits.file));
            assert_eq!(
                admit("k", 101, None, limits.file - 100),
                Err(StoreErrorKind::FileTooLarge)
            );
            let (over_entry, over_file) = (limits.entry + 5, limits.file + 9);
            assert_eq!(
                admit("k", over_entry, Some(over_entry), over_file),
                Ok(over_file)
            );
            assert_eq!(
                admit("k", over_entry - 1, Some(over_entry), over_file),
                Ok(over_file - 1)
            );
            assert_eq!(
                admit("k", over_entry + 1, Some(over_entry), 2 + over_entry),
                Err(StoreErrorKind::EntryTooLarge)
            );
            assert_eq!(
                admit("k", 11, Some(10), over_file),
                Err(StoreErrorKind::FileTooLarge)
            );
        }
    }

    /// Through a store: an entry exactly at its bound is stored, one byte
    /// more is refused with its message, and a refusal changes nothing.
    #[test]
    fn test_a_set_at_the_entry_bound_is_stored_and_one_byte_more_is_refused() {
        let (dir, _cleanup) = temp_dir("stores");
        let (stores, _) = open(&dir);
        let templates = StoreFile::Templates;
        let limit = templates.limits().entry;
        let fill = |len: usize| json!("x".repeat(len));
        let fits = limit - entry_len("t", &fill(0));
        assert_eq!(entry_len("t", &fill(fits)), limit);

        stores.set(templates, "t".to_owned(), fill(fits)).unwrap();
        let error = stores
            .set(templates, "u".to_owned(), fill(fits + 1))
            .unwrap_err();
        assert_eq!(error.kind(), StoreErrorKind::EntryTooLarge);
        assert_eq!(
            error.message(),
            "The Template Would Take More Than 32 MiB Of swarm-templates.json, So It Was Not Saved."
        );
        assert_eq!(stores.get(templates, "u").unwrap(), None);
        assert_eq!(stores.changes(templates), 1);
        assert_eq!(
            stores.ledger(templates),
            Some(full_len(stores.entries(templates).unwrap()))
        );
    }

    /// A file already over its bounds (an install from before them) keeps
    /// working: every entry reads, a replacement that does not grow its
    /// entry or the file is stored, growth is refused, and deletes free
    /// room for new entries.
    #[test]
    fn test_a_store_over_its_bounds_keeps_reads_deletes_and_non_growing_writes() {
        let (dir, _cleanup) = temp_dir("stores");
        let path = dir.join("swarm-settings.json");
        // Two entries over the 32 MiB entry bound make a file over 64 MiB.
        let big = |fill: &str| json!(fill.repeat(33 << 20));
        let long_key = "k".repeat(300);
        let existing = json!({ "a": big("a"), "b": big("b"), long_key.as_str(): 1 });
        fs::write(&path, serde_json::to_vec_pretty(&existing).unwrap()).unwrap();
        let (stores, _) = open(&dir);
        let settings = StoreFile::Settings;

        assert_eq!(stores.entries(settings).unwrap().len(), 3);
        stores.set(settings, "a".to_owned(), big("c")).unwrap();
        assert_eq!(
            stores
                .set(settings, "new".to_owned(), json!(1))
                .map_err(|error| error.kind()),
            Err(StoreErrorKind::FileTooLarge)
        );
        assert_eq!(
            stores
                .set(
                    settings,
                    "a".to_owned(),
                    json!(format!("{}d", "c".repeat(33 << 20)))
                )
                .map_err(|error| error.kind()),
            Err(StoreErrorKind::EntryTooLarge)
        );
        stores.set(settings, long_key.clone(), json!(0)).unwrap();
        assert!(stores.delete(settings, &long_key).unwrap());
        assert!(stores.delete(settings, "b").unwrap());
        stores.set(settings, "new".to_owned(), json!(1)).unwrap();
        assert_eq!(stores.save(settings), Ok(true));

        let expected = object(vec![
            ("a".to_owned(), big("c")),
            ("new".to_owned(), json!(1)),
        ]);
        assert_eq!(on_disk(&path), expected);
        assert_eq!(
            stores.ledger(settings),
            Some(usize::try_from(fs::metadata(&path).unwrap().len()).unwrap())
        );
    }

    /// The bytes one entry adds, summed, are the file's length, for no
    /// entry, one, and several.
    #[test]
    fn test_the_file_length_measures_the_written_file() {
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
            let some = object(entries[..count].to_vec());
            assert_eq!(
                file_len(&some),
                serde_json::to_vec_pretty(&some).unwrap().len(),
                "{count} entries"
            );
        }
    }

    /// A linear congruential generator (Knuth's MMIX constants): the same
    /// pseudo-random sequence on every run, without a rand crate.
    struct Lcg(u64);

    impl Lcg {
        fn next(&mut self) -> u64 {
            self.0 = self
                .0
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            self.0 >> 33
        }

        fn below(&mut self, bound: usize) -> usize {
            usize::try_from(self.next()).unwrap() % bound
        }
    }

    /// Characters that serialize to one to six bytes each.
    const CHARS: [char; 15] = [
        'a',
        'Z',
        '0',
        ' ',
        '"',
        '\\',
        '/',
        '\n',
        '\t',
        '\u{1b}',
        '\u{7f}',
        'é',
        '\u{2500}',
        '\u{1f600}',
        '\u{2028}',
    ];

    fn text(rng: &mut Lcg) -> String {
        (0..rng.below(24))
            .map(|_| CHARS[rng.below(CHARS.len())])
            .collect()
    }

    fn value(rng: &mut Lcg, depth: usize) -> Value {
        match rng.below(if depth > 2 { 5 } else { 7 }) {
            0 => Value::Null,
            1 => json!(rng.below(2) == 0),
            2 => json!(i64::try_from(rng.next()).unwrap() - (1 << 30)),
            3 => json!(f64::from(u32::try_from(rng.below(100_000)).unwrap()) / 7.0),
            4 => json!(text(rng)),
            5 => Value::Array((0..rng.below(4)).map(|_| value(rng, depth + 1)).collect()),
            _ => Value::Object(
                (0..rng.below(4))
                    .map(|_| (text(rng), value(rng, depth + 1)))
                    .collect(),
            ),
        }
    }

    /// The kept length equals a full serialization of the store after
    /// every stretch of a few thousand pseudo-random sets, replacements and
    /// deletes, starting from a file on disk, and equals the file a save
    /// writes.
    #[test]
    fn test_the_ledger_equals_a_full_serialization_after_random_changes() {
        let (dir, _cleanup) = temp_dir("stores");
        let path = dir.join("swarm-settings.json");
        fs::write(&path, PLUGIN_FIXTURE).unwrap();
        let (stores, _) = open(&dir);
        let settings = StoreFile::Settings;
        let keys: Vec<String> = (0..40)
            .map(|i| format!("swarm:{i}:{}", CHARS[i % CHARS.len()]))
            .chain(plugin_fixture_entries().keys().cloned())
            .collect();
        let mut rng = Lcg(0x5eed);
        stores.set(settings, "first".to_owned(), json!(0)).unwrap();
        let (mut sets, mut deletes) = (0, 0);
        for step in 0..3000 {
            let key = &keys[rng.below(keys.len())];
            if rng.below(3) == 0 {
                deletes += usize::from(stores.delete(settings, key).unwrap());
            } else {
                stores
                    .set(settings, key.clone(), value(&mut rng, 0))
                    .unwrap();
                sets += 1;
            }
            if step % 97 == 0 {
                assert_eq!(
                    stores.ledger(settings),
                    Some(full_len(stores.entries(settings).unwrap())),
                    "after step {step}"
                );
            }
        }
        assert!(
            sets > 1500 && deletes > 300,
            "{sets} sets, {deletes} deletes"
        );
        let entries = stores.entries(settings).unwrap();
        assert_eq!(stores.ledger(settings), Some(full_len(entries.clone())));
        assert_eq!(stores.save(settings), Ok(true));
        // Bytes, not a parse: serde_json's default float parser can miss
        // the last bit of a float it wrote.
        let written = fs::read(&path).unwrap();
        assert_eq!(
            written,
            serde_json::to_vec_pretty(&object(entries)).unwrap()
        );
        assert_eq!(stores.ledger(settings), Some(written.len()));
    }

    /// Every change moves the counter and marks the file dirty; a refused
    /// write, a read or a delete of nothing does not; only a save that
    /// writes clears it. `flush` saves every dirty file and returns each
    /// failure.
    #[test]
    fn test_the_change_counter_and_dirty_state() {
        let (dir, _cleanup) = temp_dir("stores");
        let (stores, _) = open(&dir);
        let templates = StoreFile::Templates;
        let path = dir.join("swarm-templates.json");
        // An unopened store: nothing changed, nothing to save, no file made.
        assert_eq!(stores.changes(templates), 0);
        assert!(!stores.is_dirty(templates));
        assert_eq!(stores.save(templates), Ok(false));
        assert!(!path.exists());

        stores.set(templates, "a".to_owned(), json!(1)).unwrap();
        assert_eq!(
            (stores.changes(templates), stores.is_dirty(templates)),
            (1, true)
        );
        stores.set(templates, "a".to_owned(), json!(2)).unwrap();
        assert!(!stores.delete(templates, "missing").unwrap());
        assert!(stores.set(templates, "k".repeat(257), json!(1)).is_err());
        stores.get(templates, "a").unwrap();
        stores.entries(templates).unwrap();
        assert_eq!(stores.changes(templates), 2);
        assert!(stores.delete(templates, "a").unwrap());
        assert_eq!(stores.changes(templates), 3);

        assert_eq!(stores.save(templates), Ok(true));
        assert_eq!(
            (stores.changes(templates), stores.is_dirty(templates)),
            (3, false)
        );
        assert_eq!(fs::read_to_string(&path).unwrap(), "{}");
        assert_eq!(stores.save(templates), Ok(false));

        stores.set(templates, "b".to_owned(), json!(1)).unwrap();
        stores
            .set(StoreFile::Settings, "s".to_owned(), json!(1))
            .unwrap();
        assert_eq!(stores.flush(), []);
        assert!(StoreFile::ALL.iter().all(|&file| !stores.is_dirty(file)));
        assert_eq!(on_disk(&path), object(vec![("b".to_owned(), json!(1))]));
        assert_eq!(
            file_names(&dir),
            ["swarm-settings.json", "swarm-templates.json"]
        );

        stores.set(templates, "c".to_owned(), json!(1)).unwrap();
        let tmp = path.with_added_extension("tmp");
        fs::create_dir(&tmp).unwrap();
        let failed = stores.flush();
        assert_matches!(
            failed.as_slice(),
            [(StoreFile::Templates, error)] if error.kind() == StoreErrorKind::Io
        );
        assert!(stores.is_dirty(templates));
    }

    /// A save replaces the file through `<file>.tmp` and a rename: a save
    /// that fails (here the temp file's path is a directory, which fails
    /// for root too) leaves the old file's bytes and the store dirty, and
    /// a later save replaces a stale temp file and leaves none.
    #[test]
    fn test_a_failed_save_leaves_the_old_file_and_the_store_dirty() {
        let (dir, _cleanup) = temp_dir("stores");
        let path = dir.join("swarm-snapshots.json");
        fs::write(&path, r#"{"old": 1}"#).unwrap();
        let (stores, problems) = open(&dir);
        let snapshots = StoreFile::Snapshots;
        stores.set(snapshots, "new".to_owned(), json!(2)).unwrap();

        let tmp = path.with_added_extension("tmp");
        fs::create_dir(&tmp).unwrap();
        assert_matches!(
            stores.save(snapshots),
            Err(error) if error.kind() == StoreErrorKind::Io
        );
        assert_eq!(fs::read_to_string(&path).unwrap(), r#"{"old": 1}"#);
        assert!(stores.is_dirty(snapshots));

        fs::remove_dir(&tmp).unwrap();
        fs::write(&tmp, "stale").unwrap();
        assert_eq!(stores.save(snapshots), Ok(true));
        assert!(!stores.is_dirty(snapshots));
        assert!(!tmp.exists());
        assert_eq!(
            on_disk(&path),
            object(vec![
                ("old".to_owned(), json!(1)),
                ("new".to_owned(), json!(2))
            ])
        );
        // A failed save is the caller's to report.
        assert_eq!(*problems.lock(), []);
    }

    /// A save creates the data directory when it does not exist yet.
    #[test]
    fn test_a_save_creates_the_data_directory() {
        let (dir, _cleanup) = temp_dir("stores");
        let data: PathBuf = dir.join("not").join("yet");
        let (stores, _) = open(&data);
        stores
            .set(StoreFile::Settings, "k".to_owned(), json!(1))
            .unwrap();
        assert_eq!(stores.save(StoreFile::Settings), Ok(true));
        assert_eq!(
            on_disk(&data.join("swarm-settings.json")),
            object(vec![("k".to_owned(), json!(1))])
        );
    }

    /// Two threads share one `Stores` through an `Arc`: their sets,
    /// reads, deletes and saves of the same file interleave without a
    /// lost change or a torn length.
    #[test]
    fn test_two_threads_share_one_stores() {
        let (dir, _cleanup) = temp_dir("stores");
        let (stores, _) = open(&dir);
        let stores = Arc::new(stores);
        let snapshots = StoreFile::Snapshots;
        let threads: Vec<_> = (0..2)
            .map(|thread| {
                let stores = Arc::clone(&stores);
                std::thread::spawn(move || {
                    for i in 0..400_usize {
                        let key = format!("t{thread}:{i}");
                        let value = json!([thread, i, "\u{1b}".repeat(i % 50)]);
                        stores.set(snapshots, key.clone(), value.clone()).unwrap();
                        assert_eq!(stores.get(snapshots, &key).unwrap(), Some(value));
                        if i % 3 == 0 {
                            assert!(stores.delete(snapshots, &key).unwrap());
                        }
                        if i % 40 == 0 {
                            stores.save(snapshots).unwrap();
                        }
                    }
                })
            })
            .collect();
        for thread in threads {
            thread.join().unwrap();
        }
        let entries = stores.entries(snapshots).unwrap();
        assert_eq!(entries.len(), 2 * (400 - 134));
        assert_eq!(stores.changes(snapshots), 2 * (400 + 134));
        assert_eq!(stores.ledger(snapshots), Some(full_len(entries.clone())));
        assert_eq!(stores.save(snapshots), Ok(true));
        assert_eq!(on_disk(&dir.join("swarm-snapshots.json")), object(entries));
        assert!(!stores.is_dirty(snapshots));
    }

    /// Saves of one file from several threads take turns: none removes
    /// or renames another's temp file, and every save succeeds.
    #[test]
    fn test_saves_of_one_file_take_turns() {
        let (dir, _cleanup) = temp_dir("stores");
        let (stores, _) = open(&dir);
        let stores = Arc::new(stores);
        let snapshots = StoreFile::Snapshots;
        // Each round starts the four saves together. A failure is
        // collected, not unwrapped, so no thread is left at the barrier.
        let start = Arc::new(std::sync::Barrier::new(4));
        let threads: Vec<_> = (0..4)
            .map(|thread| {
                let stores = Arc::clone(&stores);
                let start = Arc::clone(&start);
                std::thread::spawn(move || {
                    (0..40)
                        .filter_map(|i| {
                            let value = json!(format!("{i}{}", "x".repeat(1 << 20)));
                            let set = stores.set(snapshots, format!("t{thread}"), value);
                            start.wait();
                            set.and_then(|()| stores.save(snapshots)).err()
                        })
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        let failed: Vec<StoreError> = threads
            .into_iter()
            .flat_map(|thread| thread.join().unwrap())
            .collect();
        assert!(
            failed.is_empty(),
            "{} saves failed, the first with {:?}",
            failed.len(),
            failed.first()
        );
        assert_eq!(on_disk(&dir.join("swarm-snapshots.json")).len(), 4);
        assert!(!stores.is_dirty(snapshots));
    }

    /// A read does not wait for a save, even while a change is queued
    /// behind that save.
    #[test]
    fn test_reads_proceed_while_a_change_waits_for_a_save() {
        let (dir, _cleanup) = temp_dir("stores");
        let (stores, _) = open(&dir);
        let stores = Arc::new(stores);
        let snapshots = StoreFile::Snapshots;
        stores.set(snapshots, "a".to_owned(), json!(1)).unwrap();

        // The lock a save holds while it writes.
        let saving = stores.slot(snapshots).data.read();
        let writer = {
            let stores = Arc::clone(&stores);
            std::thread::spawn(move || stores.set(snapshots, "b".to_owned(), json!(2)).unwrap())
        };
        // Time for the change to queue behind the save.
        std::thread::sleep(Duration::from_millis(100));
        let (send, receive) = std::sync::mpsc::channel();
        let reader = {
            let stores = Arc::clone(&stores);
            std::thread::spawn(move || send.send(stores.get(snapshots, "a")).unwrap())
        };
        let read = receive.recv_timeout(Duration::from_secs(5));
        drop(saving);
        writer.join().unwrap();
        reader.join().unwrap();
        assert_eq!(read, Ok(Ok(Some(json!(1)))));
        assert_eq!(stores.get(snapshots, "b").unwrap(), Some(json!(2)));
    }
}
