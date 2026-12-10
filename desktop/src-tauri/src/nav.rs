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
pub(crate) fn is_setup(target: &Url) -> bool {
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

/// A bridge page loaded without the `#t=` token fragment (a reload drops it): the caller
/// navigates back to the launch URL once.
pub fn needs_token(target: &Url, bridge: &Url) -> bool {
    is_bridge(target, bridge) && !target.fragment().is_some_and(|f| f.starts_with("t="))
}

/// The fixed, non-secret query that marks the alternate document route. A restoration alternates
/// between this route and the launch route so the navigation always differs from the current
/// document by more than its fragment (a fragment-only navigation starts no new document).
const ROUTE_QUERY: &str = "doc=2";
const MANAGED_QUERY: &str = "tasks=1";
const MANAGED_ALTERNATE: &str = "tasks=1&doc=2";

fn chat_queries(bridge: &Url) -> (Option<&'static str>, &'static str) {
    if bridge.query() == Some(MANAGED_QUERY) {
        (Some(MANAGED_QUERY), MANAGED_ALTERNATE)
    } else {
        (None, ROUTE_QUERY)
    }
}

/// The Chat document itself: a bridge page at `/` on the launch route or the alternate route. Other
/// bridge paths (the health endpoint, for one) are allowed to load but are never restored.
fn is_chat(target: &Url, bridge: &Url) -> bool {
    let (launch, alternate) = chat_queries(bridge);
    is_bridge(target, bridge)
        && target.path() == "/"
        && (target.query() == launch || target.query() == Some(alternate))
}

/// What the last committed document of the Chat window was (`PageLoadEvent::Started` pairs with the
/// next `Finished`; the UI strips the launch fragment before `Finished`, so only the committed
/// state can tell a token-bearing document from a token-free one).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Doc {
    /// No committed document is awaiting its `Finished`.
    #[default]
    None,
    /// A bridge document committed with the launch fragment: nothing to restore.
    Bearing,
    /// A Chat document committed without it (a reload); its route is read at `Finished`.
    TokenFree,
    /// Any other document (another origin, or a bridge path that is not the Chat page): never acted on.
    Foreign,
}

/// `Started`: records what committed. Replaces any unpaired earlier state.
pub fn committed(state: &mut Doc, target: &Url, bridge: &Url) {
    *state = if !is_chat(target, bridge) {
        Doc::Foreign
    } else if needs_token(target, bridge) {
        Doc::TokenFree
    } else {
        Doc::Bearing
    };
}

/// `Finished`: consumes the state (a duplicate or unpaired `Finished` finds `None`) and returns the
/// restoration URL only for a token-free bridge document. The URL is built from the trusted
/// launch URL alone; nothing is copied from `target`.
pub fn finished(state: &mut Doc, target: &Url, bridge: &Url) -> Option<Url> {
    match std::mem::take(state) {
        Doc::TokenFree if is_chat(target, bridge) => {
            // the route is read from the document that finished, never from the one that started
            let (launch, alternate) = chat_queries(bridge);
            let mut url = bridge.clone();
            url.set_query(if target.query() == Some(alternate) {
                launch
            } else {
                Some(alternate)
            });
            Some(url)
        }
        _ => None,
    }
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
    fn managed_reload_alternates_only_the_trusted_task_document_routes() {
        let bridge = p("http://127.0.0.1:4321/?tasks=1#t=fixture");
        let initial = p("http://127.0.0.1:4321/?tasks=1");
        let alternate = p("http://127.0.0.1:4321/?tasks=1&doc=2");
        let mut state = Doc::default();
        committed(&mut state, &initial, &bridge);
        assert_eq!(
            finished(&mut state, &initial, &bridge).unwrap().query(),
            Some(MANAGED_ALTERNATE)
        );
        committed(&mut state, &alternate, &bridge);
        assert_eq!(finished(&mut state, &alternate, &bridge).unwrap(), bridge);
        let foreign = p("http://127.0.0.1:4321/?doc=2");
        committed(&mut state, &foreign, &bridge);
        assert!(finished(&mut state, &foreign, &bridge).is_none());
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

    fn b(s: &str) -> Url {
        Url::parse(s).unwrap()
    }
    #[test]
    fn initial_bearing_document_is_never_restored_even_when_the_fragment_is_stripped() {
        let mut st = Doc::None;
        committed(&mut st, &b("http://127.0.0.1:4321/#t=x"), &bridge());
        assert_eq!(st, Doc::Bearing);
        // the UI stripped the fragment before Finished: still no restoration
        assert_eq!(
            finished(&mut st, &b("http://127.0.0.1:4321/"), &bridge()),
            None
        );
        assert_eq!(st, Doc::None);
    }
    #[test]
    fn reload_of_the_launch_route_restores_to_the_alternate_route_with_the_fragment() {
        let mut st = Doc::None;
        committed(&mut st, &b("http://127.0.0.1:4321/"), &bridge());
        assert_eq!(st, Doc::TokenFree);
        let u = finished(&mut st, &b("http://127.0.0.1:4321/"), &bridge()).unwrap();
        assert_eq!(u.as_str(), "http://127.0.0.1:4321/?doc=2#t=x");
    }
    #[test]
    fn reload_of_the_alternate_route_restores_to_the_launch_route() {
        let mut st = Doc::None;
        committed(&mut st, &b("http://127.0.0.1:4321/?doc=2"), &bridge());
        assert_eq!(st, Doc::TokenFree);
        let u = finished(&mut st, &b("http://127.0.0.1:4321/?doc=2"), &bridge()).unwrap();
        assert_eq!(u.as_str(), "http://127.0.0.1:4321/#t=x");
    }
    #[test]
    fn the_restoration_never_copies_the_current_fragment_and_refuses_foreign_queries() {
        let mut st = Doc::None;
        let cur = b("http://127.0.0.1:4321/#other");
        committed(&mut st, &cur, &bridge());
        let u = finished(&mut st, &cur, &bridge()).unwrap();
        assert_eq!(u.as_str(), "http://127.0.0.1:4321/?doc=2#t=x");
        // a query other than the fixed marker is not a Chat route: nothing is restored or copied
        let odd = b("http://127.0.0.1:4321/?a=1&doc=2x#other");
        committed(&mut st, &odd, &bridge());
        assert_eq!(finished(&mut st, &odd, &bridge()), None);
    }
    #[test]
    fn the_restoration_differs_from_the_current_document_by_more_than_the_fragment() {
        for cur in ["http://127.0.0.1:4321/", "http://127.0.0.1:4321/?doc=2"] {
            let mut st = Doc::None;
            committed(&mut st, &b(cur), &bridge());
            let u = finished(&mut st, &b(cur), &bridge()).unwrap();
            assert_ne!(u.query(), b(cur).query());
        }
    }
    #[test]
    fn two_consecutive_reloads_each_get_a_fresh_route() {
        let mut st = Doc::None;
        let mut cur = b("http://127.0.0.1:4321/");
        let mut seen = vec![];
        for _ in 0..3 {
            committed(&mut st, &cur, &bridge());
            let u = finished(&mut st, &cur, &bridge()).unwrap();
            seen.push(u.query().map(str::to_owned));
            // the restored document commits with the fragment, the UI strips it, then a reload
            committed(&mut st, &u, &bridge());
            assert_eq!(finished(&mut st, &u, &bridge()), None);
            let mut stripped = u.clone();
            stripped.set_fragment(None);
            cur = stripped;
        }
        assert_eq!(
            seen,
            [Some("doc=2".to_owned()), None, Some("doc=2".to_owned())]
        );
    }
    #[test]
    fn duplicate_or_unpaired_finished_is_a_no_op() {
        let mut st = Doc::None;
        assert_eq!(
            finished(&mut st, &b("http://127.0.0.1:4321/"), &bridge()),
            None
        );
        committed(&mut st, &b("http://127.0.0.1:4321/"), &bridge());
        assert!(finished(&mut st, &b("http://127.0.0.1:4321/"), &bridge()).is_some());
        assert_eq!(
            finished(&mut st, &b("http://127.0.0.1:4321/"), &bridge()),
            None
        );
    }
    #[test]
    fn foreign_origin_is_never_restored() {
        for u in [
            "http://127.0.0.1:4322/",
            "http://localhost:4321/",
            "https://example.com/",
        ] {
            let mut st = Doc::None;
            committed(&mut st, &b(u), &bridge());
            assert_eq!(st, Doc::Foreign);
            assert_eq!(finished(&mut st, &b(u), &bridge()), None);
        }
    }
    #[test]
    fn a_finished_on_another_origin_after_a_token_free_commit_is_dropped() {
        let mut st = Doc::None;
        committed(&mut st, &b("http://127.0.0.1:4321/"), &bridge());
        assert_eq!(
            finished(&mut st, &b("https://example.com/"), &bridge()),
            None
        );
        assert_eq!(st, Doc::None);
    }
    #[test]
    fn a_reordered_started_replaces_an_unpaired_earlier_state() {
        let mut st = Doc::None;
        committed(&mut st, &b("http://127.0.0.1:4321/"), &bridge());
        committed(&mut st, &b("http://127.0.0.1:4321/#t=x"), &bridge());
        assert_eq!(
            finished(&mut st, &b("http://127.0.0.1:4321/"), &bridge()),
            None
        );
    }
    #[test]
    fn a_non_chat_bridge_document_is_never_restored() {
        let mut st = Doc::None;
        for path in ["/healthz", "/api/x", "/?other=1", "/?doc=2x", "/a/"] {
            let u = b(&format!("http://127.0.0.1:4321{path}"));
            committed(&mut st, &u, &bridge());
            assert_eq!(st, Doc::Foreign, "{path}");
            assert_eq!(finished(&mut st, &u, &bridge()), None, "{path}");
        }
    }
    #[test]
    fn the_route_is_read_from_the_finished_document_not_the_started_one() {
        let mut st = Doc::None;
        committed(&mut st, &b("http://127.0.0.1:4321/"), &bridge());
        // the finished document is on the alternate route: the restoration is the launch route
        let u = finished(&mut st, &b("http://127.0.0.1:4321/?doc=2"), &bridge()).unwrap();
        assert_eq!(u.query(), None);
        assert_ne!(
            u.as_str().split('#').next(),
            Some("http://127.0.0.1:4321/?doc=2")
        );
        // a Started chat document whose Finished is a non-chat path restores nothing
        committed(&mut st, &b("http://127.0.0.1:4321/"), &bridge());
        assert_eq!(
            finished(&mut st, &b("http://127.0.0.1:4321/healthz"), &bridge()),
            None
        );
        assert_eq!(st, Doc::None);
    }
}
