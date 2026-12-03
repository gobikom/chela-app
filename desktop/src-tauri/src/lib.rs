//! chela-app desktop shell (plan chela-app-p3-tauri-shell). T2 embeds the bridge: it starts
//! in-process, the `chat` window opens on it, and nothing here logs a launch URL or token
//! (invariant (iii)).

mod diag;
mod life;
mod nav;
mod run;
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
        .plugin(tauri_plugin_dialog::init())
        .menu(|app| {
            use tauri::menu::{MenuBuilder, SubmenuBuilder};
            let file = SubmenuBuilder::new(app, "Chela App")
                .text("settings", "Settings…")
                .quit()
                .build()?;
            MenuBuilder::new(app).item(&file).build()
        })
        .on_menu_event(|app, event| {
            if event.id() == "settings" {
                run::open_settings(app);
            }
        })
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
            let handle = app.handle().clone();
            run::build_setup(&handle)?;
            let init_err = handle.state::<run::Diag>().0.clone();
            match init_err {
                Some(reason) => {
                    handle.state::<run::Bridge>().startup_failed();
                    run::show_error(&handle, &format!("cannot start: {reason}"));
                }
                None => run::startup(handle),
            }
            Ok(())
        });
    #[cfg(debug_assertions)]
    let builder = builder.invoke_handler(tauri::generate_handler![
        run::settings_form,
        run::save_settings,
        run::start,
        run::smoke_rendered
    ]);
    #[cfg(not(debug_assertions))]
    let builder = builder.invoke_handler(tauri::generate_handler![
        run::settings_form,
        run::save_settings,
        run::start
    ]);
    let built = builder.build(tauri::generate_context!());
    let app = match built {
        Ok(app) => app,
        Err(e) => {
            eprintln!("chela-app: cannot start: {}", diag::scrub(&e.to_string()));
            std::process::exit(1);
        }
    };
    app.run(|handle, event| {
        if let RunEvent::ExitRequested { code, api, .. } = event
            && run::defer_exit(handle, code.unwrap_or(0))
        {
            api.prevent_exit();
        }
    });
}
