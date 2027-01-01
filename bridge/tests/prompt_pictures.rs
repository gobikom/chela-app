//! Exercise preview authorization and byte serving through the mounted desktop listener.
#![cfg(unix)]

mod support;

use chela_bridge::{
    app::{Config, TaskServer},
    folder::TaskStart,
    prompt_files::Cache,
};
use futures_util::StreamExt;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{fs, path::Path, sync::Arc, time::Duration};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::time::timeout;
use tokio_tungstenite::{
    connect_async,
    tungstenite::{Message, client::IntoClientRequest},
};

const GIF: &[u8] = b"GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff\x2c\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02\x44\x01\x00\x3b";

struct Response {
    status: u16,
    headers: String,
    bytes: Vec<u8>,
}

impl Response {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .lines()
            .filter_map(|line| line.split_once(':'))
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.trim())
    }
}

async fn request(port: u16, method: &str, path: &str, host: &str, headers: &str) -> Response {
    let response = tokio::time::timeout(Duration::from_secs(5), async {
        let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        socket.write_all(format!("{method} {path} HTTP/1.1\r\nHost: {host}\r\nContent-Length: 0\r\nConnection: close\r\n{headers}\r\n").as_bytes()).await.unwrap();
        let mut response = Vec::new();
        socket.read_to_end(&mut response).await.unwrap();
        response
    }).await.expect("preview listener timed out");
    let boundary = response.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
    let headers = std::str::from_utf8(&response[..boundary])
        .unwrap()
        .to_owned();
    let status = headers
        .split_ascii_whitespace()
        .nth(1)
        .unwrap()
        .parse()
        .unwrap();
    Response {
        status,
        headers,
        bytes: response[boundary + 4..].to_vec(),
    }
}

#[tokio::test]
async fn preview_is_authenticated_private_and_revoked_with_its_scope() {
    let root = tempfile::tempdir().unwrap();
    let cache = Arc::new(Cache::new(root.path().join("cache")).unwrap());
    let scope = "draft:00000000000000000000000000000001";
    let image = cache.add(scope, "test.gif", GIF, true).unwrap();
    let path = format!("/prompt-picture/{}", image.id);
    let text = cache
        .add(scope, "text.txt", b"never a preview", false)
        .unwrap();
    let ui = root.path().join("ui");
    fs::create_dir(&ui).unwrap();
    let (server, _management) =
        TaskServer::bind_with_prompt_files(ui, Some(cache.clone())).unwrap();
    let port = server.port();
    let host = format!("127.0.0.1:{port}");
    let session = "/prompt-picture/session";
    let token = server.url().split_once("#t=").unwrap().1;

    for (host, headers, code) in [
        (
            host.as_str(),
            format!("Authorization: Bearer {token}\r\n"),
            401,
        ),
        (
            host.as_str(),
            format!("Origin: https://example.test\r\nAuthorization: Bearer {token}\r\n"),
            401,
        ),
        (
            host.as_str(),
            format!("Origin: http://{host}\r\nAuthorization: Bearer invalid\r\n"),
            401,
        ),
        (
            "example.test",
            format!("Origin: http://{host}\r\nAuthorization: Bearer {token}\r\n"),
            421,
        ),
    ] {
        let refused = request(port, "POST", session, host, &headers).await;
        assert_eq!(refused.status, code);
        assert!(refused.header("set-cookie").is_none());
    }
    let missing_cookie = request(port, "GET", &path, &host, "").await;
    assert_eq!(missing_cookie.status, 401);
    assert!(missing_cookie.bytes.is_empty());
    let auth = request(
        port,
        "POST",
        session,
        &host,
        &format!("Origin: http://{host}\r\nAuthorization: Bearer {token}\r\n"),
    )
    .await;
    assert_eq!(auth.status, 204);
    let cookie = auth.header("set-cookie").unwrap();
    assert!(cookie.contains("Path=/prompt-picture/; HttpOnly; SameSite=Strict"));
    assert!(!cookie.contains(token));
    let headers = format!("Cookie: {}\r\n", cookie.split(';').next().unwrap());
    let response = request(port, "GET", &path, &host, &headers).await;
    assert_eq!(response.status, 200);
    assert_eq!(response.header("content-type"), Some("image/gif"));
    assert_eq!(response.header("cache-control"), Some("no-store"));
    assert_eq!(
        response.header("cross-origin-resource-policy"),
        Some("same-origin")
    );
    assert_eq!(response.header("x-content-type-options"), Some("nosniff"));
    assert_eq!(response.bytes, GIF);

    let text = request(
        port,
        "GET",
        &format!("/prompt-picture/{}", text.id),
        &host,
        &headers,
    )
    .await;
    assert_eq!(text.status, 404);
    cache.drop_scope(scope);
    let gone = request(port, "GET", &path, &host, &headers).await;
    assert_eq!(gone.status, 404);
    assert!(gone.bytes.is_empty());
    server.shutdown().await;
}

const WAIT: Duration = Duration::from_secs(15);
const SCOPE: &str = "task:0000000000000001";
const PROMPT_ID: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

#[tokio::test]
async fn picture_cache_reference_reaches_chela_and_refusal_returns_to_the_prompt() {
    let dir = tempfile::tempdir().unwrap();
    let work = dir.path().join("work");
    fs::create_dir(&work).unwrap();
    let record = dir.path().join("prompt.json");
    let chela = dir.path().join("fake-chela");
    support::write_script(
        &chela,
        &format!(
            r#"#!/bin/sh
if [ "$1" = doctor ]; then printf '%s\n' '{{"prompt_files":true}}'; exit 0; fi
read -r _init
read -r _probe
printf '%s\n' '{{"type":"process_start","seq":0,"version":"1.50.0","pictures":true,"sandbox":"workspace-write"}}'
printf '%s\n' '{{"type":"input_ack","input_id":"probe-0","status":"rejected","reason":"no_turn_running"}}'
while IFS= read -r line; do
    case "$line" in
      *'"type":"prompt"'*)
        printf '%s\n' "$line" > '{record}'
        printf '%s\n' '{{"type":"error","code":"prompt_file_refused","fatal":false,"message":"file 1/1 refused: prompt_file.secret_content"}}'
        ;;
    esac
done
"#,
            record = record.display()
        ),
    );

    let cache_root = dir.path().join("picture-cache");
    let cache = Arc::new(Cache::new(&cache_root).unwrap());
    let staged = cache.add(SCOPE, "diagram.gif", GIF, true).unwrap();
    let (server, _management) =
        TaskServer::bind_with_prompt_files(work.clone(), Some(cache)).unwrap();
    let (startup, pending) = server
        .prepare(
            &Config {
                chela,
                cwd: work.canonicalize().unwrap(),
                model: "m1".into(),
                port: 0,
                ui_dir: None,
                launch_env: None,
            },
            TaskStart::default(),
        )
        .unwrap();
    let ready = timeout(WAIT, pending.ready()).await.unwrap().unwrap();
    let driver = server.attach(1, false, startup, ready).unwrap();

    let port = server.port();
    let token = server.url().rsplit_once("#t=").unwrap().1;
    let mut request = format!("ws://127.0.0.1:{port}/task/0000000000000001/ws")
        .into_client_request()
        .unwrap();
    request.headers_mut().insert(
        "origin",
        format!("http://127.0.0.1:{port}").parse().unwrap(),
    );
    request.headers_mut().insert(
        "sec-websocket-protocol",
        format!("chela.v1.{token}").parse().unwrap(),
    );
    let (mut socket, _) = timeout(WAIT, connect_async(request))
        .await
        .unwrap()
        .unwrap();
    support::send(
        &mut socket,
        &json!({
            "type": "managed_prompt", "id": 1, "prompt_id": PROMPT_ID,
            "text": "Explain the diagram", "file_ids": [staged.id],
        })
        .to_string(),
    )
    .await;
    let refused = timeout(WAIT, async {
        while let Some(frame) = socket.next().await {
            if let Message::Text(text) = frame.unwrap() {
                let event: Value = serde_json::from_str(&text).unwrap();
                if event["type"] == "prompt_file_refused" {
                    return event;
                }
            }
        }
        panic!("socket closed before chela's refusal");
    })
    .await
    .unwrap();
    assert_eq!(
        refused,
        json!({
            "type": "prompt_file_refused", "prompt_id": PROMPT_ID,
            "rule": "secret_content", "index": 0,
        })
    );

    let prompt: Value = serde_json::from_slice(&fs::read(&record).unwrap()).unwrap();
    assert_eq!(prompt["type"], "prompt");
    assert_eq!(prompt["text"], "Explain the diagram");
    assert!(prompt.get("file_ids").is_none());
    let files = prompt["files"].as_array().unwrap();
    assert_eq!(files.len(), 1);
    assert_eq!(files[0]["name"], "diagram.gif");
    assert_eq!(files[0]["sha256"], format!("{:x}", Sha256::digest(GIF)));
    let path = Path::new(files[0]["path"].as_str().unwrap());
    assert_eq!(path.parent().unwrap(), cache_root.canonicalize().unwrap());
    assert_eq!(fs::read(path).unwrap(), GIF);

    drop(socket);
    driver.stop().await;
    server.shutdown().await;
}
