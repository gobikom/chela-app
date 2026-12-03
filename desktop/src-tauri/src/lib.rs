//! chela-app desktop shell (plan chela-app-p3-tauri-shell). T2 embeds the bridge: it starts
//! in-process, the `chat` window opens on it, and nothing here logs a launch URL or token
//! (invariant (iii)).

mod life;
mod nav;
mod run;

use tauri::{Manager, RunEvent, WindowEvent};

pub fn run() {
    tauri::Builder::default()
        .manage(run::Bridge::default())
        // An app-level hook exists before any window does, so a close cannot be missed.
        .on_window_event(|window, event| {
            if window.label() == "chat" && matches!(event, WindowEvent::Destroyed) {
                run::stop(window.app_handle());
            }
        })
        .setup(|app| {
            run::start(app.handle().clone());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building chela-app")
        .run(|handle, event| {
            if matches!(event, RunEvent::ExitRequested { .. } | RunEvent::Exit) {
                run::stop_blocking(handle);
            }
        });
}
