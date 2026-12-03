//! Webview navigation policy (invariant (v)): the chat window stays on the bridge origin
//! `http://127.0.0.1:<port>`; the bundled setup page keeps its own scheme.
use url::Url;

/// True for the bridge origin: http, host `127.0.0.1` (never `localhost`), the bridge port.
fn is_bridge(target: &Url, bridge: &Url) -> bool {
    target.scheme() == "http"
        && target.host_str() == Some("127.0.0.1")
        && target.port_or_known_default() == bridge.port_or_known_default()
}

/// The packaged setup page: exactly this platform's origin, default port, no credentials.
/// (Windows serves it as `http://tauri.localhost`; macOS and Linux as `tauri://localhost`.)
pub fn is_setup(target: &Url) -> bool {
    let (scheme, host) = if cfg!(windows) {
        ("http", "tauri.localhost")
    } else {
        ("tauri", "localhost")
    };
    target.scheme() == scheme
        && target.host_str() == Some(host)
        && target.port().is_none()
        && target.username().is_empty()
        && target.password().is_none()
}

/// Everything else (other ports, `localhost`, https, file, data, blob, about) is denied.
pub fn allow_navigation(target: &Url, bridge: &Url) -> bool {
    is_bridge(target, bridge) || is_setup(target)
}

/// Restore the fragment before the bridge app reads it once at document startup.
/// replaceState preserves the path/query, triggers no navigation, and sends nothing to the server.
pub fn restore_script(bridge: &Url) -> String {
    let origin = serde_json::json!(bridge.origin().ascii_serialization());
    let fragment = serde_json::json!(bridge.fragment().unwrap_or_default());
    format!(
        "(() => {{ if (window !== window.top || location.origin !== {origin} || !{fragment}.startsWith('t=') || location.hash === '#' + {fragment}) return; history.replaceState(history.state, '', location.href.split('#', 1)[0] + '#' + {fragment}); }})()"
    )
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
    fn setup_ok_is_this_platforms_origin_only() {
        let (mine, other) = if cfg!(windows) {
            ("http://tauri.localhost/index.html", "tauri://localhost/")
        } else {
            ("tauri://localhost/index.html", "http://tauri.localhost/")
        };
        assert!(allow_navigation(&p(mine), &bridge()));
        assert!(!allow_navigation(&p(other), &bridge()));
        assert!(!allow_navigation(&p("https://tauri.localhost/"), &bridge()));
    }
    #[test]
    fn setup_rejects_ports_credentials_and_lookalikes() {
        for u in [
            "http://tauri.localhost:8080/",
            "https://tauri.localhost:1/",
            "tauri://localhost:8080/",
            "tauri://u:p@localhost/",
            "http://u@tauri.localhost/",
            "tauri://evil/",
            "http://tauri.localhost.evil.com/",
        ] {
            assert!(!allow_navigation(&p(u), &bridge()), "{u}");
        }
    }
    #[test]
    fn reload_script_with_synthetic_fragment_checks_origin_and_preserves_route() {
        let script = restore_script(&bridge());
        assert!(script.contains("location.origin !== \"http://127.0.0.1:4321\""));
        assert!(script.contains("history.replaceState(history.state, '', location.href.split('#', 1)[0] + '#' + \"t=x\")"));
    }
}
