//! chela-app desktop shell (plan chela-app-p3-tauri-shell). T2 embeds the bridge: it starts
//! in-process, the `chat` window opens on it, and nothing here logs a launch URL or token
//! (invariant (iii)).

mod diag;
mod life;
mod nav;
mod run;

use tauri::{Manager, RunEvent, WindowEvent, webview::PageLoadEvent};

pub fn run() {
    if let Err(e) = diag::init() {
        eprintln!("chela-app: cannot start: {e}");
        std::process::exit(1);
    }
    let built = tauri::Builder::default()
        .manage(run::Bridge::default())
        .manage(run::Setup::default())
        // App-level hooks exist before any window does, so none can be missed.
        .on_window_event(|window, event| {
            if window.label() == "chat" && matches!(event, WindowEvent::Destroyed) {
                run::stop(window.app_handle());
            }
        })
        .on_page_load(|webview, payload| {
            if webview.label() == "setup" && payload.event() == PageLoadEvent::Finished {
                run::setup_ready(webview.app_handle());
            }
        })
        .setup(|app| {
            run::start(app.handle().clone());
            Ok(())
        })
        .build(tauri::generate_context!());
    let app = match built {
        Ok(app) => app,
        Err(e) => {
            eprintln!("chela-app: cannot start: {}", diag::scrub(&e.to_string()));
            std::process::exit(1);
        }
    };
    app.run(|handle, event| {
        if matches!(event, RunEvent::ExitRequested { .. } | RunEvent::Exit) {
            run::stop_blocking(handle);
        }
    });
}
