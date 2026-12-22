//! No test reads the real Keychain, `~/.chela` or the app's config dir: the store is in memory
//! and `chela` is a script in a temp folder that records its argv and environment.
use super::*;
use crate::connectors::run::Cancel;
use crate::keys::tests::MemoryStore;
use std::fs;
use std::path::PathBuf;

const KEY: &str = "sk-test-SECRETVALUE-a1F4";
const LONG: Duration = Duration::from_secs(20);
/// A status request that finds a Test running gives up quickly in tests.
const SLOT_WAIT: Duration = Duration::from_millis(100);

struct Fixture {
    dir: tempfile::TempDir,
    store: MemoryStore,
    cache: KeyCache,
    slot: AtomicBool,
    cancel: Cancel,
    chela: Option<PathBuf>,
    keys_on: bool,
    test_wait: Duration,
    slot_wait: Duration,
}

impl Fixture {
    fn new() -> Self {
        Fixture {
            dir: tempfile::tempdir().unwrap(),
            store: MemoryStore::default(),
            cache: KeyCache::default(),
            slot: AtomicBool::new(false),
            cancel: Cancel::default(),
            chela: None,
            keys_on: true,
            test_wait: LONG,
            slot_wait: SLOT_WAIT,
        }
    }

    fn path(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }

    /// A fake chela. `version` answers `--version`; `status` and `selftest` are shell for those calls.
    /// It records what it needs and never the inherited environment: only the provider variables
    /// that hold a `sk-test-` sentinel are written (by value), any other value as `<other>`.
    #[cfg(unix)]
    fn chela(mut self, version: &str, status: &str, selftest: &str) -> Self {
        use std::os::unix::fs::PermissionsExt;
        let d = self.dir.path().display();
        let body = format!(
            "#!/bin/sh\n\
             rec() {{ for n in ANTHROPIC_API_KEY OPENAI_API_KEY DEEPSEEK_API_KEY; do\n\
             eval v=\"\\${{$n}}\"\n\
             case \"$v\" in '') echo \"$n=<unset>\";; sk-test-*) echo \"$n=$v\";; *) echo \"$n=<other>\";; esac\n\
             done; echo \"CHELA_MODEL=$CHELA_MODEL\"; }}\n\
             case \"$1\" in\n\
             --version) echo 'chela {version}' ;;\n\
             auth) rec > '{d}/status_env'; printf '%s\\n' \"$@\" > '{d}/status_argv'\n{status}\n ;;\n\
             --self-test) rec > '{d}/test_env'; printf '%s\\n' \"$@\" > '{d}/test_argv'\n{selftest}\n ;;\n\
             esac\n"
        );
        let path = self.path("chela");
        fs::write(&path, body).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        self.chela = Some(path);
        self
    }

    fn handle(&self, request: Request) -> Reply {
        let in_catalog = |id: &str| {
            matches!(
                id,
                "claude-sonnet-5" | "gpt-6" | "deepseek-v4" | "agent/claude-x"
            )
        };
        let ctx = Ctx {
            keys_on: self.keys_on,
            store: &self.store,
            cache: &self.cache,
            slot: &self.slot,
            chela: self.chela.as_deref(),
            in_catalog: &in_catalog,
            slot_wait: self.slot_wait,
            status_wait: LONG,
            test_wait: self.test_wait,
            version_wait: LONG,
            cancel: &self.cancel,
        };
        super::handle(&ctx, request)
    }

    fn save(&self, p: KeyProvider, key: &str) -> Reply {
        self.handle(Request::Save {
            provider: p,
            key: key.into(),
        })
    }

    fn test(&self, model: &str) -> Reply {
        self.handle(Request::Test {
            model: model.into(),
        })
    }
}

#[cfg(unix)]
const STATUS_JSON: &str = r#"cat <<'EOF'
{"providers":[
 {"provider":"anthropic","signed_in":true,"source":"oauth"},
 {"provider":"codex","signed_in":false,"source":"device_auth_expired"},
 {"provider":"grok","signed_in":false,"source":"none"},
 {"provider":"openai","signed_in":true,"source":"env"},
 {"provider":"deepseek","signed_in":null,"source":"unknown"},
 {"provider":"newone","signed_in":true,"source":"oauth"}
]}
EOF"#;

#[cfg(unix)]
fn states(reply: Reply) -> Vec<(Provider, ServiceState)> {
    match reply {
        Reply::Status { services, .. } => services
            .into_iter()
            .map(|s| (s.provider, s.state))
            .collect(),
        other => panic!("not a status: {other:?}"),
    }
}

#[cfg(unix)]
fn gone(pid: i32) -> bool {
    // SAFETY: signal 0 only checks that the pid exists.
    unsafe { libc::kill(pid, 0) != 0 }
}

#[cfg(unix)]
fn wait_gone(pid: i32) {
    let end = std::time::Instant::now() + Duration::from_secs(10);
    while !gone(pid) {
        assert!(std::time::Instant::now() < end, "pid {pid} still alive");
        std::thread::yield_now();
    }
}

#[cfg(unix)]
fn pid_file(path: &Path) -> i32 {
    let end = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(pid) = fs::read_to_string(path)
            .ok()
            .and_then(|t| t.trim().parse().ok())
        {
            return pid;
        }
        assert!(std::time::Instant::now() < end, "no pid file");
        std::thread::yield_now();
    }
}

/// K2: nothing a reply holds is more than the provider and the last four characters.
#[cfg(unix)]
#[test]
fn reply_never_carries_key() {
    let f = Fixture::new().chela("1.56.0", STATUS_JSON, "exit 0");
    let saved = f.save(KeyProvider::Anthropic, KEY);
    assert_eq!(
        saved,
        Reply::Saved {
            provider: KeyProvider::Anthropic,
            last4: Some("a1F4".into())
        }
    );
    let replies = [
        saved,
        f.handle(Request::Status { wait: false }),
        f.test("claude-sonnet-5"),
        f.handle(Request::Remove {
            provider: KeyProvider::Anthropic,
        }),
        f.save(KeyProvider::Openai, "has space"),
        Reply::Busy,
        Reply::Unavailable,
        Reply::Unsupported,
    ];
    for reply in replies {
        let json = serde_json::to_string(&reply).unwrap();
        for part in [&KEY[..KEY.len() - 4], "SECRET", "sk-test"] {
            assert!(!json.contains(part), "{json}");
        }
    }
}

/// K1 (request half), K3: no `Debug` or log line has the key.
#[test]
fn stop_log_never_has_key() {
    let request = Request::Save {
        provider: KeyProvider::Anthropic,
        key: KEY.into(),
    };
    let shown = format!("{request:?}");
    assert_eq!(shown, "Request::Save(****)");
    assert!(!shown.contains("SECRET"));
    // The log line is built from two fixed words and nothing else.
    let results = [
        TestResult::Works,
        TestResult::KeyRejected,
        TestResult::NotSignedIn,
        TestResult::Unreachable,
        TestResult::CredentialUnreadable,
        TestResult::ServiceError,
        TestResult::ServiceRejected,
        TestResult::ModelNotTestable,
        TestResult::Timeout,
        TestResult::NotRun,
    ];
    let mut codes: Vec<&'static str> = results.iter().map(|r| r.code()).collect();
    codes.extend(
        [
            KeyError::Invalid,
            KeyError::KeychainLocked,
            KeyError::KeychainDenied,
            KeyError::KeychainFailed,
            KeyError::Unsupported,
        ]
        .map(KeyError::code),
    );
    for action in ["status", "save", "remove", "test"] {
        for code in &codes {
            let line = log_line(action, code);
            assert_eq!(line, format!("chela-app: ai_services {action} {code}\n"));
            assert!(!line.contains("SECRET") && !line.contains("a1F4"));
        }
    }
    assert_eq!(request.action(), "save");
}

#[test]
fn save_and_remove_round_trip_through_store_and_cache() {
    let f = Fixture::new();
    assert_eq!(
        f.save(KeyProvider::Openai, "  sk-open-ai-key-9Z8Y \n"),
        Reply::Saved {
            provider: KeyProvider::Openai,
            last4: Some("9Z8Y".into()),
        }
    );
    assert!(f.store.holds(KeyProvider::Openai));
    assert_eq!(
        f.cache.saved(),
        [(KeyProvider::Openai, Some("9Z8Y".into()))]
    );
    let held = f
        .cache
        .credential(&f.store, Some(KeyProvider::Openai))
        .unwrap();
    assert_eq!(
        held.pair,
        Some(("OPENAI_API_KEY", "sk-open-ai-key-9Z8Y".to_owned()))
    );
    assert_eq!(
        f.handle(Request::Remove {
            provider: KeyProvider::Openai
        }),
        Reply::Removed {
            provider: KeyProvider::Openai
        }
    );
    assert!(!f.store.holds(KeyProvider::Openai) && f.cache.saved().is_empty());
    // Removing again (item already gone) is success.
    assert_eq!(
        f.handle(Request::Remove {
            provider: KeyProvider::Openai
        }),
        Reply::Removed {
            provider: KeyProvider::Openai
        }
    );
}

/// A short key is saved, but its last characters are not echoed.
#[test]
fn a_short_key_has_no_last4() {
    let f = Fixture::new();
    assert_eq!(
        f.save(KeyProvider::Deepseek, "sk-short"),
        Reply::Saved {
            provider: KeyProvider::Deepseek,
            last4: None,
        }
    );
}

#[test]
fn invalid_keys_are_refused_and_nothing_is_stored() {
    let f = Fixture::new();
    for bad in [
        "",
        "two words",
        "new\nline",
        &"k".repeat(513),
        &"k".repeat(keys::REQUEST_MAX + 1),
    ] {
        assert_eq!(
            f.save(KeyProvider::Anthropic, bad),
            Reply::Refused {
                reason: KeyError::Invalid
            }
        );
    }
    assert!(!f.store.holds(KeyProvider::Anthropic) && f.cache.saved().is_empty());
}

/// BC1: a locked or denied Keychain refuses with a fixed code and leaves the cache as it was.
#[test]
fn keychain_failures_are_fixed_codes_and_fail_closed() {
    let f = Fixture::new();
    f.save(KeyProvider::Anthropic, KEY);
    for e in [
        KeyError::KeychainLocked,
        KeyError::KeychainDenied,
        KeyError::KeychainFailed,
    ] {
        f.store.failing(Some(e));
        assert_eq!(
            f.save(KeyProvider::Anthropic, "sk-other-key-ZZZZ"),
            Reply::Refused { reason: e }
        );
        assert_eq!(
            f.cache.saved(),
            [(KeyProvider::Anthropic, Some("a1F4".into()))],
            "save kept the old key"
        );
        // A failed remove keeps the key the Keychain still holds.
        assert_eq!(
            f.handle(Request::Remove {
                provider: KeyProvider::Anthropic
            }),
            Reply::Refused { reason: e }
        );
        assert!(f.cache.has(KeyProvider::Anthropic));
    }
}

/// K6 / BC2: where keys are not offered nothing is stored, probed or shown. Platform independent:
/// the chela path does not exist, so any attempt to run it would show.
#[test]
fn unsupported_platform_hides_keys() {
    let mut f = Fixture::new();
    f.chela = Some(f.path("no-such-chela"));
    f.keys_on = false;
    assert_eq!(
        f.save(KeyProvider::Anthropic, KEY),
        Reply::Refused {
            reason: KeyError::Unsupported
        }
    );
    assert_eq!(
        f.handle(Request::Remove {
            provider: KeyProvider::Anthropic
        }),
        Reply::Refused {
            reason: KeyError::Unsupported
        }
    );
    assert_eq!(f.test("claude-sonnet-5"), Reply::Unsupported);
    assert_eq!(
        f.handle(Request::Status { wait: false }),
        Reply::Status {
            keys: false,
            checkable: false,
            live: true,
            services: vec![],
            saved: vec![],
            problem: None
        }
    );
    assert!(!f.store.holds(KeyProvider::Anthropic) && f.cache.saved().is_empty());
}

/// Review 10: a request that is not one of the four is a fixed refusal, whatever the page sent, and
/// nothing of it (field names, values) is in the reply.
#[test]
fn a_malformed_request_is_a_fixed_refusal() {
    for bad in [
        serde_json::json!({"action":"nope"}),
        serde_json::json!({"action":"save","provider":"openai","key":"sk-test-LEAKY-1234","extra":1}),
        serde_json::json!({"action":"save","provider":"zai","key":"sk-test-LEAKY-1234"}),
        serde_json::json!({"action":"save","provider":"openai","key":["sk-test-LEAKY-1234"]}),
        serde_json::json!("save"),
        serde_json::json!(null),
    ] {
        let reply = decode(bad).expect_err("refused");
        assert_eq!(
            reply,
            Reply::Refused {
                reason: KeyError::Invalid
            }
        );
        assert!(!serde_json::to_string(&reply).unwrap().contains("LEAKY"));
    }
    let ok = decode(serde_json::json!({"action":"status"}));
    assert!(matches!(ok, Ok(Request::Status { wait: false })));
    let waiting = decode(serde_json::json!({"action":"status","wait":true}));
    assert!(matches!(waiting, Ok(Request::Status { wait: true })));
}

/// The closed request: a bad provider or an extra field is refused by serde.
#[test]
fn request_is_closed() {
    let ok: Request =
        serde_json::from_str(r#"{"action":"save","provider":"openai","key":"k"}"#).unwrap();
    assert!(matches!(
        ok,
        Request::Save {
            provider: KeyProvider::Openai,
            ..
        }
    ));
    for bad in [
        r#"{"action":"save","provider":"zai","key":"k"}"#,
        r#"{"action":"save","provider":"openai","key":"k","extra":1}"#,
        r#"{"action":"nope"}"#,
        r#"{"action":"test"}"#,
        r#"{"action":"status","x":1}"#,
    ] {
        assert!(serde_json::from_str::<Request>(bad).is_err(), "{bad}");
    }
}

/// P1: a status check gets no key, a Test gets only its own provider's key and `CHELA_MODEL`, and
/// neither is in argv. The fake chela records sentinels only, never the inherited environment.
#[cfg(unix)]
#[test]
fn probe_env_has_key_argv_does_not() {
    let f = Fixture::new().chela("1.56.0", STATUS_JSON, "exit 0");
    f.save(KeyProvider::Anthropic, KEY);
    assert!(matches!(
        f.handle(Request::Status { wait: false }),
        Reply::Status {
            checkable: true,
            live: true,
            ..
        }
    ));
    assert_eq!(
        fs::read_to_string(f.path("status_argv")).unwrap(),
        "auth\nstatus\n--json\n"
    );
    // A status check is not a task: it gets no key.
    let status_env = fs::read_to_string(f.path("status_env")).unwrap();
    assert!(
        status_env.contains("ANTHROPIC_API_KEY=<unset>"),
        "{status_env}"
    );
    assert_eq!(
        f.test("claude-sonnet-5"),
        Reply::Tested {
            result: TestResult::Works
        }
    );
    assert_eq!(
        fs::read_to_string(f.path("test_argv")).unwrap(),
        "--self-test\n"
    );
    let env = fs::read_to_string(f.path("test_env")).unwrap();
    assert!(env.lines().any(|l| l == format!("ANTHROPIC_API_KEY={KEY}")));
    assert!(env.lines().any(|l| l == "CHELA_MODEL=claude-sonnet-5"));
    // Only the tested model's own provider key: a ChatGPT test gets none of the saved keys.
    f.save(KeyProvider::Openai, "sk-test-openai-ZZ99");
    assert_eq!(
        f.test("gpt-6"),
        Reply::Tested {
            result: TestResult::Works
        }
    );
    let env = fs::read_to_string(f.path("test_env")).unwrap();
    assert!(
        env.lines()
            .any(|l| l == "OPENAI_API_KEY=sk-test-openai-ZZ99")
    );
    assert!(
        env.lines().any(|l| l == "ANTHROPIC_API_KEY=<unset>"),
        "{env}"
    );
    for file in ["status_argv", "test_argv"] {
        assert!(
            !fs::read_to_string(f.path(file))
                .unwrap()
                .contains("sk-test")
        );
    }
}

/// Review 2: a key deleted or replaced in the Keychain outside the app is not supplied from the
/// cache; an unreadable Keychain withholds the key and refuses the Test.
#[cfg(unix)]
#[test]
fn test_reads_the_keychain_not_the_cache() {
    let f = Fixture::new().chela("1.56.0", STATUS_JSON, "exit 0");
    f.save(KeyProvider::Anthropic, KEY);
    // Replaced outside the app: the Keychain's value is what the child gets.
    f.store
        .set(
            KeyProvider::Anthropic,
            &ApiKey::parse("sk-test-OUTSIDE-b2G5").unwrap(),
        )
        .unwrap();
    f.test("claude-sonnet-5");
    let env = fs::read_to_string(f.path("test_env")).unwrap();
    assert!(
        env.contains("ANTHROPIC_API_KEY=sk-test-OUTSIDE-b2G5"),
        "{env}"
    );
    // Deleted outside the app: no key reaches the child, and the cache forgets it.
    f.store.delete(KeyProvider::Anthropic).unwrap();
    f.test("claude-sonnet-5");
    let env = fs::read_to_string(f.path("test_env")).unwrap();
    assert!(env.contains("ANTHROPIC_API_KEY=<unset>"), "{env}");
    assert!(!f.cache.has(KeyProvider::Anthropic));
    // Unreadable: refused with the fixed code, nothing run.
    f.save(KeyProvider::Anthropic, KEY);
    let _ = fs::remove_file(f.path("test_argv"));
    f.store.failing(Some(KeyError::KeychainLocked));
    assert_eq!(
        f.test("claude-sonnet-5"),
        Reply::Refused {
            reason: KeyError::KeychainLocked
        }
    );
    assert!(!f.path("test_argv").exists(), "the child never started");
}

/// Review 7: a Save, Replace or Remove while a Test runs makes its result about another
/// credential, so it is reported as not run, never as Works for the key that is gone.
#[cfg(unix)]
#[test]
fn a_credential_change_during_a_test_discards_the_result() {
    let f = Fixture::new().chela(
        "1.56.0",
        STATUS_JSON,
        "echo $$ > \"$0.pid\"; while [ ! -e \"$0.go\" ]; do sleep 0.05; done; exit 0",
    );
    f.save(KeyProvider::Anthropic, KEY);
    let go = f.path("chela.go");
    let reply = std::thread::scope(|scope| {
        let runner = scope.spawn(|| f.test("claude-sonnet-5"));
        pid_file(&f.path("chela.pid")); // the child holds the old key now
        assert!(matches!(
            f.handle(Request::Remove {
                provider: KeyProvider::Anthropic
            }),
            Reply::Removed { .. }
        ));
        fs::write(&go, "").unwrap();
        runner.join().unwrap()
    });
    assert_eq!(
        reply,
        Reply::Tested {
            result: TestResult::NotRun
        }
    );
    // The next Test is about the credential as it is now (none saved).
    assert_eq!(
        f.test("claude-sonnet-5"),
        Reply::Tested {
            result: TestResult::Works
        }
    );
}

/// P2: below 1.56.0 nothing is probed and Test is refused.
#[cfg(unix)]
#[test]
fn older_chela_is_not_checkable_and_not_testable() {
    let f = Fixture::new().chela("1.55.9", STATUS_JSON, "exit 0");
    assert_eq!(
        f.handle(Request::Status { wait: false }),
        Reply::Status {
            keys: true,
            checkable: false,
            live: true,
            services: vec![],
            saved: vec![],
            problem: None
        }
    );
    assert_eq!(f.test("claude-sonnet-5"), Reply::Unsupported);
    assert!(!f.path("status_argv").exists() && !f.path("test_argv").exists());
    // Keys still save on an older chela.
    assert!(matches!(
        f.save(KeyProvider::Anthropic, KEY),
        Reply::Saved { .. }
    ));
}

/// Status mapping: a saved key wins; chela's report otherwise; unknown labels are ignored;
/// Claude Code is never listed.
#[cfg(unix)]
#[test]
fn status_maps_chela_rows_and_saved_keys() {
    let f = Fixture::new().chela("1.56.0", STATUS_JSON, "exit 0");
    f.save(KeyProvider::Deepseek, KEY);
    assert_eq!(
        states(f.handle(Request::Status { wait: false })),
        [
            (Provider::Anthropic, ServiceState::SignedIn),
            (Provider::Chatgpt, ServiceState::NeedsSignIn),
            (Provider::Grok, ServiceState::NotSetUp),
            (Provider::Openai, ServiceState::SetOutside),
            (Provider::Deepseek, ServiceState::KeySaved),
            (Provider::Zai, ServiceState::Unknown),
            (Provider::Opencode, ServiceState::Unknown),
        ]
    );
    match f.handle(Request::Status { wait: false }) {
        Reply::Status { saved, .. } => assert_eq!(
            saved,
            [SavedKey {
                provider: KeyProvider::Deepseek,
                last4: Some("a1F4".into())
            }]
        ),
        other => panic!("{other:?}"),
    }
}

/// P6: malformed, oversized, failing or hanging status output is `unknown`, never raw text.
#[cfg(unix)]
#[test]
fn bad_status_output_is_unknown() {
    for status in [
        "echo 'not json'",
        "echo '{\"providers\":\"x\"}'",
        "printf '{\"providers\":[' ; head -c 70000 /dev/zero | tr '\\0' ' '",
        "exit 3",
        "",
    ] {
        let f = Fixture::new().chela("1.56.0", status, "exit 0");
        let all = states(f.handle(Request::Status { wait: false }));
        assert_eq!(all.len(), 7, "{status}");
        assert!(
            all.iter().all(|(_, s)| *s == ServiceState::Unknown),
            "{status}"
        );
    }
}

/// P5 / BC12: an `agent/` model or one outside the catalog is refused and nothing runs.
#[cfg(unix)]
#[test]
fn test_refuses_claude_code_and_unknown_models() {
    let f = Fixture::new().chela("1.56.0", STATUS_JSON, "exit 0");
    for model in ["agent/claude-x", "not-in-catalog", ""] {
        assert_eq!(
            f.test(model),
            Reply::Refused {
                reason: KeyError::Invalid
            },
            "{model}"
        );
    }
    assert!(!f.path("test_argv").exists());
    let none = Fixture::new();
    assert_eq!(none.test("claude-sonnet-5"), Reply::Unavailable);
}

/// P4 / BC11: one probe at a time. Test is refused as busy; a status request does not need the
/// slot for what is saved and what this chela can do (review 6).
#[cfg(unix)]
#[test]
fn a_second_probe_is_busy_and_status_does_not_depend_on_the_slot() {
    let f = Fixture::new().chela("1.56.0", STATUS_JSON, "exit 0");
    f.save(KeyProvider::Deepseek, KEY);
    let held = Slot::take(&f.slot).unwrap();
    assert_eq!(f.test("claude-sonnet-5"), Reply::Busy);
    match f.handle(Request::Status { wait: false }) {
        Reply::Status {
            checkable,
            live,
            saved,
            services,
            ..
        } => {
            assert!(checkable && !live);
            assert_eq!(saved.len(), 1);
            let deepseek = services.iter().find(|s| s.provider == Provider::Deepseek);
            assert_eq!(deepseek.map(|s| s.state), Some(ServiceState::KeySaved));
        }
        other => panic!("{other:?}"),
    }
    drop(held);
    assert_eq!(
        f.test("claude-sonnet-5"),
        Reply::Tested {
            result: TestResult::Works
        }
    );
    assert!(
        Slot::take(&f.slot).is_some(),
        "the slot is released after a run"
    );
}

/// Review 6: a status request that arrives while a Test runs is answered live once it ends.
#[cfg(unix)]
#[test]
fn status_waits_for_a_running_test_and_then_checks_live() {
    let mut f = Fixture::new().chela("1.56.0", STATUS_JSON, "exit 0");
    f.slot_wait = LONG;
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    let reply = std::thread::scope(|scope| {
        let held = Slot::take(&f.slot).unwrap();
        let holder = scope.spawn(move || {
            release_rx.recv().unwrap();
            drop(held);
        });
        release_tx.send(()).unwrap();
        let reply = f.handle(Request::Status { wait: true });
        holder.join().unwrap();
        reply
    });
    assert!(matches!(
        reply,
        Reply::Status {
            checkable: true,
            live: true,
            ..
        }
    ));
}

fn exited(code: i32, err: &str) -> probe::Ran {
    probe::Ran::Exited {
        code: Some(code),
        stdout: Vec::new(),
        stderr: err.as_bytes().to_vec(),
    }
}

/// P8: each fixed token maps to its result; any other text is `service_error`.
#[test]
fn stderr_classification_table() {
    let fail = |why: &str| {
        format!(
            "self-test: FAIL startup: provider unavailable ({why}): some text\nself-test: FAILED\n"
        )
    };
    let cases = [
        (exited(0, ""), false, TestResult::Works),
        (
            exited(1, &fail("provider_auth")),
            true,
            TestResult::KeyRejected,
        ),
        (
            exited(1, &fail("provider_auth")),
            false,
            TestResult::NotSignedIn,
        ),
        (
            exited(1, &fail("provider_unreachable")),
            true,
            TestResult::Unreachable,
        ),
        (
            exited(1, &fail("credential_unreadable")),
            false,
            TestResult::CredentialUnreadable,
        ),
        (
            exited(
                1,
                "self-test: FAIL startup: agent/ models are not supported — set CHELA_MODEL",
            ),
            false,
            TestResult::ModelNotTestable,
        ),
        (
            exited(1, "self-test: FAIL echo: reworded"),
            true,
            TestResult::ServiceError,
        ),
        (
            exited(1, &fail("something_new")),
            true,
            TestResult::ServiceError,
        ),
        // chela 1.56.0 self_test.rs: the echo check failed after the request was sent.
        (
            exited(
                1,
                "self-test: FAIL echo task: echo task failed: HTTP 401\nself-test: FAILED\n",
            ),
            true,
            TestResult::ServiceRejected,
        ),
        // The echo check failing for another reason is not an HTTP rejection.
        (
            exited(
                1,
                "self-test: FAIL echo task: model answered without making a `bash` tool call\n",
            ),
            true,
            TestResult::ServiceError,
        ),
        // chela's own 25 s limit exits 1 well before the host's wait.
        (
            exited(1, "self-test: FAIL self-test: timed out after 25s\n"),
            false,
            TestResult::Timeout,
        ),
        (exited(2, ""), false, TestResult::ServiceError),
        (
            probe::Ran::Exited {
                code: None,
                stdout: vec![],
                stderr: vec![],
            },
            false,
            TestResult::ServiceError,
        ),
        (probe::Ran::TimedOut, false, TestResult::Timeout),
        (probe::Ran::NotRun, false, TestResult::NotRun),
    ];
    for (ran, own_key, want) in cases {
        assert_eq!(classify(&ran, own_key), want);
    }
}

/// End to end: a failing fake chela's stderr is classified; its text never reaches the reply.
#[cfg(unix)]
#[test]
fn a_failed_self_test_is_a_fixed_result() {
    let f = Fixture::new().chela(
        "1.56.0",
        STATUS_JSON,
        "echo 'self-test: FAIL startup: provider unavailable (provider_auth): bad sk-test-LEAK' >&2; exit 1",
    );
    f.save(KeyProvider::Anthropic, KEY);
    let reply = f.test("claude-sonnet-5");
    assert_eq!(
        reply,
        Reply::Tested {
            result: TestResult::KeyRejected
        }
    );
    assert!(!serde_json::to_string(&reply).unwrap().contains("LEAK"));
}

/// P3 / BC10: a run past its deadline times out and its own process group (child and grandchild)
/// is gone. The deadline is injected: it expires once the script says both pids are published,
/// not after a guessed time.
#[cfg(unix)]
#[test]
fn a_hanging_self_test_times_out_and_its_group_is_stopped() {
    let f = Fixture::new().chela(
        "1.56.0",
        STATUS_JSON,
        "sleep 1000 & echo $! > \"$0.gpid\"; echo $$ > \"$0.pid\"; echo ready > \"$0.ready\"; wait",
    );
    let ready = f.path("chela.ready");
    let chela = f.chela.clone().unwrap();
    let cancel = Cancel::default();
    let ran = probe::run_until(&chela, &["--self-test"], &[], &|| ready.exists(), &cancel);
    assert!(matches!(ran, probe::Ran::TimedOut));
    let (pid, grandchild) = (
        pid_file(&f.path("chela.pid")),
        pid_file(&f.path("chela.gpid")),
    );
    wait_gone(pid);
    wait_gone(grandchild);
}

/// Review 3: stopping a child that was reaped elsewhere signals nothing and does not wait out the grace.
#[cfg(unix)]
#[test]
fn stopping_a_child_we_no_longer_own_sends_no_signal() {
    let mut child = std::process::Command::new("true").spawn().unwrap();
    let pid = libc::pid_t::try_from(child.id()).unwrap();
    // Reaped behind the standard library's back: waitid can no longer see it.
    let mut status = 0;
    // SAFETY: waits for our own child by pid.
    assert_eq!(unsafe { libc::waitpid(pid, &mut status, 0) }, pid);
    assert!(matches!(
        crate::setup_cmd::peek_exit(&mut child),
        crate::setup_cmd::Peek::Lost
    ));
    let started = std::time::Instant::now();
    probe::stop(child);
    assert!(started.elapsed() < Duration::from_millis(400));
}

/// P7: a cancel (what app shutdown does) stops a running Test and reaps its group.
#[cfg(unix)]
#[test]
fn a_cancel_stops_a_running_self_test() {
    let f = Fixture::new().chela(
        "1.56.0",
        STATUS_JSON,
        "echo $$ > \"$0.pid\"; exec sleep 1000",
    );
    let pid_path = f.path("chela.pid");
    let cancel = f.cancel.clone();
    let stopper = std::thread::spawn(move || {
        pid_file(&pid_path); // the probe is running
        cancel.cancel();
    });
    // test_wait is LONG: only the cancel can end this run.
    assert_eq!(
        f.test("claude-sonnet-5"),
        Reply::Tested {
            result: TestResult::Timeout
        }
    );
    stopper.join().unwrap();
    wait_gone(pid_file(&f.path("chela.pid")));
}
