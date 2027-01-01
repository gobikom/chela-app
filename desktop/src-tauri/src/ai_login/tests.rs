//! No test runs a real `chela login`, reads `~/.chela` or opens a browser: chela is a script in a temp folder, the opener is a
//! recorder and the log is captured. Tests wait on the session's events (`next` blocks on a condvar), never on a sleep.
use super::*;
use std::fs;
use std::sync::{Condvar, Mutex};

const CODE: &str = "CANARY-C0DE";
const VERIFY: &str = "https://auth.openai.com/verify-secret-path";

/// A runnable script standing in for chela. Written, closed and made executable before use.
#[cfg(unix)]
fn script(dir: &Path, name: &str, body: &str) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let path = dir.join(name);
    fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
    path
}

fn device() -> String {
    format!(
        r#"echo '{{"schema":1,"event":"device_code","provider":"codex","user_code":"{CODE}","verification_uri":"{VERIFY}"}}'"#
    )
}

fn event(name: &str) -> String {
    format!(r#"echo '{{"schema":1,"event":"{name}","provider":"codex"}}'"#)
}

fn failed(code: &str, retryable: bool) -> String {
    format!(
        r#"echo '{{"schema":1,"event":"login_failed","provider":"codex","code":"{code}","retryable":{retryable}}}'"#
    )
}

struct Rig {
    dir: tempfile::TempDir,
    registry: Registry,
    host: Host,
    log: Arc<(Mutex<Vec<String>>, Condvar)>,
    opened: Arc<Mutex<Vec<String>>>,
    /// What the recording opener answers.
    can_open: Arc<AtomicBool>,
    /// The app is quitting.
    quit: Arc<AtomicBool>,
}

impl Rig {
    fn new() -> Self {
        let log: Arc<(Mutex<Vec<String>>, Condvar)> = Arc::default();
        let opened: Arc<Mutex<Vec<String>>> = Arc::default();
        let can_open = Arc::new(AtomicBool::new(true));
        let quitting = Arc::new(AtomicBool::new(false));
        let host = Host {
            open: {
                let (opened, can_open) = (opened.clone(), can_open.clone());
                Arc::new(move |url: &str| {
                    opened.lock().unwrap().push(url.to_owned());
                    can_open.load(Ordering::SeqCst)
                })
            },
            log: {
                let log = log.clone();
                Arc::new(move |line: String| {
                    log.0.lock().unwrap().push(line);
                    log.1.notify_all();
                })
            },
            idle_limit_ms: Arc::new(AtomicU64::new(u64::MAX / 2)),
            poll_wait: Duration::from_secs(60),
            store_grace: Duration::from_secs(60),
            quitting: {
                let quitting = quitting.clone();
                Arc::new(move || quitting.load(Ordering::SeqCst))
            },
        };
        Rig {
            dir: tempfile::tempdir().unwrap(),
            registry: Registry::new(),
            host,
            log,
            opened,
            can_open,
            quit: quitting,
        }
    }

    fn path(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }

    /// A chela that answers `--version` and runs `login_body` for `login ... --json`.
    fn chela(&self, version: &str, login_body: &str) -> PathBuf {
        script(
            self.dir.path(),
            "chela",
            &format!(
                "case \"$1\" in\n--version) echo 'chela {version}'; exit 0;;\nlogin) [ \"$3\" = '--json' ] || exit 9; echo \"$2\" > \"{}\";;\n*) exit 8;;\nesac\n{login_body}",
                self.path("provider").display()
            ),
        )
    }

    fn start(&self, chela: &Path, provider: LoginProvider) -> Reply {
        self.registry.start(&self.host, chela, provider)
    }

    fn started(&self, chela: &Path, provider: LoginProvider) -> u64 {
        match self.start(chela, provider) {
            Reply::Started { id } => id,
            other => panic!("not started: {}", other.code()),
        }
    }

    /// Reads events until `done` says so (or the login ends), returning everything read so far.
    fn until(&self, id: u64, done: impl Fn(&[Item]) -> bool) -> Vec<Item> {
        let mut all: Vec<Item> = Vec::new();
        loop {
            let after = all.last().map_or(0, |item| item.seq);
            match self.registry.next(&self.host, id, after) {
                Reply::Events { events, done: over } => {
                    all.extend(events);
                    if over || done(&all) {
                        return all;
                    }
                }
                other => panic!("next answered {}", other.code()),
            }
        }
    }

    fn all(&self, id: u64) -> Vec<Event> {
        self.until(id, |_| false)
            .into_iter()
            .map(|item| item.event)
            .collect()
    }

    /// The whole log of one sign-in. The page gets the last event before the run writes its `end` line, so this waits
    /// for that line; the limit only keeps a run that never writes it from hanging the tests.
    fn logged(&self) -> String {
        let (lines, changed) = &*self.log;
        let (lines, wait) = changed
            .wait_timeout_while(lines.lock().unwrap(), Duration::from_secs(60), |lines| {
                !lines
                    .iter()
                    .any(|line| line.starts_with("chela-app: ai_login end "))
            })
            .unwrap();
        assert!(!wait.timed_out(), "no end line: {}", lines.concat());
        lines.concat()
    }
}

fn has(items: &[Item], wanted: impl Fn(&Event) -> bool) -> bool {
    items.iter().any(|item| wanted(&item.event))
}

#[cfg(unix)]
fn alive(pid: i32) -> bool {
    // SAFETY: signal 0 only checks that the process exists.
    unsafe { libc::kill(pid, 0) == 0 }
}

fn pid_of(rig: &Rig, name: &str) -> i32 {
    fs::read_to_string(rig.path(name))
        .unwrap()
        .trim()
        .parse()
        .unwrap()
}

/// The quit worker's wait: it ends with the last sign-in, or at its limit while one is still there.
#[test]
fn the_wait_for_sign_ins_ends_with_the_last_one_or_at_its_limit() {
    static RUNNING: AtomicUsize = AtomicUsize::new(1);
    assert!(!wait_until_none(&RUNNING, Duration::ZERO));
    let waiter = std::thread::spawn(|| wait_until_none(&RUNNING, Duration::from_secs(600)));
    RUNNING.store(0, Ordering::SeqCst);
    assert!(waiter.join().unwrap());
}

// ---- parsing ---------------------------------------------------------------------------------------------------------

fn parse(text: &str) -> Option<Line> {
    parse_line(text.as_bytes(), LoginProvider::Chatgpt)
}

#[test]
fn every_event_type_is_read() {
    let device = format!(
        r#"{{"schema":1,"event":"device_code","provider":"codex","user_code":"{CODE}","verification_uri":"{VERIFY}"}}"#
    );
    match parse(&device) {
        Some(Line::Device { code, url }) => {
            assert_eq!((code.as_str(), url.as_str()), (CODE, VERIFY))
        }
        _ => panic!("device_code"),
    }
    assert!(matches!(
        parse(r#"{"schema":1,"event":"waiting"}"#),
        Some(Line::Waiting)
    ));
    assert!(matches!(
        parse(r#"{"schema":1,"event":"authorized"}"#),
        Some(Line::Authorized)
    ));
    assert!(matches!(
        parse(r#"{"schema":1,"event":"login_complete"}"#),
        Some(Line::Complete)
    ));
    assert!(matches!(
        parse(r#"{"schema":1,"event":"login_failed","code":"timed_out","retryable":true}"#),
        Some(Line::Failed {
            reason: Reason::TimedOut,
            retryable: true
        })
    ));
}

#[test]
fn an_unknown_event_or_schema_is_ignored_and_garbage_is_not_an_event() {
    for ignored in [
        r#"{"schema":1,"event":"progress","percent":5}"#,
        r#"{"schema":1,"event":""}"#,
        r#"{"schema":2,"event":"login_complete"}"#,
        // Claude's browser flow is not offered: the event is skipped, and its address is never read.
        r#"{"schema":1,"event":"browser","opened":false,"authorize_url":"https://platform.claude.com/x"}"#,
        r#"{"event":"login_complete"}"#,
    ] {
        assert!(matches!(parse(ignored), Some(Line::Ignored)), "{ignored}");
    }
    for garbage in [
        "",
        "not json",
        "{",
        r#"{"schema":1,"event":"login_com"#,
        "[1,2]",
        r#"{"schema":1}"#,
        r#"{"schema":1,"event":7}"#,
        "\u{0}\u{1}\u{2}",
    ] {
        assert!(parse(garbage).is_none(), "{garbage:?}");
    }
}

#[test]
fn a_known_event_with_a_bad_field_is_refused_not_trusted() {
    let device = |code: &str, url: &str| {
        format!(
            r#"{{"schema":1,"event":"device_code","user_code":"{code}","verification_uri":"{url}"}}"#
        )
    };
    for (code, url) in [
        ("", VERIFY),
        ("A B", VERIFY),
        ("ABCD\u{200b}EFGH", VERIFY),
        ("ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ012", VERIFY),
        ("ABCD-EFGH", "http://auth.openai.com/verify"),
        ("ABCD-EFGH", "https://192.0.2.7/verify"),
        ("ABCD-EFGH", "https://user@auth.openai.com/verify"),
        ("ABCD-EFGH", "file:///etc/hosts"),
        ("ABCD-EFGH", "javascript:alert(1)"),
    ] {
        assert!(parse(&device(code, url)).is_none(), "{code} {url}");
    }
    assert!(parse(r#"{"schema":1,"event":"login_failed","code":"timed_out"}"#).is_none());
}

#[test]
fn every_chela_failure_code_has_a_fixed_reason() {
    // chela's closed list (login_cli.rs `code_info` and the codes its flows emit), 14 codes.
    let table = [
        ("unsupported_provider", Reason::Other),
        ("provider_response_invalid", Reason::Service),
        ("store_unsafe", Reason::Store),
        ("config_invalid", Reason::ConfigInvalid),
        ("internal_error", Reason::Other),
        ("store_locked", Reason::Store),
        ("store_write_failed", Reason::Store),
        ("callback_unavailable", Reason::Callback),
        ("cancelled", Reason::Cancelled),
        ("device_code_request_failed", Reason::Service),
        ("exchange_failed", Reason::Service),
        ("network_error", Reason::Network),
        ("timed_out", Reason::TimedOut),
        ("authorization_denied", Reason::Denied),
    ];
    assert_eq!(table.len(), 14);
    for (code, reason) in table {
        assert_eq!(reason_of(code), reason, "{code}");
    }
    for unknown in ["", "brand_new_code", "TIMED_OUT", "timed_out ", "a\nb"] {
        assert_eq!(reason_of(unknown), Reason::Other, "{unknown:?}");
    }
    // An unknown code with a long text never travels: the reason is a fixed word.
    let long = format!(
        r#"{{"schema":1,"event":"login_failed","code":"{}","retryable":false}}"#,
        "x".repeat(500)
    );
    assert!(matches!(
        parse(&long),
        Some(Line::Failed {
            reason: Reason::Other,
            retryable: false
        })
    ));
}

#[test]
fn only_a_plain_https_page_is_kept_and_what_is_kept_is_the_parsed_copy() {
    for ok in [
        "https://auth.example.test/device",
        "https://auth.example.test/device?user_code=ABCD-EFGH",
        "https://AUTH.Example.test/x",
    ] {
        assert!(safe_https(ok).is_some(), "{ok}");
    }
    // What is opened is the parsed form, not the raw text.
    assert_eq!(
        safe_https("https://AUTH.Example.test/x").as_deref(),
        Some("https://auth.example.test/x")
    );
    for bad in [
        "",
        "http://auth.example.test/",
        "ftp://auth.example.test/",
        "file:///tmp/x",
        "javascript:alert(1)",
        "data:text/html,hi",
        "https://localhost/",
        "https://auth.example.test:8443/",
        "https://user@auth.example.test/",
        "https://@auth.example.test/",
        "https://user:pw@auth.example.test/",
        "https://auth.example.test@evil.test/",
        "https://auth.example.test\\@evil.test/",
        "https://[::1]/",
        "https://127.0.0.1/",
        "https://0x7f.1/",
        "https://auth..example.test/",
        "https://auth.example.test./x y",
        " https://auth.example.test/",
        "https://auth.example.test/\n",
        "https://auth.example.test/\u{200b}",
        "https://au\u{0}th.example.test/",
        "https://auth.example.test/é",
        "//auth.example.test/",
        "auth.example.test",
    ] {
        assert!(safe_https(bad).is_none(), "{bad:?}");
    }
    let long = format!("https://auth.example.test/{}", "a".repeat(URL_MAX));
    assert!(safe_https(&long).is_none());
}

/// What `parse_line` makes of a device event whose verification address is `url`, for `provider`.
fn device_at(provider: LoginProvider, url: &str) -> Option<Line> {
    let text = format!(
        r#"{{"schema":1,"event":"device_code","user_code":"ABCD-EFGH","verification_uri":"{url}"}}"#
    );
    parse_line(text.as_bytes(), provider)
}

#[test]
fn the_sign_in_page_must_be_on_the_providers_own_domain() {
    // chela's `pinned_uri`: the host is the domain or a subdomain, nothing else.
    for (provider, ok) in [
        (LoginProvider::Chatgpt, "https://openai.com/codex/device"),
        (
            LoginProvider::Chatgpt,
            "https://auth.openai.com/codex/device",
        ),
        (LoginProvider::Chatgpt, "https://AUTH.OpenAI.com/x"),
        (LoginProvider::Grok, "https://x.ai/device"),
        (
            LoginProvider::Grok,
            "https://accounts.x.ai/device?user_code=ABCD",
        ),
    ] {
        assert!(
            matches!(device_at(provider, ok), Some(Line::Device { .. })),
            "{ok}"
        );
    }
    for (provider, bad) in [
        // off the domain, a look-alike suffix, the domain as a label elsewhere, another provider's domain
        (LoginProvider::Chatgpt, "https://evil.example.test/device"),
        (LoginProvider::Chatgpt, "https://evilopenai.com/device"),
        (
            LoginProvider::Chatgpt,
            "https://openai.com.evil.test/device",
        ),
        (
            LoginProvider::Chatgpt,
            "https://openai.com@evil.test/device",
        ),
        (LoginProvider::Chatgpt, "https://x.ai/device"),
        (LoginProvider::Grok, "https://openai.com/device"),
        (LoginProvider::Grok, "https://evilx.ai/device"),
        (LoginProvider::Grok, "https://x.ai.evil.test/device"),
        (LoginProvider::Grok, "https://notx.ai/device"),
    ] {
        // Never kept, never opened: the login ends with a fixed reason.
        assert!(
            matches!(
                device_at(provider, bad),
                Some(Line::Failed {
                    reason: Reason::Service,
                    retryable: false
                }) | None
            ),
            "{bad}"
        );
        assert!(
            !matches!(device_at(provider, bad), Some(Line::Device { .. })),
            "{bad}"
        );
    }
    assert!(pinned(LoginProvider::Chatgpt, "https://auth.openai.com/x"));
    assert!(!pinned(LoginProvider::Chatgpt, "https://evilopenai.com/x"));
    assert!(!pinned(LoginProvider::Grok, "https://openai.com/x"));
}

#[test]
fn the_request_is_closed() {
    let ok = |v: serde_json::Value| serde_json::from_value::<Request>(v).ok();
    assert_eq!(
        ok(serde_json::json!({"action":"capability"})),
        Some(Request::Capability)
    );
    assert_eq!(
        ok(serde_json::json!({"action":"start","provider":"chatgpt"})),
        Some(Request::Start {
            provider: LoginProvider::Chatgpt
        })
    );
    assert_eq!(
        ok(serde_json::json!({"action":"next","id":3,"after":2})),
        Some(Request::Next { id: 3, after: 2 })
    );
    assert_eq!(
        ok(serde_json::json!({"action":"cancel_open","provider":"grok"})),
        Some(Request::CancelOpen {
            provider: LoginProvider::Grok
        })
    );
    for bad in [
        serde_json::json!({"action":"cancel_open"}),
        serde_json::json!({"action":"cancel_open","provider":"claude"}),
        serde_json::json!({"action":"cancel_open","id":1}),
        serde_json::json!({"action":"cancel_open","provider":"grok","id":1}),
        // `chela login claude` signs in `anthropic`, not the Claude Code row: not offered.
        serde_json::json!({"action":"start","provider":"claude"}),
        serde_json::json!({"action":"start","provider":"codex"}),
        serde_json::json!({"action":"start","provider":"opencode"}),
        serde_json::json!({"action":"start","provider":"chatgpt","extra":1}),
        serde_json::json!({"action":"start"}),
        serde_json::json!({"action":"run","cmd":"x"}),
        serde_json::json!({"action":"next","id":-1,"after":0}),
        serde_json::json!({"action":"cancel","id":"1"}),
        serde_json::json!("start"),
        serde_json::json!(null),
    ] {
        assert!(ok(bad.clone()).is_none(), "{bad}");
    }
}

// ---- capability and the version gate ---------------------------------------------------------------------------------

#[cfg(unix)]
#[test]
fn it_is_offered_only_for_a_chela_that_has_login_json() {
    let rig = Rig::new();
    let chela = rig.chela("1.64.0+767b01b", "exit 0");
    let ask = |version: Option<&'static str>, chela: Option<&Path>, request: Request| {
        let reads = |_: &Path| version.map(str::to_owned);
        let ctx = Ctx {
            registry: &rig.registry,
            host: &rig.host,
            chela,
            version: &reads,
        };
        handle(&ctx, request)
    };
    for (version, available) in [
        (Some("chela 1.64.0+767b01b\n"), true),
        (Some("chela 1.63.0"), true),
        (Some("chela 1.62.0"), false),
        (Some("chela 1.61.9"), false),
        (Some("chela 1.56.0"), false),
        (Some("garbage"), false),
        (Some(""), false),
        (None, false),
    ] {
        assert_eq!(
            ask(version, Some(&chela), Request::Capability),
            Reply::Capability { available },
            "{version:?}"
        );
    }
    assert_eq!(
        ask(Some("chela 1.64.0"), None, Request::Capability),
        Reply::Capability { available: false }
    );
    let start = Request::Start {
        provider: LoginProvider::Chatgpt,
    };
    assert_eq!(
        ask(Some("chela 1.61.0"), Some(&chela), start.clone()),
        Reply::Unsupported
    );
    assert_eq!(ask(None, Some(&chela), start.clone()), Reply::Unsupported);
    assert_eq!(ask(Some("chela 1.64.0"), None, start), Reply::Unavailable);
    // Nothing was started by the refusals.
    assert!(!rig.path("provider").exists());
}

// ---- the stream --------------------------------------------------------------------------------------------------------

#[cfg(unix)]
#[test]
fn a_device_login_streams_typed_events_and_never_opens_the_page_on_its_own() {
    let rig = Rig::new();
    let body = [
        device(),
        event("waiting"),
        event("authorized"),
        event("login_complete"),
    ]
    .join("\n");
    let chela = rig.chela("1.64.0", &body);
    let id = rig.started(&chela, LoginProvider::Chatgpt);
    let events = rig.all(id);
    assert_eq!(
        events,
        vec![
            Event::Device { code: CODE.into() },
            Event::Waiting,
            Event::Authorized,
            Event::Complete,
        ]
    );
    // chela got its fixed argument for the provider.
    assert_eq!(
        fs::read_to_string(rig.path("provider")).unwrap().trim(),
        "codex"
    );
    // The page is opened only when the person asks (`open_page`): chela's address alone opens nothing.
    assert!(rig.opened.lock().unwrap().is_empty());
    // The entry is gone once everything was handed over: the slot is free.
    assert_eq!(rig.registry.next(&rig.host, id, 0), Reply::Unknown);
}

#[cfg(unix)]
#[test]
fn each_provider_gets_its_own_fixed_argument() {
    for (provider, arg) in [
        (LoginProvider::Chatgpt, "codex"),
        (LoginProvider::Grok, "grok"),
    ] {
        let rig = Rig::new();
        let chela = rig.chela("1.64.0", &event("login_complete"));
        let id = rig.started(&chela, provider);
        assert_eq!(rig.all(id), vec![Event::Complete]);
        assert_eq!(
            fs::read_to_string(rig.path("provider")).unwrap().trim(),
            arg
        );
    }
}

#[cfg(unix)]
#[test]
fn open_page_opens_only_the_kept_address_and_only_when_asked() {
    let rig = Rig::new();
    // The stub waits for a file so the login is still running when `open_page` is asked.
    let wait = format!(
        "while [ ! -e \"{}\" ]; do sleep 0.02; done",
        rig.path("go").display()
    );
    let body = [device(), event("waiting"), wait, event("login_complete")].join("\n");
    let chela = rig.chela("1.64.0", &body);
    let id = rig.started(&chela, LoginProvider::Chatgpt);
    let seen = rig.until(id, |items| {
        has(items, |e| matches!(e, Event::Device { .. }))
    });
    assert!(matches!(seen[0].event, Event::Device { .. }));
    assert!(rig.opened.lock().unwrap().is_empty());
    assert_eq!(
        rig.registry.open_page(&rig.host, id),
        Reply::Opened { opened: true }
    );
    // The opener could not be started: the page is told so and can say it.
    rig.can_open.store(false, Ordering::SeqCst);
    assert_eq!(
        rig.registry.open_page(&rig.host, id),
        Reply::Opened { opened: false }
    );
    assert_eq!(*rig.opened.lock().unwrap(), vec![VERIFY.to_owned(); 2]);
    fs::write(rig.path("go"), "").unwrap();
    assert_eq!(
        rig.until(id, |_| false).last().unwrap().event,
        Event::Complete
    );
    // Over: nothing is kept to open.
    assert_eq!(rig.registry.open_page(&rig.host, id), Reply::Unknown);
}

#[cfg(unix)]
#[test]
fn an_address_off_the_providers_domain_ends_the_login_and_is_never_opened() {
    for (provider, address) in [
        (LoginProvider::Chatgpt, "https://evil.example.test/device"),
        (LoginProvider::Chatgpt, "https://evilopenai.com/device"),
        // chela 1.62 would pass this through; another provider's domain is just as wrong.
        (LoginProvider::Grok, VERIFY),
    ] {
        let rig = Rig::new();
        let body = format!(
            r#"echo '{{"schema":1,"event":"device_code","user_code":"{CODE}","verification_uri":"{address}"}}'
{}"#,
            event("waiting")
        );
        let id = rig.started(&rig.chela("1.64.0", &body), provider);
        let events = rig.all(id);
        assert_eq!(
            events,
            vec![Event::Failed {
                reason: Reason::Service,
                retryable: false
            }],
            "{address}"
        );
        // The code is not shown either, the address is not kept and nothing is opened.
        assert_eq!(rig.registry.open_page(&rig.host, id), Reply::Unknown);
        assert!(rig.opened.lock().unwrap().is_empty(), "{address}");
        let log = rig.logged();
        assert!(!log.contains("openai") && !log.contains("evil"), "{log}");
    }
}

#[cfg(unix)]
#[test]
fn a_failure_is_a_fixed_reason_and_the_retryable_flag() {
    for (code, reason, retryable) in [
        ("timed_out", Reason::TimedOut, true),
        ("authorization_denied", Reason::Denied, true),
        ("config_invalid", Reason::ConfigInvalid, false),
        ("store_unsafe", Reason::Store, false),
        ("never_heard_of_it", Reason::Other, true),
    ] {
        let rig = Rig::new();
        let body = [device(), failed(code, retryable)].join("\n");
        let chela = rig.chela("1.64.0", &body);
        let id = rig.started(&chela, LoginProvider::Chatgpt);
        let events = rig.all(id);
        assert_eq!(
            events.last(),
            Some(&Event::Failed { reason, retryable }),
            "{code}"
        );
    }
}

#[cfg(unix)]
#[test]
fn end_of_output_without_a_terminal_event_is_a_failure() {
    let rig = Rig::new();
    let body = [device(), event("waiting")].join("\n");
    let chela = rig.chela("1.64.0", &body);
    let id = rig.started(&chela, LoginProvider::Chatgpt);
    let events = rig.all(id);
    assert_eq!(events.len(), 3);
    assert_eq!(
        events[2],
        Event::Failed {
            reason: Reason::Other,
            retryable: true
        }
    );
}

#[cfg(unix)]
#[test]
fn a_chela_that_exits_at_once_or_is_missing_ends_as_a_failure() {
    let rig = Rig::new();
    let quiet = rig.chela("1.64.0", "exit 3");
    let id = rig.started(&quiet, LoginProvider::Grok);
    assert_eq!(
        rig.all(id),
        vec![Event::Failed {
            reason: Reason::Other,
            retryable: true
        }]
    );
    let missing = rig.path("no-such-chela");
    let id = rig.started(&missing, LoginProvider::Grok);
    assert_eq!(
        rig.all(id),
        vec![Event::Failed {
            reason: Reason::Other,
            retryable: true
        }]
    );
}

#[cfg(unix)]
#[test]
fn unknown_events_are_skipped_and_truncated_or_garbage_output_fails_the_login() {
    let rig = Rig::new();
    let skipped = [
        device(),
        r#"echo '{"schema":1,"event":"quota","left":3}'"#.to_owned(),
        event("login_complete"),
    ]
    .join("\n");
    let id = rig.started(&rig.chela("1.64.0", &skipped), LoginProvider::Chatgpt);
    assert_eq!(
        rig.all(id).len(),
        2,
        "device and complete; the unknown event is not shown"
    );

    // Text that is not an event stops the login and chela with it (the `sleep` would otherwise run on).
    for garbage in [
        "echo 'Sign in: open the page and type the code'",
        "printf '\\377\\376\\n'",
    ] {
        let rig = Rig::new();
        let body = [
            format!("echo $$ > \"{}\"", rig.path("pid").display()),
            garbage.to_owned(),
            "sleep 30".to_owned(),
        ]
        .join("\n");
        let id = rig.started(&rig.chela("1.64.0", &body), LoginProvider::Chatgpt);
        assert_eq!(
            rig.all(id),
            vec![Event::Failed {
                reason: Reason::Other,
                retryable: false
            }],
            "{garbage}"
        );
        assert!(!alive(pid_of(&rig, "pid")), "{garbage}");
    }
    // A last line cut short ends with the output: a failure, never a guess.
    let rig = Rig::new();
    let body = [
        device(),
        r#"printf '%s' '{"schema":1,"event":"login_com'"#.to_owned(),
    ]
    .join("\n");
    let id = rig.started(&rig.chela("1.64.0", &body), LoginProvider::Chatgpt);
    let events = rig.all(id);
    assert!(matches!(
        events.last(),
        Some(Event::Failed {
            reason: Reason::Other,
            ..
        })
    ));
    assert!(!events.iter().any(|e| matches!(e, Event::Complete)));
}

#[cfg(unix)]
#[test]
fn a_line_longer_than_the_bound_fails_the_login_and_stops_chela() {
    let rig = Rig::new();
    let body = [
        format!("echo $$ > \"{}\"", rig.path("pid").display()),
        "head -c 20000 /dev/zero | tr '\\0' 'a'".to_owned(),
        "sleep 30".to_owned(),
    ]
    .join("\n");
    let id = rig.started(&rig.chela("1.64.0", &body), LoginProvider::Chatgpt);
    let events = rig.all(id);
    assert_eq!(
        events,
        vec![Event::Failed {
            reason: Reason::Other,
            retryable: false
        }]
    );
    assert!(!alive(pid_of(&rig, "pid")));
}

// ---- cancel ------------------------------------------------------------------------------------------------------------

#[cfg(unix)]
#[test]
fn cancel_before_approval_stops_chela_and_reaps_it() {
    let rig = Rig::new();
    let body = [
        format!("echo $$ > \"{}\"", rig.path("pid").display()),
        device(),
        event("waiting"),
        "sleep 60".to_owned(),
    ]
    .join("\n");
    let id = rig.started(&rig.chela("1.64.0", &body), LoginProvider::Chatgpt);
    // The code is on screen: the person presses Cancel.
    rig.until(id, |items| has(items, |e| matches!(e, Event::Waiting)));
    let pid = pid_of(&rig, "pid");
    assert!(alive(pid));
    assert_eq!(rig.registry.cancel(id), Reply::Cancelled);
    // The answer came after the group was stopped and reaped: the pid is gone, not a zombie.
    assert!(!alive(pid));
    let rest = rig.all(id);
    assert_eq!(
        rest.last(),
        Some(&Event::Failed {
            reason: Reason::Cancelled,
            retryable: true
        })
    );
}

#[cfg(unix)]
#[test]
fn cancel_after_approval_is_refused_and_nothing_is_signalled() {
    let rig = Rig::new();
    let body = [
        format!("echo $$ > \"{}\"", rig.path("pid").display()),
        device(),
        event("authorized"),
        format!(
            "while [ ! -e \"{}\" ]; do sleep 0.02; done",
            rig.path("go").display()
        ),
        event("login_complete"),
    ]
    .join("\n");
    let id = rig.started(&rig.chela("1.64.0", &body), LoginProvider::Chatgpt);
    rig.until(id, |items| has(items, |e| matches!(e, Event::Authorized)));
    let pid = pid_of(&rig, "pid");
    assert_eq!(rig.registry.cancel(id), Reply::TooLate);
    assert!(
        alive(pid),
        "chela is storing the login: it must not be signalled"
    );
    // chela finishes by itself and the login completes.
    fs::write(rig.path("go"), "").unwrap();
    let events = rig.until(id, |_| false);
    assert_eq!(events.last().map(|i| &i.event), Some(&Event::Complete));
    assert!(!has(&events, |e| matches!(e, Event::Failed { .. })));
}

/// The tests below that have to be sure of what was saved: after approval only `maybe_saved` is true unless chela said more.
const MAYBE_SAVED: Event = Event::Failed {
    reason: Reason::MaybeSaved,
    retryable: true,
};

#[cfg(unix)]
#[test]
fn a_cancel_that_races_the_approval_is_unknown_not_nothing_saved() {
    let rig = Rig::new();
    // chela approves in the instant it is signalled: what it wrote is in the pipe once it is reaped.
    let authorized = r#"echo '{"schema":1,"event":"authorized","provider":"codex"}'"#;
    let body = [
        format!("bye() {{ {authorized}; exit 0; }}\ntrap bye TERM"),
        device(),
        "while true; do sleep 0.02; done".to_owned(),
    ]
    .join("\n");
    let id = rig.started(&rig.chela("1.64.0", &body), LoginProvider::Chatgpt);
    rig.until(id, |items| {
        has(items, |e| matches!(e, Event::Device { .. }))
    });
    assert_eq!(rig.registry.cancel(id), Reply::TooLate);
    let events = rig.all(id);
    assert_eq!(events.last(), Some(&MAYBE_SAVED));
    assert!(!events.iter().any(|e| matches!(
        e,
        Event::Failed {
            reason: Reason::Cancelled,
            ..
        }
    )));
}

#[cfg(unix)]
#[test]
fn an_approved_login_that_hangs_ends_as_maybe_saved_after_the_store_grace() {
    let mut rig = Rig::new();
    rig.host.store_grace = Duration::from_millis(300);
    let body = [
        format!("echo $$ > \"{}\"", rig.path("pid").display()),
        device(),
        event("authorized"),
        "sleep 30".to_owned(),
    ]
    .join("\n");
    let id = rig.started(&rig.chela("1.64.0", &body), LoginProvider::Chatgpt);
    let events = rig.all(id);
    assert_eq!(events.last(), Some(&MAYBE_SAVED));
    assert!(!alive(pid_of(&rig, "pid")), "a hung chela is stopped");
}

#[cfg(unix)]
#[test]
fn a_chela_that_ends_after_approval_without_a_result_is_maybe_saved() {
    let rig = Rig::new();
    let body = [device(), event("authorized"), "exit 1".to_owned()].join("\n");
    let id = rig.started(&rig.chela("1.64.0", &body), LoginProvider::Chatgpt);
    assert_eq!(rig.all(id).last(), Some(&MAYBE_SAVED));
    // Before approval the same end is a plain failure.
    let rig = Rig::new();
    let id = rig.started(
        &rig.chela("1.64.0", &[device(), "exit 1".to_owned()].join("\n")),
        LoginProvider::Chatgpt,
    );
    assert_eq!(
        rig.all(id).last(),
        Some(&Event::Failed {
            reason: Reason::Other,
            retryable: true
        })
    );
}

#[cfg(unix)]
#[test]
fn quitting_the_app_does_not_cut_off_an_approved_login() {
    let rig = Rig::new();
    let body = [
        format!("echo $$ > \"{}\"", rig.path("pid").display()),
        device(),
        event("authorized"),
        format!(
            "while [ ! -e \"{}\" ]; do sleep 0.02; done",
            rig.path("go").display()
        ),
        event("login_complete"),
    ]
    .join("\n");
    let id = rig.started(&rig.chela("1.64.0", &body), LoginProvider::Chatgpt);
    rig.until(id, |items| has(items, |e| matches!(e, Event::Authorized)));
    let pid = pid_of(&rig, "pid");
    rig.quit.store(true, Ordering::SeqCst);
    // The run reads on while quitting: chela is still alive and then finishes the save by itself.
    fs::write(rig.path("go"), "").unwrap();
    let events = rig.until(id, |_| false);
    assert_eq!(events.last().map(|i| &i.event), Some(&Event::Complete));
    let _ = pid;
    // Not yet approved: quitting stops chela.
    let rig = Rig::new();
    let body = [
        format!("echo $$ > \"{}\"", rig.path("pid").display()),
        device(),
        "sleep 30".to_owned(),
    ]
    .join("\n");
    let id = rig.started(&rig.chela("1.64.0", &body), LoginProvider::Chatgpt);
    rig.until(id, |items| {
        has(items, |e| matches!(e, Event::Device { .. }))
    });
    rig.quit.store(true, Ordering::SeqCst);
    let events = rig.all(id);
    assert!(matches!(events.last(), Some(Event::Failed { .. })));
    assert!(!alive(pid_of(&rig, "pid")));
}

#[cfg(unix)]
#[test]
fn noise_after_approval_does_not_stop_the_login() {
    let rig = Rig::new();
    let body = [
        device(),
        event("authorized"),
        "echo 'saving...'".to_owned(),
        "head -c 20000 /dev/zero | tr '\\0' 'a'; echo".to_owned(),
        event("login_complete"),
    ]
    .join("\n");
    let id = rig.started(&rig.chela("1.64.0", &body), LoginProvider::Chatgpt);
    let events = rig.all(id);
    assert_eq!(events.last(), Some(&Event::Complete));
    assert!(!events.iter().any(|e| matches!(e, Event::Failed { .. })));
}

#[cfg(unix)]
#[test]
fn cancel_of_an_unknown_or_finished_login_does_nothing() {
    let rig = Rig::new();
    assert_eq!(rig.registry.cancel(99), Reply::Unknown);
    let id = rig.started(
        &rig.chela("1.64.0", &event("login_complete")),
        LoginProvider::Grok,
    );
    rig.until(id, |items| has(items, |e| matches!(e, Event::Complete)));
    // Done but not yet read away: too late, not a second kill.
    let answer = rig.registry.cancel(id);
    assert!(
        matches!(answer, Reply::TooLate | Reply::Unknown),
        "{}",
        answer.code()
    );
}

/// #543: a reloaded page has no id. `cancel_open` stops the running sign-in of that service (and only that one), and the next start is not busy.
#[cfg(unix)]
#[test]
fn cancel_open_stops_that_services_running_login_and_frees_the_slot() {
    let rig = Rig::new();
    let body = [
        format!("echo $$ > \"{}\"", rig.path("pid").display()),
        device(),
        event("waiting"),
        "sleep 60".to_owned(),
    ]
    .join("\n");
    let chela = rig.chela("1.64.0", &body);
    let first = rig.started(&chela, LoginProvider::Chatgpt);
    rig.until(first, |items| has(items, |e| matches!(e, Event::Waiting)));
    let pid = pid_of(&rig, "pid");
    assert!(alive(pid));
    // The page was reloaded: it has no id, and the login is still running.
    assert_eq!(
        rig.start(&chela, LoginProvider::Chatgpt),
        Reply::Busy { same_service: true }
    );
    // Another service's cancel finds nothing and signals nothing.
    assert_eq!(
        rig.registry.cancel_open(LoginProvider::Grok),
        Reply::Unknown
    );
    assert!(alive(pid));
    assert_eq!(
        rig.registry.cancel_open(LoginProvider::Chatgpt),
        Reply::Cancelled
    );
    // Stopped and reaped, and the slot is free at once.
    assert!(!alive(pid));
    let second = rig.started(&chela, LoginProvider::Chatgpt);
    assert_ne!(first, second);
    assert_eq!(
        rig.registry.cancel_open(LoginProvider::Chatgpt),
        Reply::Cancelled
    );
}

/// #543: after approval chela is storing the login: `cancel_open` signals nothing, and none running (or finished) is `unknown`.
#[cfg(unix)]
#[test]
fn cancel_open_after_approval_is_too_late_and_with_none_running_is_unknown() {
    let rig = Rig::new();
    assert_eq!(
        rig.registry.cancel_open(LoginProvider::Chatgpt),
        Reply::Unknown
    );
    let body = [
        format!("echo $$ > \"{}\"", rig.path("pid").display()),
        device(),
        event("authorized"),
        format!(
            "while [ ! -e \"{}\" ]; do sleep 0.02; done",
            rig.path("go").display()
        ),
        event("login_complete"),
    ]
    .join("\n");
    let id = rig.started(&rig.chela("1.64.0", &body), LoginProvider::Chatgpt);
    rig.until(id, |items| has(items, |e| matches!(e, Event::Authorized)));
    let pid = pid_of(&rig, "pid");
    assert_eq!(
        rig.registry.cancel_open(LoginProvider::Chatgpt),
        Reply::TooLate
    );
    assert!(alive(pid), "chela is storing the login: not signalled");
    fs::write(rig.path("go"), "").unwrap();
    let events = rig.until(id, |_| false);
    assert_eq!(events.last().map(|i| &i.event), Some(&Event::Complete));
}

/// #543 review: a login of another service is running. `start` says so with a yes/no (never a name), and `cancel_open` for the asking service
/// finds nothing and leaves the running one alone, so the page must not offer to cancel it.
#[cfg(unix)]
#[test]
fn busy_says_whether_the_open_login_is_the_same_service_and_cancel_open_leaves_another_alone() {
    let rig = Rig::new();
    let body = [
        format!("echo $$ > \"{}\"", rig.path("pid").display()),
        device(),
        event("waiting"),
        "sleep 60".to_owned(),
    ]
    .join("\n");
    let chela = rig.chela("1.64.0", &body);
    let first = rig.started(&chela, LoginProvider::Chatgpt);
    rig.until(first, |items| has(items, |e| matches!(e, Event::Waiting)));
    let pid = pid_of(&rig, "pid");
    assert_eq!(
        rig.start(&chela, LoginProvider::Grok),
        Reply::Busy {
            same_service: false
        }
    );
    assert_eq!(
        rig.registry.cancel_open(LoginProvider::Grok),
        Reply::Unknown
    );
    assert!(alive(pid));
    // Still busy for the asking service after its cancel found nothing.
    assert_eq!(
        rig.start(&chela, LoginProvider::Grok),
        Reply::Busy {
            same_service: false
        }
    );
    assert_eq!(
        rig.start(&chela, LoginProvider::Chatgpt),
        Reply::Busy { same_service: true }
    );
    let wire = serde_json::to_value(rig.start(&chela, LoginProvider::Grok)).unwrap();
    assert_eq!(
        wire,
        serde_json::json!({"outcome":"busy","same_service":false})
    );
    assert_eq!(
        rig.registry.cancel_open(LoginProvider::Chatgpt),
        Reply::Cancelled
    );
}

// ---- one at a time -------------------------------------------------------------------------------------------------

#[cfg(unix)]
#[test]
fn one_login_at_a_time() {
    let rig = Rig::new();
    let wait = format!(
        "while [ ! -e \"{}\" ]; do sleep 0.02; done",
        rig.path("go").display()
    );
    let body = [device(), wait, event("login_complete")].join("\n");
    let chela = rig.chela("1.64.0", &body);
    let first = rig.started(&chela, LoginProvider::Chatgpt);
    rig.until(first, |items| {
        has(items, |e| matches!(e, Event::Device { .. }))
    });
    assert_eq!(
        rig.start(&chela, LoginProvider::Grok),
        Reply::Busy {
            same_service: false
        }
    );
    assert_eq!(
        rig.start(&chela, LoginProvider::Chatgpt),
        Reply::Busy { same_service: true }
    );
    fs::write(rig.path("go"), "").unwrap();
    assert_eq!(
        rig.until(first, |_| false).last().unwrap().event,
        Event::Complete
    );
    // Over and read away: the next one starts.
    let second = rig.started(&chela, LoginProvider::Grok);
    assert_ne!(first, second);
    rig.all(second);
}

#[cfg(unix)]
#[test]
fn a_finished_login_that_was_not_read_does_not_block_the_next() {
    let rig = Rig::new();
    let chela = rig.chela("1.64.0", &event("login_complete"));
    let first = rig.started(&chela, LoginProvider::Grok);
    // Wait for it to end without reading its events away.
    loop {
        let done = rig.registry.find(first).unwrap().lock().done;
        if done {
            break;
        }
        std::thread::yield_now();
    }
    assert!(matches!(
        rig.start(&chela, LoginProvider::Grok),
        Reply::Started { .. }
    ));
}

#[cfg(unix)]
#[test]
fn a_page_that_stopped_asking_ends_the_login_before_approval() {
    let rig = Rig::new();
    let body = [
        format!("echo $$ > \"{}\"", rig.path("pid").display()),
        device(),
        "sleep 60".to_owned(),
    ]
    .join("\n");
    let id = rig.started(&rig.chela("1.64.0", &body), LoginProvider::Chatgpt);
    // The page never asks (`next` would count as asking): wait on the session itself until it ends.
    let session = rig.registry.find(id).unwrap();
    let mut state = session.lock();
    // The code is out (so chela is running and wrote its pid): from now on the page counts as gone.
    while state.items.is_empty() {
        state = session.changed.wait(state).unwrap();
    }
    rig.host.idle_limit_ms.store(0, Ordering::SeqCst);
    while !state.done {
        state = session.changed.wait(state).unwrap();
    }
    let last = state.items.last().map(|item| item.event.clone());
    drop(state);
    assert_eq!(
        last,
        Some(Event::Failed {
            reason: Reason::Other,
            retryable: true
        })
    );
    // chela was stopped, not left behind.
    assert!(!alive(pid_of(&rig, "pid")));
}

#[cfg(unix)]
#[test]
fn a_long_poll_with_nothing_new_returns_empty_and_the_same_events_are_not_repeated() {
    let mut rig = Rig::new();
    rig.host.poll_wait = Duration::from_millis(1);
    let wait = format!(
        "while [ ! -e \"{}\" ]; do sleep 0.02; done",
        rig.path("go").display()
    );
    let body = [device(), wait, event("login_complete")].join("\n");
    let id = rig.started(&rig.chela("1.64.0", &body), LoginProvider::Chatgpt);
    let first = rig.until(id, |items| {
        has(items, |e| matches!(e, Event::Device { .. }))
    });
    let after = first.last().unwrap().seq;
    assert_eq!(
        rig.registry.next(&rig.host, id, after),
        Reply::Events {
            events: vec![],
            done: false
        }
    );
    fs::write(rig.path("go"), "").unwrap();
    rig.host.poll_wait = Duration::from_secs(60);
    match rig.registry.next(&rig.host, id, after) {
        Reply::Events { events, .. } => assert_eq!(events[0].seq, after + 1),
        other => panic!("{}", other.code()),
    }
}

// ---- rule #21 ----------------------------------------------------------------------------------------------------------

#[cfg(unix)]
#[test]
fn nothing_secret_reaches_the_log_or_the_page_except_the_code() {
    let rig = Rig::new();
    // chela's stderr and an unknown event full of canaries; the real events carry the code and both URLs.
    let body = [
        "echo 'CANARY-STDERR secret-token-123' >&2".to_owned(),
        r#"echo '{"schema":1,"event":"note","text":"CANARY-NOTE sk-live-abc"}'"#.to_owned(),
        device(),
        event("waiting"),
        event("authorized"),
        failed("store_write_failed", true),
    ]
    .join("\n");
    let id = rig.started(&rig.chela("1.64.0", &body), LoginProvider::Chatgpt);
    let mut replies: Vec<Reply> = vec![];
    let mut after = 0;
    loop {
        let reply = rig.registry.next(&rig.host, id, after);
        let Reply::Events { events, done } = &reply else {
            panic!()
        };
        after = events.last().map_or(after, |item| item.seq);
        let done = *done;
        replies.push(reply);
        if done {
            break;
        }
    }
    let page = serde_json::to_string(&replies).unwrap();
    // The page is told the code (it must show it) and nothing else of chela's text.
    assert!(page.contains(CODE));
    for secret in [
        "auth.openai.com",
        "verify-secret",
        "CANARY-STDERR",
        "CANARY-NOTE",
        "secret-token",
        "sk-live",
        "https",
        "http",
    ] {
        assert!(!page.contains(secret), "page got {secret}");
    }
    // Every reply to every request, as the log sees it, and the run's own lines.
    rig.registry.cancel(id);
    let _ = rig.registry.open_page(&rig.host, id);
    let log = rig.logged();
    assert!(log.contains("chela-app: ai_login end store\n"), "{log}");
    for secret in [
        CODE,
        "CANARY",
        "canary",
        "verify-secret",
        "openai",
        "state",
        "secret-token",
        "sk-live",
        "https",
        "http",
        "store_write_failed",
    ] {
        assert!(!log.contains(secret), "log has {secret}: {log}");
    }
    // Only fixed lines of the form `chela-app: ai_login <action> <word>`.
    for line in log.lines() {
        let parts: Vec<_> = line.split(' ').collect();
        assert_eq!(&parts[..2], ["chela-app:", "ai_login"], "{line}");
        assert_eq!(parts.len(), 4, "{line}");
        assert!(
            parts[3]
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b == b'_'),
            "{line}"
        );
    }
}

#[test]
fn nothing_prints_a_sign_in_code() {
    for event in [
        Event::Device { code: CODE.into() },
        Event::Failed {
            reason: Reason::Other,
            retryable: true,
        },
    ] {
        assert!(!format!("{event:?}").contains("CANARY"));
        assert!(
            !format!(
                "{:?}",
                Item {
                    seq: 1,
                    event: event.clone()
                }
            )
            .contains("CANARY")
        );
        assert!(
            !format!(
                "{:?}",
                Reply::Events {
                    events: vec![Item { seq: 1, event }],
                    done: false
                }
            )
            .contains("CANARY")
        );
    }
}

#[test]
fn log_lines_are_fixed_words() {
    for reply in [
        Reply::Started { id: 7 },
        Reply::Busy { same_service: true },
        Reply::Cancelled,
        Reply::TooLate,
        Reply::Opened { opened: true },
        Reply::Events {
            events: vec![],
            done: true,
        },
        Reply::Refused,
    ] {
        let line = log_line("start", reply.code());
        assert!(line.starts_with("chela-app: ai_login start "));
        assert!(!line.chars().any(|c| c.is_ascii_digit()), "{line}");
    }
}
