//! The operator-curated model ids a new task may choose (plan item 2, D2). The app's catalog
//! comes from desktop config and preferences; the engine's offline list supplements it with
//! picture capability hints, never launch eligibility.

use serde::Serialize;

/// At most this many models, the default included.
pub const MAX_MODELS: usize = 8;
/// Longest accepted model id, in bytes.
pub const MAX_MODEL_BYTES: usize = 128;

/// Whether the host's current catalog offers a model.
pub(crate) type Offered = std::sync::Arc<dyn Fn(&str) -> bool + Send + Sync>;

/// A model id that passed [`check`] and, for a chosen one, catalog membership. No
/// `Deserialize`: only [`Catalog`] builds one, so a [`crate::folder::TaskStart`] can only hold
/// an offered id.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ModelId(String);

impl ModelId {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// Why a model id or list was refused. Fixed, no payload: the id itself is never repeated.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ModelError {
    Invalid,
    TooMany,
}

/// The syntax rule (D2.1): 1..=128 bytes of ASCII `[A-Za-z0-9._:/@+-]`, not starting with `-`,
/// `/` or `@` (no flag, absolute path or `@file`-style argument), no `//` and no `..` segment.
/// Keeps argv and display safe.
pub fn check(id: &str) -> Result<(), ModelError> {
    let charset = id
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"._:/@+-".contains(&b));
    if id.is_empty()
        || id.len() > MAX_MODEL_BYTES
        || !charset
        || id.starts_with(['-', '/', '@'])
        || id.contains("//")
        || id.split('/').any(|segment| segment == "..")
    {
        return Err(ModelError::Invalid);
    }
    Ok(())
}

/// The model as `task_info` reports it: the id when it passes [`check`], else empty. A legacy
/// launch model (desktop `config.json`/`CHELA_APP_MODEL`, CLI `--model`) is not otherwise checked,
/// so an unchecked string never reaches the UI (#21); the UI reads empty as no model.
pub fn shown(id: &str) -> String {
    if check(id).is_ok() {
        id.to_owned()
    } else {
        String::new()
    }
}

/// The service a model id routes to. Closed set mirroring chela's `ProviderKind::detect`, plus
/// chela's `agent/` route (Claude Code). chela's own fallback is Anthropic.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Provider {
    ClaudeCode,
    Opencode,
    Grok,
    Chatgpt,
    Openai,
    Zai,
    Deepseek,
    Anthropic,
}

/// The id as chela v1.56.0 routes it: one leading `chela/` is dropped first (`main.rs`
/// `resolve_model_and_mode`), so `chela/gpt-6` is OpenAI and `chela/agent/x` is Claude Code. The
/// one function every provider decision uses: task launch, Settings rows, Test and key selection.
pub fn routing_id(id: &str) -> &str {
    id.strip_prefix("chela/").unwrap_or(id)
}

impl Provider {
    /// Every service, so a caller can ask one question of each.
    pub const ALL: [Self; 8] = [
        Self::ClaudeCode,
        Self::Opencode,
        Self::Grok,
        Self::Chatgpt,
        Self::Openai,
        Self::Zai,
        Self::Deepseek,
        Self::Anthropic,
    ];

    /// Prefix table in chela's order (most specific first).
    pub fn for_id(id: &str) -> Self {
        let id = routing_id(id);
        const OPENAI: [&str; 4] = ["gpt-", "o1-", "o3-", "o4-"];
        if id.starts_with("agent/") {
            Self::ClaudeCode
        } else if id.starts_with("opencode/") {
            Self::Opencode
        } else if id.starts_with("grok-sub/") {
            Self::Grok
        } else if id.starts_with("chatgpt-codex/") {
            Self::Chatgpt
        } else if OPENAI.iter().any(|prefix| id.starts_with(prefix)) {
            Self::Openai
        } else if id.starts_with("glm-") {
            Self::Zai
        } else if id.starts_with("deepseek-") {
            Self::Deepseek
        } else {
            Self::Anthropic
        }
    }
}

/// Whether a running task that was started on `start` can take `target` without a restart.
/// chela gets one API key at a start (the start model's service), and never builds an `agent/`
/// or `chela/` model at runtime; only the start model is already in its chain. The subscription
/// sign-ins need no key. The UI greys by the same rule (`switchable` in model-choice.tsx; both
/// are run on `ui/src/layout/switchable-cases.json`).
pub fn switchable(start: &str, target: &str) -> bool {
    if target.starts_with("chela/") {
        return false;
    }
    if target == start {
        return true;
    }
    match Provider::for_id(target) {
        Provider::ClaudeCode => false,
        Provider::Grok | Provider::Chatgpt => true,
        keyed => keyed == Provider::for_id(start),
    }
}

/// The OpenCode ids the card offers before any live list is known (#486, #491). Suggestions
/// only: the rule for what may be added is [`addable_id`].
const OPENCODE_SUGGESTED: &[&str] = &["opencode/deepseek-v4.1-flash", "opencode/glm-5.3"];

/// The Claude Code aliases the card offers (#491). They track the latest model of each family.
const CLAUDE_CODE_SUGGESTED: &[&str] = &["agent/sonnet", "agent/opus", "agent/haiku"];

/// The ids a provider card suggests in the model menu (#486, #491). Suggestions only: any id
/// that passes [`addable_id`] may be added.
pub fn suggested(provider: Provider) -> &'static [&'static str] {
    match provider {
        Provider::Opencode => OPENCODE_SUGGESTED,
        Provider::ClaudeCode => CLAUDE_CODE_SUGGESTED,
        _ => &[],
    }
}

/// The id prefix of a provider whose models the app lets a person add; `None` for the others.
pub fn prefix(provider: Provider) -> Option<&'static str> {
    match provider {
        Provider::Opencode => Some("opencode/"),
        Provider::ClaudeCode => Some("agent/"),
        Provider::Grok => Some("grok-sub/"),
        Provider::Chatgpt => Some("chatgpt-codex/"),
        _ => None,
    }
}

/// The one rule for an id that may reach `added_models`, the catalog, `CHELA_MODEL` or
/// `claude --model` (#491): the provider's exact prefix, then an alphanumeric first character
/// (so no flag-shaped remainder), the syntax rule [`check`], and routing back to the same
/// provider (which refuses a second spelling such as `chela/opencode/x`).
pub fn addable_id(provider: Provider, id: &str) -> bool {
    let Some(prefix) = prefix(provider) else {
        return false;
    };
    id.strip_prefix(prefix)
        .and_then(|rest| rest.bytes().next())
        .is_some_and(|first| first.is_ascii_alphanumeric())
        && check(id).is_ok()
        && Provider::for_id(id) == provider
}

/// Picture hints from the engine's offline list. Never used for runtime admission.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PictureModels(std::collections::BTreeMap<String, bool>);

impl PictureModels {
    pub(crate) fn read(bytes: &[u8]) -> Self {
        let Ok(report) = serde_json::from_slice::<serde_json::Value>(bytes) else {
            return Self::default();
        };
        let models = report["pictures"]
            .as_object()
            .into_iter()
            .flatten()
            .filter_map(|(id, value)| {
                check(id).ok()?;
                Some((id.clone(), value.as_bool()?))
            })
            .collect();
        Self(models)
    }
}

/// The offered models: the default first, then the extras in config order, deduplicated, at
/// most [`MAX_MODELS`]. `Catalog::default()` is empty: no model choice.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Catalog {
    ids: Vec<ModelId>,
    pictures: PictureModels,
}

impl Catalog {
    /// Every id must pass [`check`]; more than `MAX_MODELS - 1` extras is refused before
    /// deduplication, so nothing is ever dropped silently except exact repeats.
    pub fn new(default: &str, extras: &[String]) -> Result<Self, ModelError> {
        if extras.len() >= MAX_MODELS {
            return Err(ModelError::TooMany);
        }
        let mut ids: Vec<ModelId> = Vec::with_capacity(extras.len() + 1);
        for id in std::iter::once(default).chain(extras.iter().map(String::as_str)) {
            check(id)?;
            if !ids.iter().any(|known| known.0 == id) {
                ids.push(ModelId(id.to_owned()));
            }
        }
        Ok(Self {
            ids,
            pictures: PictureModels::default(),
        })
    }

    /// A filtered copy for management snapshots; never adds to the set of offered ids.
    pub fn with_pictures(mut self, hints: &PictureModels) -> Self {
        self.pictures.0 = self
            .ids
            .iter()
            .filter_map(|id| {
                hints
                    .0
                    .get(id.as_str())
                    .map(|&answer| (id.as_str().to_owned(), answer))
            })
            .collect();
        self
    }

    pub(crate) fn offers_pictures(&self, id: &ModelId) -> Option<bool> {
        self.pictures.0.get(id.as_str()).copied()
    }

    /// The config models as [`Catalog::new`] builds them, then each `added` id that is not
    /// already offered (#486). Every id must pass [`check`]. The size is counted after
    /// deduplication, so an added id that is also a config model counts once; over
    /// [`MAX_MODELS`] is refused.
    pub fn with_added(
        default: &str,
        extras: &[String],
        added: &[String],
    ) -> Result<Self, ModelError> {
        let mut catalog = Self::new(default, extras)?;
        for id in added {
            check(id)?;
            if catalog.get(id).is_none() {
                catalog.ids.push(ModelId(id.clone()));
            }
        }
        if catalog.ids.len() > MAX_MODELS {
            return Err(ModelError::TooMany);
        }
        Ok(catalog)
    }

    /// The offered id equal to `id`, if any.
    pub fn get(&self, id: &str) -> Option<&ModelId> {
        self.ids.iter().find(|known| known.0 == id)
    }

    /// The default model; `None` only for the empty catalog.
    pub fn default_model(&self) -> Option<&ModelId> {
        self.ids.first()
    }

    pub fn entries(&self) -> impl Iterator<Item = (&ModelId, Provider)> {
        self.ids.iter().map(|id| (id, Provider::for_id(&id.0)))
    }

    pub fn len(&self) -> usize {
        self.ids.len()
    }

    pub fn is_empty(&self) -> bool {
        self.ids.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offline_picture_hints_never_offer_new_models() {
        let hints = PictureModels::read(br#"{"pictures":{"vision":true,"text":"true","duplicate":false,"unoffered":true,"not an id":true}}"#);
        let catalog = Catalog::new("vision", &["text".into(), "duplicate".into()])
            .unwrap()
            .with_pictures(&hints);
        assert_eq!(
            catalog.offers_pictures(catalog.get("vision").unwrap()),
            Some(true)
        );
        assert_eq!(
            catalog.offers_pictures(catalog.get("duplicate").unwrap()),
            Some(false)
        );
        assert_eq!(catalog.offers_pictures(catalog.get("text").unwrap()), None);
        assert!(catalog.get("unoffered").is_none());
        assert!(!hints.0.contains_key("not an id"));
        assert_eq!(PictureModels::read(br#"{}"#), PictureModels::default());
    }

    /// #508: chela's OpenCode provider speaks chat-completions only, so every bundled id must be
    /// a chat model with a chat-completions API and tools on OpenCode's live list. The fixture is
    /// a committed, trimmed snapshot of that list; refresh it when the ids are changed.
    #[test]
    fn bundled_opencode_ids_run_on_chat_completions() {
        let body: serde_json::Value =
            serde_json::from_str(include_str!("../tests/fixtures/opencode-models.json")).unwrap();
        let data = body["data"].as_array().unwrap();
        assert!(!data.is_empty());
        let ids = suggested(Provider::Opencode);
        assert!(!ids.is_empty());
        for id in ids {
            assert!(addable_id(Provider::Opencode, id), "{id}");
            let bare = id.strip_prefix("opencode/").unwrap();
            let entry = data
                .iter()
                .find(|e| e["id"].as_str() == Some(bare))
                .unwrap_or_else(|| panic!("{id} is not on the live list"));
            assert_eq!(entry["type"], "chat", "{id}");
            assert!(entry["api"]["chat-completions"].is_object(), "{id}");
            assert_eq!(entry["capabilities"]["tools"]["supported"], true, "{id}");
        }
        // The check has teeth: a responses-only id is refused by the same rule.
        let gpt = data.iter().find(|e| e["id"] == "gpt-5.5").unwrap();
        assert!(gpt["api"]["chat-completions"].is_null());
    }

    #[test]
    fn syntax_accepts_route_ids_and_refuses_unsafe_ones() {
        for ok in [
            "agent/claude-sonnet-5",
            "chatgpt-codex/gpt-6.2",
            "chatgpt-codex/gpt-6.2-sol",
            "opus",
            "grok-sub/grok-4.7",
            "opencode/glm-5.2",
            "model@v1:latest+x",
            &"a".repeat(MAX_MODEL_BYTES),
        ] {
            assert_eq!(check(ok), Ok(()), "{ok}");
        }
        for bad in [
            "",
            &"a".repeat(MAX_MODEL_BYTES + 1),
            "-x",
            "--model",
            "/abs",
            "@x",
            "@file.txt",
            "a//b",
            "a/../b",
            "..",
            "a/..",
            "a b",
            "a\0b",
            "a\nb",
            "a\u{202e}b",
            "modèle",
            "a\\b",
            "a\"b",
        ] {
            assert_eq!(check(bad), Err(ModelError::Invalid), "{bad:?}");
        }
        // A dot run inside a segment is not a `..` segment.
        assert_eq!(check("gpt-6..2"), Ok(()));
    }

    #[test]
    fn task_info_shows_only_a_checked_id() {
        assert_eq!(shown("chatgpt-codex/gpt-6.2"), "chatgpt-codex/gpt-6.2");
        assert_eq!(shown("m1"), "m1");
        for bad in ["my secret model", "@file", "-x", "a\u{202e}b", ""] {
            assert_eq!(shown(bad), "", "{bad:?}");
        }
    }

    #[test]
    fn catalog_keeps_default_first_dedups_and_bounds() {
        let extras = |v: &[&str]| v.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
        let catalog = Catalog::new(
            "agent/claude-sonnet-5",
            &extras(&[
                "chatgpt-codex/gpt-6.2",
                "agent/claude-sonnet-5",
                "chatgpt-codex/gpt-6.2",
                "glm-5.2",
            ]),
        )
        .unwrap();
        let ids: Vec<_> = catalog.entries().map(|(id, p)| (id.as_str(), p)).collect();
        assert_eq!(
            ids,
            [
                ("agent/claude-sonnet-5", Provider::ClaudeCode),
                ("chatgpt-codex/gpt-6.2", Provider::Chatgpt),
                ("glm-5.2", Provider::Zai),
            ]
        );
        assert_eq!(
            catalog.default_model().map(ModelId::as_str),
            Some("agent/claude-sonnet-5")
        );
        assert_eq!(catalog.get("glm-5.2").map(ModelId::as_str), Some("glm-5.2"));
        assert_eq!(catalog.get("glm-5"), None);
        assert_eq!(catalog.get("GLM-5.2"), None);

        let seven: Vec<String> = (0..MAX_MODELS - 1).map(|i| format!("m{i}")).collect();
        assert_eq!(Catalog::new("d", &seven).unwrap().len(), MAX_MODELS);
        let eight: Vec<String> = (0..MAX_MODELS).map(|i| format!("m{i}")).collect();
        assert_eq!(Catalog::new("d", &eight), Err(ModelError::TooMany));
        assert_eq!(
            Catalog::new("d", &extras(&["ok", "-bad"])),
            Err(ModelError::Invalid)
        );
        assert_eq!(Catalog::new("bad model", &[]), Err(ModelError::Invalid));
        assert!(Catalog::default().is_empty());
        assert_eq!(Catalog::default().default_model(), None);
    }

    #[test]
    fn suggested_ids_route_to_their_provider_and_pass_the_id_rule() {
        use Provider::*;
        for provider in Provider::ALL {
            let ids = suggested(provider);
            for (i, id) in ids.iter().enumerate() {
                assert_eq!(check(id), Ok(()), "{id}");
                assert_eq!(Provider::for_id(id), provider, "{id}");
                assert!(addable_id(provider, id), "{id}");
                assert!(!ids[..i].contains(id), "duplicate {id}");
            }
            assert_eq!(
                ids.is_empty(),
                !matches!(provider, Opencode | ClaudeCode),
                "{provider:?}"
            );
        }
    }

    #[test]
    fn addable_id_accepts_prefixed_ids_of_its_provider() {
        use Provider::*;
        assert!(addable_id(Opencode, "opencode/kimi-k3"));
        assert!(addable_id(ClaudeCode, "agent/claude-opus-5"));
        assert!(addable_id(ClaudeCode, "agent/sonnet"));
        assert!(addable_id(Opencode, "opencode/a"));
    }

    #[test]
    fn addable_id_accepts_grok_and_chatgpt_ids_and_only_with_their_own_prefix() {
        use Provider::*;
        assert!(addable_id(Grok, "grok-sub/grok-4.7"));
        assert!(addable_id(Chatgpt, "chatgpt-codex/gpt-6.2"));
        assert!(!addable_id(Grok, "chatgpt-codex/gpt-6.2"));
        assert!(!addable_id(Chatgpt, "grok-sub/grok-4.7"));
        assert!(!addable_id(Grok, "grok-sub/"));
        assert!(!addable_id(Grok, "grok-sub/-x"));
        assert!(!addable_id(Chatgpt, "chatgpt-codex/.x"));
        assert!(!addable_id(Grok, "chela/grok-sub/grok-4.7"));
        assert!(!addable_id(Grok, "grok-sub/a b"));
        assert!(!addable_id(Grok, "gpt-6.2"));
    }

    /// The same cases run in `ui/src/bridge/ai-services.test.ts` against the page's `idRule`: the
    /// page and the host refuse and accept exactly the same ids.
    #[test]
    fn addable_id_shared_cases_with_the_page_rule() {
        use Provider::*;
        assert!(addable_id(Opencode, "opencode/a"), "opencode/a");
        assert!(addable_id(Grok, "grok-sub/a.b"), "grok-sub/a.b");
        assert!(
            addable_id(Chatgpt, "chatgpt-codex/a/b"),
            "chatgpt-codex/a/b"
        );
        assert!(
            addable_id(ClaudeCode, "agent/a:b@c+d-e_f"),
            "agent/a:b@c+d-e_f"
        );
        assert!(addable_id(Opencode, "opencode/a/./b"), "opencode/a/./b");
        assert!(!addable_id(Opencode, "opencode/a//b"), "opencode/a//b");
        assert!(!addable_id(Opencode, "opencode/a/../x"), "opencode/a/../x");
        assert!(!addable_id(Opencode, "opencode/a/.."), "opencode/a/..");
        assert!(!addable_id(Grok, "grok-sub/a//b"), "grok-sub/a//b");
        assert!(!addable_id(Grok, "grok-sub/x/../y"), "grok-sub/x/../y");
        assert!(
            !addable_id(Chatgpt, "chatgpt-codex/a/.."),
            "chatgpt-codex/a/.."
        );
        assert!(!addable_id(ClaudeCode, "agent/a//"), "agent/a//");
        assert!(!addable_id(Opencode, "opencode//a"), "opencode//a");
        assert!(!addable_id(Grok, "grok-sub/a b"), "grok-sub/a b");
        assert!(!addable_id(Chatgpt, "chatgpt-codex/-a"), "chatgpt-codex/-a");
    }

    #[test]
    fn addable_id_refuses_a_wrong_or_missing_prefix() {
        use Provider::*;
        assert!(!addable_id(Opencode, "kimi-k3"));
        assert!(!addable_id(Opencode, "agent/sonnet"));
        assert!(!addable_id(ClaudeCode, "opencode/x"));
        assert!(!addable_id(Opencode, "agent/opencode/x"));
        assert!(!addable_id(Opencode, "chela/opencode/x"));
        assert!(!addable_id(ClaudeCode, "chela/agent/x"));
        assert!(!addable_id(Anthropic, "claude-opus-5"));
        assert!(!addable_id(Anthropic, "opencode/x"));
        assert!(!addable_id(Opencode, ""));
    }

    #[test]
    fn addable_id_refuses_an_empty_or_flag_shaped_remainder() {
        use Provider::*;
        assert!(!addable_id(ClaudeCode, "agent/"));
        assert!(!addable_id(Opencode, "opencode/"));
        assert!(!addable_id(ClaudeCode, "agent/-x"));
        assert!(!addable_id(Opencode, "opencode/-x"));
        assert!(!addable_id(Opencode, "opencode/.x"));
        assert!(!addable_id(Opencode, "opencode//x"));
        assert!(!addable_id(Opencode, "opencode/@x"));
    }

    #[test]
    fn addable_id_refuses_what_check_refuses_and_over_128_bytes() {
        use Provider::*;
        assert!(!addable_id(Opencode, "opencode/a b"));
        assert!(!addable_id(Opencode, "opencode/a//b"));
        assert!(!addable_id(Opencode, "opencode/../x"));
        assert!(!addable_id(Opencode, "opencode/a/../x"));
        assert!(!addable_id(Opencode, "opencode/mod\u{e8}le"));
        assert!(!addable_id(Opencode, "opencode/a\u{202e}b"));
        let at_limit = format!("opencode/{}", "a".repeat(MAX_MODEL_BYTES - 9));
        assert_eq!(at_limit.len(), MAX_MODEL_BYTES);
        assert!(addable_id(Opencode, &at_limit));
        assert!(!addable_id(Opencode, &format!("{at_limit}a")));
    }

    #[test]
    fn with_added_appends_after_config_dedups_and_bounds() {
        let v = |items: &[&str]| items.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
        let catalog = Catalog::with_added(
            "d",
            &v(&["opencode/glm-5.2", "x"]),
            &v(&["opencode/gpt-5.5", "opencode/glm-5.2"]),
        )
        .unwrap();
        let ids: Vec<_> = catalog.entries().map(|(id, _)| id.as_str()).collect();
        assert_eq!(ids, ["d", "opencode/glm-5.2", "x", "opencode/gpt-5.5"]);

        let six: Vec<String> = (0..5).map(|i| format!("m{i}")).collect();
        let two = v(&["opencode/glm-5.2", "opencode/gpt-5.5"]);
        assert_eq!(
            Catalog::with_added("d", &six, &two).unwrap().len(),
            MAX_MODELS
        );
        let seven: Vec<String> = (0..7).map(|i| format!("m{i}")).collect();
        assert_eq!(
            Catalog::with_added("d", &seven, &two),
            Err(ModelError::TooMany)
        );
        // An added id already in config counts once.
        let mut seven_with = seven.clone();
        seven_with[0] = "opencode/glm-5.2".to_owned();
        assert_eq!(
            Catalog::with_added("d", &seven_with, &v(&["opencode/glm-5.2"]))
                .unwrap()
                .len(),
            MAX_MODELS
        );
        assert_eq!(
            Catalog::with_added("d", &[], &v(&["-bad"])),
            Err(ModelError::Invalid)
        );
    }

    /// Copied from chela `ProviderKind::detect` tests (crates/chela-providers/src/provider.rs)
    /// so drift is visible; `agent/` is chela's Claude Code route, handled before `detect`.
    #[test]
    fn provider_table_mirrors_chela_detect() {
        use Provider::*;
        for (id, provider) in [
            ("claude-sonnet-5", Anthropic),
            ("claude-opus-4-6", Anthropic),
            ("claude-haiku-4-5", Anthropic),
            ("claude-opus-5", Anthropic),
            ("opus", Anthropic),
            ("sonnet", Anthropic),
            ("haiku", Anthropic),
            ("unknown-model", Anthropic),
            ("grok-4.7", Anthropic),
            ("gpt-5.5", Openai),
            ("gpt-5.4-mini", Openai),
            ("o1-preview", Openai),
            ("o3-mini", Openai),
            ("o4-mini", Openai),
            ("glm-5.2", Zai),
            ("glm-4.6", Zai),
            ("chatgpt-codex/gpt-5.5", Chatgpt),
            ("chatgpt-codex/gpt-5.5-codex", Chatgpt),
            ("chatgpt-codex/", Chatgpt),
            ("grok-sub/grok-4.7", Grok),
            ("grok-sub/", Grok),
            ("grok-sub/gpt-5.5", Grok),
            ("deepseek-flash", Deepseek),
            ("deepseek-v4-pro", Deepseek),
            ("deepseek-v4-flash", Deepseek),
            ("opencode/deepseek-v4.1-flash", Opencode),
            ("opencode/glm-5.2", Opencode),
            ("opencode/gpt-5.5", Opencode),
            ("agent/claude-sonnet-5", ClaudeCode),
            // chela v1.56.0 drops one leading `chela/` before it routes.
            ("chela/gpt-6", Openai),
            ("chela/claude-sonnet-5", Anthropic),
            ("chela/deepseek-v4-pro", Deepseek),
            ("chela/agent/claude-sonnet-5", ClaudeCode),
            ("chela/chatgpt-codex/gpt-5.5", Chatgpt),
            ("chela/grok-sub/grok-4.7", Grok),
            ("chela/opencode/glm-5.2", Opencode),
            ("chela/glm-5.2", Zai),
            // Only one prefix is dropped.
            ("chela/chela/gpt-6", Anthropic),
        ] {
            assert_eq!(Provider::for_id(id), provider, "{id}");
        }
        let json = |p| serde_json::to_value(p).unwrap();
        assert_eq!(json(ClaudeCode), "claude_code");
        assert_eq!(json(Chatgpt), "chatgpt");
        assert_eq!(json(Zai), "zai");
        assert_eq!(json(Opencode), "opencode");
    }
}

#[cfg(test)]
mod switch_tests {
    #[test]
    fn switchable_matches_the_shared_cases() {
        let cases: Vec<(String, String, bool)> =
            serde_json::from_str(include_str!("../../ui/src/layout/switchable-cases.json"))
                .unwrap();
        assert!(!cases.is_empty());
        for (start, target, expected) in cases {
            assert_eq!(
                super::switchable(&start, &target),
                expected,
                "{start} -> {target}"
            );
        }
    }
}
