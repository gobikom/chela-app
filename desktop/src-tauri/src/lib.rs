//! chela-app desktop shell (plan chela-app-p3-tauri-shell). T2 embeds the bridge: it starts
//! in-process, the `chat` window opens on it, and nothing here logs a launch URL or token
//! (invariant (iii)).

mod cycle;
mod diag;
mod handoff;
mod nav;
mod run;
// T3b will add callers; T3a deliberately has no runtime integration.
#[cfg_attr(not(test), allow(dead_code))]
mod settings;

use tauri::{Manager, RunEvent, WindowEvent, webview::PageLoadEvent};

pub fn run() {
    // A failed init never exits: in a GUI launch stderr is invisible. The reason is kept in
    // app state and shown on the setup page; the bridge does not start without the redactor.
    let init_err = diag::init().err();
    let builder = tauri::Builder::default()
        .manage(run::Diag(init_err))
        .manage(run::Bridge::default())
        .manage(run::Setup::default())
        // App-level hooks exist before any window does, so none can be missed.
        .on_window_event(|window, event| {
            if window.label() == "setup"
                && matches!(
                    event,
                    WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed
                )
            {
                run::setup_closed(window.app_handle());
            }
            if matches!(event, WindowEvent::Destroyed)
                && let Some(attempt) = cycle::Attempt::from_window_label(window.label())
            {
                run::close(window.app_handle(), attempt);
            }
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
    app.run(|handle, event| match event {
        RunEvent::ExitRequested { code, api, .. } => run::request_exit(handle, code, api),
        RunEvent::Exit => run::terminal_exit(handle),
        _ => {}
    });
}
