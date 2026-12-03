//! Webview navigation policy (invariant (v)): the chat window stays on the bridge origin
//! `http://127.0.0.1:<port>`; the bundled setup page keeps its own scheme.
use url::Url;

/// True for the bridge origin: http, host `127.0.0.1` (never `localhost`), the bridge port.
fn is_bridge(target: &Url, bridge: &Url) -> bool {
    target.scheme() == "http"
        && target.host_str() == Some("127.0.0.1")
        && target.port_or_known_default() == bridge.port_or_known_default()
}

/// The bundled setup page origins (Tauri's custom protocol per platform).
fn is_setup(target: &Url) -> bool {
    match (target.scheme(), target.host_str()) {
        ("tauri", Some("localhost")) => true,
        ("http" | "https", Some("tauri.localhost")) => true,
        _ => false,
    }
}

/// Everything else (other ports, `localhost`, https, file, data, blob, about) is denied.
pub fn allow_navigation(target: &Url, bridge: &Url) -> bool {
    is_bridge(target, bridge) || is_setup(target)
}

/// A bridge page loaded without the `#t=` token fragment (a reload drops it): the caller
/// navigates back to the launch URL once.
pub fn needs_token(target: &Url, bridge: &Url) -> bool {
    is_bridge(target, bridge) && !target.fragment().is_some_and(|f| f.starts_with("t="))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bridge() -> Url {
        Url::parse("http://127.0.0.1:4321/#t=x").unwrap()
    }
    fn p(s: &str) -> Url {
        Url::parse(s).unwrap()
    }

    #[test]
    fn bridge_ok() {
        assert!(allow_navigation(&p("http://127.0.0.1:4321/"), &bridge()));
        assert!(allow_navigation(
            &p("http://127.0.0.1:4321/x?a=1#t=y"),
            &bridge()
        ));
    }
    #[test]
    fn other_port_denied() {
        assert!(!allow_navigation(&p("http://127.0.0.1:4322/"), &bridge()));
        assert!(!allow_navigation(&p("http://127.0.0.1/"), &bridge()));
    }
    #[test]
    fn localhost_denied() {
        assert!(!allow_navigation(&p("http://localhost:4321/"), &bridge()));
    }
    #[test]
    fn https_denied() {
        assert!(!allow_navigation(&p("https://127.0.0.1:4321/"), &bridge()));
        assert!(!allow_navigation(&p("https://example.com/"), &bridge()));
    }
    #[test]
    fn file_denied() {
        assert!(!allow_navigation(&p("file:///etc/passwd"), &bridge()));
    }
    #[test]
    fn data_denied() {
        assert!(!allow_navigation(&p("data:text/html,hi"), &bridge()));
        assert!(!allow_navigation(
            &p("blob:http://127.0.0.1:4321/abc"),
            &bridge()
        ));
        assert!(!allow_navigation(&p("about:blank"), &bridge()));
    }
    #[test]
    fn setup_ok() {
        assert!(allow_navigation(
            &p("tauri://localhost/index.html"),
            &bridge()
        ));
        assert!(allow_navigation(&p("http://tauri.localhost/"), &bridge()));
        assert!(allow_navigation(&p("https://tauri.localhost/"), &bridge()));
        assert!(!allow_navigation(&p("tauri://evil/"), &bridge()));
    }
    #[test]
    fn needs_token_without_fragment() {
        assert!(needs_token(&p("http://127.0.0.1:4321/"), &bridge()));
        assert!(needs_token(&p("http://127.0.0.1:4321/#other"), &bridge()));
    }
    #[test]
    fn needs_token_false_with_fragment_or_other_origin() {
        assert!(!needs_token(&p("http://127.0.0.1:4321/#t=abc"), &bridge()));
        assert!(!needs_token(&p("http://127.0.0.1:4322/"), &bridge()));
        assert!(!needs_token(&p("https://example.com/"), &bridge()));
    }
}
