//! Authenticated same-origin image responses. The launch token never travels in a URL.
use super::*;
use crate::prompt_files::Cache;
use axum::{extract::Path, http::header, routing::post};
use subtle::ConstantTimeEq;

const COOKIE: &str = "chela_picture";

struct Pictures {
    guard: Arc<Guard>,
    cache: Arc<Cache>,
    token: String,
}

pub(crate) fn router(guard: Arc<Guard>, cache: Arc<Cache>) -> std::io::Result<Router> {
    let token = crate::auth::new_token()?;
    Ok(Router::new()
        .route("/prompt-picture/session", post(session))
        .route("/prompt-picture/{id}", get(picture))
        .with_state(Arc::new(Pictures {
            guard,
            cache,
            token,
        })))
}

async fn session(State(state): State<Arc<Pictures>>, headers: HeaderMap) -> Response {
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "));
    let origin = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok());
    if !state.guard.same_origin(origin) || !state.guard.token_ok(token) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    // This listener is loopback HTTP, not HTTPS. HttpOnly prevents scripts from reading the
    // cookie; Strict and the narrow path prevent it accompanying unrelated navigations.
    no_store(
        (
            StatusCode::NO_CONTENT,
            [(
                header::SET_COOKIE,
                format!(
                    "{COOKIE}={}; Path=/prompt-picture/; HttpOnly; SameSite=Strict",
                    state.token
                ),
            )],
        )
            .into_response(),
    )
}

async fn picture(
    State(state): State<Arc<Pictures>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let token = headers
        .get(header::COOKIE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| {
            v.split(';')
                .find_map(|pair| pair.trim().strip_prefix("chela_picture="))
        });
    if !token.is_some_and(|token| bool::from(token.as_bytes().ct_eq(state.token.as_bytes()))) {
        return no_store(StatusCode::UNAUTHORIZED.into_response());
    }
    if !crate::prompt_file_protocol::hex_id(&id, 32) {
        return no_store(StatusCode::NOT_FOUND.into_response());
    }
    let result = tokio::task::spawn_blocking(move || state.cache.preview(&id)).await;
    no_store(match result {
        Ok(Some(image)) => ([(header::CONTENT_TYPE, image.mime)], image.bytes).into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    })
}

fn no_store(mut response: Response) -> Response {
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    response.headers_mut().insert(
        header::HeaderName::from_static("cross-origin-resource-policy"),
        header::HeaderValue::from_static("same-origin"),
    );
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn session_needs_the_launch_token_and_origin() {
        let tmp = tempfile::tempdir().unwrap();
        let state = Arc::new(Pictures {
            guard: Arc::new(Guard::new("token".into(), 42)),
            token: "preview-token".into(),
            cache: Arc::new(Cache::new(tmp.path().join("cache")).unwrap()),
        });
        let mut headers = HeaderMap::new();
        headers.insert(header::AUTHORIZATION, "Bearer token".parse().unwrap());
        assert_eq!(
            session(State(state.clone()), headers.clone())
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );
        headers.insert(header::ORIGIN, "http://127.0.0.1:42".parse().unwrap());
        let response = session(State(state.clone()), headers).await;
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        assert!(
            response.headers()[header::SET_COOKIE]
                .to_str()
                .unwrap()
                .contains("HttpOnly; SameSite=Strict")
        );
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(
            picture(State(state), Path("0".repeat(32)), HeaderMap::new())
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );
    }
}
