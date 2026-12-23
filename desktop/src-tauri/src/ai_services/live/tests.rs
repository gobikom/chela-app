//! Loopback fakes only: no test reaches a real service. Tests wait on channel events; the bounds
//! below are failure bounds, never a pause, and no test asserts an elapsed time. A server or worker
//! thread is joined only after it has reported completion within a bound: on a missed bound the test
//! fails and leaks the thread rather than hang.
use super::*;
use std::io::Write;
use std::net::TcpListener;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc;
use std::thread::JoinHandle;

/// Failure bound for every wait.
const BOUND: Duration = Duration::from_secs(20);
/// The fake gives up on a socket write after this, so a client that stopped reading cannot hold it.
const WRITE_BOUND: Duration = Duration::from_secs(5);
/// How often the fake looks at its stop flag while it waits for a connection or a byte.
const POLL: Duration = Duration::from_millis(5);

/// What the fake does with one connection.
enum Step {
    /// Write these bytes, then close.
    Answer(Vec<u8>),
    /// Read the request, then close without a byte.
    Close,
    /// Close at once, before reading anything.
    Drop,
    /// Write these bytes, then keep the connection open until the test drops its sender.
    Hold(Vec<u8>, mpsc::Receiver<()>),
}

struct Fake {
    addr: SocketAddr,
    /// The head of each request, in order.
    heads: mpsc::Receiver<String>,
    /// Told once when the server thread is about to return.
    exited: mpsc::Receiver<()>,
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl Fake {
    fn base(&self) -> Url {
        Url::parse(&format!("http://{}/v1", self.addr)).unwrap()
    }

    /// Stops the server (which interrupts any pending accept, read or hold), waits for it to say it
    /// has exited, and returns every request head. Panics without joining if it never does.
    fn finish(mut self) -> Vec<String> {
        self.stop.store(true, Ordering::SeqCst);
        self.exited
            .recv_timeout(BOUND)
            .expect("the fake server did not exit");
        self.thread.take().unwrap().join().unwrap();
        self.heads.try_iter().collect()
    }
}

impl Drop for Fake {
    /// Never joins: the thread sees the flag and ends on its own.
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

fn serve(steps: Vec<Step>) -> Fake {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let addr = listener.local_addr().unwrap();
    let (tx, heads) = mpsc::channel();
    let (exit_tx, exited) = mpsc::channel();
    let stop = Arc::new(AtomicBool::new(false));
    let seen = stop.clone();
    let thread = std::thread::spawn(move || {
        serve_steps(&listener, steps, &tx, &seen);
        let _ = exit_tx.send(());
    });
    Fake {
        addr,
        heads,
        exited,
        stop,
        thread: Some(thread),
    }
}

fn serve_steps(
    listener: &TcpListener,
    steps: Vec<Step>,
    heads: &mpsc::Sender<String>,
    stop: &AtomicBool,
) {
    for step in steps {
        let mut stream = loop {
            match listener.accept() {
                Ok((stream, _)) => break stream,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    if stop.load(Ordering::SeqCst) {
                        return;
                    }
                    std::thread::sleep(POLL);
                }
                Err(_) => return,
            }
        };
        stream.set_nonblocking(false).unwrap();
        stream.set_read_timeout(Some(POLL)).unwrap();
        stream.set_write_timeout(Some(WRITE_BOUND)).unwrap();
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
                    if stop.load(Ordering::SeqCst) {
                        return;
                    }
                }
                Err(_) => break,
            }
        }
        let _ = heads.send(String::from_utf8_lossy(&head).into_owned());
        match step {
            Step::Answer(bytes) => {
                let _ = stream.write_all(&bytes);
            }
            Step::Hold(bytes, release) => {
                let _ = stream.write_all(&bytes);
                let _ = stream.flush();
                while matches!(
                    release.recv_timeout(POLL),
                    Err(mpsc::RecvTimeoutError::Timeout)
                ) && !stop.load(Ordering::SeqCst)
                {}
            }
            Step::Close | Step::Drop => {}
        }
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

fn fetch_fake(fake: &Fake) -> Result<Vec<String>, ()> {
    fetch(&fake.base())
}

/// Runs `fetch` on its own thread and reports its result on a channel, so a test can wait on the
/// event with a failure bound instead of blocking on the call.
fn fetch_in_thread(base: Url, wait: Duration) -> mpsc::Receiver<Result<Vec<String>, ()>> {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(fetch_within(&base, wait));
    });
    rx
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

/// A valid list padded with spaces to `len` bytes.
fn padded(len: usize) -> Vec<u8> {
    let mut body = MIXED.as_bytes().to_vec();
    body.resize(len, b' ');
    body
}

/// A 200 gives the filtered, prefixed ids; exactly one request goes out, with no credential.
#[test]
fn a_200_gives_the_filtered_prefixed_ids_in_one_keyless_request() {
    let fake = serve(vec![ok(MIXED)]);
    let ids = fetch_fake(&fake).unwrap();
    assert_eq!(ids, ["opencode/kimi-k3", "opencode/deepseek-v4.1-flash"]);
    let heads = fake.finish();
    assert_eq!(heads.len(), 1);
    let lower = heads[0].to_ascii_lowercase();
    assert!(lower.starts_with("get /v1/models http/1.1"), "{lower}");
    assert!(!lower.contains("authorization"), "{lower}");
}

/// A 401 or 403 (or any other non-200) is a failure after exactly one request, still keyless.
#[test]
fn any_status_but_200_fails_after_one_keyless_request() {
    for status in [
        "401 Unauthorized",
        "403 Forbidden",
        "404 Not Found",
        "500 Server Error",
    ] {
        let fake = serve(vec![http(status, "", MIXED.as_bytes())]);
        assert_eq!(fetch_fake(&fake), Err(()), "{status}");
        let heads = fake.finish();
        assert_eq!(heads.len(), 1, "{status}");
        assert!(!heads[0].to_ascii_lowercase().contains("authorization"));
    }
}

/// A redirect is not followed: nothing reaches its target.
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
        assert_eq!(fetch_fake(&fake), Err(()));
        assert_eq!(fake.finish().len(), 1);
        assert_eq!(
            target.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock,
            "{status}: a connection reached the redirect target"
        );
    }
}

/// A valid body over the cap fails when its length is announced, and the call is over as soon as
/// the cap is passed, while the server still holds the connection open (before any EOF).
#[test]
fn an_oversized_body_fails_before_the_connection_ends() {
    let big = padded(MAX_BODY as usize + 1);
    let fake = serve(vec![http("200 OK", "", &big)]);
    assert_eq!(fetch_fake(&fake), Err(()));
    fake.finish();

    // No Content-Length, valid JSON, the connection kept open: only the cap can end the call. The
    // client's own limit is far longer than the bound below, so a missing cap fails the test.
    let (hold, release) = mpsc::channel::<()>();
    let mut bytes = b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n".to_vec();
    bytes.extend_from_slice(&big);
    let fake = serve(vec![Step::Hold(bytes, release)]);
    let result = fetch_in_thread(fake.base(), Duration::from_secs(120));
    assert_eq!(
        result.recv_timeout(BOUND).expect("rejected at the cap"),
        Err(())
    );
    drop(hold);
    fake.finish();

    // Exactly at the cap is read and parsed.
    let fake = serve(vec![http("200 OK", "", &padded(MAX_BODY as usize))]);
    assert_eq!(fetch_fake(&fake).unwrap().len(), 2);
    fake.finish();
}

/// A server that closes without answering, or drops the connection, fails.
#[test]
fn a_server_that_closes_or_drops_the_connection_fails() {
    for step in [Step::Close, Step::Drop] {
        let fake = serve(vec![step]);
        assert_eq!(fetch_fake(&fake), Err(()));
        fake.finish();
    }
}

/// The host allowlist holds at the fetch boundary, with no network: plain http only to loopback,
/// no user info, https or http only.
#[test]
fn the_fetch_boundary_refuses_hosts_off_the_allowlist() {
    for base in [
        "http://192.0.2.1/v1",
        "http://localhost.invalid/v1",
        "http://localhost.example.com/v1",
        "https://u:p@opencode.ai/v1",
        "ftp://opencode.ai/v1",
    ] {
        assert_eq!(fetch(&Url::parse(base).unwrap()), Err(()), "{base}");
    }
    assert!(allowed(&Url::parse("http://localhost:1/v1").unwrap()));
    assert!(allowed(&Url::parse("http://[::1]:1/v1").unwrap()));
    assert!(allowed(&Url::parse("https://opencode.ai/v1").unwrap()));
}

/// `localhost` is pinned to loopback without a lookup, and the request still arrives.
#[test]
fn localhost_is_pinned_to_loopback() {
    let fake = serve(vec![ok(MIXED)]);
    let url = Url::parse(&format!("http://localhost:{}/v1", fake.addr.port())).unwrap();
    assert_eq!(fetch(&url).unwrap().len(), 2);
    assert_eq!(fake.finish().len(), 1);
}

/// The product gate: no usable key at the moment the miss starts, no request.
#[test]
fn no_usable_key_means_no_request() {
    let fake = serve(vec![ok(MIXED)]);
    let cache = Cache::default();
    assert_eq!(list_in(&cache, &fake.base(), || false), Err(()));
    assert!(fake.finish().is_empty());
    // A blank or unusable environment value is no key, by `ApiKey::parse`'s rule.
    for blank in [Some(""), Some("   "), Some("\t\n"), Some("a b"), None] {
        assert!(!env_usable(blank), "{blank:?}");
    }
    assert!(env_usable(Some("  sk-test-x1  ")));
    // With a usable key the miss fetches, once, keyless.
    let fake = serve(vec![ok(MIXED)]);
    let cache = Cache::default();
    assert_eq!(list_in(&cache, &fake.base(), || true).unwrap().len(), 2);
    let heads = fake.finish();
    assert_eq!(heads.len(), 1);
    assert!(!heads[0].to_ascii_lowercase().contains("authorization"));
}

/// A saved key counts as usable; nothing is read out of it.
#[test]
fn a_saved_key_is_usable() {
    let store = crate::keys::tests::MemoryStore::default();
    store
        .set(
            KeyProvider::Opencode,
            &ApiKey::parse("sk-test-SECRETVALUE-a1F4").unwrap(),
        )
        .unwrap();
    assert!(key_usable(&store));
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

type Shared = Result<Vec<String>, ()>;

/// A cache whose joins are reported on a channel.
fn watched() -> (Arc<Cache>, mpsc::Receiver<()>) {
    let cache = Cache::default();
    let (tx, joined) = mpsc::channel();
    *cache.joined.lock().unwrap() = Some(tx);
    (Arc::new(cache), joined)
}

/// Starts a leader whose fetch reports `started`, waits for `release`, then runs `end`.
fn lead(
    cache: &Arc<Cache>,
    base: &Url,
    end: fn() -> Shared,
) -> (
    mpsc::Receiver<()>,
    mpsc::Sender<()>,
    mpsc::Receiver<std::thread::Result<Shared>>,
) {
    let (started_tx, started) = mpsc::channel();
    let (release_tx, release) = mpsc::channel::<()>();
    let (done_tx, done) = mpsc::channel();
    let (cache, base) = (cache.clone(), base.clone());
    std::thread::spawn(move || {
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            cache.get(&base, || {
                started_tx.send(()).unwrap();
                let _ = release.recv_timeout(BOUND);
                end()
            })
        }));
        let _ = done_tx.send(outcome);
    });
    (started, release_tx, done)
}

/// Starts a follower that must never run its own fetch.
fn follow(
    cache: &Arc<Cache>,
    base: &Url,
    own_fetches: &Arc<AtomicUsize>,
) -> mpsc::Receiver<Shared> {
    let (tx, rx) = mpsc::channel();
    let (cache, base, own) = (cache.clone(), base.clone(), own_fetches.clone());
    std::thread::spawn(move || {
        let _ = tx.send(cache.get(&base, || {
            own.fetch_add(1, Ordering::SeqCst);
            Ok(vec!["opencode/own".into()])
        }));
    });
    rx
}

/// Overlapping callers share the one fetch in flight, a failure too; a later call retries.
#[test]
fn overlapping_calls_share_one_fetch_and_its_failure() {
    let (cache, joined) = watched();
    let base = Url::parse("https://a.test/v1").unwrap();
    let own = Arc::new(AtomicUsize::new(0));
    let (started, release, done) = lead(&cache, &base, || Err(()));
    started.recv_timeout(BOUND).unwrap();
    let followers: Vec<_> = (0..3).map(|_| follow(&cache, &base, &own)).collect();
    for _ in 0..3 {
        joined.recv_timeout(BOUND).unwrap();
    }
    release.send(()).unwrap();
    assert_eq!(done.recv_timeout(BOUND).unwrap().unwrap(), Err(()));
    for follower in followers {
        assert_eq!(follower.recv_timeout(BOUND).unwrap(), Err(()));
    }
    assert_eq!(own.load(Ordering::SeqCst), 0);
    assert_eq!(
        cache.get(&base, || Ok(vec!["opencode/x".into()])),
        Ok(vec!["opencode/x".to_owned()])
    );
}

/// A fetch that panics ends its flight: a follower already waiting gets the failure, and a later
/// call fetches again.
#[test]
fn a_panicking_fetch_gives_its_follower_the_failure_and_the_next_call_retries() {
    let (cache, joined) = watched();
    let base = Url::parse("https://a.test/v1").unwrap();
    let own = Arc::new(AtomicUsize::new(0));
    let (started, release, done) = lead(&cache, &base, || panic!("boom"));
    started.recv_timeout(BOUND).unwrap();
    let follower = follow(&cache, &base, &own);
    joined.recv_timeout(BOUND).unwrap();
    release.send(()).unwrap();
    assert!(
        done.recv_timeout(BOUND).unwrap().is_err(),
        "the leader panicked"
    );
    assert_eq!(follower.recv_timeout(BOUND).unwrap(), Err(()));
    assert_eq!(own.load(Ordering::SeqCst), 0);
    assert_eq!(
        cache.get(&base, || Ok(vec!["opencode/x".into()])),
        Ok(vec!["opencode/x".to_owned()])
    );
}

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

#[test]
fn the_list_is_capped() {
    let entries: Vec<String> = (0..MAX_LISTED + 20)
        .map(|n| format!(r#"{{"id":"m{n}","type":"chat","api":{{"chat-completions":{{}}}},"capabilities":{{"tools":{{"supported":true}}}}}}"#))
        .collect();
    let body = format!(r#"{{"data":[{}]}}"#, entries.join(","));
    assert_eq!(parse(body.as_bytes()).unwrap().len(), MAX_LISTED);
}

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
        assert_eq!(fetch_fake(&fake), Err(()), "{body}");
        fake.finish();
    }
}
