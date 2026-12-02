//! The webview's three store files, reached through commands that name a
//! file from a closed set ([`StoreFile`]) and never a path.
//!
//! swarm-core's [`Stores`] keeps the files (`swarm-settings.json`,
//! `swarm-snapshots.json` and `swarm-templates.json` in the app data
//! directory): it reads each on first use, sets a damaged one aside
//! instead of opening it as empty, bounds every key, entry and file, and
//! replaces a file atomically when it saves. This module adds what only
//! the shell knows:
//!
//! - the `store_*` commands, each running its file work on a blocking
//!   thread, since a first read or a save can take a whole file (up to
//!   1 GiB of snapshots);
//! - when a file is written: [`SAVE_DEBOUNCE`] after its last change, one
//!   pending save per file ([`WebviewStores::changed`]), or at once on
//!   `store_save`;
//! - the exit flush, which `lifecycle`'s cleanup hook runs on every exit
//!   path ([`WebviewStores::flush`]);
//! - [`STORE_PROBLEM_EVENT`], which tells the webview about a file set
//!   aside and a debounced save that failed.
//!
//! [`WebviewStores`] is managed by `startup::boot` once swarm-core holds
//! the data directory's single-instance lock, so only the instance that
//! owns the directory writes the files.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use serde_json::Value;
use swarm_core::stores::{StoreError, StoreFile, StoreProblem, Stores};
use tauri::{AppHandle, Emitter as _, Manager as _};
use tokio::runtime::Handle;
use tokio::time::Instant;

/// How long after a file's last change it is written.
pub const SAVE_DEBOUNCE: Duration = Duration::from_millis(100);

/// The Tauri event that tells the webview about a [`StoreProblem`].
/// `#lib/lazy-store` listens before it sends its first command, so it
/// sees every one, a file set aside on its first read included.
pub const STORE_PROBLEM_EVENT: &str = "swarm://store-problem";

/// The store files of the app data directory and their debounced saves:
/// managed state, cheap to clone into a blocking task or a timer.
#[derive(Clone)]
pub(crate) struct WebviewStores(Arc<Inner>);

struct Inner {
    stores: Stores,
    /// One per [`StoreFile`], in [`StoreFile::ALL`] order.
    timers: [Mutex<Timer>; 3],
    /// Where the debounce timers and their saves run.
    runtime: Handle,
    report: Report,
    /// How many times each file was written outside the exit flush.
    #[cfg(test)]
    writes: [std::sync::atomic::AtomicU64; 3],
    /// Runs once on the save's blocking thread right after the next
    /// debounced save, to make a change land while that save runs.
    #[cfg(test)]
    after_save: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

/// Where a [`StoreProblem`] goes.
type Report = Arc<dyn Fn(&StoreProblem) + Send + Sync>;

/// One file's debounce.
#[derive(Debug, Default)]
struct Timer {
    /// When the pending save is due: [`SAVE_DEBOUNCE`] after the latest
    /// change no save has started for.
    due: Option<Instant>,
    /// Whether a task is waiting for `due` or saving. At most one runs
    /// per file.
    running: bool,
}

impl WebviewStores {
    /// The store files in `dir`, reporting their problems to the app's
    /// webviews on [`STORE_PROBLEM_EVENT`], with their timers on Tauri's
    /// async runtime.
    pub(crate) fn for_app<R: tauri::Runtime>(app: &AppHandle<R>, dir: PathBuf) -> Self {
        let app = app.clone();
        Self::new(
            dir,
            tauri::async_runtime::handle().inner().clone(),
            move |problem| {
                if let Err(error) = app.emit(STORE_PROBLEM_EVENT, problem) {
                    tracing::warn!(%error, "reporting a store problem failed");
                }
            },
        )
    }

    /// The store files in `dir`, their timers on `runtime`, each problem
    /// passed to `report`.
    fn new(
        dir: PathBuf,
        runtime: Handle,
        report: impl Fn(&StoreProblem) + Send + Sync + 'static,
    ) -> Self {
        let report: Report = Arc::new(report);
        let set_aside = Arc::clone(&report);
        Self(Arc::new(Inner {
            stores: Stores::new(dir, move |problem: &StoreProblem| set_aside(problem)),
            timers: Default::default(),
            runtime,
            report,
            #[cfg(test)]
            writes: Default::default(),
            #[cfg(test)]
            after_save: Mutex::new(None),
        }))
    }

    /// The value stored under `key`.
    fn get(&self, file: StoreFile, key: &str) -> Result<Option<Value>, StoreError> {
        self.0.stores.get(file, key)
    }

    /// Every key and value in the file.
    fn entries(&self, file: StoreFile) -> Result<Vec<(String, Value)>, StoreError> {
        self.0.stores.entries(file)
    }

    /// Stores `value` under `key` and schedules the file's save.
    pub(crate) fn set(&self, file: StoreFile, key: String, value: Value) -> Result<(), StoreError> {
        self.0.stores.set(file, key, value)?;
        self.changed(file);
        Ok(())
    }

    /// Removes `key`; when it was present, schedules the file's save.
    fn delete(&self, file: StoreFile, key: &str) -> Result<bool, StoreError> {
        let deleted = self.0.stores.delete(file, key)?;
        if deleted {
            self.changed(file);
        }
        Ok(deleted)
    }

    /// Writes `file` now when it holds a change not on disk. A save still
    /// pending for it then finds nothing to write.
    fn save(&self, file: StoreFile) -> Result<bool, StoreError> {
        let wrote = self.0.stores.save(file)?;
        #[cfg(test)]
        if wrote {
            self.0.writes[index(file)].fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        }
        Ok(wrote)
    }

    /// Saves every file holding a change not on disk, for an exit, waiting
    /// for a save in progress. A file that fails keeps its last complete
    /// content on disk, and the failure is logged: no webview is left to
    /// tell. A debounced save still pending afterwards finds nothing to
    /// write.
    pub(crate) fn flush(&self) {
        for (file, error) in self.0.stores.flush() {
            tracing::error!(%error, file = file.file_name(), "saving a store at exit failed");
        }
    }

    /// Moves `file`'s save to [`SAVE_DEBOUNCE`] from now, starting the
    /// file's timer task unless one runs.
    fn changed(&self, file: StoreFile) {
        let mut timer = self.0.timers[index(file)].lock();
        timer.due = Some(Instant::now() + SAVE_DEBOUNCE);
        if !timer.running {
            timer.running = true;
            let stores = self.clone();
            self.0.runtime.spawn(stores.debounce(file));
        }
    }

    /// The file's timer task: waits until its latest change is
    /// [`SAVE_DEBOUNCE`] old, saves it on a blocking thread, and goes
    /// round again when a change came in meanwhile (that change waited for
    /// the save, so it is not on disk yet). A failed save is logged and
    /// reported; the next change or the exit flush tries again.
    async fn debounce(self, file: StoreFile) {
        let timer = &self.0.timers[index(file)];
        loop {
            loop {
                let due = timer.lock().due;
                match due {
                    Some(due) if due > Instant::now() => tokio::time::sleep_until(due).await,
                    _ => break,
                }
            }
            // Every change before this point is in the save below.
            timer.lock().due = None;
            let stores = self.clone();
            let saved = self
                .0
                .runtime
                .spawn_blocking(move || {
                    let saved = stores.save(file);
                    #[cfg(test)]
                    if let Some(hook) = stores.0.after_save.lock().take() {
                        hook();
                    }
                    saved
                })
                .await;
            let failure = match saved {
                Ok(Ok(_)) => None,
                Ok(Err(error)) => Some(error.message().to_owned()),
                Err(error) => Some(error.to_string()),
            };
            if let Some(message) = failure {
                tracing::warn!(%message, file = file.file_name(), "saving a store failed");
                (self.0.report)(&StoreProblem::SaveFailed {
                    store: file,
                    message,
                });
            }
            let mut timer = timer.lock();
            if timer.due.is_none() {
                timer.running = false;
                return;
            }
        }
    }
}

/// `file`'s place in [`StoreFile::ALL`].
const fn index(file: StoreFile) -> usize {
    match file {
        StoreFile::Settings => 0,
        StoreFile::Snapshots => 1,
        StoreFile::Templates => 2,
    }
}

/// The managed store files, or an [`StoreErrorKind::Io`] error when
/// swarm-core did not start (no instance lock, so no files).
///
/// [`StoreErrorKind::Io`]: swarm_core::stores::StoreErrorKind::Io
fn stores<R: tauri::Runtime>(app: &AppHandle<R>) -> Result<WebviewStores, StoreError> {
    app.try_state::<WebviewStores>()
        .map(|stores| stores.inner().clone())
        .ok_or_else(|| StoreError::io("The Store Files Are Not Open: SWARM Did Not Start."))
}

/// Runs `op` on the managed store files on a blocking thread.
async fn blocking<R: tauri::Runtime, T: Send + 'static>(
    app: &AppHandle<R>,
    op: impl FnOnce(&WebviewStores) -> Result<T, StoreError> + Send + 'static,
) -> Result<T, StoreError> {
    let stores = stores(app)?;
    tauri::async_runtime::spawn_blocking(move || op(&stores))
        .await
        .map_err(|error| {
            tracing::warn!(%error, "a store task failed");
            StoreError::io(error)
        })?
}

/// The value stored under `key`, or `null` when there is none.
///
/// # Errors
///
/// `io` when the file cannot be read or set aside.
#[tauri::command]
#[tracing::instrument(level = "debug", skip_all, fields(file = store.file_name()))]
pub async fn store_get<R: tauri::Runtime>(
    app: AppHandle<R>,
    store: StoreFile,
    key: String,
) -> Result<Option<Value>, StoreError> {
    blocking(&app, move |stores| stores.get(store, &key)).await
}

/// Stores `value` under `key`; the file is written [`SAVE_DEBOUNCE`]
/// after its last change.
///
/// # Errors
///
/// `keyTooLong`, `entryTooLarge` or `fileTooLarge` when the write would
/// grow past the file's bounds (nothing is stored then), `io` when the
/// file cannot be read or set aside.
#[tauri::command]
#[tracing::instrument(level = "debug", skip_all, fields(file = store.file_name()))]
pub async fn store_set<R: tauri::Runtime>(
    app: AppHandle<R>,
    store: StoreFile,
    key: String,
    value: Value,
) -> Result<(), StoreError> {
    blocking(&app, move |stores| stores.set(store, key, value)).await
}

/// Removes `key`; `true` when it was present, and the file is then written
/// [`SAVE_DEBOUNCE`] after its last change.
///
/// # Errors
///
/// `io` when the file cannot be read or set aside.
#[tauri::command]
#[tracing::instrument(level = "debug", skip_all, fields(file = store.file_name()))]
pub async fn store_delete<R: tauri::Runtime>(
    app: AppHandle<R>,
    store: StoreFile,
    key: String,
) -> Result<bool, StoreError> {
    blocking(&app, move |stores| stores.delete(store, &key)).await
}

/// Every key and value in the file, as `[key, value]` pairs.
///
/// # Errors
///
/// `io` when the file cannot be read or set aside.
#[tauri::command]
#[tracing::instrument(level = "debug", skip_all, fields(file = store.file_name()))]
pub async fn store_entries<R: tauri::Runtime>(
    app: AppHandle<R>,
    store: StoreFile,
) -> Result<Vec<(String, Value)>, StoreError> {
    blocking(&app, move |stores| stores.entries(store)).await
}

/// Writes the file now when it holds a change not on disk; the save a
/// change scheduled then finds nothing to write.
///
/// # Errors
///
/// `io` when the file cannot be written (disk full, an unwritable app
/// data directory); the file on disk is then left whole.
#[tauri::command]
#[tracing::instrument(level = "debug", skip_all, fields(file = store.file_name()))]
pub async fn store_save<R: tauri::Runtime>(
    app: AppHandle<R>,
    store: StoreFile,
) -> Result<(), StoreError> {
    blocking(&app, move |stores| {
        stores.save(store)?;
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::sync::atomic::Ordering;

    use serde_json::json;
    use tauri::test::{MockRuntime, mock_builder, mock_context, noop_assets};
    use tauri::{Listener as _, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

    use super::*;
    use crate::test_support::{TempDir, invoke, temp_dir};

    /// The JSON the file at `path` holds.
    fn on_disk(path: &Path) -> Value {
        serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
    }

    /// The store problems reported, as their JSON.
    type Seen = Arc<Mutex<Vec<Value>>>;

    /// Store files in `dir` whose timers run on the current (paused)
    /// runtime, recording every problem.
    fn paused_stores(dir: &Path) -> (WebviewStores, Seen) {
        let seen = Seen::default();
        let sink = Arc::clone(&seen);
        let stores = WebviewStores::new(dir.to_owned(), Handle::current(), move |problem| {
            sink.lock().push(serde_json::to_value(problem).unwrap());
        });
        (stores, seen)
    }

    fn writes(stores: &WebviewStores, file: StoreFile) -> u64 {
        stores.0.writes[index(file)].load(Ordering::Relaxed)
    }

    /// Lets the paused clock run until no file's timer task is left.
    /// While a save runs on its blocking thread the clock stands still,
    /// so no timer fires early.
    async fn settle(stores: &WebviewStores) {
        while stores.0.timers.iter().any(|timer| timer.lock().running) {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    }

    /// Two changes inside the debounce are one write, made
    /// [`SAVE_DEBOUNCE`] after the second, holding both.
    #[tokio::test(start_paused = true)]
    async fn changes_inside_the_debounce_are_written_once() {
        let dir = temp_dir("store-coalesce");
        let (stores, seen) = paused_stores(&dir);
        let path = dir.join(StoreFile::Settings.file_name());

        stores
            .set(StoreFile::Settings, "a".to_owned(), json!(1))
            .unwrap();
        tokio::time::sleep(Duration::from_millis(60)).await;
        stores
            .set(StoreFile::Settings, "b".to_owned(), json!(2))
            .unwrap();
        tokio::time::sleep(SAVE_DEBOUNCE - Duration::from_millis(1)).await;
        assert_eq!(writes(&stores, StoreFile::Settings), 0);
        assert!(!path.exists());

        settle(&stores).await;
        assert_eq!(writes(&stores, StoreFile::Settings), 1);
        assert_eq!(on_disk(&path), json!({ "a": 1, "b": 2 }));
        assert_eq!(*seen.lock(), Vec::<Value>::new());
    }

    /// A change that lands while a debounced save runs is not lost: the
    /// timer goes round again and writes it.
    #[tokio::test(start_paused = true)]
    async fn a_change_during_a_save_is_written_after_it() {
        let dir = temp_dir("store-during");
        let (stores, _) = paused_stores(&dir);
        let path = dir.join(StoreFile::Templates.file_name());
        let during = stores.clone();
        *stores.0.after_save.lock() = Some(Box::new(move || {
            during
                .set(StoreFile::Templates, "late".to_owned(), json!(2))
                .unwrap();
        }));

        stores
            .set(StoreFile::Templates, "early".to_owned(), json!(1))
            .unwrap();
        settle(&stores).await;

        assert_eq!(writes(&stores, StoreFile::Templates), 2);
        assert_eq!(on_disk(&path), json!({ "early": 1, "late": 2 }));
        assert!(!stores.0.stores.is_dirty(StoreFile::Templates));
    }

    /// `store_save` writes at once, and the save the change scheduled
    /// then writes nothing.
    #[tokio::test(start_paused = true)]
    async fn store_save_supersedes_the_pending_save() {
        let dir = temp_dir("store-supersede");
        let (stores, _) = paused_stores(&dir);
        let path = dir.join(StoreFile::Snapshots.file_name());

        stores
            .set(StoreFile::Snapshots, "s".to_owned(), json!([1]))
            .unwrap();
        assert_eq!(stores.save(StoreFile::Snapshots), Ok(true));
        assert_eq!(writes(&stores, StoreFile::Snapshots), 1);
        let written = std::fs::read(&path).unwrap();

        settle(&stores).await;
        assert_eq!(writes(&stores, StoreFile::Snapshots), 1);
        assert_eq!(std::fs::read(&path).unwrap(), written);
    }

    /// The exit flush writes the files holding a change not on disk, and
    /// only those: a file already saved is not touched (a byte changed on
    /// disk behind its back stays), a file never opened is not created,
    /// and the save still pending afterwards writes nothing.
    #[tokio::test(start_paused = true)]
    async fn the_exit_flush_writes_dirty_files_and_only_those() {
        let dir = temp_dir("store-exit");
        let (stores, _) = paused_stores(&dir);
        let settings = dir.join(StoreFile::Settings.file_name());
        let templates = dir.join(StoreFile::Templates.file_name());

        stores
            .set(StoreFile::Templates, "t".to_owned(), json!(1))
            .unwrap();
        settle(&stores).await;
        std::fs::write(&templates, "{\n  \"t\": 9\n}").unwrap();
        stores
            .set(StoreFile::Settings, "a".to_owned(), json!(1))
            .unwrap();

        stores.flush();

        assert_eq!(on_disk(&settings), json!({ "a": 1 }));
        assert_eq!(
            std::fs::read_to_string(&templates).unwrap(),
            "{\n  \"t\": 9\n}"
        );
        assert!(!dir.join(StoreFile::Snapshots.file_name()).exists());
        settle(&stores).await;
        assert_eq!(writes(&stores, StoreFile::Settings), 0);
        assert_eq!(writes(&stores, StoreFile::Templates), 1);
    }

    /// A debounced save that fails (here the temp file's path is a
    /// directory) is reported once, keeps the change in memory and the
    /// file as it was, and the next change writes both.
    #[tokio::test(start_paused = true)]
    async fn a_failed_save_is_reported_and_retried_by_the_next_change() {
        let dir = temp_dir("store-retry");
        let (stores, seen) = paused_stores(&dir);
        let path = dir.join(StoreFile::Settings.file_name());
        let tmp = path.with_added_extension("tmp");
        std::fs::create_dir(&tmp).unwrap();

        stores
            .set(StoreFile::Settings, "a".to_owned(), json!(1))
            .unwrap();
        settle(&stores).await;
        let reported = seen.lock().clone();
        let [problem] = reported.as_slice() else {
            panic!("reported: {reported:?}");
        };
        assert_eq!(
            (&problem["kind"], &problem["store"]),
            (&json!("saveFailed"), &json!("settings"))
        );
        assert!(
            problem["message"]
                .as_str()
                .is_some_and(|message| !message.is_empty())
        );
        assert!(!path.exists());
        assert!(stores.0.stores.is_dirty(StoreFile::Settings));

        std::fs::remove_dir(&tmp).unwrap();
        stores
            .set(StoreFile::Settings, "b".to_owned(), json!(2))
            .unwrap();
        settle(&stores).await;
        assert_eq!(writes(&stores, StoreFile::Settings), 1);
        assert_eq!(on_disk(&path), json!({ "a": 1, "b": 2 }));
        assert_eq!(seen.lock().len(), 1);
    }

    /// A mock app with the app's invoke handler and its store files in a
    /// temporary app data directory, as `startup::boot` manages them.
    struct Harness {
        webview: WebviewWindow<MockRuntime>,
        app: tauri::App<MockRuntime>,
        // Last: dropped after the app. Every test ends with nothing
        // unsaved (a save finds a clean file and writes nothing), so no
        // late save recreates the removed directory.
        data_dir: TempDir,
    }

    impl Harness {
        fn new(name: &str) -> Self {
            let data_dir = temp_dir(&format!("store-{name}"));
            let app = mock_builder()
                .invoke_handler(crate::commands::handler())
                .build(mock_context(noop_assets()))
                .unwrap();
            app.manage(WebviewStores::for_app(app.handle(), data_dir.to_path_buf()));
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

        fn path(&self, file: StoreFile) -> PathBuf {
            self.data_dir.join(file.file_name())
        }

        /// The store problems the app's webviews are sent, as JSON.
        fn problems(&self) -> Seen {
            let seen = Seen::default();
            let sink = Arc::clone(&seen);
            self.app.listen(STORE_PROBLEM_EVENT, move |event| {
                sink.lock()
                    .push(serde_json::from_str(event.payload()).unwrap());
            });
            seen
        }
    }

    /// Over IPC an unknown or path-like store name fails argument parsing,
    /// so no command body runs and no file is opened or created.
    #[test]
    fn an_unknown_or_path_like_store_is_refused() {
        let harness = Harness::new("refused");
        for store in [
            "../../.claude/settings",
            "C:/Windows/win.ini",
            "cache",
            "secrets",
        ] {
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

    /// Every command reaches the file by name with the arguments and
    /// results `#lib/lazy-store` uses, and the saved file is one
    /// pretty-printed JSON object in the app data directory.
    #[test]
    fn the_commands_round_trip_a_file() {
        let harness = Harness::new("round-trip");
        let path = harness.path(StoreFile::Settings);
        std::fs::write(&path, "{\n  \"swarm:ui:theme\": \"dark\"\n}").unwrap();

        assert_eq!(
            harness.invoke("store_entries", json!({ "store": "settings" })),
            Ok(json!([["swarm:ui:theme", "dark"]]))
        );
        let tools = json!([{ "id": "t1", "name": "lint" }]);
        assert_eq!(
            harness.invoke(
                "store_set",
                json!({ "store": "settings", "key": "swarm:tools:custom", "value": tools }),
            ),
            Ok(Value::Null)
        );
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
        for deleted in [true, false] {
            assert_eq!(
                harness.invoke(
                    "store_delete",
                    json!({ "store": "settings", "key": "swarm:ui:theme" })
                ),
                Ok(json!(deleted))
            );
        }
        assert_eq!(
            harness.invoke("store_save", json!({ "store": "settings" })),
            Ok(Value::Null)
        );

        let text = std::fs::read_to_string(&path).unwrap();
        assert_eq!(
            text,
            serde_json::to_string_pretty(&json!({ "swarm:tools:custom": tools })).unwrap()
        );
        assert_eq!(
            harness.invoke("store_entries", json!({ "store": "templates" })),
            Ok(json!([]))
        );
        assert!(!harness.path(StoreFile::Templates).exists());
    }

    /// A refusal reaches the webview as `{ kind, message }`, and nothing
    /// is stored.
    #[test]
    fn a_refusal_carries_its_kind() {
        let harness = Harness::new("refusal");
        let key = "k".repeat(StoreFile::Snapshots.limits().key + 1);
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

    /// A file that is not a JSON object is set aside on its first read,
    /// and the webview is told once where it went; the store opens empty.
    #[test]
    fn a_damaged_file_is_set_aside_and_reported_to_the_webview() {
        let harness = Harness::new("damaged");
        let seen = harness.problems();
        std::fs::write(harness.path(StoreFile::Settings), b"{\"a\": ").unwrap();

        assert_eq!(
            harness.invoke("store_entries", json!({ "store": "settings" })),
            Ok(json!([]))
        );
        let aside: Vec<String> = std::fs::read_dir(&*harness.data_dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        let [kept_as] = aside.as_slice() else {
            panic!("files: {aside:?}");
        };
        assert!(
            kept_as.starts_with("swarm-settings.json.corrupt-"),
            "{kept_as}"
        );
        assert_eq!(
            *seen.lock(),
            [json!({ "kind": "setAside", "store": "settings", "keptAs": kept_as })]
        );
    }

    /// Without swarm-core started there are no store files: a command
    /// fails as `io`.
    #[test]
    fn without_the_managed_stores_a_command_fails_as_io() {
        let app = mock_builder()
            .invoke_handler(crate::commands::handler())
            .build(mock_context(noop_assets()))
            .unwrap();
        let webview = WebviewWindowBuilder::new(&app, crate::MAIN_WINDOW, WebviewUrl::default())
            .build()
            .unwrap();
        assert_eq!(
            invoke(
                &webview,
                "store_get",
                json!({ "store": "settings", "key": "k" })
            ),
            Err(json!({
                "kind": "io",
                "message": "The Store Files Are Not Open: SWARM Did Not Start."
            }))
        );
    }
}
