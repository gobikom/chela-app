//! #231: every response of both servers (CLI `server::router`, desktop `TaskServer::bind`)
//! carries the CSP for the bundled UI plus `nosniff` and `no-referrer`.
#![cfg(unix)]
mod support;
use chela_bridge::{app::TaskServer, server::INLINE_STYLE_HASH};
use support::{RECORD, get_full, rig_full};

fn header<'a>(headers: &'a [(String, String)], name: &str) -> Vec<&'a str> {
    headers
        .iter()
        .filter(|(n, _)| n == name)
        .map(|(_, v)| v.as_str())
        .collect()
}

fn ui_dir() -> tempfile::TempDir {
    let ui = tempfile::tempdir().unwrap();
    std::fs::write(ui.path().join("index.html"), "<h1>ui</h1>").unwrap();
    std::fs::create_dir(ui.path().join("assets")).unwrap();
    std::fs::write(ui.path().join("assets/app.js"), "export {};").unwrap();
    ui
}

/// The exact policy, so a loosened directive fails here and not only in review. The style
/// hash has one source (`INLINE_STYLE_HASH`, itself checked against `ui/index.html`).
fn expected_csp(port: u16) -> String {
    format!(
        "default-src 'none'; script-src 'self'; style-src 'self' {INLINE_STYLE_HASH}; \
         font-src 'self'; img-src 'self'; \
         connect-src 'self' ws://127.0.0.1:{port} ws://localhost:{port} ipc:; \
         base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
    )
}

/// `health` is `/healthz` with no task: 200 for the CLI bridge, 503 for an idle task server.
async fn assert_secured(port: u16, health: u16) {
    let good = format!("127.0.0.1:{port}");
    let bad = format!("evil.test:{port}");
    let cases = [
        ("/", good.as_str(), 200),
        ("/index.html", &good, 200),
        ("/assets/app.js", &good, 200),
        ("/missing.js", &good, 404),
        ("/healthz", &good, health),
        ("/", &bad, 421),
    ];
    for (path, host, want) in cases {
        let (code, headers, _) = get_full(port, path, host).await;
        assert_eq!(code, want, "{path} host={host}");
        assert_eq!(
            header(&headers, "content-security-policy"),
            [expected_csp(port)],
            "{path} host={host}"
        );
        assert_eq!(header(&headers, "x-content-type-options"), ["nosniff"]);
        assert_eq!(header(&headers, "referrer-policy"), ["no-referrer"]);
    }
    let (_, headers, body) = get_full(port, "/", &good).await;
    assert_eq!(body, "<h1>ui</h1>");
    assert_eq!(
        header(&headers, "content-type"),
        ["text/html"],
        "index served"
    );
}

#[tokio::test]
async fn cli_server_sends_the_security_headers_on_every_response() {
    let ui = ui_dir();
    let rig = rig_full(
        RECORD,
        chela_bridge::wire::WRITE_TIMEOUT,
        Some(ui.path().into()),
    )
    .await;
    assert_secured(rig.port, 200).await;
}

#[tokio::test]
async fn desktop_task_server_sends_the_security_headers_on_every_response() {
    let ui = ui_dir();
    let (server, _management) = TaskServer::bind(ui.path().to_owned()).unwrap();
    assert_secured(server.port(), 503).await;
}
