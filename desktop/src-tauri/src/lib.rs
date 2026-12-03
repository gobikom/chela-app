//! chela-app desktop shell (plan chela-app-p3-tauri-shell). T1 is the skeleton: one local
//! `setup` window. The bridge is embedded in T2; nothing here opens a listener or logs a
//! launch URL or token (invariant (iii)).

pub fn run() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("error while running chela-app");
}
