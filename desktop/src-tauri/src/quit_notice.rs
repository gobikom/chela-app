//! The Linux fallback owns only presentation. Tauri has returned and supplied its status,
//! so GTK can render a native dialog without extending or repeating any child wait.
use crate::run;
use gtk::{glib, prelude::*};
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tauri::{AppHandle, Manager};

const TITLE: &str = "Chela App shutdown warning";
const MESSAGE: &str =
    "Chela App could not confirm that every task stopped. A Chela process may still be running.";
const DISPLAY_LIMIT: Duration = Duration::from_secs(12);

fn thai(locale: &str) -> bool {
    locale.split(['_', '-', '.', '@']).next() == Some("th")
}

#[test]
fn thai_locale_boundary() {
    assert!(thai("th") && thai("th_TH.UTF-8") && thai("th-TH") && !thai("tha") && !thai("en"));
}

#[derive(Clone, Default)]
pub(crate) struct QuitNotice(Arc<AtomicBool>);

pub(crate) fn stop(handle: &AppHandle) {
    if run::stop(handle) {
        handle
            .state::<QuitNotice>()
            .0
            .store(true, Ordering::Relaxed);
    }
}

impl QuitNotice {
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
        let locale = glib::language_names().first().is_some_and(|s| thai(s)) as usize;
        let dialog = gtk::MessageDialog::new(
            None::<&gtk::Window>,
            gtk::DialogFlags::MODAL,
            gtk::MessageType::Warning,
            gtk::ButtonsType::Ok,
            [MESSAGE, "ยืนยันไม่ได้ว่างานหยุดครบแล้ว Chela อาจยังทำงานอยู่"][locale],
        );
        dialog.set_title([TITLE, "คำเตือนจาก Chela App"][locale]);
        dialog.set_position(gtk::WindowPosition::Center);
        dialog.set_default_response(gtk::ResponseType::Ok);
        dialog.present();
        if let Some(button) = dialog.widget_for_response(gtk::ResponseType::Ok) {
            button.grab_focus();
        }
        let weak = dialog.downgrade();
        let timeout = glib::timeout_add_local_once(DISPLAY_LIMIT, move || {
            if let Some(dialog) = weak.upgrade() {
                dialog.response(gtk::ResponseType::Close);
            }
        });
        dialog.run();
        dialog.hide();
        if let Some(source) = context.find_source_by_id(&timeout) {
            source.destroy();
        }
    }
}
