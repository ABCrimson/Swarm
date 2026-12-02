//! # SWARM Orchestrator desktop shell
//!
//! The Tauri 3 shell around `swarm-core`. All domain logic (workers,
//! provider agents, sessions, the ordered event log, the message bus, git
//! and the ship chain) lives in the Tauri-free `swarm-core` crate, which the
//! headless `swarmd` daemon embeds as well. This crate only connects that
//! core to a desktop window:
//!
//! - [`install_async_runtime`] creates the process's one Tokio runtime and
//!   hands it to Tauri, so IPC commands and swarm-core's background tasks
//!   share a single worker pool.
//! - [`startup`] starts [`swarm_core::runtime::Runtime`] against the app
//!   data directory, forwards its ordered event stream to the webview on
//!   [`swarm_core::orchestration::EVENT_CHANNEL`], and shows the main
//!   window, or reports why it could not start.
//! - [`dialog_grants`] lets a folder opened in a dialog reach its dot
//!   entries on macOS and Linux.
//! - [`commands`] exposes every [`swarm_core::commands::Registry`] command
//!   under its own name (the same table `swarmd` serves as WebSocket `rpc`
//!   frames), plus the eight desktop-only commands that drive OS integrations
//!   and the webview's store files.
//! - [`lifecycle`] shuts the runtime down in a plugin cleanup hook that
//!   every exit path runs, and the release log is flushed after it.
//! - [`quit_guard`] asks before a user's quit (closing the main window, or
//!   Cmd+Q through the macOS app menu it builds) stops registered workers.
//! - In bundled builds, a second launch hands over to the running
//!   instance and exits; [`focus_main`] brings that instance forward.

use std::path::PathBuf;

use tauri::{AppHandle, Manager, WebviewWindow};
use tracing_appender::non_blocking::WorkerGuard;

mod attention;
mod commands;
mod dialog_grants;
mod lifecycle;
mod quit_guard;
mod startup;

#[cfg(test)]
mod capability_contract;
#[cfg(test)]
mod config_contract;
#[cfg(test)]
mod frontend_contract;
#[cfg(test)]
mod test_support;

/// Label of the one window tauri.conf.json declares and
/// capabilities/default.json grants.
const MAIN_WINDOW: &str = "main";

/// What tauri-plugin-window-state saves and restores: size, position,
/// maximized, fullscreen and decorations, never visibility. The main
/// window is declared hidden and `startup` shows it once swarm-core runs
/// (or under the error dialog); restoring a saved `visible` would show it
/// earlier, as soon as the window is ready.
const WINDOW_STATE_FLAGS: tauri_plugin_window_state::StateFlags =
    tauri_plugin_window_state::StateFlags::all()
        .difference(tauri_plugin_window_state::StateFlags::VISIBLE);

/// Builds the process's Tokio runtime and installs it as Tauri's async
/// runtime.
///
/// Tauri runs async commands and plugin tasks on
/// [`tauri::async_runtime`], which creates a runtime of its own on first
/// use unless one is installed first. Installing this one means commands,
/// plugins and every task swarm-core spawns (with `tokio::spawn`, from
/// inside the runtime context [`run`] enters) share one worker pool, whose
/// threads are named `swarm-tokio`.
///
/// # Panics
///
/// If the runtime cannot be built (the OS refused to create its threads),
/// or if Tauri's async runtime was already initialized, since the second
/// runtime this function exists to prevent would then already be running.
pub fn install_async_runtime() -> tokio::runtime::Runtime {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .thread_name("swarm-tokio")
        .build()
        .expect("failed to build the Tokio runtime");
    tauri::async_runtime::set(runtime.handle().clone());
    runtime
}

/// Builds and runs SWARM Orchestrator. Does not return: the event loop
/// exits the process when the app quits.
///
/// # Panics
///
/// If the Tauri app cannot be built, which only happens for an invalid
/// bundled configuration. Failures to start swarm-core are not panics:
/// [`startup`] reports them in a dialog and exits with status 1.
pub fn run() {
    let tokio = install_async_runtime();
    let _tokio_context = tokio.enter();

    // Tauri 3 takes the webview runtime as a value: `Builder::default()`
    // is the type-erased `tauri::DynRuntime` builder, and wry is the
    // system webview (WebView2 / WKWebView / WebKitGTK).
    let mut builder = tauri::Builder::default().runtime(tauri_runtime_wry::Wry::default());
    // First, so a second launch exits before anything else is set up: it
    // hands over to the running instance, which brings its main window
    // forward, and ends with status 0. Bundled builds only
    // (`tauri::is_dev()` is false once the CLI's build enables
    // `tauri/custom-protocol`): the instance is keyed by the bundle
    // identifier, which dev builds share with the installed app, and a
    // `pnpm tauri:dev` beside it must still start and report the held
    // data directory instead of silently focusing the installed app.
    if !tauri::is_dev() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            focus_main(app);
        }));
    }
    // macOS only, where Tauri would otherwise install its default menu:
    // the same menu with a guarded Quit (see `quit_guard`). Windows and
    // Linux keep no menu, so the handler below never fires there.
    #[cfg(target_os = "macos")]
    {
        builder = builder.menu(quit_guard::app_menu);
    }
    let app = builder
        .on_menu_event(|app, event| quit_guard::on_menu_event(app, &event))
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        // Two things open: the ship chain's GitHub compare page, from the
        // webview (`openUrl`, scoped in capabilities/default.json), and a
        // worker's worktree folder, from the shell itself
        // (`commands::native::open_worker_directory`; the webview has no
        // path grant). The plugin's injected click handler (routing
        // `target="_blank"` links to `open_url`) stays off: the app
        // renders no such links.
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        // Driven from Rust only: the `store_*` commands
        // (`commands::native`) open the webview's three store files with
        // its `StoreBuilder` by fixed name and write them atomically
        // themselves. The capability grants none of its commands, whose
        // `load` would take any path from the webview. The shell's exit
        // plugin comes first: on `RunEvent::Exit` it writes what is pending
        // and closes the stores, so the store plugin's exit save, which
        // writes in place, finds none open.
        .plugin(commands::native::exit_plugin())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_notification::init())
        // Driven from Rust only: it restores the window when it is ready
        // and saves `.window-state.json` in the app config directory on
        // `RunEvent::Exit`. The capability grants none of its commands.
        .plugin(
            tauri_plugin_window_state::Builder::new()
                .with_state_flags(WINDOW_STATE_FLAGS)
                .build(),
        )
        .plugin(lifecycle::plugin())
        .invoke_handler(commands::handler())
        .setup(|app| {
            dialog_grants::mirror_dialog_grants(app.handle());
            startup::setup(app.handle());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build the SWARM Orchestrator app");

    // Managed before the loop starts, taken by the lifecycle plugin's
    // exit hook.
    app.manage(lifecycle::Teardown::new(init_tracing(
        app.path().app_log_dir(),
    )));
    #[cfg(target_os = "macos")]
    if quit_guard::QUIT_ITEM_MISSING.load(std::sync::atomic::Ordering::Relaxed) {
        tracing::warn!("the default app menu has no Quit item; Cmd+Q is not guarded");
    }
    app.manage(quit_guard::QuitGuard::default());
    app.run(|app, event| quit_guard::on_run_event(app, &event));
}

/// The single-instance callback: a second launch of the app has handed
/// over and exited, so the running instance brings its main window
/// forward. The second launch's arguments and working directory are
/// ignored, because the app takes no command-line input.
fn focus_main<R: tauri::Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW)
        && let Err(error) = bring_forward(&window)
    {
        tracing::warn!(%error, "failed to bring the main window forward for a second launch");
    }
}

/// The window calls [`bring_forward`] makes.
trait Raise {
    fn show(&self) -> tauri::Result<()>;
    fn unminimize(&self) -> tauri::Result<()>;
    fn set_focus(&self) -> tauri::Result<()>;
}

impl<R: tauri::Runtime> Raise for WebviewWindow<R> {
    fn show(&self) -> tauri::Result<()> {
        WebviewWindow::show(self)
    }

    fn unminimize(&self) -> tauri::Result<()> {
        WebviewWindow::unminimize(self)
    }

    fn set_focus(&self) -> tauri::Result<()> {
        WebviewWindow::set_focus(self)
    }
}

/// Shows `window`, restores it if it is minimized and focuses it.
fn bring_forward(window: &impl Raise) -> tauri::Result<()> {
    window.show()?;
    window.unminimize()?;
    window.set_focus()
}

/// Name of the release log file inside the app log directory.
const LOG_FILE: &str = "swarm-desktop.log";

/// A release log larger than this is moved to `swarm-desktop.log.1`
/// (replacing the previous one) when the app starts, so the two files
/// together stay bounded.
const LOG_ROTATE_BYTES: u64 = 8 * 1024 * 1024;

/// Installs the global `tracing` subscriber, which also receives the `log`
/// records Tauri and its plugins write.
///
/// Debug builds print human-readable events with thread names to stdout,
/// at `debug` for SWARM's own crates. Release builds have no console (a
/// GUI-subsystem executable on Windows, a detached process when launched
/// from a macOS or Linux desktop), so they write JSON lines to
/// `swarm-desktop.log` in `log_dir` at `info`; when the log file cannot be
/// opened they fall back to stderr and log why there. `RUST_LOG` overrides
/// either default filter.
///
/// The release log file is written by a dedicated thread, so logging from
/// a Tokio worker or the main thread never waits on the disk. The returned
/// guard owns that thread: dropping it writes out every queued line, which
/// the exit hook (see [`lifecycle`]) does after the shutdown, because
/// Tauri then exits the process without running destructors.
/// A panic is logged too, ahead of the default hook's stderr report, because a release build on Windows has no console for stderr.
fn init_tracing(log_dir: tauri::Result<PathBuf>) -> Option<WorkerGuard> {
    use tracing_subscriber::EnvFilter;

    let mut writer_guard = None;
    let mut log_fallback: Option<String> = None;
    if cfg!(debug_assertions) {
        tracing_subscriber::fmt()
            .with_env_filter(
                EnvFilter::try_from_default_env().unwrap_or_else(|_| {
                    EnvFilter::new("swarm_core=debug,swarm_desktop=debug,warn")
                }),
            )
            .with_thread_names(true)
            .pretty()
            .init();
    } else {
        let filter = EnvFilter::try_from_default_env()
            .unwrap_or_else(|_| EnvFilter::new("swarm_core=info,swarm_desktop=info,warn"));
        let subscriber = tracing_subscriber::fmt()
            .with_env_filter(filter)
            .with_ansi(false)
            .json();
        let file = log_dir
            .map_err(|error| format!("the app log directory cannot be resolved: {error}"))
            .and_then(|dir| {
                open_log_file(&dir).map_err(|error| {
                    format!("{} cannot be opened: {error}", dir.join(LOG_FILE).display())
                })
            });
        match file {
            Ok(file) => {
                let (writer, guard) = tracing_appender::non_blocking::NonBlockingBuilder::default()
                    // Past 128,000 queued lines a logging thread waits
                    // for the writer instead of dropping lines: the log is
                    // the only record a release build keeps.
                    .lossy(false)
                    .thread_name("swarm-log")
                    .finish(file);
                writer_guard = Some(guard);
                subscriber.with_writer(writer).init();
            }
            Err(reason) => {
                subscriber.with_writer(std::io::stderr).init();
                log_fallback = Some(reason);
            }
        }
    }

    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        tracing::error!("{info}");
        default_hook(info);
    }));
    tracing::info!(version = env!("CARGO_PKG_VERSION"), "tracing initialized");
    if let Some(reason) = log_fallback {
        tracing::warn!(%reason, "the release log file is unavailable; logging to stderr");
    }
    writer_guard
}

/// Opens the release log for appending, rotating it first when it has
/// grown past [`LOG_ROTATE_BYTES`].
fn open_log_file(dir: &std::path::Path) -> std::io::Result<std::fs::File> {
    std::fs::create_dir_all(dir)?;
    let path = dir.join(LOG_FILE);
    if std::fs::metadata(&path).is_ok_and(|meta| meta.len() > LOG_ROTATE_BYTES) {
        // A rename can fail while another instance still has the file
        // open on Windows; appending to the oversized log is harmless.
        let _ = std::fs::rename(&path, path.with_extension("log.1"));
    }
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use tauri::test::{mock_builder, mock_context, noop_assets};
    use tauri::{WebviewUrl, WebviewWindowBuilder};

    use super::*;
    use crate::test_support::temp_dir;

    /// A window that records what [`bring_forward`] does to it: the mock
    /// runtime's windows accept every call and report fixed answers, so
    /// they cannot show the result.
    struct FakeWindow {
        visible: Cell<bool>,
        minimized: Cell<bool>,
        focused: Cell<bool>,
    }

    impl Raise for FakeWindow {
        fn show(&self) -> tauri::Result<()> {
            self.visible.set(true);
            Ok(())
        }

        fn unminimize(&self) -> tauri::Result<()> {
            self.minimized.set(false);
            Ok(())
        }

        fn set_focus(&self) -> tauri::Result<()> {
            self.focused
                .set(self.visible.get() && !self.minimized.get());
            Ok(())
        }
    }

    /// A second launch finds the main window hidden and minimized; it
    /// ends visible, restored and focused.
    #[test]
    fn a_second_launch_brings_a_hidden_minimized_main_window_forward() {
        let window = FakeWindow {
            visible: Cell::new(false),
            minimized: Cell::new(true),
            focused: Cell::new(false),
        };

        bring_forward(&window).unwrap();

        assert!(window.visible.get());
        assert!(!window.minimized.get());
        assert!(window.focused.get());
    }

    /// `focus_main` reaches the real main window through the app handle,
    /// and does nothing when there is none.
    #[test]
    fn focus_main_handles_the_main_window_and_its_absence() {
        let app = mock_builder().build(mock_context(noop_assets())).unwrap();
        focus_main(app.handle());

        WebviewWindowBuilder::new(&app, MAIN_WINDOW, WebviewUrl::default())
            .visible(false)
            .build()
            .unwrap();
        focus_main(app.handle());
    }

    #[test]
    fn log_file_is_rotated_once_it_outgrows_the_limit() {
        let dir = temp_dir("log");
        let log = dir.join(LOG_FILE);

        drop(open_log_file(&dir).unwrap());
        std::fs::write(
            &log,
            vec![b'x'; usize::try_from(LOG_ROTATE_BYTES).unwrap() + 1],
        )
        .unwrap();
        drop(open_log_file(&dir).unwrap());

        assert_eq!(std::fs::metadata(&log).unwrap().len(), 0);
        assert_eq!(
            std::fs::metadata(dir.join("swarm-desktop.log.1"))
                .unwrap()
                .len(),
            LOG_ROTATE_BYTES + 1
        );
    }
}
