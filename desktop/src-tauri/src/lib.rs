//! chela-app desktop shell (plan chela-app-p3-tauri-shell). T2 embeds the bridge: it starts
//! in-process, the `chat` window opens on it, and nothing here logs a launch URL or token
//! (invariant (iii)).

mod nav;
mod run;

pub fn run() {
    tauri::Builder::default()
        .manage(run::Bridge::default())
        .setup(|app| {
            run::start(app.handle().clone());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building chela-app")
        .run(|handle, event| {
            if matches!(event, tauri::RunEvent::ExitRequested { .. }) {
                run::stop_blocking(handle);
            }
        });
}
