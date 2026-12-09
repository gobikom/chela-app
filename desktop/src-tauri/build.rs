fn main() {
    // App commands are listed so each gets an `allow-<name>` permission: a window can call one
    // only if a capability grants it. `smoke_rendered` exists in debug builds only.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&["pick_folder", "smoke_rendered"]),
    ))
    .expect("failed to run tauri-build");
}
