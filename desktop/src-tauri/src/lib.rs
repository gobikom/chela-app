//! chela-app desktop shell (plan chela-app-p3-tauri-shell). T2 embeds the bridge: it starts
//! in-process, the `chat` window opens on it, and nothing here logs a launch URL or token
//! (invariant (iii)).

mod ai_login;
mod ai_services;
mod attach;
mod chat_history;
mod chat_sources;
// Test-only contract: `life` owns the one launch; `cycle` models a future retrying launch.
mod connectors;
#[cfg(test)]
mod cycle;
mod diag;
mod i18n;
mod import_chat;
mod job_lists;
mod keys;
mod life;
mod managed;
mod nav;
mod notify;
mod picker;
mod preferences;
mod prefs_notice;
mod profile_lock;
mod quit;
#[cfg(target_os = "linux")]
mod quit_notice;
mod run;
mod save_chat;
mod settings;
mod setup_check;
mod setup_cmd;
mod shutdown;
mod skills;
mod stop_log;

use tauri::{Manager, RunEvent, WindowEvent, webview::PageLoadEvent};

#[cfg(target_os = "linux")]
fn stop_for_exit(handle: &tauri::AppHandle) {
    if run::stop(handle) {
        handle.state::<quit_notice::QuitNotice>().mark();
    }
}
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
use run::stop as stop_for_exit;
// macOS waits off the main thread; the exit follows the stop (see `shutdown`).
#[cfg(target_os = "macos")]
use run::chat_destroyed as stop_for_exit;

/// Replaces the app menu's standard Quit item (it ends in `[NSApp terminate:]`, which cannot be held back) with one of the same
/// label and Cmd+Q that goes through the Quit save (#483). The rest of the default menu is kept.
#[cfg(target_os = "macos")]
fn quit_menu(handle: &tauri::AppHandle) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem, MenuItemKind};
    let menu = Menu::default(handle)?;
    if let Some(MenuItemKind::Submenu(app_menu)) = menu.items()?.into_iter().next()
        && let Some(MenuItemKind::Predefined(quit)) = app_menu.items()?.pop()
    {
        let label = quit.text()?;
        app_menu.remove(&quit)?;
        app_menu.append(&MenuItem::with_id(
            handle,
            QUIT_ID,
            label,
            true,
            Some("CmdOrCtrl+Q"),
        )?)?;
    }
    handle.set_menu(menu)?;
    Ok(())
}

#[cfg(target_os = "macos")]
const QUIT_ID: &str = "chela-quit";

/// `false`: another app holds this profile, so this launch must end (#408). The fixed line has no
/// path or value. The lock lives in app state until the process ends.
fn take_profile_lock(app: &tauri::App) -> bool {
    let Ok(dir) = app.path().app_config_dir() else {
        return true;
    };
    match profile_lock::acquire(&dir) {
        profile_lock::Acquired::Held(lock) => {
            app.manage(lock);
            true
        }
        profile_lock::Acquired::Busy => {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
            let _delivery = stop_log::report_until(
                "chela-app: another chela-app is already using this profile; this launch exits\n",
                Some(deadline),
            );
            false
        }
        profile_lock::Acquired::Unavailable => {
            stop_log::warning(
                "chela-app: could not lock the profile; starting without it\n".into(),
            );
            true
        }
    }
}

pub fn run() {
    // A failed init never exits: in a GUI launch stderr is invisible. The reason is kept in
    // app state and shown on the setup page; the bridge does not start without the redactor.
    let _writer_init = stop_log::init();
    let init_err = diag::init().err();
    let bridge = run::Bridge::default();
    let setup = run::Setup::default();
    #[cfg(target_os = "linux")]
    let uncertain = bridge.uncertain.clone();
    #[cfg(target_os = "linux")]
    let quit_notice = quit_notice::QuitNotice::default();
    let builder = tauri::Builder::default();
    #[cfg(target_os = "linux")]
    let builder = builder.manage(quit_notice.clone());
    // The single-instance plugin must be registered first: a second launch hands over to the
    // running app and exits before anything else is set up (#408). The callback ignores the
    // other launch's arguments and folder.
    let builder = builder
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            run::focus_existing(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .manage(run::Diag(init_err))
        .manage(bridge)
        .manage(setup.clone())
        .manage(setup_cmd::Gate::default())
        // App-level hooks exist before any window does, so none can be missed.
        // Setup's close is seen at CloseRequested: before the reveal it ends the attempt.
        .on_window_event(|window, event| match (window.label(), event) {
            ("chat", WindowEvent::CloseRequested { api, .. }) => {
                // Chats are kept at Quit (#483): the page saves its open tasks first, then the window closes.
                let target = window.clone();
                // A running job list is asked about first; a yes closes again and goes on.
                #[cfg(unix)]
                {
                    let again = window.clone();
                    if job_lists::quit::intercept(window.app_handle(), move |_| {
                        let _ = again.close();
                    }) {
                        api.prevent_close();
                        return;
                    }
                }
                if chat_history::quit::intercept(window.app_handle(), move |handle| {
                    // Once saving starts, child shutdown is irreversible. If this window cannot
                    // be destroyed, finish quitting through the app's exit path instead.
                    if target.destroy().is_err() {
                        handle.exit(0);
                    }
                }) {
                    api.prevent_close();
                }
            }
            ("chat", WindowEvent::Destroyed) => {
                if run::smoke_failed_reveal() {
                    run::smoke_status("failed reveal Chat destroyed");
                }
                stop_for_exit(window.app_handle());
            }
            // Files dropped on the chat window ("Add files"): the paths stay on this side.
            ("chat", WindowEvent::DragDrop(event)) => attach::drag(window, event),
            ("chat", WindowEvent::ThemeChanged(theme)) => {
                run::chat_theme_changed(window.app_handle(), *theme);
            }
            ("setup", WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed) => {
                run::setup_closed(window.app_handle())
            }
            _ => {}
        })
        .on_menu_event(|handle, event| {
            #[cfg(target_os = "macos")]
            if event.id().as_ref() == QUIT_ID
                && !job_lists::quit::intercept(handle, |h| h.exit(0))
                && !chat_history::quit::intercept(handle, |h| h.exit(0))
            {
                handle.exit(0);
            }
            #[cfg(not(target_os = "macos"))]
            let _ = (handle, event);
        })
        .on_page_load(|webview, payload| {
            if webview.label() == "setup" && payload.event() == PageLoadEvent::Finished {
                run::setup_ready(webview.app_handle());
            }
        })
        .setup(|app| {
            let handle = app.handle().clone();
            // First thing, before a window exists or anything can write the profile (config.json,
            // preferences.json and their rewrites all come later): one running app per profile.
            if !take_profile_lock(app) {
                // No `cleanup_before_exit` here: the plugin's cleanup removes its lock (the macOS
                // socket file), which may belong to the instance that is running. Nothing else
                // is open yet: no window, no profile write.
                std::process::exit(0);
            }
            // Where the API-key file lives (#476): the app's per-user data folder. No path is logged.
            if let Ok(dir) = app.path().app_data_dir() {
                attach::init_cache(
                    run::managed(&handle),
                    &dir,
                    app.try_state::<profile_lock::ProfileLock>().is_some(),
                );
                chat_history::init(dir.clone());
                job_lists::init(dir.clone());
                // Chats a dead process left open are restored first, only while this process holds the profile
                // lock (#488); the journal of this run starts after, so a live journal is never mistaken for one.
                chat_history::begin(
                    dir.clone(),
                    app.try_state::<profile_lock::ProfileLock>().is_some(),
                );
                keys::init(dir);
            }
            // Cmd+Q and the app menu's Quit go through the Quit save instead of `terminate:` (#483).
            #[cfg(target_os = "macos")]
            quit_menu(&handle)?;
            // The Setup window is built here, not from the config, so its first frame has the saved Theme (#387).
            run::build_setup_window(&handle)?;
            let init_err = handle.state::<run::Diag>().0.clone();
            match init_err {
                Some(reason) => run::show_error(&handle, &format!("cannot start: {reason}")),
                None => run::start(handle),
            }
            Ok(())
        });
    #[cfg(debug_assertions)]
    let builder = builder.invoke_handler(tauri::generate_handler![
        run::smoke_rendered,
        picker::pick_folder,
        connectors::connectors,
        connectors::connectors_exec,
        skills::skills,
        ai_services::ai_services,
        ai_login::ai_login,
        chat_history::chat_history,
        job_lists::job_lists,
        notify::notify_attention,
        notify::notify_test,
        notify::open_notification_settings,
        prefs_notice::preferences_notice,
        setup_check::recheck_setup,
        save_chat::save_chat,
        attach::attach_files,
        import_chat::import_chat,
        import_chat::reread_chat,
        import_chat::forget_chat,
        setup_cmd::setup_status,
        setup_cmd::setup_find_chela,
        setup_cmd::setup_pick_chela,
        setup_cmd::setup_pick_folder,
        setup_cmd::setup_open_install_guide,
        setup_cmd::setup_save
    ]);
    #[cfg(not(debug_assertions))]
    let builder = builder.invoke_handler(tauri::generate_handler![
        picker::pick_folder,
        connectors::connectors,
        connectors::connectors_exec,
        skills::skills,
        ai_services::ai_services,
        ai_login::ai_login,
        chat_history::chat_history,
        job_lists::job_lists,
        notify::notify_attention,
        notify::notify_test,
        notify::open_notification_settings,
        prefs_notice::preferences_notice,
        setup_check::recheck_setup,
        save_chat::save_chat,
        attach::attach_files,
        import_chat::import_chat,
        import_chat::reread_chat,
        import_chat::forget_chat,
        setup_cmd::setup_status,
        setup_cmd::setup_find_chela,
        setup_cmd::setup_pick_chela,
        setup_cmd::setup_pick_folder,
        setup_cmd::setup_open_install_guide,
        setup_cmd::setup_save
    ]);
    let built = builder.build(tauri::generate_context!());
    let app = match built {
        Ok(app) => app,
        Err(e) => {
            eprintln!("chela-app: cannot start: {}", diag::scrub(&e.to_string()));
            std::process::exit(1);
        }
    };
    let on_event = |handle: &tauri::AppHandle, event: RunEvent| {
        if let RunEvent::ExitRequested { api, code, .. } = &event {
            // Chats are kept at Quit (#483): the page saves its open tasks before anything is stopped. The exit goes on with the code it
            // came with (0 for the implicit exit after the last window).
            let code = code.unwrap_or(0);
            #[cfg(unix)]
            if job_lists::quit::intercept(handle, move |handle| handle.exit(code)) {
                api.prevent_exit();
                return;
            }
            if chat_history::quit::intercept(handle, move |handle| handle.exit(code)) {
                api.prevent_exit();
                return;
            }
        }
        #[cfg(target_os = "macos")]
        {
            if let RunEvent::ExitRequested { api, code, .. } = &event
                && run::quit_requested(handle, code.unwrap_or(0)) == shutdown::Exit::Hold
            {
                api.prevent_exit();
                return;
            }
            if matches!(event, RunEvent::Exit) {
                run::exiting(handle);
            }
        }
        #[cfg(not(target_os = "macos"))]
        if matches!(event, RunEvent::ExitRequested { .. } | RunEvent::Exit) {
            stop_for_exit(handle); // idempotent: the second event finds the attempt ended
        }
        #[cfg(all(target_os = "linux", debug_assertions))]
        if matches!(event, RunEvent::Exit) {
            run::smoke_status("exit callback");
            diag::smoke_warnings();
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
        let toolkit_status = app.run_return(on_event);
        let status = stop_log::native_exit(
            toolkit_status,
            uncertain.get().is_some(),
            setup.pending(),
            _writer_init,
        );
        quit_notice.show_if_needed();
        std::process::exit(status);
    }
    #[cfg(not(target_os = "linux"))]
    app.run(on_event);
}
