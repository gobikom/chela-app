//! Linux shutdown notice presentation, called after the application event loop returns.
use crate::i18n::{Key, text};
use gtk::{glib, prelude::*};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::time::{Duration, Instant};

const DISPLAY_LIMIT: Duration = Duration::from_secs(30);
const MORE_TIME: gtk::ResponseType = gtk::ResponseType::Other(1);

#[derive(Clone, Default)]
pub(crate) struct QuitNotice(Arc<AtomicBool>);

impl QuitNotice {
    pub(crate) fn mark(&self) {
        self.0.store(true, Ordering::Relaxed);
    }

    pub(crate) fn show_if_needed(&self) {
        if !self.0.load(Ordering::Relaxed)
            || !gtk::is_initialized_main_thread()
            || gtk::gdk::Display::default().is_none()
        {
            return;
        }
        let context = glib::MainContext::default();
        let Ok(_owner) = context.acquire() else {
            return;
        };
        let lang = glib::language_names()
            .first()
            .map_or(crate::notify::Lang::En, |s| {
                crate::i18n::lang_for_locale(s.as_str())
            });
        let dialog = gtk::MessageDialog::new(
            None::<&gtk::Window>,
            gtk::DialogFlags::MODAL,
            gtk::MessageType::Warning,
            gtk::ButtonsType::Ok,
            text(lang, Key::QuitMessage),
        );
        dialog.set_title(text(lang, Key::QuitTitle));
        let more_time = text(lang, Key::QuitMoreTime);
        dialog.set_secondary_text(Some(text(lang, Key::QuitMoreTimeHint)));
        let extend = dialog.add_button(more_time, MORE_TIME);
        dialog.set_position(gtk::WindowPosition::Center);
        dialog.set_default_response(gtk::ResponseType::Ok);
        let deadline = Instant::now() + DISPLAY_LIMIT;
        dialog.present();
        let ok = dialog.widget_for_response(gtk::ResponseType::Ok);
        if let Some(button) = &ok {
            button.grab_focus();
        }
        if run_until(&dialog, &context, deadline) == MORE_TIME && Instant::now() < deadline {
            extend.hide();
            dialog.set_secondary_text(Some(text(lang, Key::QuitExtended)));
            if let Some(button) = &ok {
                button.grab_focus();
            }
            run_until(&dialog, &context, deadline + DISPLAY_LIMIT);
        }
        dialog.hide();
    }
}

fn run_until(
    dialog: &gtk::MessageDialog,
    context: &glib::MainContext,
    deadline: Instant,
) -> gtk::ResponseType {
    let notice = dialog.downgrade();
    let timer = glib::timeout_add_local_once(
        deadline.saturating_duration_since(Instant::now()),
        move || {
            if let Some(dialog) = notice.upgrade() {
                dialog.response(gtk::ResponseType::Close);
            }
        },
    );
    let source = context.find_source_by_id(&timer);
    let response = dialog.run();
    if let Some(source) = source.filter(|source| !source.is_destroyed()) {
        source.destroy();
    }
    response
}
