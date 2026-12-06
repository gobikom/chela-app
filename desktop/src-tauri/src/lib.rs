//! chela-app desktop shell (plan chela-app-p3-tauri-shell). T2 embeds the bridge: it starts
//! in-process, the `chat` window opens on it, and nothing here logs a launch URL or token
//! (invariant (iii)).

// Test-only contract: `life` owns the one launch; `cycle` models a future retrying launch.
#[cfg(test)]
mod cycle;
mod diag;
mod life;
mod nav;
mod run;
// Startup only loads and validates; saving has no caller until a settings screen exists.
#[cfg_attr(not(test), allow(dead_code))]
mod settings;
mod stop_log;

use tauri::{Manager, RunEvent, WindowEvent, webview::PageLoadEvent};

pub fn run() {
    // A failed init never exits: in a GUI launch stderr is invisible. The reason is kept in
    // app state and shown on the setup page; the bridge does not start without the redactor.
    let init_err = diag::init().err();
    stop_log::init();
    let bridge = run::Bridge::default();
    #[cfg(target_os = "linux")]
    let uncertain = bridge.uncertain.clone();
    let builder = tauri::Builder::default()
        .manage(run::Diag(init_err))
        .manage(bridge)
        .manage(run::Setup::default())
        // App-level hooks exist before any window does, so none can be missed.
        // Setup's close is seen at CloseRequested: before the reveal it ends the attempt.
        .on_window_event(|window, event| match (window.label(), event) {
            ("chat", WindowEvent::Destroyed) => run::stop(window.app_handle()),
            ("setup", WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed) => {
                run::setup_closed(window.app_handle())
            }
            _ => {}
        })
        .on_page_load(|webview, payload| {
            if webview.label() == "setup" && payload.event() == PageLoadEvent::Finished {
                run::setup_ready(webview.app_handle());
            }
        })
        .setup(|app| {
            let handle = app.handle().clone();
            let init_err = handle.state::<run::Diag>().0.clone();
            match init_err {
                Some(reason) => run::show_error(&handle, &format!("cannot start: {reason}")),
                None => run::start(handle),
            }
            Ok(())
        });
    #[cfg(debug_assertions)]
    let builder = builder.invoke_handler(tauri::generate_handler![run::smoke_rendered]);
    let built = builder.build(tauri::generate_context!());
    let app = match built {
        Ok(app) => app,
        Err(e) => {
            eprintln!("chela-app: cannot start: {}", diag::scrub(&e.to_string()));
            std::process::exit(1);
        }
    };
    let on_event = |handle: &tauri::AppHandle, event: RunEvent| {
        if matches!(event, RunEvent::ExitRequested { .. } | RunEvent::Exit) {
            run::stop(handle); // idempotent: the second event finds the attempt ended
        }
        #[cfg(all(target_os = "linux", debug_assertions))]
        if matches!(event, RunEvent::Exit) {
            run::smoke_status("exit callback");
        }
        if let RunEvent::ExitRequested { api, .. } = event
            && run::smoke_keep()
        {
            api.prevent_exit(); // debug smoke only, after the real terminal handler
        }
    };
    #[cfg(target_os = "linux")]
    {
        // Like Tao's Linux `run`, return through the event loop (including Tauri cleanup)
        // before exiting. Do not request another exit or override a toolkit failure.
        let code = app.run_return(on_event);
        let _ = run::exit_status(code, uncertain.get());
        std::process::exit(code); // private red control: discard the independent result
    }
    #[cfg(not(target_os = "linux"))]
    app.run(on_event);
}
