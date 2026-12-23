//! Loopback fakes only: no test reaches a real service, and every key is a made-up string. Tests
//! wait on channel events; the time limits are failure bounds (the two timeout rows lower the
//! limit on purpose, because the limit is what they exercise).
use super::*;
use std::io::Write;
use std::net::{SocketAddr, TcpListener};
use std::sync::mpsc;
use std::thread::JoinHandle;

const KEY: &str = "sk-test-SECRETVALUE-a1F4";
/// Far longer than any test needs: a failure bound, not a pause.
const BOUND: Duration = Duration::from_secs(20);

/// What the fake does with one connection.
enum Step {
    /// Write these bytes, then close.
    Answer(Vec<u8>),
    /// Close at once without a byte.
    Close,
    /// Accept and say nothing until the test drops its sender.
    Hold(mpsc::Receiver<()>),
}

struct Fake {
    addr: SocketAddr,
    /// The head of each request, in order.
    heads: mpsc::Receiver<String>,
    thread: Option<JoinHandle<()>>,
}

impl Fake {
    fn base(&self) -> Url {
        Url::parse(&format!("http://{}/v1", self.addr)).unwrap()
    }

    /// Waits for the server to finish all its steps, then returns every head it saw.
    fn finish(mut self) -> Vec<String> {
        self.thread.take().unwrap().join().unwrap();
        self.heads.try_iter().collect()
    }
}

fn serve(steps: Vec<Step>) -> Fake {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let (tx, heads) = mpsc::channel();
    let thread = std::thread::spawn(move || {
        for step in steps {
            let Ok((mut stream, _)) = listener.accept() else {
                return;
            };
            let mut head = Vec::new();
            let mut byte = [0u8; 1];
            while !head.ends_with(b"\r\n\r\n") {
                if stream.read(&mut byte).unwrap_or(0) == 0 {
                    break;
                }
                head.push(byte[0]);
            }
            let _ = tx.send(String::from_utf8_lossy(&head).into_owned());
            match step {
                Step::Answer(bytes) => {
                    let _ = stream.write_all(&bytes);
                }
                Step::Close => {}
                Step::Hold(release) => {
                    let _ = release.recv();
                }
            }
        }
    });
    Fake {
        addr,
        heads,
        thread: Some(thread),
    }
}

fn http(status: &str, extra: &str, body: &[u8]) -> Step {
    let mut bytes = format!(
        "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: {}\r\n{extra}\r\n",
        body.len()
    )
    .into_bytes();
    bytes.extend_from_slice(body);
    Step::Answer(bytes)
}

fn ok(body: &str) -> Step {
    http(
        "200 OK",
        "Content-Type: application/json\r\n",
        body.as_bytes(),
    )
}

fn key() -> Option<ApiKey> {
    ApiKey::parse(KEY).ok()
}

fn fetch_fake(fake: &Fake, key: impl FnOnce() -> Option<ApiKey>) -> Result<Vec<String>, ()> {
    fetch_within(&fake.base(), BOUND, key)
}

const MIXED: &str = r#"{"object":"list","data":[
 {"id":"kimi-k3","type":"chat","api":{"chat-completions":{}},"capabilities":{"tools":{"supported":true}}},
 {"id":"gpt-5.5","type":"chat","api":{"responses":{}}},
 {"id":"embed-1","type":"embedding","api":{"chat-completions":{}}},
 {"id":"no-tools","type":"chat","api":{"chat-completions":{}},"capabilities":{"tools":{"supported":false}}},
 {"id":"unknown-caps","type":"chat","api":{"chat-completions":{}}},
 {"id":"-bad","type":"chat","api":{"chat-completions":{}}},
 {"id":"a b","type":"chat","api":{"chat-completions":{}}},
 {"id":5,"type":"chat","api":{"chat-completions":{}}},
 "not an object",
 {"id":"kimi-k3","type":"chat","api":{"chat-completions":{}}},
 {"id":"deepseek-v4.1-flash","type":"chat","api":{"chat-completions":{}},"name":"ignored"}
]}"#;

/// B8: only chat + chat-completions + tools-not-refused ids, prefixed, host order, each valid. The
/// first request has no key.
#[test]
fn a_200_gives_the_filtered_prefixed_ids_and_sends_no_key() {
    let fake = serve(vec![ok(MIXED)]);
    let ids = fetch_fake(&fake, || panic!("the key is not asked for on a 200")).unwrap();
    assert_eq!(
        ids,
        [
            "opencode/kimi-k3",
            "opencode/unknown-caps",
            "opencode/deepseek-v4.1-flash"
        ]
    );
    let heads = fake.finish();
    assert_eq!(heads.len(), 1);
    let lower = heads[0].to_ascii_lowercase();
    assert!(lower.starts_with("get /v1/models http/1.1"), "{lower}");
    assert!(!lower.contains("authorization"), "{lower}");
    assert!(!lower.contains("sk-test"), "{lower}");
}

/// B9: a 401 then the key: exactly two requests to the same path, the second with the bearer.
#[test]
fn a_401_is_retried_once_with_the_key_on_the_same_url() {
    let fake = serve(vec![http("401 Unauthorized", "", b"{}"), ok(MIXED)]);
    let ids = fetch_fake(&fake, key).unwrap();
    assert_eq!(ids.len(), 3);
    let heads = fake.finish();
    assert_eq!(heads.len(), 2);
    let first = heads[0].to_ascii_lowercase();
    let second = heads[1].to_ascii_lowercase();
    assert!(!first.contains("authorization"), "{first}");
    assert!(second.contains(&format!(
        "authorization: bearer {}",
        KEY.to_ascii_lowercase()
    )));
    assert_eq!(
        first.lines().next(),
        second.lines().next(),
        "same method and path"
    );
}

/// B9: a 401 with no key is one request and a failure; a 401 again after the key is a failure
/// with no third request.
#[test]
fn a_401_without_a_key_or_after_the_key_fails() {
    let fake = serve(vec![http("401 Unauthorized", "", b"{}")]);
    assert_eq!(fetch_fake(&fake, || None), Err(()));
    assert_eq!(fake.finish().len(), 1);

    let fake = serve(vec![
        http("401 Unauthorized", "", b"{}"),
        http("401 Unauthorized", "", b"{}"),
    ]);
    assert_eq!(fetch_fake(&fake, key), Err(()));
    assert_eq!(fake.finish().len(), 2);
}

/// Other statuses are failures and never ask for the key.
#[test]
fn other_statuses_fail_without_the_key() {
    for status in ["403 Forbidden", "404 Not Found", "500 Server Error"] {
        let fake = serve(vec![http(status, "", MIXED.as_bytes())]);
        assert_eq!(fetch_fake(&fake, || panic!("no key for {status}")), Err(()));
        assert_eq!(fake.finish().len(), 1);
    }
}

/// B10: a redirect is not followed, and nothing is sent to its target (not even the key).
#[test]
fn a_redirect_is_not_followed() {
    let target = TcpListener::bind("127.0.0.1:0").unwrap();
    target.set_nonblocking(true).unwrap();
    let location = format!(
        "Location: http://{}/v1/models\r\n",
        target.local_addr().unwrap()
    );
    for status in ["302 Found", "307 Temporary Redirect"] {
        let fake = serve(vec![http(status, &location, b"")]);
        assert_eq!(fetch_fake(&fake, key), Err(()));
        assert_eq!(fake.finish().len(), 1);
        assert_eq!(
            target.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock,
            "{status}: a connection reached the redirect target"
        );
    }
    // The same after a 401: the keyed retry is not followed either.
    let fake = serve(vec![
        http("401 Unauthorized", "", b"{}"),
        http("302 Found", &location, b""),
    ]);
    assert_eq!(fetch_fake(&fake, key), Err(()));
    assert_eq!(fake.finish().len(), 2);
    assert_eq!(
        target.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
}

/// B11: a body over the cap fails, whether or not the length is announced.
#[test]
fn an_oversized_body_fails() {
    let big = vec![b' '; MAX_BODY as usize + 1];
    let fake = serve(vec![http("200 OK", "", &big)]);
    assert_eq!(fetch_fake(&fake, || None), Err(()));
    fake.finish();

    // No Content-Length: read until the server closes.
    let mut bytes = b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n".to_vec();
    bytes.extend_from_slice(&big);
    let fake = serve(vec![Step::Answer(bytes)]);
    assert_eq!(fetch_fake(&fake, || None), Err(()));
    fake.finish();

    // Exactly at the cap is read and parsed.
    let mut at_cap = MIXED.as_bytes().to_vec();
    at_cap.resize(MAX_BODY as usize, b' ');
    let fake = serve(vec![http("200 OK", "", &at_cap)]);
    assert_eq!(fetch_fake(&fake, || None).unwrap().len(), 3);
    fake.finish();
}

/// B12: malformed or empty answers fail.
#[test]
fn malformed_answers_fail() {
    for body in [
        "not json",
        "",
        r#"{"data":[{"id":5}]}"#,
        r#"{"data":[]}"#,
        r#"{"data":"x"}"#,
        r#"{"other":[]}"#,
        r#"[]"#,
        r#"{"data":[{"id":"gpt-5.5","type":"chat","api":{"responses":{}}}]}"#,
    ] {
        let fake = serve(vec![ok(body)]);
        assert_eq!(fetch_fake(&fake, || None), Err(()), "{body}");
        fake.finish();
    }
}

/// B13: a server that closes, one that never answers, and a port nobody listens on all fail.
#[test]
fn a_server_that_closes_stalls_or_is_absent_fails() {
    let fake = serve(vec![Step::Close]);
    assert_eq!(fetch_fake(&fake, || None), Err(()));
    fake.finish();

    // Stalls: the limit is what is tested, so it is short here. The release channel ends the fake.
    let (hold, release) = mpsc::channel::<()>();
    let fake = serve(vec![Step::Hold(release)]);
    assert_eq!(
        fetch_within(&fake.base(), Duration::from_millis(300), || None),
        Err(())
    );
    drop(hold);
    fake.finish();

    let gone = {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.local_addr().unwrap()
    };
    let base = Url::parse(&format!("http://{gone}/v1")).unwrap();
    assert_eq!(fetch_within(&base, BOUND, || None), Err(()));
}

/// B16: the base URL is checked the way chela checks it.
#[test]
fn the_base_url_follows_chelas_rule() {
    let os = |s: &str| Some(std::ffi::OsString::from(s));
    assert_eq!(resolve(None).unwrap().as_str(), DEFAULT_BASE);
    assert_eq!(resolve(os("")).unwrap().as_str(), DEFAULT_BASE);
    assert_eq!(resolve(os("  \t")).unwrap().as_str(), DEFAULT_BASE);
    assert_eq!(
        resolve(os(" https://opencode.ai/inference/go/v1 "))
            .unwrap()
            .as_str(),
        "https://opencode.ai/inference/go/v1"
    );
    for good in [
        "http://127.0.0.1:9/v1",
        "http://localhost:9/v1",
        "http://[::1]:9/v1",
        "https://example.test/v1",
    ] {
        assert!(resolve(os(good)).is_ok(), "{good}");
    }
    for bad in [
        "http://evil.example/v1",
        "http://localhost.example.com/v1",
        "https://u:p@opencode.ai/v1",
        "https://u@opencode.ai/v1",
        "ftp://opencode.ai/v1",
        "file:///etc/passwd",
        "opencode.ai/v1",
        "garbage",
        "https://",
    ] {
        assert!(resolve(os(bad)).is_err(), "{bad}");
    }
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStringExt;
        assert!(resolve(Some(std::ffi::OsString::from_vec(vec![0xff, 0xfe]))).is_err());
    }
}

#[test]
fn the_models_url_is_the_base_plus_models() {
    let join = |s: &str| models_url(&Url::parse(s).unwrap()).unwrap().to_string();
    assert_eq!(join("https://h.test/v1"), "https://h.test/v1/models");
    assert_eq!(join("https://h.test/v1/"), "https://h.test/v1/models");
    assert_eq!(join("https://h.test"), "https://h.test/models");
    assert_eq!(join("https://h.test/v1?x=1#f"), "https://h.test/v1/models");
}

/// The key comes from the saved key first, then the host's environment is not needed here.
#[test]
fn the_retry_key_is_the_saved_one() {
    let store = crate::keys::tests::MemoryStore::default();
    store
        .set(KeyProvider::Opencode, &ApiKey::parse(KEY).unwrap())
        .unwrap();
    assert_eq!(key_for_retry(&store).unwrap().expose(), KEY);
}

/// A list is fetched once per base and kept; a failure is not kept; another base fetches again.
#[test]
fn the_cache_fetches_once_per_base_and_never_keeps_a_failure() {
    let cache = Cache(Mutex::new(None));
    let a = Url::parse("https://a.test/v1").unwrap();
    let b = Url::parse("https://b.test/v1").unwrap();
    let mut calls = 0;
    assert_eq!(
        cache.get(&a, || {
            calls += 1;
            Err(())
        }),
        Err(())
    );
    assert_eq!(
        cache.get(&a, || {
            calls += 1;
            Ok(vec!["opencode/x".into()])
        }),
        Ok(vec!["opencode/x".to_owned()])
    );
    assert_eq!(
        cache.get(&a, || {
            calls += 1;
            Ok(vec!["opencode/never".into()])
        }),
        Ok(vec!["opencode/x".to_owned()])
    );
    assert_eq!(calls, 2);
    assert_eq!(
        cache.get(&b, || {
            calls += 1;
            Ok(vec!["opencode/y".into()])
        }),
        Ok(vec!["opencode/y".to_owned()])
    );
    assert_eq!(calls, 3);
}

/// `parse` keeps at most the cap.
#[test]
fn the_list_is_capped() {
    let entries: Vec<String> = (0..MAX_LISTED + 20)
        .map(|n| format!(r#"{{"id":"m{n}","type":"chat","api":{{"chat-completions":{{}}}}}}"#))
        .collect();
    let body = format!(r#"{{"data":[{}]}}"#, entries.join(","));
    assert_eq!(parse(body.as_bytes()).unwrap().len(), MAX_LISTED);
}
