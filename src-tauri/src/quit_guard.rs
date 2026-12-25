//! Confirmation before a user's quit stops the workers.
//!
//! Closing the main window, the macOS app menu's Quit (Cmd+Q) and a
//! user-initiated exit (`RunEvent::ExitRequested` with no code, which
//! tauri-runtime-wry sends only after the last window is destroyed) are
//! held while the worker registry is not empty, and a native dialog asks
//! whether to quit.
//!
//! Tauri's default macOS menu ends its app submenu with a predefined Quit
//! item, which sends `terminate:` straight to `NSApp`; tao reports that
//! only as `RunEvent::Exit`, too late to hold. So on macOS [`app_menu`]
//! builds that default menu and swaps the predefined Quit for a plain item
//! with the same label and the CmdOrCtrl+Q accelerator, whose event
//! ([`on_menu_event`]) takes the same decision as a close and, when it
//! passes, quits the same way. The Dock's Quit, logout and shutdown still
//! send `terminate:` to `NSApp` directly (tao's app delegate implements no
//! `applicationShouldTerminate:`), so they are not guarded. Windows and
//! Linux get no app menu.
//!
//! Every registered worker holds the quit, one whose shell has exited
//! included: it can still have a webview chat turn in flight. The dialog
//! counts the workers whose shell has not exited, idle terminal shells
//! included, so it says how many will be stopped, never that agents are
//! running; it names exited workers only when no other is left. "Quit"
//! closes the main window, whose requests now pass the guard, so the
//! window is gone before the exit teardown (`crate::lifecycle`) blocks the
//! main thread; with no window it falls back to `AppHandle::exit(0)`. An
//! exit that carries a code (that fallback, the startup failure's exit 1,
//! a restart) passes the guard. "Keep Running" changes nothing. Wired from
//! the `App::run` callback and the builder's menu hooks in [`crate::run`].
//!
//! An exit that closed no window (a coded one, or `terminate:`) reaches
//! `RunEvent::Exit` with the window still on screen, so it is hidden there,
//! before the teardown.

use std::sync::atomic::{AtomicBool, Ordering};

use swarm_core::commands::Ctx;
use tauri::menu::{MenuEvent, MenuId};
use tauri::{AppHandle, Manager, RunEvent, WindowEvent};

use crate::MAIN_WINDOW;
use crate::message_box::{Buttons, MessageBox};

/// The dialog's title.
const TITLE: &str = "Quit SWARM Orchestrator?";

/// Menu id of the guarded Quit item in the macOS app menu.
const QUIT_ITEM: &str = "swarm-quit";

/// A request to end the app.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum QuitRequest {
    /// The user asked to close the main window.
    CloseMain,
    /// The user chose the app menu's Quit (macOS: Cmd+Q).
    QuitItem,
    /// The event loop is about to exit: `code` is `None` when the user
    /// asked, `Some` for `AppHandle::exit` and `restart`.
    Exit { code: Option<i32> },
}

/// What to do with a [`QuitRequest`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Decision {
    /// Let it happen.
    Proceed,
    /// Prevent it and ask: `workers` are registered.
    Prompt { workers: usize },
    /// Prevent it: the question is already on screen.
    Hold,
}

/// Managed state: whether the user has confirmed the quit, and whether
/// the question is on screen.
#[derive(Debug, Default)]
pub(crate) struct QuitGuard {
    quitting: AtomicBool,
    prompting: AtomicBool,
}

impl QuitGuard {
    /// Decides `request` with `workers` registered.
    pub(crate) fn decide(&self, request: QuitRequest, workers: usize) -> Decision {
        if matches!(request, QuitRequest::Exit { code: Some(_) })
            || self.quitting.load(Ordering::Acquire)
        {
            return Decision::Proceed;
        }
        if workers == 0 {
            // The main window is the app: once its close (or the Quit
            // item) passes, the requests that follow must pass too, even
            // if a worker registers in between, or the app would ask with
            // no window.
            if matches!(request, QuitRequest::CloseMain | QuitRequest::QuitItem) {
                self.quitting.store(true, Ordering::Release);
            }
            return Decision::Proceed;
        }
        if self.prompting.swap(true, Ordering::AcqRel) {
            return Decision::Hold;
        }
        Decision::Prompt { workers }
    }

    /// Records the user's answer: `quit` lets every later request through.
    pub(crate) fn answer(&self, quit: bool) {
        if quit {
            self.quitting.store(true, Ordering::Release);
        }
        self.prompting.store(false, Ordering::Release);
    }
}

/// The dialog's message for `live` workers whose shell has not exited and
/// `exited` ones whose shell has. Exited workers are named only when no
/// other is left.
pub(crate) fn body(live: usize, exited: usize) -> String {
    match (live, exited) {
        (0, 1) => "1 Exited Worker Will Be Closed".to_owned(),
        (0, n) => format!("{n} Exited Workers Will Be Closed"),
        (1, _) => "1 Worker Will Be Stopped".to_owned(),
        (n, _) => format!("{n} Workers Will Be Stopped"),
    }
}

/// The `App::run` callback's part: guards a close of the main window and
/// every exit request, and hides what is still on screen once the event
/// loop ends.
pub(crate) fn on_run_event<R: tauri::Runtime>(app: &AppHandle<R>, event: &RunEvent) {
    match event {
        RunEvent::WindowEvent {
            label,
            event: WindowEvent::CloseRequested { api, .. },
            ..
        } if label == MAIN_WINDOW => {
            guard(app, QuitRequest::CloseMain, || api.prevent_close());
        }
        RunEvent::ExitRequested { code, api, .. } => {
            guard(app, QuitRequest::Exit { code: *code }, || {
                api.prevent_exit()
            });
        }
        // After the plugins' own handlers (window-state has saved) and
        // before the cleanup hook. Linux hides through the event loop's
        // queue, which may not run again, so there it is best effort.
        RunEvent::Exit => {
            for (label, window) in app.webview_windows() {
                if let Err(error) = window.hide() {
                    tracing::warn!(%error, label, "failed to hide a window before the exit teardown");
                }
            }
        }
        _ => {}
    }
}

/// The request a menu item with `id` makes: only the guarded Quit item is
/// one.
fn quit_item_request(id: &MenuId) -> Option<QuitRequest> {
    (id == QUIT_ITEM).then_some(QuitRequest::QuitItem)
}

/// Quits once the guard has let it: closes the main window, so it does not
/// stay on screen, unresponsive, while the exit teardown runs. The close
/// and the code-less exit request that follow pass the guard.
fn quit<R: tauri::Runtime>(app: &AppHandle<R>) {
    if let Some(main) = app.get_webview_window(MAIN_WINDOW)
        && main.close().is_ok()
    {
        return;
    }
    app.exit(0);
}

/// The builder's menu event handler: the app menu's Quit quits once the
/// guard lets it. Every other menu event is left alone.
pub(crate) fn on_menu_event<R: tauri::Runtime>(app: &AppHandle<R>, event: &MenuEvent) {
    if let Some(request) = quit_item_request(event.id())
        && guard(app, request, || {})
    {
        quit(app);
    }
}

/// Tauri's default macOS menu with its predefined Quit, which ends the app
/// past the guard, swapped for a plain item that keeps its label and
/// CmdOrCtrl+Q and reaches [`on_menu_event`]. Every other item is the
/// default's own. The default's app submenu is its first item, with Quit
/// last.
#[cfg(target_os = "macos")]
pub(crate) fn app_menu<R: tauri::Runtime>(
    app: &AppHandle<R>,
) -> tauri::Result<tauri::menu::Menu<R>> {
    use tauri::menu::{Menu, MenuItem, MenuItemKind};

    let menu = Menu::default(app)?;
    if let Some(MenuItemKind::Submenu(app_submenu)) = menu.items()?.first()
        && let Some((position, label)) =
            app_submenu
                .items()?
                .iter()
                .enumerate()
                .rev()
                .find_map(|(position, item)| {
                    let label = item.as_predefined_menuitem()?.text().ok()?;
                    label.starts_with("Quit").then_some((position, label))
                })
    {
        app_submenu.remove_at(position)?;
        let quit = MenuItem::with_id(app, QUIT_ITEM, label, true, Some("CmdOrCtrl+Q"))?;
        app_submenu.insert(&quit, position)?;
    } else {
        QUIT_ITEM_MISSING.store(true, Ordering::Relaxed);
    }
    Ok(menu)
}

/// Set by [`app_menu`] when the default menu has no Quit to swap. Tauri
/// builds the menu inside `Builder::build`, before `run` installs the
/// tracing subscriber, so `run` reads this flag and logs the warning
/// afterwards.
#[cfg(target_os = "macos")]
pub(crate) static QUIT_ITEM_MISSING: AtomicBool = AtomicBool::new(false);

/// Decides `request`, calling `prevent` unless it may proceed. Returns
/// whether it may.
fn guard<R: tauri::Runtime>(
    app: &AppHandle<R>,
    request: QuitRequest,
    prevent: impl FnOnce(),
) -> bool {
    let Some(state) = app.try_state::<QuitGuard>() else {
        return true;
    };
    // No `Ctx` when swarm-core did not start: there are no workers then.
    let (workers, exited) = app.try_state::<Ctx>().map_or((0, 0), |ctx| {
        let metrics = ctx.registry.aggregate_metrics();
        (metrics.total_workers, metrics.errored)
    });
    match state.decide(request, workers) {
        Decision::Proceed => true,
        Decision::Hold => {
            prevent();
            false
        }
        Decision::Prompt { workers } => {
            prevent();
            confirm(app, workers - exited, exited);
            false
        }
    }
}

/// Asks whether to quit, over the main window. The dialog does not block
/// the event loop; the answer arrives in its callback.
fn confirm<R: tauri::Runtime>(app: &AppHandle<R>, live: usize, exited: usize) {
    let question = MessageBox {
        title: TITLE,
        text: body(live, exited),
        buttons: Buttons::Choice {
            accept: "Quit",
            decline: "Keep Running",
        },
    };
    let main = app.get_webview_window(MAIN_WINDOW);
    let handle = app.clone();
    question.show(app, main.as_ref(), move |accepted| {
        if let Some(state) = handle.try_state::<QuitGuard>() {
            state.answer(accepted);
        }
        if accepted {
            quit(&handle);
        }
    });
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use parking_lot::Mutex;
    use tauri::test::{mock_builder, mock_context, noop_assets};
    use tauri::{WebviewUrl, WebviewWindowBuilder};

    use super::*;

    const USER_EXIT: QuitRequest = QuitRequest::Exit { code: None };

    #[test]
    fn no_workers_never_prompts() {
        let guard = QuitGuard::default();
        assert_eq!(guard.decide(QuitRequest::CloseMain, 0), Decision::Proceed);
        assert_eq!(QuitGuard::default().decide(USER_EXIT, 0), Decision::Proceed);
    }

    #[test]
    fn workers_prompt_with_their_count() {
        let guard = QuitGuard::default();
        assert_eq!(
            guard.decide(QuitRequest::CloseMain, 3),
            Decision::Prompt { workers: 3 }
        );
        assert_eq!(
            QuitGuard::default().decide(USER_EXIT, 2),
            Decision::Prompt { workers: 2 }
        );
    }

    /// The message counts the workers whose shell still runs, and names
    /// exited ones only when they are all that is left.
    #[test]
    fn the_message_never_counts_an_exited_worker_as_stopped() {
        assert_eq!(body(3, 0), "3 Workers Will Be Stopped");
        assert_eq!(body(1, 0), "1 Worker Will Be Stopped");
        assert_eq!(body(1, 2), "1 Worker Will Be Stopped");
        assert_eq!(body(0, 1), "1 Exited Worker Will Be Closed");
        assert_eq!(body(0, 2), "2 Exited Workers Will Be Closed");
    }

    /// A confirmed quit closes the main window and exits because the last
    /// window is gone, so no window is left when the teardown runs. An
    /// `exit(0)` here would panic: the mock runtime does not implement it.
    #[test]
    fn a_confirmed_quit_closes_the_main_window() {
        let app = mock_builder().build(mock_context(noop_assets())).unwrap();
        WebviewWindowBuilder::new(&app, MAIN_WINDOW, WebviewUrl::default())
            .build()
            .unwrap();
        let state = QuitGuard::default();
        state.answer(true);
        app.manage(state);

        let requests = Arc::new(Mutex::new(Vec::new()));
        let seen = Arc::clone(&requests);
        app.run_return(move |app, event| {
            on_run_event(app, &event);
            match event {
                RunEvent::Ready => quit(app),
                RunEvent::WindowEvent {
                    label,
                    event: WindowEvent::CloseRequested { .. },
                    ..
                } => seen.lock().push(format!("close {label}")),
                RunEvent::ExitRequested { code, .. } => seen.lock().push(format!("exit {code:?}")),
                RunEvent::Exit => {
                    let windows = app.webview_windows().len();
                    seen.lock().push(format!("exiting with {windows} windows"));
                }
                _ => {}
            }
        });

        assert_eq!(
            *requests.lock(),
            ["close main", "exit None", "exiting with 0 windows"]
        );
    }

    /// `AppHandle::exit` (the startup failure's exit(1), a quit with no
    /// main window) and `restart` carry a code and are never prompted.
    #[test]
    fn a_programmatic_exit_never_prompts() {
        let guard = QuitGuard::default();
        for code in [0, 1, tauri::RESTART_EXIT_CODE] {
            assert_eq!(
                guard.decide(QuitRequest::Exit { code: Some(code) }, 5),
                Decision::Proceed
            );
        }
    }

    #[test]
    fn after_quit_the_second_request_passes() {
        let guard = QuitGuard::default();
        assert_eq!(
            guard.decide(QuitRequest::CloseMain, 2),
            Decision::Prompt { workers: 2 }
        );
        guard.answer(true);
        assert_eq!(guard.decide(QuitRequest::CloseMain, 2), Decision::Proceed);
        assert_eq!(guard.decide(USER_EXIT, 2), Decision::Proceed);
    }

    /// "Keep Running" leaves the guard as it was: the next request asks
    /// again.
    #[test]
    fn keep_running_asks_again_next_time() {
        let guard = QuitGuard::default();
        guard.decide(QuitRequest::CloseMain, 2);
        guard.answer(false);
        assert_eq!(
            guard.decide(QuitRequest::CloseMain, 2),
            Decision::Prompt { workers: 2 }
        );
    }

    /// A request while the question is on screen is held without a second
    /// dialog.
    #[test]
    fn a_request_during_the_prompt_is_held() {
        let guard = QuitGuard::default();
        guard.decide(QuitRequest::CloseMain, 2);
        assert_eq!(guard.decide(USER_EXIT, 2), Decision::Hold);
    }

    /// Closing the main window with no workers quits the app, so the exit
    /// request that follows passes even if a worker appeared in between.
    #[test]
    fn a_passed_close_lets_the_following_exit_through() {
        let guard = QuitGuard::default();
        assert_eq!(guard.decide(QuitRequest::CloseMain, 0), Decision::Proceed);
        assert_eq!(guard.decide(USER_EXIT, 1), Decision::Proceed);
    }

    /// The app menu's Quit (Cmd+Q on macOS) asks exactly as closing the
    /// main window does, and is held while the question is on screen.
    #[test]
    fn the_quit_item_is_guarded_like_a_close() {
        assert_eq!(
            QuitGuard::default().decide(QuitRequest::QuitItem, 0),
            Decision::Proceed
        );
        let guard = QuitGuard::default();
        assert_eq!(
            guard.decide(QuitRequest::QuitItem, 2),
            Decision::Prompt { workers: 2 }
        );
        assert_eq!(guard.decide(QuitRequest::QuitItem, 2), Decision::Hold);
        assert_eq!(guard.decide(QuitRequest::CloseMain, 2), Decision::Hold);
        guard.answer(false);
        assert_eq!(
            guard.decide(QuitRequest::QuitItem, 2),
            Decision::Prompt { workers: 2 }
        );
        guard.answer(true);
        assert_eq!(guard.decide(QuitRequest::QuitItem, 2), Decision::Proceed);
    }

    /// A Quit item that passes with no workers ends the app, so a close or
    /// exit request that follows passes even if a worker appeared in
    /// between.
    #[test]
    fn a_passed_quit_item_lets_what_follows_through() {
        let guard = QuitGuard::default();
        assert_eq!(guard.decide(QuitRequest::QuitItem, 0), Decision::Proceed);
        assert_eq!(guard.decide(QuitRequest::CloseMain, 1), Decision::Proceed);
        assert_eq!(guard.decide(USER_EXIT, 1), Decision::Proceed);
    }

    /// Only the app menu's own Quit item is guarded; any other menu id
    /// passes untouched.
    #[test]
    fn only_the_quit_item_id_is_a_quit_request() {
        assert_eq!(
            quit_item_request(&MenuId::new(QUIT_ITEM)),
            Some(QuitRequest::QuitItem)
        );
        assert_eq!(quit_item_request(&MenuId::new("other")), None);
    }
}
