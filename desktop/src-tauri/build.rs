fn main() {
    let manifest = tauri_build::AppManifest::new().commands(&[
        "settings_form",
        "save_settings",
        "start",
        "smoke_rendered",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("build Tauri ACL");
}
