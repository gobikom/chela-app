//! Linux shutdown notice presentation, called after the application event loop returns.
use gtk::{glib, prelude::*};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::time::{Duration, Instant};

const TITLE: &str = "Chela App shutdown warning";
const MESSAGE: &str =
    "Chela App could not confirm that every task stopped. A Chela process may still be running.";
const DISPLAY_LIMIT: Duration = Duration::from_secs(30);
const MORE_TIME: gtk::ResponseType = gtk::ResponseType::Other(1);

fn thai(locale: &str) -> bool {
    locale.split(['_', '-', '.', '@']).next() == Some("th")
}

#[test]
fn thai_locale_boundary() {
    assert!(thai("th") && thai("th_TH.UTF-8") && thai("th-TH") && !thai("tha") && !thai("en"));
}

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
        let locale = glib::language_names().first().is_some_and(|s| thai(s)) as usize;
        let dialog = gtk::MessageDialog::new(
            None::<&gtk::Window>,
            gtk::DialogFlags::MODAL,
            gtk::MessageType::Warning,
            gtk::ButtonsType::Ok,
            [MESSAGE, "ยืนยันไม่ได้ว่างานหยุดครบแล้ว Chela อาจยังทำงานอยู่"][locale],
        );
        dialog.set_title([TITLE, "คำเตือนจาก Chela App"][locale]);
        let more_time = ["More time", "ขอเวลาเพิ่ม"][locale];
        dialog.set_secondary_text(Some(
            [
                "Choose More time for 30 extra seconds. You can do this once.",
                "เลือก «ขอเวลาเพิ่ม» เพื่ออ่านต่ออีก 30 วินาที ใช้ได้ครั้งเดียว",
            ][locale],
        ));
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
            dialog.set_secondary_text(Some(
                [
                    "Extra time added. Choose OK to close the warning.",
                    "เพิ่มเวลาแล้ว เลือก «ตกลง» เพื่อปิดคำเตือน",
                ][locale],
            ));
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
