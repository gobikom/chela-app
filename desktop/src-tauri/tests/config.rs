//! The T1 window surface: only the bundled local `setup` page (plan invariant (iv)/(v)).
use serde_json::Value;

fn conf() -> Value {
    let text =
        std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/tauri.conf.json")).unwrap();
    serde_json::from_str(&text).unwrap()
}

#[test]
fn only_the_local_setup_window_is_declared() {
    let conf = conf();
    let windows = conf["app"]["windows"].as_array().unwrap();
    assert_eq!(windows.len(), 1);
    assert_eq!(windows[0]["label"], "setup");
    assert_eq!(
        windows[0]["create"], false,
        "setup must use the native navigation guard"
    );
    let url = windows[0]["url"].as_str().unwrap();
    assert!(
        !url.contains("://"),
        "the setup window must load a bundled page, got {url}"
    );
}

#[test]
fn identifier_is_ours() {
    assert_eq!(conf()["identifier"], "digital.goko.chela-app");
}
