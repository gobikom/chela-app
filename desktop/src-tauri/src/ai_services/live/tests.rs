//! Loopback fakes only: no test reaches a real service, and every key is a made-up string. Tests
//! wait on channel events; the time limits are failure bounds (the two timeout rows lower the
//! limit on purpose, because the limit is what they exercise).
use super::*;
use std::io::Write;
use std::net::{SocketAddr, TcpListener};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::thread::JoinHandle;
use std::time::Instant;

const KEY: &str = "sk-test-SECRETVALUE-a1F4";
/// Far longer than any test needs: a failure bound, not a pause.
const BOUND: Duration = Duration::from_secs(20);

/// What the fake does with one connection.
enum Step {
    /// Write these bytes, then close.
    Answer(Vec<u8>),
    /// Like `Answer`, after this much simulated latency (the fake's own delay, not a test wait).
    Slow(Duration, Vec<u8>),
    /// Read the request, then close without a byte.
    Close,
    /// Close at once, before reading anything.
    Drop,
    /// Write these bytes, then say nothing until the test drops its sender.
    Stall(Vec<u8>, mpsc::Receiver<()>),
}

struct Fake {
    addr: SocketAddr,
    /// The head of each request, in order.
    heads: mpsc::Receiver<String>,
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl Fake {
    fn base(&self) -> Url {
        Url::parse(&format!("http://{}/v1", self.addr)).unwrap()
    }

    /// Stops the server, which interrupts any pending accept, read or stall, and returns every head
    /// it saw. Call it after the client has finished.
    fn finish(mut self) -> Vec<String> {
        self.stop.store(true, Ordering::SeqCst);
        self.thread.take().unwrap().join().unwrap();
        self.heads.try_iter().collect()
    }

    /// The next request head, with a failure bound.
    fn next_head(&self) -> String {
        self.heads.recv_timeout(BOUND).expect("a request head")
    }
}

impl Drop for Fake {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

/// How often the fake looks at its stop flag while it waits for a connection or a byte.
const POLL: Duration = Duration::from_millis(5);

fn serve(steps: Vec<Step>) -> Fake {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let addr = listener.local_addr().unwrap();
    let (tx, heads) = mpsc::channel();
    let stop = Arc::new(AtomicBool::new(false));
    let seen = stop.clone();
    let thread = std::thread::spawn(move || {
        for step in steps {
            let mut stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        if seen.load(Ordering::SeqCst) {
                            return;
                        }
                        std::thread::sleep(POLL);
                    }
                    Err(_) => return,
                }
            };
            stream.set_nonblocking(false).unwrap();
            stream.set_read_timeout(Some(POLL)).unwrap();
            if matches!(step, Step::Drop) {
                continue;
            }
            let mut head = Vec::new();
            let mut byte = [0u8; 1];
            while !head.ends_with(b"\r\n\r\n") {
                match stream.read(&mut byte) {
                    Ok(0) => break,
                    Ok(_) => head.push(byte[0]),
                    Err(e)
                        if matches!(
                            e.kind(),
                            std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                        ) =>
                    {
                        if seen.load(Ordering::SeqCst) {
                            return;
                        }
                    }
                    Err(_) => break,
                }
            }
            let _ = tx.send(String::from_utf8_lossy(&head).into_owned());
            match step {
                Step::Answer(bytes) => {
                    let _ = stream.write_all(&bytes);
                }
                Step::Slow(delay, bytes) => {
                    let end = Instant::now() + delay;
                    while Instant::now() < end && !seen.load(Ordering::SeqCst) {
                        std::thread::sleep(POLL);
                    }
                    let _ = stream.write_all(&bytes);
                }
                Step::Stall(bytes, release) => {
                    let _ = stream.write_all(&bytes);
                    let _ = stream.flush();
                    // Until the client gives up (the test drops the sender) or the fake stops.
                    while matches!(
                        release.recv_timeout(POLL),
                        Err(mpsc::RecvTimeoutError::Timeout)
                    ) && !seen.load(Ordering::SeqCst)
                    {}
                }
                Step::Close | Step::Drop => {}
            }
        }
    });
    Fake {
        addr,
        heads,
        stop,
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
 {"id":"null-tools","type":"chat","api":{"chat-completions":{}},"capabilities":{"tools":null}},
 {"id":"string-tools","type":"chat","api":{"chat-completions":{}},"capabilities":{"tools":{"supported":"true"}}},
 {"id":"-bad","type":"chat","api":{"chat-completions":{}}},
 {"id":"a b","type":"chat","api":{"chat-completions":{}}},
 {"id":5,"type":"chat","api":{"chat-completions":{}}},
 "not an object",
 {"id":"kimi-k3","type":"chat","api":{"chat-completions":{}},"capabilities":{"tools":{"supported":true}}},
 {"id":"deepseek-v4.1-flash","type":"chat","api":{"chat-completions":{}},"capabilities":{"tools":{"supported":true}},"name":"ignored"}
]}"#;

/// B8: only chat + chat-completions + tools-supported ids, prefixed, host order, each valid. The
/// first request has no key.
#[test]
fn a_200_gives_the_filtered_prefixed_ids_and_sends_no_key() {
    let fake = serve(vec![ok(MIXED)]);
    let ids = fetch_fake(&fake, || panic!("the key is not asked for on a 200")).unwrap();
    assert_eq!(ids, ["opencode/kimi-k3", "opencode/deepseek-v4.1-flash"]);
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
    assert_eq!(ids.len(), 2);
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

/// A valid list padded with spaces to `len` bytes.
fn padded(len: usize) -> Vec<u8> {
    let mut body = MIXED.as_bytes().to_vec();
    body.resize(len, b' ');
    body
}

/// B11: a valid body over the cap fails, whether or not the length is announced; exactly at the
/// cap is read.
#[test]
fn an_oversized_body_fails() {
    let big = padded(MAX_BODY as usize + 1);
    let fake = serve(vec![http("200 OK", "", &big)]);
    assert_eq!(fetch_fake(&fake, || None), Err(()));
    fake.finish();

    // No Content-Length: read until the server closes. Valid JSON, so only the cap refuses it.
    let mut bytes = b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n".to_vec();
    bytes.extend_from_slice(&big);
    let fake = serve(vec![Step::Answer(bytes)]);
    assert_eq!(fetch_fake(&fake, || None), Err(()));
    fake.finish();

    let fake = serve(vec![http("200 OK", "", &padded(MAX_BODY as usize))]);
    assert_eq!(fetch_fake(&fake, || None).unwrap().len(), 2);
    fake.finish();
}

/// An id that is the key, or holds it, is dropped before anything is kept or returned.
#[test]
fn an_id_that_reflects_the_key_is_dropped() {
    let body = format!(
        r#"{{"data":[
 {{"id":"{KEY}","type":"chat","api":{{"chat-completions":{{}}}},"capabilities":{{"tools":{{"supported":true}}}}}},
 {{"id":"pre-{KEY}-post","type":"chat","api":{{"chat-completions":{{}}}},"capabilities":{{"tools":{{"supported":true}}}}}},
 {{"id":"kimi-k3","type":"chat","api":{{"chat-completions":{{}}}},"capabilities":{{"tools":{{"supported":true}}}}}}
]}}"#
    );
    let fake = serve(vec![http("401 Unauthorized", "", b"{}"), ok(&body)]);
    assert_eq!(
        fetch_fake(&fake, key),
        Ok(vec!["opencode/kimi-k3".to_owned()])
    );
    fake.finish();
    // Only a list made of the key is a failure, not a list with the key left in it.
    let only = format!(
        r#"{{"data":[{{"id":"{KEY}","type":"chat","api":{{"chat-completions":{{}}}},"capabilities":{{"tools":{{"supported":true}}}}}}]}}"#
    );
    let fake = serve(vec![http("401 Unauthorized", "", b"{}"), ok(&only)]);
    assert_eq!(fetch_fake(&fake, key), Err(()));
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
        r#"{"data":[{"id":"x","type":"chat","api":{"chat-completions":{}}}]}"#,
    ] {
        let fake = serve(vec![ok(body)]);
        assert_eq!(fetch_fake(&fake, || None), Err(()), "{body}");
        fake.finish();
    }
}

/// B13: a server that closes without answering, or drops the connection, fails.
#[test]
fn a_server_that_closes_or_drops_the_connection_fails() {
    for step in [Step::Close, Step::Drop] {
        let fake = serve(vec![step]);
        assert_eq!(fetch_fake(&fake, || None), Err(()));
        fake.finish();
    }
}

/// B13: the limit stops a server that announces a body and then stalls.
#[test]
fn a_body_that_stalls_hits_the_limit() {
    let (hold, release) = mpsc::channel::<()>();
    let head = b"HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\n{\"data\":".to_vec();
    let fake = serve(vec![Step::Stall(head, release)]);
    assert_eq!(
        fetch_within(&fake.base(), Duration::from_millis(400), || None),
        Err(())
    );
    drop(hold);
    fake.finish();
}

/// One limit covers both requests and the body read: the first answer takes 600 ms, the keyed
/// retry's body then stalls, and the call still ends at about the one limit (1 s), not 1.6 s.
#[test]
fn the_limit_is_shared_by_the_retry_and_the_body() {
    let (hold, release) = mpsc::channel::<()>();
    let head = b"HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\n{\"data\":".to_vec();
    let fake = serve(vec![
        Step::Slow(
            Duration::from_millis(600),
            b"HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n".to_vec(),
        ),
        Step::Stall(head, release),
    ]);
    let started = Instant::now();
    assert_eq!(
        fetch_within(&fake.base(), Duration::from_millis(1000), key),
        Err(())
    );
    let took = started.elapsed();
    assert!(took < Duration::from_millis(1400), "{took:?}");
    assert!(fake.next_head().starts_with("GET "));
    drop(hold);
    assert_eq!(fake.finish().len(), 1);
}

/// Plain http goes only to loopback addresses: a name that does not resolve to loopback, and a
/// non-loopback address, are refused before anything is sent.
#[test]
fn plain_http_is_loopback_only() {
    for base in ["http://localhost.invalid/v1", "http://192.0.2.1/v1"] {
        let url = Url::parse(base).unwrap();
        assert_eq!(fetch_within(&url, BOUND, key), Err(()), "{base}");
    }
    // `localhost` itself still works, resolved to loopback only.
    let fake = serve(vec![ok(MIXED)]);
    let port = fake.addr.port();
    let url = Url::parse(&format!("http://localhost:{port}/v1")).unwrap();
    assert_eq!(fetch_within(&url, BOUND, || None).unwrap().len(), 2);
    fake.finish();
}

/// The gate: the fetch starts only if a usable key is there when the miss starts.
#[test]
fn no_usable_key_means_no_request() {
    // Removed after the page asked: the closure that reads it now finds nothing.
    let fake = serve(vec![ok(MIXED)]);
    let cache = Cache::default();
    assert_eq!(list_in(&cache, &fake.base(), || None), Err(()));
    assert!(fake.finish().is_empty());
    // A blank or unusable environment value is no key, by `ApiKey::parse`'s rule.
    for blank in [Some(""), Some("   "), Some("\t\n"), Some("a b"), None] {
        assert!(env_key(blank).is_none(), "{blank:?}");
    }
    assert_eq!(
        env_key(Some("  sk-test-x1  ")).unwrap().expose(),
        "sk-test-x1"
    );
    // With a usable key, the miss fetches (keyless first).
    let fake = serve(vec![ok(MIXED)]);
    let cache = Cache::default();
    assert_eq!(list_in(&cache, &fake.base(), key).unwrap().len(), 2);
    assert_eq!(fake.finish().len(), 1);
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
    let cache = Cache::default();
    let a = Url::parse("https://a.test/v1").unwrap();
    let b = Url::parse("https://b.test/v1").unwrap();
    let mut calls = 0;
    let mut run = |result: Result<Vec<String>, ()>, base: &Url| {
        cache.get(base, || {
            calls += 1;
            result
        })
    };
    assert_eq!(run(Err(()), &a), Err(()));
    assert_eq!(
        run(Ok(vec!["opencode/x".into()]), &a),
        Ok(vec!["opencode/x".to_owned()])
    );
    assert_eq!(
        run(Ok(vec!["opencode/never".into()]), &a),
        Ok(vec!["opencode/x".to_owned()])
    );
    assert_eq!(
        run(Ok(vec!["opencode/y".into()]), &b),
        Ok(vec!["opencode/y".to_owned()])
    );
    assert_eq!(calls, 3);
}

/// Overlapping callers share the one fetch in flight, a failure too, and a later call retries.
#[test]
fn overlapping_calls_share_one_fetch_and_its_failure() {
    let cache = Cache::default();
    let (joined_tx, joined) = mpsc::channel();
    *cache.joined.lock().unwrap() = Some(joined_tx);
    let base = Url::parse("https://a.test/v1").unwrap();
    let (started_tx, started) = mpsc::channel::<()>();
    let (release_tx, release) = mpsc::channel::<()>();
    let release = Mutex::new(release);
    let extra_fetches = std::sync::atomic::AtomicUsize::new(0);
    std::thread::scope(|scope| {
        let leader = scope.spawn(|| {
            cache.get(&base, || {
                started_tx.send(()).unwrap();
                release.lock().unwrap().recv_timeout(BOUND).unwrap();
                Err(())
            })
        });
        started.recv_timeout(BOUND).unwrap();
        let followers: Vec<_> = (0..3)
            .map(|_| {
                scope.spawn(|| {
                    cache.get(&base, || {
                        extra_fetches.fetch_add(1, Ordering::SeqCst);
                        Ok(vec!["opencode/x".into()])
                    })
                })
            })
            .collect();
        for _ in 0..3 {
            joined.recv_timeout(BOUND).unwrap();
        }
        release_tx.send(()).unwrap();
        assert_eq!(leader.join().unwrap(), Err(()));
        for follower in followers {
            assert_eq!(follower.join().unwrap(), Err(()));
        }
    });
    assert_eq!(extra_fetches.load(Ordering::SeqCst), 0);
    // The failure was not kept: the next call fetches.
    assert_eq!(
        cache.get(&base, || Ok(vec!["opencode/x".into()])),
        Ok(vec!["opencode/x".to_owned()])
    );
}

/// A fetch that panics ends its flight: nobody is left waiting, and the next call fetches.
#[test]
fn a_panicking_fetch_does_not_strand_the_cache() {
    let cache = Cache::default();
    let base = Url::parse("https://a.test/v1").unwrap();
    let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = cache.get(&base, || panic!("boom"));
    }));
    assert!(panicked.is_err());
    assert_eq!(
        cache.get(&base, || Ok(vec!["opencode/x".into()])),
        Ok(vec!["opencode/x".to_owned()])
    );
}

/// `parse` keeps at most the cap.
#[test]
fn the_list_is_capped() {
    let entries: Vec<String> = (0..MAX_LISTED + 20)
        .map(|n| format!(r#"{{"id":"m{n}","type":"chat","api":{{"chat-completions":{{}}}},"capabilities":{{"tools":{{"supported":true}}}}}}"#))
        .collect();
    let body = format!(r#"{{"data":[{}]}}"#, entries.join(","));
    assert_eq!(parse(body.as_bytes(), None).unwrap().len(), MAX_LISTED);
}
