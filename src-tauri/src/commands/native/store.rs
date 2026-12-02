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
//! command shares one in-memory store per file. The builder's defaults
//! apply: a change is written to disk after a 100 ms debounce, and the
//! plugin saves every loaded store again when the app exits.
//!
//! A write is bounded ([`LIMITS`]): an unbounded `store_set` would let the
//! webview fill the disk through IPC.

use std::io;
use std::sync::Arc;

use serde::Deserialize;
use serde::ser::{Serialize, SerializeMap, Serializer};
use serde_json::Value;
use tauri::AppHandle;
use tauri_plugin_store::{Store, StoreBuilder};

/// The files the webview persists, by the name the `store_*` commands
/// take (`"settings"`, `"snapshots"`, `"templates"`). Any other name,
/// a path included, fails argument deserialization before a command runs.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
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
    #[cfg(test)]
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
}

/// How much one `store_set` may write, in bytes of JSON.
struct Limits {
    key: usize,
    value: usize,
    file: usize,
}

/// The write bounds. The longest key written today is
/// `swarm:snapshots:<uuid>` (52 bytes). The largest value is one session's
/// snapshot list: up to 50 snapshots, each copying the session's workers
/// with up to 10,000 characters of terminal output apiece, which JSON
/// escaping can double; 32 MiB holds that for a session of a dozen or more
/// busy workers. Every write re-serializes the whole file (and the next
/// launch reads it whole), so the file stops at 64 MiB.
const LIMITS: Limits = Limits {
    key: 256,
    value: 32 << 20,
    file: 64 << 20,
};

/// Serializes the size checks and the write of every `store_set`, so two
/// concurrent writes cannot both pass the file bound.
static WRITES: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

/// The value stored under `key`, or `null` when there is none.
///
/// # Errors
///
/// A message when the file cannot be opened.
#[tauri::command]
#[tracing::instrument(level = "debug", skip_all, fields(file = store.file_name()))]
pub async fn store_get<R: tauri::Runtime>(
    app: AppHandle<R>,
    store: StoreFile,
    key: String,
) -> Result<Option<Value>, String> {
    blocking(move || Ok(open(&app, store)?.get(key))).await
}

/// Stores `value` under `key`; the file is written after the plugin's
/// auto-save debounce.
///
/// # Errors
///
/// A message when the key, the value or the file after the write would
/// exceed [`LIMITS`] (nothing is stored then), or the file cannot be
/// opened.
#[tauri::command]
#[tracing::instrument(level = "debug", skip_all, fields(file = store.file_name()))]
pub async fn store_set<R: tauri::Runtime>(
    app: AppHandle<R>,
    store: StoreFile,
    key: String,
    value: Value,
) -> Result<(), String> {
    blocking(move || {
        let file = open(&app, store)?;
        let _writes = WRITES.lock();
        admit(store, &key, &value, &LIMITS, || file.entries())?;
        file.set(key, value);
        Ok(())
    })
    .await
}

/// Removes `key`; `true` when it was present.
///
/// # Errors
///
/// A message when the file cannot be opened.
#[tauri::command]
#[tracing::instrument(level = "debug", skip_all, fields(file = store.file_name()))]
pub async fn store_delete<R: tauri::Runtime>(
    app: AppHandle<R>,
    store: StoreFile,
    key: String,
) -> Result<bool, String> {
    blocking(move || Ok(open(&app, store)?.delete(key))).await
}

/// Every key and value in the file, as `[key, value]` pairs.
///
/// # Errors
///
/// A message when the file cannot be opened.
#[tauri::command]
#[tracing::instrument(level = "debug", skip_all, fields(file = store.file_name()))]
pub async fn store_entries<R: tauri::Runtime>(
    app: AppHandle<R>,
    store: StoreFile,
) -> Result<Vec<(String, Value)>, String> {
    blocking(move || Ok(open(&app, store)?.entries())).await
}

/// Writes the file now instead of after the auto-save debounce.
///
/// # Errors
///
/// A message when the file cannot be opened or written (disk full, an
/// unwritable app data directory).
#[tauri::command]
#[tracing::instrument(level = "debug", skip_all, fields(file = store.file_name()))]
pub async fn store_save<R: tauri::Runtime>(
    app: AppHandle<R>,
    store: StoreFile,
) -> Result<(), String> {
    blocking(move || {
        open(&app, store)?.save().map_err(|error| {
            tracing::warn!(%error, "saving a store failed");
            error.to_string()
        })
    })
    .await
}

/// Runs `op` off the async worker threads: the first open of a file reads
/// it, and a save writes it.
async fn blocking<T: Send + 'static>(
    op: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(op)
        .await
        .map_err(|error| error.to_string())?
}

/// The plugin's store for `file`, loaded from disk on first use. A file
/// that does not parse opens empty, as it did through the plugin's `load`.
fn open<R: tauri::Runtime>(app: &AppHandle<R>, file: StoreFile) -> Result<Arc<Store<R>>, String> {
    StoreBuilder::new(app, file.file_name())
        .build()
        .map_err(|error| {
            tracing::warn!(%error, "opening a store failed");
            error.to_string()
        })
}

/// Checks a write of `value` under `key` against `limits`; `entries` is
/// the file's current content, read only once the key and value pass.
fn admit(
    file: StoreFile,
    key: &str,
    value: &Value,
    limits: &Limits,
    entries: impl FnOnce() -> Vec<(String, Value)>,
) -> Result<(), String> {
    if key.len() > limits.key {
        return Err(format!("A Store Key Is At Most {} Bytes.", limits.key));
    }
    if json_len(|writer| serde_json::to_writer(writer, value)) > limits.value {
        return Err(format!(
            "The Value Of \"{key}\" Is Larger Than {}.",
            size(limits.value)
        ));
    }
    let entries = entries();
    let after = After {
        entries: &entries,
        key,
        value,
    };
    // The file as the plugin's default serializer writes it.
    if json_len(|writer| serde_json::to_writer_pretty(writer, &after)) > limits.file {
        return Err(format!(
            "Saving \"{key}\" Would Make {} Larger Than {}.",
            file.file_name(),
            size(limits.file)
        ));
    }
    Ok(())
}

/// `bytes` in MiB, or in bytes below one MiB.
fn size(bytes: usize) -> String {
    if bytes >= 1 << 20 {
        format!("{} MiB", bytes >> 20)
    } else {
        format!("{bytes} Bytes")
    }
}

/// The store's content once `key` holds `value`. Its JSON is as long as
/// the file the plugin would write: a map's serialized length does not
/// depend on its key order.
struct After<'a> {
    entries: &'a [(String, Value)],
    key: &'a str,
    value: &'a Value,
}

impl Serialize for After<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let kept = self.entries.iter().filter(|(key, _)| key != self.key);
        let mut map = serializer.serialize_map(None)?;
        for (key, value) in kept {
            map.serialize_entry(key, value)?;
        }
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
        // Last: dropped after the app, whose stores flush a pending save.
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

    /// A key over the bound is refused over IPC and nothing is stored.
    #[test]
    fn an_oversized_key_is_refused() {
        let harness = Harness::new("long-key");
        let key = "k".repeat(LIMITS.key + 1);
        assert_eq!(
            harness.invoke(
                "store_set",
                json!({ "store": "snapshots", "key": key, "value": 1 })
            ),
            Err(json!("A Store Key Is At Most 256 Bytes."))
        );
        assert_eq!(
            harness.invoke("store_entries", json!({ "store": "snapshots" })),
            Ok(json!([]))
        );
        assert!(!harness.path(StoreFile::Snapshots).exists());
    }

    /// The key, the value and the whole file are bounded, the file as the
    /// plugin would write it after the change.
    #[test]
    fn writes_are_bounded() {
        let limits = Limits {
            key: 4,
            value: 10,
            file: 40,
        };
        let none = Vec::new;
        assert!(
            admit(
                StoreFile::Settings,
                "abcd",
                &json!("12345678"),
                &limits,
                none
            )
            .is_ok()
        );
        assert_eq!(
            admit(StoreFile::Settings, "abcde", &json!(1), &limits, none),
            Err("A Store Key Is At Most 4 Bytes.".to_owned())
        );
        // `"123456789"` is 11 bytes of JSON.
        assert_eq!(
            admit(StoreFile::Settings, "k", &json!("123456789"), &limits, none),
            Err("The Value Of \"k\" Is Larger Than 10 Bytes.".to_owned())
        );

        let entries = || vec![("a".to_owned(), json!("1234567890123"))];
        // {\n  "a": "1234567890123",\n  "b": 1\n} is 35 bytes.
        assert!(admit(StoreFile::Snapshots, "b", &json!(1), &limits, entries).is_ok());
        // Replacing `a` counts its new value, not both.
        assert!(
            admit(
                StoreFile::Snapshots,
                "a",
                &json!("12345678"),
                &limits,
                entries
            )
            .is_ok()
        );
        assert_eq!(
            admit(StoreFile::Snapshots, "b", &json!(123_456), &limits, entries),
            Err("Saving \"b\" Would Make swarm-snapshots.json Larger Than 40 Bytes.".to_owned())
        );
    }

    /// The measured length is the length of the bytes the plugin's default
    /// serializer writes.
    #[test]
    fn the_file_bound_measures_the_written_file() {
        let entries = vec![
            (
                "x".to_owned(),
                json!({ "nested": [1, 2, { "deep": "é\u{1b}" }] }),
            ),
            ("y".to_owned(), json!(null)),
        ];
        let value = json!([true, "z"]);
        let after = After {
            entries: &entries,
            key: "z",
            value: &value,
        };
        let mut written: HashMap<String, Value> = entries.iter().cloned().collect();
        written.insert("z".to_owned(), value.clone());
        assert_eq!(
            json_len(|writer| serde_json::to_writer_pretty(writer, &after)),
            serde_json::to_vec_pretty(&written).unwrap().len()
        );
    }

    #[test]
    fn the_limits_are_256_bytes_32_mib_and_64_mib() {
        assert_eq!(
            (LIMITS.key, size(LIMITS.value), size(LIMITS.file)),
            (256, "32 MiB".to_owned(), "64 MiB".to_owned())
        );
    }
}
