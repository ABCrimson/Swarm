//! The shell's native message boxes: the quit question and the startup
//! error.
//!
//! Windows and macOS show the dialog plugin's. On Linux the plugin draws
//! message boxes by running `zenity` (rfd's portal backend; the XDG
//! Desktop Portal has no message box), and answers a missing `zenity` as
//! if the user had declined: the quit question would refuse every quit
//! without a word. The shell already runs on GTK there, so it draws them
//! itself.

use tauri::{AppHandle, WebviewWindow};

/// How a [`MessageBox`] can be answered.
#[derive(Debug, Clone, Copy)]
pub(crate) enum Buttons {
    /// One button, which only dismisses.
    Dismiss,
    /// Two choices, by their labels.
    Choice {
        accept: &'static str,
        decline: &'static str,
    },
}

/// A native message box: an error when it can only be dismissed, a
/// warning when it asks.
#[derive(Debug, Clone)]
pub(crate) struct MessageBox {
    pub(crate) title: &'static str,
    pub(crate) text: String,
    pub(crate) buttons: Buttons,
}

impl MessageBox {
    /// Shows the box over `parent` and returns at once, so the event loop
    /// keeps running. `then` gets `true` for the accepting button and
    /// `false` for anything else, closing the box included. Call it on the
    /// main thread.
    #[cfg(target_os = "linux")]
    pub(crate) fn show<R: tauri::Runtime>(
        self,
        _app: &AppHandle<R>,
        parent: Option<&WebviewWindow<R>>,
        then: impl FnOnce(bool) + Send + 'static,
    ) {
        use gtk::prelude::WidgetExt;

        let parent = parent.and_then(|window| window.gtk_window().ok());
        self.gtk_dialog(parent.as_ref(), then).show_all();
    }

    /// Shows the box over `parent` and returns at once, so the event loop
    /// keeps running. `then` gets `true` for the accepting button and
    /// `false` for anything else, closing the box included.
    #[cfg(not(target_os = "linux"))]
    pub(crate) fn show<R: tauri::Runtime>(
        self,
        app: &AppHandle<R>,
        parent: Option<&WebviewWindow<R>>,
        then: impl FnOnce(bool) + Send + 'static,
    ) {
        use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

        let mut dialog = app.dialog().message(self.text).title(self.title);
        dialog = match self.buttons {
            Buttons::Dismiss => dialog.kind(MessageDialogKind::Error),
            Buttons::Choice { accept, decline } => dialog.kind(MessageDialogKind::Warning).buttons(
                MessageDialogButtons::OkCancelCustom(accept.to_owned(), decline.to_owned()),
            ),
        };
        if let Some(parent) = parent {
            dialog = dialog.parent(parent);
        }
        dialog.show(then);
    }

    /// The GTK dialog, not yet shown. Its first answer runs `then` and
    /// closes it.
    #[cfg(target_os = "linux")]
    fn gtk_dialog(
        self,
        parent: Option<&gtk::ApplicationWindow>,
        then: impl FnOnce(bool) + 'static,
    ) -> gtk::MessageDialog {
        use gtk::prelude::{DialogExt, GtkWindowExt, MessageDialogExt, WidgetExt};
        use gtk::{ButtonsType, DialogFlags, MessageType, ResponseType};

        let kind = match self.buttons {
            Buttons::Dismiss => MessageType::Error,
            Buttons::Choice { .. } => MessageType::Warning,
        };
        let dialog = gtk::MessageDialog::new(
            parent,
            DialogFlags::MODAL | DialogFlags::DESTROY_WITH_PARENT,
            kind,
            ButtonsType::None,
            self.title,
        );
        dialog.set_secondary_text(Some(&self.text));
        match self.buttons {
            Buttons::Dismiss => {
                dialog.add_button("Close", ResponseType::Close);
            }
            // The declining button is the default, so a stray Enter keeps
            // things as they are.
            Buttons::Choice { accept, decline } => {
                dialog.add_button(decline, ResponseType::Cancel);
                dialog.add_button(accept, ResponseType::Accept);
                dialog.set_default_response(ResponseType::Cancel);
            }
        }
        // `close` answers once more (`DeleteEvent`) before it destroys the
        // dialog, and a destroyed parent takes the dialog with it unanswered:
        // `take` leaves exactly one answer, and that last case is a "no".
        let then = std::rc::Rc::new(std::cell::Cell::new(Some(then)));
        let unanswered = std::rc::Rc::clone(&then);
        dialog.connect_response(move |dialog, response| {
            if let Some(then) = then.take() {
                dialog.close();
                then(response == ResponseType::Accept);
            }
        });
        dialog.connect_destroy(move |_| {
            if let Some(then) = unanswered.take() {
                then(false);
            }
        });
        dialog
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use std::cell::RefCell;
    use std::rc::Rc;

    use gtk::ResponseType;
    use gtk::prelude::{DialogExt, GtkWindowExt, WidgetExt};

    use super::*;

    /// The answers a box gave after `answer` acted on it.
    fn answers(buttons: Buttons, answer: impl FnOnce(&gtk::MessageDialog)) -> Vec<bool> {
        let given = Rc::new(RefCell::new(Vec::new()));
        let record = Rc::clone(&given);
        let dialog = MessageBox {
            title: "Quit SWARM Orchestrator?",
            text: "2 Workers Will Be Stopped".to_owned(),
            buttons,
        }
        .gtk_dialog(None, move |accepted| record.borrow_mut().push(accepted));
        dialog.show_all();
        answer(&dialog);
        while gtk::events_pending() {
            gtk::main_iteration();
        }
        given.take()
    }

    /// GTK binds to one thread, so every case is in one test.
    #[test]
    #[ignore = "needs a display: xvfb-run cargo test -p swarm-desktop message_box -- --ignored"]
    fn a_box_answers_once_and_only_accept_is_yes() {
        gtk::init().expect("a display");
        let ask = Buttons::Choice {
            accept: "Quit",
            decline: "Keep Running",
        };
        assert_eq!(answers(ask, |d| d.response(ResponseType::Accept)), [true]);
        assert_eq!(answers(ask, |d| d.response(ResponseType::Cancel)), [false]);
        assert_eq!(answers(ask, GtkWindowExt::close), [false]);
        // A parent that goes away takes the dialog with it. The dialog's modal
        // grab would drop the parent's close, so the case lifts it first.
        let parent = gtk::ApplicationWindow::builder().build();
        parent.show_all();
        let parent_closes = |d: &gtk::MessageDialog| {
            d.set_transient_for(Some(&parent));
            d.set_modal(false);
            parent.close();
        };
        assert_eq!(answers(ask, parent_closes), [false]);
        assert_eq!(
            answers(Buttons::Dismiss, |d| d.response(ResponseType::Close)),
            [false]
        );
    }
}
