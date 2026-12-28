//! Native text (notifications, folder dialog title, Linux quit notice) read from the same
//! catalogues as the main UI (`ui/src/i18n/*.json`, #430). The files are embedded at compile
//! time; only fixed `native.*` keys are read, through the closed [`Key`] enum. Nothing here logs.
use crate::notify::Lang;
use std::collections::HashMap;
use std::sync::LazyLock;

const SOURCES: [(Lang, &str); 4] = [
    (Lang::En, include_str!("../../../ui/src/i18n/en.json")),
    (Lang::Th, include_str!("../../../ui/src/i18n/th.json")),
    (Lang::Ja, include_str!("../../../ui/src/i18n/ja.json")),
    (
        Lang::ZhHans,
        include_str!("../../../ui/src/i18n/zh-Hans.json"),
    ),
];

/// Only the `native.*` entries, with the line-break hints (U+200B) the page uses removed.
static CATALOGUES: LazyLock<HashMap<Lang, HashMap<String, String>>> = LazyLock::new(|| {
    SOURCES
        .iter()
        .map(|(lang, source)| {
            let all: HashMap<String, String> =
                serde_json::from_str(source).expect("embedded catalogue is valid JSON");
            let native = all
                .into_iter()
                .filter(|(key, _)| key.starts_with("native."))
                .map(|(key, value)| (key, value.replace('\u{200B}', "")))
                .collect();
            (*lang, native)
        })
        .collect()
});

/// Every native text the shell shows. Closed: a key cannot be built from outside text.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Key {
    NotifyApproval,
    NotifyReply,
    NotifyProblem,
    NotifyTest,
    PickerBotFolder,
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    QuitTitle,
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    QuitMessage,
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    QuitMoreTime,
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    QuitMoreTimeHint,
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    QuitExtended,
    ConnectorTitle,
    ConnectorIntro,
    ConnectorProgram,
    ConnectorOptions,
    ConnectorAllow,
    ConnectorDeny,
    JobsQuitTitle,
    JobsQuitBody,
    JobsQuitConfirm,
    JobsQuitKeep,
}

impl Key {
    #[cfg(test)]
    const ALL: [Key; 20] = [
        Key::NotifyApproval,
        Key::NotifyReply,
        Key::NotifyProblem,
        Key::NotifyTest,
        Key::PickerBotFolder,
        Key::QuitTitle,
        Key::QuitMessage,
        Key::QuitMoreTime,
        Key::QuitMoreTimeHint,
        Key::QuitExtended,
        Key::ConnectorTitle,
        Key::ConnectorIntro,
        Key::ConnectorProgram,
        Key::ConnectorOptions,
        Key::ConnectorAllow,
        Key::ConnectorDeny,
        Key::JobsQuitTitle,
        Key::JobsQuitBody,
        Key::JobsQuitConfirm,
        Key::JobsQuitKeep,
    ];

    const fn id(self) -> &'static str {
        match self {
            Key::NotifyApproval => "native.notify.approval",
            Key::NotifyReply => "native.notify.reply",
            Key::NotifyProblem => "native.notify.problem",
            Key::NotifyTest => "native.notify.test",
            Key::PickerBotFolder => "native.picker.bot_folder",
            Key::QuitTitle => "native.quit.title",
            Key::QuitMessage => "native.quit.message",
            Key::QuitMoreTime => "native.quit.more_time",
            Key::QuitMoreTimeHint => "native.quit.more_time_hint",
            Key::QuitExtended => "native.quit.extended",
            Key::ConnectorTitle => "native.connector.title",
            Key::ConnectorIntro => "native.connector.intro",
            Key::ConnectorProgram => "native.connector.program",
            Key::ConnectorOptions => "native.connector.options",
            Key::ConnectorAllow => "native.connector.allow",
            Key::ConnectorDeny => "native.connector.deny",
            Key::JobsQuitTitle => "native.jobs.quit_title",
            Key::JobsQuitBody => "native.jobs.quit_body",
            Key::JobsQuitConfirm => "native.jobs.quit_confirm",
            Key::JobsQuitKeep => "native.jobs.quit_keep",
        }
    }
}

fn lookup(lang: Lang, key: Key) -> Option<&'static str> {
    CATALOGUES
        .get(&lang)?
        .get(key.id())
        .map(String::as_str)
        .filter(|text| !text.trim().is_empty())
}

/// The text for `key` in `lang`: the locale's value, else English, else empty. The tests forbid
/// both fallbacks; they only keep a bad edit from panicking in the shell.
pub(crate) fn text(lang: Lang, key: Key) -> &'static str {
    lookup(lang, key)
        .or_else(|| lookup(Lang::En, key))
        .unwrap_or("")
}

/// [`text`] with the one `{{n}}` hole filled by a tab number.
pub(crate) fn text_n(lang: Lang, key: Key, n: u8) -> String {
    text(lang, key).replace("{{n}}", &n.to_string())
}

/// The offered language for an OS locale name such as `th_TH.UTF-8` or `zh-Hans`. Traditional
/// Chinese and every other locale map to English (not offered).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn lang_for_locale(locale: &str) -> Lang {
    let base = locale.split(['.', '@']).next().unwrap_or("");
    let mut parts = base.split(['_', '-']);
    let rest: Vec<&str> = parts.clone().skip(1).collect();
    match parts.next() {
        Some("th") => Lang::Th,
        Some("ja") => Lang::Ja,
        Some("zh")
            if !rest.contains(&"Hant")
                && (rest.is_empty() || rest.iter().any(|r| ["Hans", "CN", "SG"].contains(r))) =>
        {
            Lang::ZhHans
        }
        _ => Lang::En,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LANGS: [Lang; 4] = [Lang::En, Lang::Th, Lang::Ja, Lang::ZhHans];

    #[test]
    fn every_key_in_every_locale() {
        for lang in LANGS {
            for key in Key::ALL {
                let value = CATALOGUES.get(&lang).and_then(|c| c.get(key.id()));
                assert!(
                    value.is_some_and(|v| !v.trim().is_empty()),
                    "{lang:?} {key:?}"
                );
            }
        }
    }

    #[test]
    fn no_orphan_native_keys() {
        let ids: Vec<&str> = Key::ALL.iter().map(|k| k.id()).collect();
        for lang in LANGS {
            let catalogue = &CATALOGUES[&lang];
            assert_eq!(catalogue.len(), ids.len(), "{lang:?} key count");
            for key in catalogue.keys() {
                assert!(ids.contains(&key.as_str()), "{lang:?} {key}");
            }
        }
    }

    #[test]
    fn notify_keys_carry_n() {
        for lang in LANGS {
            for key in [Key::NotifyApproval, Key::NotifyReply, Key::NotifyProblem] {
                assert!(text(lang, key).contains("{{n}}"), "{lang:?} {key:?}");
                let body = text_n(lang, key, 7);
                assert!(
                    body.contains('7') && !body.contains("{{"),
                    "{lang:?} {key:?}"
                );
            }
        }
    }

    #[test]
    fn zero_width_space_is_stripped() {
        let th = SOURCES[1].1;
        assert!(th.contains("\\u200b"), "the Thai catalogue keeps its hints");
        for lang in LANGS {
            for key in Key::ALL {
                assert!(!text(lang, key).contains('\u{200B}'), "{lang:?} {key:?}");
            }
        }
    }

    #[test]
    fn locale_boundary() {
        for (locale, lang) in [
            ("th", Lang::Th),
            ("th_TH.UTF-8", Lang::Th),
            ("th-TH", Lang::Th),
            ("tha", Lang::En),
            ("en", Lang::En),
            ("", Lang::En),
            ("ja_JP.UTF-8", Lang::Ja),
            ("zh_CN", Lang::ZhHans),
            ("zh_CN.UTF-8", Lang::ZhHans),
            ("zh-Hans", Lang::ZhHans),
            ("zh", Lang::ZhHans),
            ("zh_TW", Lang::En),
            ("zh-Hant", Lang::En),
            ("zh_HK", Lang::En),
        ] {
            assert_eq!(lang_for_locale(locale), lang, "{locale:?}");
        }
    }
}
