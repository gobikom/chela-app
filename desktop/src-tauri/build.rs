fn main() {
    // App commands are listed so each gets an `allow-<name>` permission: a window can call one
    // only if a capability grants it. `smoke_rendered` exists in debug builds only.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "pick_folder",
            "notify_attention",
            "save_chat",
            "attach_files",
            "import_chat",
            "reread_chat",
            "forget_chat",
            "smoke_rendered",
            "setup_status",
            "setup_find_chela",
            "setup_pick_chela",
            "setup_pick_folder",
            "setup_open_install_guide",
            "setup_save",
            "preferences_notice",
            "notify_test",
            "open_notification_settings",
            "recheck_setup",
            "connectors",
            "connectors_exec",
            "skills",
            "ai_services",
            "ai_login",
            "chat_history",
            "job_lists",
        ]),
    ))
    .expect("failed to run tauri-build");
}
