//! No test reads the real Keychain, `~/.chela` or the app's config dir: the store is in memory
//! and `chela` is a script in a temp folder that records its argv and environment.
use super::*;
use crate::connectors::run::Cancel;
use crate::keys::tests::MemoryStore;
use std::cell::RefCell;
use std::fs;
use std::path::PathBuf;

const KEY: &str = "sk-test-SECRETVALUE-a1F4";
const LONG: Duration = Duration::from_secs(20);
/// A status request that finds a Test running gives up quickly in tests.
const SLOT_WAIT: Duration = Duration::from_millis(100);

struct Fixture {
    dir: tempfile::TempDir,
    store: MemoryStore,
    slot: ProbeSlot,
    cancel: Cancel,
    chela: Option<PathBuf>,
    keys_on: bool,
    notice: Option<crate::keys::KeyNotice>,
    test_wait: Duration,
    slot_wait: Duration,
    status_wait: Duration,
    /// The config models and the models already on, as the host would report them (#486).
    config_ids: Vec<String>,
    added: Vec<String>,
    /// What the host's `set_model` answers, and what it was asked.
    model_answer: fn() -> ModelSave,
    /// A key in the host's environment only (#486), and whether model choice is on.
    env_key: bool,
    choice: bool,
    model_calls: RefCell<Vec<(Provider, String, bool)>>,
    /// What the host's live list answers, and how often it was asked (#491).
    list_answer: fn() -> Result<Vec<String>, ()>,
    list_calls: std::cell::Cell<usize>,
}

impl Fixture {
    fn new() -> Self {
        Fixture {
            dir: tempfile::tempdir().unwrap(),
            store: MemoryStore::default(),
            slot: ProbeSlot::new(),
            cancel: Cancel::default(),
            chela: None,
            keys_on: true,
            notice: None,
            test_wait: LONG,
            slot_wait: SLOT_WAIT,
            status_wait: LONG,
            config_ids: Vec::new(),
            added: Vec::new(),
            env_key: false,
            choice: true,
            model_answer: || ModelSave::Saved(vec!["opencode/glm-5.2".into()]),
            model_calls: RefCell::new(Vec::new()),
            list_answer: || Err(()),
            list_calls: std::cell::Cell::new(0),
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
             rec() {{ for n in ANTHROPIC_API_KEY OPENAI_API_KEY DEEPSEEK_API_KEY OPENCODE_API_KEY; do\n\
             eval v=\"\\${{$n}}\"\n\
             case \"$v\" in '') echo \"$n=<unset>\";; sk-test-*) echo \"$n=$v\";; *) echo \"$n=<other>\";; esac\n\
             done; case \"$CHELA_MODEL\" in '') echo 'CHELA_MODEL=<unset>';; claude-sonnet-5|chela/claude-sonnet-5|gpt-6|chela/gpt-6|opencode/deepseek-v4.1-flash|opencode/kimi-k3) echo \"CHELA_MODEL=$CHELA_MODEL\";; *) echo 'CHELA_MODEL=<other>';; esac; }}\n\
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
                "claude-sonnet-5"
                    | "chela/claude-sonnet-5"
                    | "gpt-6"
                    | "chela/gpt-6"
                    | "deepseek-v4"
                    | "opencode/deepseek-v4.1-flash"
                    | "agent/claude-x"
                    | "chela/agent/claude-x"
            )
        };
        let added = || self.added.clone();
        let config_ids = || self.config_ids.clone();
        let set_model = |provider: Provider, id: &str, on: bool| {
            self.model_calls
                .borrow_mut()
                .push((provider, id.to_owned(), on));
            (self.model_answer)()
        };
        let list = |_: AddProvider| {
            self.list_calls.set(self.list_calls.get() + 1);
            (self.list_answer)()
        };
        let env_key = |_: KeyProvider| self.env_key;
        let model_choice = || self.choice;
        let ctx = Ctx {
            keys_on: self.keys_on,
            notice: self.notice,
            store: &self.store,
            slot: &self.slot,
            chela: self.chela.as_deref(),
            in_catalog: &in_catalog,
            added: &added,
            env_key: &env_key,
            model_choice: &model_choice,
            config_ids: &config_ids,
            set_model: &set_model,
            list: &list,
            slot_wait: self.slot_wait,
            status_wait: self.status_wait,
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

const OPENCODE_IDS: [&str; 2] = ["opencode/deepseek-v4.1-flash", "opencode/glm-5.3"];

/// The `models` rows a status carries: OpenCode with its two suggestions, and Claude Code,
/// which is always ready (#491).
fn opencode_models(added: &[&str]) -> Vec<AddableModels> {
    opencode_models_with(added, false)
}

fn opencode_models_with(added: &[&str], key_present: bool) -> Vec<AddableModels> {
    vec![
        AddableModels {
            provider: AddProvider::Opencode,
            key_present,
            addable: OPENCODE_IDS.to_vec(),
            added: added.iter().map(|id| (*id).to_owned()).collect(),
        },
        AddableModels {
            provider: AddProvider::ClaudeCode,
            key_present: true,
            addable: vec!["agent/sonnet", "agent/opus", "agent/haiku"],
            added: Vec::new(),
        },
        AddableModels {
            provider: AddProvider::Grok,
            key_present: true,
            addable: Vec::new(),
            added: Vec::new(),
        },
        AddableModels {
            provider: AddProvider::Chatgpt,
            key_present: true,
            addable: Vec::new(),
            added: Vec::new(),
        },
    ]
}

fn model_request(provider: &str, model: &str, on: bool) -> Request {
    decode(serde_json::json!({"action":"model","provider":provider,"model":model,"on":on})).unwrap()
}

/// #486 T-A1: an id outside the closed list, or for another provider, is refused before the host
/// is asked.
#[test]
fn model_action_refuses_ids_outside_the_closed_list() {
    let f = Fixture::new();
    for (provider, id) in [
        ("opencode", "opencode/"),
        ("opencode", "glm-5.2"),
        ("opencode", "kimi-k3"),
        ("opencode", "-x"),
        ("opencode", "opencode/-x"),
        ("opencode", "opencode/a b"),
        ("opencode", "opencode/a//b"),
        ("opencode", "opencode/../x"),
        ("opencode", "agent/sonnet"),
        ("opencode", "chela/opencode/x"),
        ("claude_code", "agent/"),
        ("claude_code", "agent/-x"),
        ("claude_code", "opencode/kimi-k3"),
        ("claude_code", "sonnet"),
    ] {
        assert_eq!(
            f.handle(model_request(provider, id, true)),
            Reply::ModelRefused {
                reason: ModelProblem::InvalidId
            },
            "{id}"
        );
    }
    // A provider the card does not have is refused whole, as any unknown request.
    for provider in ["anthropic", "openai", "deepseek", "zai"] {
        assert!(
            decode(serde_json::json!({"action":"model","provider":provider,"model":"x","on":true}))
                .is_err(),
            "{provider}"
        );
    }
    assert!(f.model_calls.borrow().is_empty());
    // Too long to be an id: refused as invalid, never forwarded.
    let long = "a".repeat(keys::REQUEST_MAX + 1);
    assert_eq!(
        f.handle(model_request("opencode", &long, true)),
        Reply::Refused {
            reason: KeyError::Invalid
        }
    );
    assert!(f.model_calls.borrow().is_empty());
}

/// #491: an id typed by hand that passes the id rule reaches the host, for either card, and the
/// reply names the card's provider.
#[test]
fn model_action_saves_an_id_typed_by_hand_for_each_card() {
    let f = Fixture::new();
    for (provider, id, wire) in [
        (AddProvider::Opencode, "opencode/kimi-k3", "opencode"),
        (
            AddProvider::ClaudeCode,
            "agent/claude-opus-5",
            "claude_code",
        ),
        (AddProvider::Grok, "grok-sub/grok-4.7", "grok"),
        (AddProvider::Chatgpt, "chatgpt-codex/gpt-6.2", "chatgpt"),
    ] {
        let reply = f.handle(model_request(wire, id, true));
        assert!(matches!(reply, Reply::ModelSaved { provider: got, .. } if got == provider));
        assert_eq!(f.model_calls.borrow().last().unwrap().1, id);
    }
    assert_eq!(f.model_calls.borrow().len(), 4);
    // An id of another service is refused before the host is asked.
    for (wire, id) in [
        ("grok", "chatgpt-codex/gpt-6.2"),
        ("chatgpt", "grok-sub/grok-4.7"),
        ("grok", "grok-sub/"),
        ("chatgpt", "chatgpt-codex/-x"),
    ] {
        assert_eq!(
            f.handle(model_request(wire, id, true)),
            Reply::ModelRefused {
                reason: ModelProblem::InvalidId
            }
        );
    }
    assert_eq!(f.model_calls.borrow().len(), 4);
}

/// #491: Claude Code needs no key, so a model is saved with none and the reply says so.
#[test]
fn a_claude_code_model_is_saved_without_a_key() {
    let mut f = Fixture::new();
    f.model_answer = || ModelSave::Saved(vec!["agent/opus".into(), "opencode/glm-5.2".into()]);
    let reply = f.handle(model_request("claude_code", "agent/opus", true));
    // The reply lists only the ids that route to the card's own provider.
    assert_eq!(
        serde_json::to_value(&reply).unwrap(),
        serde_json::json!({"outcome":"model_saved","provider":"claude_code","added":["agent/opus"]})
    );
    assert_eq!(
        f.model_calls.take(),
        [(Provider::ClaudeCode, "agent/opus".to_owned(), true)]
    );
}

/// #491: status has a Claude Code row, ready without a key, and OpenCode keeps its own gate.
#[test]
fn status_lists_a_claude_code_row_ready_without_a_key() {
    let mut f = Fixture::new();
    f.added = vec!["agent/opus".into(), "opencode/kimi-k3".into()];
    let Reply::Status { models, .. } = f.handle(Request::Status { wait: false }) else {
        panic!("status")
    };
    assert_eq!(
        serde_json::to_value(&models).unwrap(),
        serde_json::json!([
            {"provider":"opencode","key_present":false,
             "addable":["opencode/deepseek-v4.1-flash","opencode/glm-5.3"],
             "added":["opencode/kimi-k3"]},
            {"provider":"claude_code","key_present":true,
             "addable":["agent/sonnet","agent/opus","agent/haiku"],
             "added":["agent/opus"]},
            {"provider":"grok","key_present":true,"addable":[],"added":[]},
            {"provider":"chatgpt","key_present":true,"addable":[],"added":[]}
        ])
    );
    // A config model is left out of the suggestions.
    f.config_ids = vec!["agent/sonnet".into()];
    let Reply::Status { models, .. } = f.handle(Request::Status { wait: false }) else {
        panic!("status")
    };
    assert_eq!(models[1].addable, ["agent/opus", "agent/haiku"]);
}

/// #491: a provider row stays even when every suggestion is already a config model, so a custom
/// id the person added still shows. (The current page skips a row with no `addable`, as before.)
#[test]
fn a_provider_row_stays_when_no_suggestion_is_left() {
    let mut f = Fixture::new();
    f.config_ids = vec![
        "agent/sonnet".into(),
        "agent/opus".into(),
        "agent/haiku".into(),
    ];
    f.added = vec!["agent/claude-opus-5".into()];
    let Reply::Status { models, .. } = f.handle(Request::Status { wait: false }) else {
        panic!("status")
    };
    assert_eq!(
        serde_json::to_value(&models[1]).unwrap(),
        serde_json::json!({"provider":"claude_code","key_present":true,
            "addable":[],"added":["agent/claude-opus-5"]})
    );
}

/// #486 T-A2: a listed id goes to the host once, and the reply has an exact shape.
#[test]
fn model_action_saves_a_listed_id_and_the_reply_shape_is_exact() {
    let f = Fixture::new();
    let reply = f.handle(model_request("opencode", "opencode/glm-5.2", true));
    assert_eq!(
        reply,
        Reply::ModelSaved {
            provider: AddProvider::Opencode,
            added: vec!["opencode/glm-5.2".into()],
            configured: false
        }
    );
    assert_eq!(
        f.model_calls.take(),
        [(Provider::Opencode, "opencode/glm-5.2".to_owned(), true)]
    );
    assert_eq!(
        serde_json::to_value(&reply).unwrap(),
        serde_json::json!({"outcome":"model_saved","provider":"opencode","added":["opencode/glm-5.2"]})
    );
    for (answer, reason, word) in [
        (
            (|| ModelSave::Full) as fn() -> ModelSave,
            ModelProblem::Full,
            "full",
        ),
        (|| ModelSave::NotSaved, ModelProblem::NotSaved, "not_saved"),
        (
            || ModelSave::NotOffered,
            ModelProblem::NotOffered,
            "not_offered",
        ),
    ] {
        let mut f = Fixture::new();
        f.model_answer = answer;
        let reply = f.handle(model_request("opencode", "opencode/glm-5.2", false));
        assert_eq!(reply, Reply::ModelRefused { reason });
        assert_eq!(
            serde_json::to_value(&reply).unwrap(),
            serde_json::json!({"outcome":"model_refused","reason":word})
        );
    }
    // Without keys on this host the action is not offered.
    let mut f = Fixture::new();
    f.keys_on = false;
    assert_eq!(
        f.handle(model_request("opencode", "opencode/glm-5.2", true)),
        Reply::Unsupported
    );
    assert!(f.model_calls.borrow().is_empty());
}

/// #486 T-A3: status lists only the providers that have a closed list, minus the config models,
/// and which are on.
#[test]
fn status_lists_the_addable_models_of_providers_with_a_list() {
    let mut f = Fixture::new();
    f.added = vec!["opencode/glm-5.3".into(), "glm-5.2".into()];
    f.config_ids = vec!["agent/claude-sonnet-5".into(), "opencode/glm-5.3".into()];
    let Reply::Status { models, .. } = f.handle(Request::Status { wait: false }) else {
        panic!("status")
    };
    assert_eq!(
        models[0],
        AddableModels {
            provider: AddProvider::Opencode,
            key_present: false,
            addable: vec!["opencode/deepseek-v4.1-flash"],
            added: vec!["opencode/glm-5.3".into()],
        }
    );
    assert_eq!(
        serde_json::to_value(&models[0]).unwrap(),
        serde_json::json!({"provider":"opencode","key_present":false,
            "addable":["opencode/deepseek-v4.1-flash"],
            "added":["opencode/glm-5.3"]})
    );
}

/// #491: an Add of an id the config already offers is a success that says so, and the reply carries the flag only then.
#[test]
fn a_model_the_config_already_offers_is_reported_as_configured() {
    let mut f = Fixture::new();
    f.model_answer = || ModelSave::Configured(vec![]);
    let reply = f.handle(model_request("claude_code", "agent/claude-x", true));
    assert_eq!(
        serde_json::to_value(&reply).unwrap(),
        serde_json::json!({"outcome":"model_saved","provider":"claude_code","added":[],"configured":true})
    );
    assert!(matches!(
        reply,
        Reply::ModelSaved {
            configured: true,
            ..
        }
    ));
}

/// #486 T-A4/T-A5: the log line for a model change is two fixed words, and an extra field is
/// refused whole.
#[test]
fn model_log_line_has_no_id_and_unknown_fields_are_refused() {
    assert_eq!(
        log_line(
            "model",
            Reply::ModelSaved {
                provider: AddProvider::Opencode,
                added: vec![],
                configured: false
            }
            .code()
        ),
        "chela-app: ai_services model model_saved\n"
    );
    assert_eq!(
        log_line(
            "model",
            Reply::ModelRefused {
                reason: ModelProblem::Full
            }
            .code()
        ),
        "chela-app: ai_services model model_refused\n"
    );
    assert_eq!(
        format!("{:?}", model_request("opencode", "opencode/glm-5.2", true)),
        "Request::Model"
    );
    assert_eq!(
        model_request("opencode", "opencode/glm-5.2", true).action(),
        "model"
    );
    for bad in [
        serde_json::json!({"action":"model","provider":"opencode","model":"opencode/glm-5.2","on":true,"extra":1}),
        serde_json::json!({"action":"model","provider":"opencode","model":"opencode/glm-5.2"}),
        serde_json::json!({"action":"model","provider":"zai","model":"opencode/glm-5.2","on":true}),
    ] {
        assert_eq!(
            decode(bad).unwrap_err(),
            Reply::Refused {
                reason: KeyError::Invalid
            }
        );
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
            KeyError::StoreFailed,
            KeyError::StoreUnreadable,
            KeyError::Unsupported,
        ]
        .map(KeyError::code),
    );
    for action in ["status", "save", "remove", "test", "model"] {
        for code in &codes {
            let line = log_line(action, code);
            assert_eq!(line, format!("chela-app: ai_services {action} {code}\n"));
            assert!(!line.contains("SECRET") && !line.contains("a1F4"));
        }
    }
    assert_eq!(request.action(), "save");
}

#[test]
fn save_and_remove_round_trip_through_the_store() {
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
        keys::snapshot(&f.store).saved,
        [(KeyProvider::Openai, Some("9Z8Y".into()))]
    );
    assert_eq!(
        f.handle(Request::Remove {
            provider: KeyProvider::Openai
        }),
        Reply::Removed {
            provider: KeyProvider::Openai
        }
    );
    assert!(!f.store.holds(KeyProvider::Openai) && keys::snapshot(&f.store).saved.is_empty());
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
    assert!(!f.store.holds(KeyProvider::Anthropic) && keys::snapshot(&f.store).saved.is_empty());
}

/// BC1: an unwritable or unreadable key file refuses with a fixed code and leaves the keys as they were.
#[test]
fn store_failures_are_fixed_codes_and_fail_closed() {
    let f = Fixture::new();
    f.save(KeyProvider::Anthropic, KEY);
    for e in [KeyError::StoreFailed, KeyError::StoreUnreadable] {
        f.store.failing(Some(e));
        assert_eq!(
            f.save(KeyProvider::Anthropic, "sk-other-key-ZZZZ"),
            Reply::Refused { reason: e }
        );
        f.store.failing(None);
        assert_eq!(
            keys::snapshot(&f.store).saved,
            [(KeyProvider::Anthropic, Some("a1F4".into()))],
            "save kept the old key"
        );
        f.store.failing(Some(e));
        // A failed remove keeps the key the file still holds.
        assert_eq!(
            f.handle(Request::Remove {
                provider: KeyProvider::Anthropic
            }),
            Reply::Refused { reason: e }
        );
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
            problem: None,
            notice: None,
            models: vec![],
        }
    );
    assert!(!f.store.holds(KeyProvider::Anthropic) && keys::snapshot(&f.store).saved.is_empty());
}

/// #476: a failed Keychain move rides the status as a fixed notice, and a clean one carries none.
#[test]
fn status_reports_a_failed_keychain_move() {
    let mut f = Fixture::new();
    let notice = |f: &Fixture| match f.handle(Request::Status { wait: false }) {
        Reply::Status { notice, .. } => notice,
        other => panic!("{other:?}"),
    };
    assert_eq!(notice(&f), None);
    f.notice = Some(crate::keys::KeyNotice::KeychainMoveFailed);
    assert_eq!(notice(&f), Some(crate::keys::KeyNotice::KeychainMoveFailed));
    let wire = serde_json::to_value(f.handle(Request::Status { wait: false })).unwrap();
    assert_eq!(wire["notice"], "keychain_move_failed");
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
    assert_eq!(result_of(f.test("claude-sonnet-5")), TestResult::Works);
    assert_eq!(
        fs::read_to_string(f.path("test_argv")).unwrap(),
        "--self-test\n"
    );
    let env = fs::read_to_string(f.path("test_env")).unwrap();
    assert!(env.lines().any(|l| l == format!("ANTHROPIC_API_KEY={KEY}")));
    assert!(env.lines().any(|l| l == "CHELA_MODEL=claude-sonnet-5"));
    // Only the tested model's own provider key: a ChatGPT test gets none of the saved keys.
    f.save(KeyProvider::Openai, "sk-test-openai-ZZ99");
    assert_eq!(result_of(f.test("gpt-6")), TestResult::Works);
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

/// The Keychain is the authority: a key deleted or replaced outside the app is not supplied from
/// memory (there is none); an unreadable Keychain refuses the Test. The result says which key it
/// was about, so the page can tell whether it still describes the current one.
#[cfg(unix)]
#[test]
fn test_reads_the_keychain_and_says_which_key_it_used() {
    let f = Fixture::new().chela("1.56.0", STATUS_JSON, "exit 0");
    f.save(KeyProvider::Anthropic, KEY);
    assert_eq!(
        f.test("claude-sonnet-5"),
        Reply::Tested {
            result: TestResult::Works,
            provider: Some(KeyProvider::Anthropic),
            app_key: true,
            last4: Some("a1F4".into()),
        }
    );
    // Replaced outside the app: the Keychain's value is what the child gets, and what is reported.
    f.store
        .set(
            KeyProvider::Anthropic,
            &ApiKey::parse("sk-test-OUTSIDE-b2G5").unwrap(),
        )
        .unwrap();
    let reply = f.test("chela/claude-sonnet-5");
    assert!(matches!(&reply, Reply::Tested { last4: Some(l), .. } if l == "b2G5"));
    let env = fs::read_to_string(f.path("test_env")).unwrap();
    assert!(
        env.contains("ANTHROPIC_API_KEY=sk-test-OUTSIDE-b2G5"),
        "{env}"
    );
    // Deleted outside the app: no key reaches the child, and the result says none was used.
    f.store.delete(KeyProvider::Anthropic).unwrap();
    assert_eq!(
        f.test("claude-sonnet-5"),
        Reply::Tested {
            result: TestResult::Works,
            provider: Some(KeyProvider::Anthropic),
            app_key: false,
            last4: None,
        }
    );
    let env = fs::read_to_string(f.path("test_env")).unwrap();
    assert!(env.contains("ANTHROPIC_API_KEY=<unset>"), "{env}");
    // A model whose service takes no app key says so (ChatGPT).
    assert!(matches!(
        f.test("gpt-6"),
        Reply::Tested {
            provider: Some(KeyProvider::Openai),
            app_key: false,
            ..
        }
    ));
    // Unreadable: refused with the fixed code, nothing run.
    f.save(KeyProvider::Anthropic, KEY);
    let _ = fs::remove_file(f.path("test_argv"));
    f.store.failing(Some(KeyError::StoreFailed));
    assert_eq!(
        f.test("claude-sonnet-5"),
        Reply::Refused {
            reason: KeyError::StoreFailed
        }
    );
    assert!(!f.path("test_argv").exists(), "the child never started");
}

/// A prefixed OpenAI model is tested with the OpenAI key (chela strips `chela/` before routing),
/// and eligibility follows the same routing: `chela/agent/` is Claude Code and is refused.
#[cfg(unix)]
#[test]
fn prefixed_models_use_chelas_routing() {
    let f = Fixture::new().chela("1.56.0", STATUS_JSON, "exit 0");
    f.save(KeyProvider::Anthropic, KEY);
    f.save(KeyProvider::Openai, "sk-test-openai-ZZ99");
    let reply = f.test("chela/gpt-6");
    assert!(matches!(
        &reply,
        Reply::Tested { provider: Some(KeyProvider::Openai), app_key: true, last4: Some(l), .. } if l == "ZZ99"
    ));
    let env = fs::read_to_string(f.path("test_env")).unwrap();
    assert!(env.contains("OPENAI_API_KEY=sk-test-openai-ZZ99"), "{env}");
    assert!(env.contains("ANTHROPIC_API_KEY=<unset>"), "{env}");
}

/// #482: an OpenCode model is tested with the OpenCode key only, never the DeepSeek one (the
/// `opencode/` prefix is routed before `deepseek-`), and a saved OpenCode key shows as saved.
#[cfg(unix)]
#[test]
fn an_opencode_model_is_tested_with_the_opencode_key_only() {
    let f = Fixture::new().chela("1.56.0", STATUS_JSON, "exit 0");
    f.save(KeyProvider::Deepseek, "sk-test-deepseek-DD11");
    f.save(KeyProvider::Opencode, "sk-test-opencode-OC42");
    let reply = f.test("opencode/deepseek-v4.1-flash");
    assert!(matches!(
        &reply,
        Reply::Tested { provider: Some(KeyProvider::Opencode), app_key: true, last4: Some(l), .. } if l == "OC42"
    ));
    let env = fs::read_to_string(f.path("test_env")).unwrap();
    assert!(
        env.contains("OPENCODE_API_KEY=sk-test-opencode-OC42"),
        "{env}"
    );
    assert!(env.contains("DEEPSEEK_API_KEY=<unset>"), "{env}");
    assert!(
        env.contains("CHELA_MODEL=opencode/deepseek-v4.1-flash"),
        "{env}"
    );
    match f.handle(Request::Status { wait: true }) {
        Reply::Status {
            services, saved, ..
        } => {
            assert!(saved.iter().any(|k| k.provider == KeyProvider::Opencode));
            assert!(
                services
                    .iter()
                    .any(|s| s.provider == Provider::Opencode && s.state == ServiceState::KeySaved)
            );
        }
        other => panic!("{other:?}"),
    }
}

/// A status response is built from one read of the Keychain after the probe: a key removed while
/// the request waited for the slot is not reported saved, mask and `key_saved` alike.
#[cfg(unix)]
#[test]
fn status_reads_the_keychain_once_after_waiting_for_the_slot() {
    let mut f = Fixture::new().chela("1.56.0", STATUS_JSON, "exit 0");
    f.slot_wait = LONG;
    f.save(KeyProvider::Deepseek, KEY);
    let (go_tx, go_rx) = std::sync::mpsc::channel::<()>();
    let reply = std::thread::scope(|scope| {
        let held = Slot::take(&f.slot).unwrap();
        let store = &f.store;
        let holder = scope.spawn(move || {
            go_rx.recv().unwrap();
            // The key goes away while the status request is (maybe) waiting.
            store.delete(KeyProvider::Deepseek).unwrap();
            drop(held);
        });
        go_tx.send(()).unwrap();
        let reply = f.handle(Request::Status { wait: true });
        holder.join().unwrap();
        reply
    });
    match reply {
        Reply::Status {
            live,
            saved,
            services,
            ..
        } => {
            assert!(live);
            // Whichever side of the delete the read fell on, the two views agree.
            let listed = saved.iter().any(|k| k.provider == KeyProvider::Deepseek);
            let marked = services
                .iter()
                .any(|s| s.provider == Provider::Deepseek && s.state == ServiceState::KeySaved);
            assert_eq!(listed, marked);
        }
        other => panic!("{other:?}"),
    }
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
            problem: None,
            notice: None,
            models: opencode_models(&[]),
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

/// Status mapping: a saved key wins; chela's report otherwise; unknown labels are ignored.
/// Claude Code has no row in this fixture (an older chela), so it is `Unknown`.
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
            (Provider::ClaudeCode, ServiceState::Unknown),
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

/// #512: Claude Code is `SignedIn` / `NeedsSignIn` only on chela's `claude_cli` answer; a `null`, any
/// other source (missing, timeout, error, unparsable, unknown) and an absent row are `Unknown`.
#[cfg(unix)]
#[test]
fn claude_code_state_comes_only_from_a_claude_cli_answer() {
    let claude_state = |row: &str| {
        let status = format!("cat <<'EOF'\n{{\"providers\":[{row}]}}\nEOF");
        let f = Fixture::new().chela("1.64.0", &status, "exit 0");
        states(f.handle(Request::Status { wait: false }))
            .into_iter()
            .find(|(p, _)| *p == Provider::ClaudeCode)
            .map(|(_, s)| s)
            .expect("claude_code is listed")
    };
    let row = |signed: &str, source: &str| {
        format!(r#"{{"provider":"claude_code","signed_in":{signed},"source":"{source}"}}"#)
    };
    assert_eq!(
        claude_state(&row("true", "claude_cli")),
        ServiceState::SignedIn
    );
    assert_eq!(
        claude_state(&row("false", "claude_cli")),
        ServiceState::NeedsSignIn
    );
    assert_eq!(
        claude_state(&row("null", "claude_cli")),
        ServiceState::Unknown
    );
    for source in [
        "claude_missing",
        "claude_timeout",
        "claude_error",
        "claude_unparsable",
        "something_new",
        "oauth",
    ] {
        for signed in ["true", "false", "null"] {
            assert_eq!(
                claude_state(&row(signed, source)),
                ServiceState::Unknown,
                "{signed} {source}"
            );
        }
    }
    // Row missing (an older chela): Unknown.
    assert_eq!(claude_state(""), ServiceState::Unknown);
    // Another provider's row never lends its answer to Claude Code, and `claude_cli` on another
    // provider's row is not a state for it.
    assert_eq!(
        claude_state(r#"{"provider":"anthropic","signed_in":true,"source":"claude_cli"}"#),
        ServiceState::Unknown
    );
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
        assert_eq!(all.len(), 8, "{status}");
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
    for model in [
        "agent/claude-x",
        "chela/agent/claude-x",
        "not-in-catalog",
        "",
    ] {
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

/// #491 B7: ids that fail the id rule, and Claude Code ids, are refused and chela is not run.
#[cfg(unix)]
#[test]
fn test_refuses_a_typed_id_that_fails_the_id_rule() {
    let f = Fixture::new().chela("1.56.0", STATUS_JSON, "exit 0");
    for model in [
        "opencode/-x",
        "opencode/",
        "opencode/a b",
        "opencode/a//b",
        "chela/opencode/x",
        "agent/sonnet",
        "agent/opus",
        "kimi-k3",
    ] {
        assert_eq!(
            f.test(model),
            Reply::Refused {
                reason: KeyError::Invalid
            },
            "{model}"
        );
    }
    assert!(!f.path("test_argv").exists());
}

/// An id that is not in the menu is refused before anything runs: a model is tested from its own
/// row once it is added, never before (the page has no way to ask for it either).
#[cfg(unix)]
#[test]
fn an_id_not_in_the_menu_is_refused_and_nothing_runs() {
    let f = Fixture::new().chela("1.56.0", STATUS_JSON, "exit 0");
    f.save(KeyProvider::Opencode, "sk-test-opencode-OC42");
    for id in [
        "opencode/kimi-k3",
        "grok-sub/grok-4.7",
        "chatgpt-codex/gpt-6.2",
    ] {
        assert_eq!(
            f.test(id),
            Reply::Refused {
                reason: KeyError::Invalid
            },
            "{id}"
        );
    }
    assert!(!f.path("test_argv").exists());
}

/// A Test never loses to a status read: started while one is in flight it waits for it (woken by
/// the release, not by a timer) and then runs, instead of answering "busy".
#[cfg(unix)]
#[test]
fn a_test_started_during_a_status_read_waits_for_it_and_runs() {
    let f = Fixture::new().chela("1.56.0", STATUS_JSON, "exit 0");
    let (held_tx, held_rx) = std::sync::mpsc::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    let reply = std::thread::scope(|scope| {
        let slot = &f.slot;
        scope.spawn(move || {
            let status = Slot::take_status(slot).unwrap();
            held_tx.send(()).unwrap();
            release_rx.recv().unwrap();
            drop(status);
        });
        // Release only once the Test is really waiting for the read.
        scope.spawn(move || {
            while slot.waiting() == 0 {
                std::thread::yield_now();
            }
            release_tx.send(()).unwrap();
        });
        held_rx.recv().unwrap();
        f.test("claude-sonnet-5")
    });
    assert!(
        matches!(
            reply,
            Reply::Tested {
                result: TestResult::Works,
                ..
            }
        ),
        "{reply:?}"
    );
    assert!(Slot::take(&f.slot).is_some(), "the slot is free afterwards");
}

/// Only a real concurrent Test is "busy": a Test holds the slot, and a second Test is refused at once
/// without waiting.
#[cfg(unix)]
#[test]
fn a_second_test_is_busy_at_once() {
    let f = Fixture::new().chela("1.56.0", STATUS_JSON, "exit 0");
    let _held = Slot::take(&f.slot).unwrap();
    assert_eq!(f.test("claude-sonnet-5"), Reply::Busy);
    assert_eq!(f.slot.waiting(), 0);
    assert!(!f.path("test_argv").exists());
}

/// A status read that never ends cannot block a Test past the bound: the Test answers the fixed
/// "couldn't start", never a false "another test is still running".
#[cfg(unix)]
#[test]
fn a_status_read_that_never_ends_cannot_block_a_test_past_the_bound() {
    let mut f = Fixture::new().chela("1.56.0", STATUS_JSON, "exit 0");
    f.status_wait = Duration::from_millis(50);
    let _stuck = Slot::take_status(&f.slot).unwrap();
    assert_eq!(f.test("claude-sonnet-5"), Reply::Unavailable);
    assert!(!f.path("test_argv").exists());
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
    assert_eq!(result_of(f.test("claude-sonnet-5")), TestResult::Works);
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

/// The result of a Test reply; any other reply is a failure of the test itself.
fn result_of(reply: Reply) -> TestResult {
    match reply {
        Reply::Tested { result, .. } => result,
        other => panic!("not a test result: {other:?}"),
    }
}

fn exited(code: i32, err: &str) -> probe::Ran {
    probe::Ran::Exited {
        code: Some(code),
        stdout: Vec::new(),
        stderr: err.as_bytes().to_vec(),
    }
}

fn timed_out(err: &str) -> probe::Ran {
    probe::Ran::TimedOut {
        stderr: err.as_bytes().to_vec(),
    }
}

const MODEL: &str = "opencode/deepseek-v4.1-flash";
/// The auth line of the real chela 1.62.0 (OpenCode, wrong key), as recorded; it holds no key.
const AUTH_LINE: &str = "[chela] auth failed on opencode/deepseek-v4.1-flash (opencode returned 401 Unauthorized: {\"error\":{\"type\":\"authentication_error\",\"message\":\"Invalid credential\"}}) \u{2014} retrying same model in 30s (1/3)\n";
/// The whole stderr of that run: startup lines, the auth line, then chela's own limit.
const AUTH_THEN_TIMEOUT: &str = concat!(
    "[prompt] system prompt: 2426 chars (~606 tokens, 6 sections)\n",
    "[chela] auth failed on opencode/deepseek-v4.1-flash (opencode returned 401 Unauthorized: {\"error\":{\"type\":\"authentication_error\",\"message\":\"Invalid credential\"}}) \u{2014} retrying same model in 30s (1/3)\n",
    "self-test: PASS /model\n",
    "self-test: PASS /status\n",
    "self-test: FAIL self-test: timed out after 25s\n",
    "self-test: FAILED\n",
);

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
        (timed_out(""), false, TestResult::Timeout),
        // Recorded from the real chela 1.62.0 with a wrong OpenCode key: the 401 is printed, then chela's own
        // 25 s limit ends the run (it would retry the same key after 30 s, gobikom/chela#383).
        (exited(1, AUTH_THEN_TIMEOUT), true, TestResult::KeyRejected),
        (exited(1, AUTH_THEN_TIMEOUT), false, TestResult::NotSignedIn),
        // The same, cut off by the host (its wait or an early stop) before chela printed its own limit line.
        (timed_out(AUTH_LINE), true, TestResult::KeyRejected),
        (timed_out(AUTH_LINE), false, TestResult::NotSignedIn),
        // A timeout with no rejection on stderr stays a timeout, whoever ends the run.
        (
            exited(
                1,
                "[chela] retrying\nself-test: FAIL self-test: timed out after 25s\n",
            ),
            true,
            TestResult::Timeout,
        ),
        (
            timed_out("[prompt] system prompt: 2426 chars\n"),
            true,
            TestResult::Timeout,
        ),
        // A retry that recovers: the notice was printed, then the run passed. Exit 0 is always Works.
        (
            probe::Ran::Exited {
                code: Some(0),
                stdout: Vec::new(),
                stderr: format!(
                    "{AUTH_LINE}self-test: PASS /model\nself-test: PASS echo task\nself-test: OK\n"
                )
                .into_bytes(),
            },
            true,
            TestResult::Works,
        ),
        // A notice for another model, then a timeout, is only a timeout (also a model id that merely starts the same).
        (
            exited(
                1,
                &format!(
                    "{}self-test: FAIL self-test: timed out after 25s\n",
                    AUTH_LINE.replace("opencode/deepseek-v4.1-flash", "opencode/glm-5.3")
                ),
            ),
            true,
            TestResult::Timeout,
        ),
        (
            exited(
                1,
                &format!(
                    "{}self-test: FAIL self-test: timed out after 25s\n",
                    AUTH_LINE.replace("deepseek-v4.1-flash (", "deepseek-v4.1-flash-x (")
                ),
            ),
            true,
            TestResult::Timeout,
        ),
        // A notice without the 401 response is only a timeout.
        (
            exited(
                1,
                "[chela] auth failed on opencode/deepseek-v4.1-flash (opencode returned 500 Server Error) - retrying same model in 30s (1/3)\nself-test: FAIL self-test: timed out after 25s\n",
            ),
            true,
            TestResult::Timeout,
        ),
        (
            timed_out(
                "[chela] auth failed on opencode/deepseek-v4.1-flash (opencode returned 500) - retrying\n",
            ),
            true,
            TestResult::Timeout,
        ),
        // The notice is not at the start of its line, or the line is cut off before its newline.
        (
            timed_out(&format!("x {AUTH_LINE}")),
            true,
            TestResult::Timeout,
        ),
        (
            timed_out(AUTH_LINE.trim_end_matches('\n')),
            true,
            TestResult::Timeout,
        ),
        (probe::Ran::NotRun, false, TestResult::NotRun),
    ];
    for (ran, own_key, want) in cases {
        assert_eq!(classify(&ran, own_key, MODEL), want);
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
            result: TestResult::KeyRejected,
            provider: Some(KeyProvider::Anthropic),
            app_key: true,
            last4: Some("a1F4".into()),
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
    // A separate hard limit: if the child never gets ready the run still ends (and its group is
    // still stopped), and the test fails instead of hanging.
    let hard = std::time::Instant::now() + Duration::from_secs(30);
    let gave_up = std::cell::Cell::new(false);
    let expired = || {
        if ready.exists() {
            return true;
        }
        let late = std::time::Instant::now() >= hard;
        gave_up.set(gave_up.get() || late);
        late
    };
    let ran = probe::run_until(&chela, &["--self-test"], &[], &expired, &cancel);
    assert!(matches!(ran, probe::Ran::TimedOut { .. }));
    assert!(!gave_up.get(), "the child never became ready");
    let (pid, grandchild) = (
        pid_file(&f.path("chela.pid")),
        pid_file(&f.path("chela.gpid")),
    );
    wait_gone(pid);
    wait_gone(grandchild);
}

/// The capability question runs no probe and takes no slot: it answers while a Test holds the slot, and it never starts chela.
#[cfg(unix)]
#[test]
fn the_capability_question_runs_no_probe() {
    let mut f = Fixture::new().chela("1.56.0", STATUS_JSON, "echo ran > \"$0.ran\"; exit 0");
    let _held = Slot::take(&f.slot).unwrap();
    assert_eq!(
        f.handle(Request::Capability),
        Reply::Capability { keys: true }
    );
    assert!(!f.path("chela.ran").exists());
    f.keys_on = false;
    assert_eq!(
        f.handle(Request::Capability),
        Reply::Capability { keys: false }
    );
}

/// A forced stop (the host's wait ran out) still classifies what chela printed before it: the last bytes are drained
/// after the group is stopped.
#[cfg(unix)]
#[test]
fn a_forced_stop_keeps_the_last_bytes_for_classification() {
    let f = Fixture::new().chela(
        "1.56.0",
        STATUS_JSON,
        "echo $$ > \"$0.pid\"; echo '[chela] auth failed on opencode/deepseek-v4.1-flash (opencode returned 401 Unauthorized) - retrying same model in 30s (1/3)' >&2; echo ready > \"$0.ready\"; exec sleep 1000",
    );
    let ready = f.path("chela.ready");
    let chela = f.chela.clone().unwrap();
    let hard = std::time::Instant::now() + Duration::from_secs(30);
    let expired = || ready.exists() || std::time::Instant::now() >= hard;
    let ran = probe::run_until(&chela, &["--self-test"], &[], &expired, &Cancel::default());
    assert_eq!(classify(&ran, true, MODEL), TestResult::KeyRejected);
    assert_eq!(classify(&ran, false, MODEL), TestResult::NotSignedIn);
    wait_gone(pid_file(&f.path("chela.pid")));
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
    assert_eq!(result_of(f.test("claude-sonnet-5")), TestResult::Timeout);
    stopper.join().unwrap();
    wait_gone(pid_file(&f.path("chela.pid")));
}

/// #486: whether a service has a key is the host's own answer, not chela's report.
#[test]
fn key_present_is_the_hosts_answer_for_a_saved_key_and_an_env_only_key() {
    let f = Fixture::new();
    let present = |f: &Fixture| match f.handle(Request::Status { wait: false }) {
        Reply::Status { models, .. } => models[0].key_present,
        other => panic!("{other:?}"),
    };
    assert!(!present(&f));
    f.save(KeyProvider::Opencode, KEY);
    assert!(present(&f));
    // Another service's key is not OpenCode's.
    let f = Fixture::new();
    f.save(KeyProvider::Openai, KEY);
    assert!(!present(&f));
    // A key set only in the environment: nothing saved, still present.
    let mut f = Fixture::new();
    f.env_key = true;
    assert!(present(&f));
    assert!(keys::snapshot(&f.store).saved.is_empty());
}

/// #486: the key answer does not wait for, or depend on, the status probe.
#[cfg(unix)]
#[test]
fn key_present_survives_a_busy_or_failed_probe() {
    let mut f = Fixture::new().chela("1.56.0", "exit 1", "exit 0");
    f.env_key = true;
    // Failed probe: chela answered nothing usable.
    let Reply::Status {
        models, services, ..
    } = f.handle(Request::Status { wait: false })
    else {
        panic!("status")
    };
    assert!(services.iter().all(|s| s.state == ServiceState::Unknown));
    assert_eq!(models, opencode_models_with(&[], true));
    // Busy probe: a Test holds the slot, so the status is not live.
    let held = Slot::take(&f.slot).unwrap();
    let Reply::Status { live, models, .. } = f.handle(Request::Status { wait: false }) else {
        panic!("status")
    };
    assert!(!live);
    assert_eq!(models, opencode_models_with(&[], true));
    drop(held);
}

/// #486: a legacy default turned model choice off: no rows, and a fixed refusal for a toggle.
#[test]
fn a_legacy_default_offers_no_rows_and_refuses_a_toggle() {
    let mut f = Fixture::new();
    f.choice = false;
    let Reply::Status { models, .. } = f.handle(Request::Status { wait: false }) else {
        panic!("status")
    };
    assert!(models.is_empty());
    assert_eq!(
        f.handle(model_request("opencode", "opencode/glm-5.2", true)),
        Reply::ModelRefused {
            reason: ModelProblem::NotAvailable
        }
    );
    assert!(f.model_calls.borrow().is_empty());
    assert_eq!(
        serde_json::to_value(Reply::ModelRefused {
            reason: ModelProblem::NotAvailable
        })
        .unwrap(),
        serde_json::json!({"outcome":"model_refused","reason":"not_available"})
    );
}

fn list_request(provider: &str) -> Request {
    decode(serde_json::json!({"action":"list","provider":provider})).unwrap()
}

fn live_ids() -> Result<Vec<String>, ()> {
    Ok(vec![
        "opencode/kimi-k3".into(),
        "opencode/deepseek-v4.1-flash".into(),
        "opencode/-flag".into(),
        "opencode/kimi-k3".into(),
        "agent/sonnet".into(),
    ])
}

/// #491 T7: OpenCode with a key gets the live list, checked again against the id rule, without
/// repeats and without the ids the config already offers. The reply JSON is exact.
#[test]
fn list_gives_the_live_ids_for_opencode_with_a_key() {
    let mut f = Fixture::new();
    f.save(KeyProvider::Opencode, KEY);
    f.list_answer = live_ids;
    f.config_ids = vec!["opencode/deepseek-v4.1-flash".into()];
    let reply = f.handle(list_request("opencode"));
    assert_eq!(f.list_calls.get(), 1);
    assert_eq!(
        serde_json::to_value(&reply).unwrap(),
        serde_json::json!({"outcome":"model_list","provider":"opencode","source":"live","models":["opencode/kimi-k3"]})
    );
    // A key in the host's environment counts, as it does for the card.
    let mut f = Fixture::new();
    f.env_key = true;
    f.list_answer = live_ids;
    assert!(matches!(
        f.handle(list_request("opencode")),
        Reply::ModelList {
            source: ListSource::Live,
            ..
        }
    ));
}

/// #491 T7, Q9: no key, no fetch. A failed fetch and Claude Code give the bundled list.
#[test]
fn list_falls_back_to_the_bundled_ids_and_never_fetches_without_a_key() {
    let bundled = |provider: &str, ids: &[&str]| serde_json::json!({"outcome":"model_list","provider":provider,"source":"bundled","models":ids});
    // No key: not asked at all.
    let mut f = Fixture::new();
    f.list_answer = live_ids;
    let reply = f.handle(list_request("opencode"));
    assert_eq!(f.list_calls.get(), 0);
    let Reply::ModelList {
        source: ListSource::Bundled,
        models,
        ..
    } = &reply
    else {
        panic!("{reply:?}")
    };
    assert_eq!(
        models.iter().map(String::as_str).collect::<Vec<_>>(),
        models::suggested(Provider::Opencode)
    );
    // A key, but the fetch failed.
    let mut f = Fixture::new();
    f.save(KeyProvider::Opencode, KEY);
    f.config_ids = vec!["opencode/glm-5.2".into()];
    let reply = f.handle(list_request("opencode"));
    assert_eq!(f.list_calls.get(), 1);
    assert!(matches!(
        reply,
        Reply::ModelList {
            source: ListSource::Bundled,
            ..
        }
    ));
    // Claude Code has no listing API and no key: bundled, never fetched.
    let mut f = Fixture::new();
    f.list_answer = live_ids;
    assert_eq!(
        serde_json::to_value(f.handle(list_request("claude_code"))).unwrap(),
        bundled(
            "claude_code",
            &["agent/sonnet", "agent/opus", "agent/haiku"]
        )
    );
    assert_eq!(f.list_calls.get(), 0);
}

/// #491 T7: no keys here, or model choice off, are the same fixed refusals as for `model`; the
/// request is closed; the log line is two fixed words and has no id.
#[test]
fn list_is_gated_closed_and_logs_only_fixed_words() {
    let mut f = Fixture::new();
    f.keys_on = false;
    assert_eq!(f.handle(list_request("opencode")), Reply::Unsupported);
    let mut f = Fixture::new();
    f.choice = false;
    assert_eq!(
        f.handle(list_request("claude_code")),
        Reply::ModelRefused {
            reason: ModelProblem::NotAvailable
        }
    );
    assert_eq!(f.list_calls.get(), 0);
    for bad in [
        serde_json::json!({"action":"list","provider":"opencode","extra":1}),
        serde_json::json!({"action":"list"}),
        serde_json::json!({"action":"list","provider":"anthropic"}),
    ] {
        assert_eq!(
            decode(bad).unwrap_err(),
            Reply::Refused {
                reason: KeyError::Invalid
            }
        );
    }
    assert_eq!(format!("{:?}", list_request("opencode")), "Request::List");
    assert_eq!(list_request("opencode").action(), "list");
    let live = Reply::ModelList {
        provider: AddProvider::Opencode,
        source: ListSource::Live,
        models: vec!["opencode/kimi-k3".into()],
    };
    assert_eq!(
        log_line("list", live.code()),
        "chela-app: ai_services list list_live\n"
    );
    assert_eq!(
        log_line(
            "list",
            Reply::ModelList {
                provider: AddProvider::ClaudeCode,
                source: ListSource::Bundled,
                models: Vec::new()
            }
            .code()
        ),
        "chela-app: ai_services list list_bundled\n"
    );
}
