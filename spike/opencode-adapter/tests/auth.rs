use axum::{Router, body::Body, http::Request, middleware, routing::get};
use base64::{Engine, engine::general_purpose::STANDARD};
use opencode_adapter::auth::{Auth, guard};
use std::{fs, os::unix::fs::PermissionsExt, sync::Arc};
use tower::ServiceExt;

#[tokio::test]
async fn auth_boundaries() {
    let tmp = tempfile::tempdir().unwrap();
    fs::set_permissions(tmp.path(), fs::Permissions::from_mode(0o700)).unwrap();
    let secret = tmp.path().join("chela-s0/ui-password");
    let auth = Arc::new(Auth::create(tmp.path(), 4096).unwrap());
    assert_eq!(
        fs::metadata(&secret).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert!(Auth::create(tmp.path(), 4096).is_err());
    let basic = format!(
        "Basic {}",
        STANDARD.encode(format!("opencode:{}", fs::read_to_string(&secret).unwrap()))
    );
    let app = Router::new()
        .route("/api/event", get(|| async { "ok" }).post(|| async { "ok" }))
        .layer(middleware::from_fn_with_state(auth, guard));
    for (method, host, origin, credential, status) in [
        ("GET", "localhost:4096", "", "", 401),
        ("GET", "localhost:4096", "", "wrong", 401),
        ("GET", "example.net:4096", "", basic.as_str(), 421),
        (
            "POST",
            "localhost:4096",
            "https://example.net",
            basic.as_str(),
            403,
        ),
        (
            "POST",
            "127.0.0.1:4096",
            "http://localhost:3000",
            basic.as_str(),
            200,
        ),
        ("GET", "localhost:4096", "", basic.as_str(), 200),
    ] {
        let request = Request::builder()
            .uri("/api/event")
            .method(method)
            .header("host", host)
            .header("origin", origin)
            .header("authorization", credential)
            .body(Body::empty())
            .unwrap();
        assert_eq!(app.clone().oneshot(request).await.unwrap().status(), status);
    }
    drop(app);
    assert!(!secret.exists());
}
