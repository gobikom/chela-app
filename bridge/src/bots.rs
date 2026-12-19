//! Bot profiles (#356): a named assistant with its own work folder. The host stores only
//! `{id, name, emoji, folder, model}`; identity and memory live in the folder itself. One rule set
//! serves the command carrier, the snapshot encoder and the desktop's preferences file, so a
//! profile crosses every boundary only in validated form. Nothing here logs a value (#21).

use crate::{
    folder::{self, MAX_FOLDER},
    models,
};
use serde::{Deserialize, Deserializer, Serialize};

/// At most this many bots are stored.
pub const MAX_BOTS: usize = 6;
pub const MAX_BOT_ID_BYTES: usize = 40;
pub const MAX_BOT_NAME_CHARS: usize = 40;
/// The emoji a bot may carry, mirrored by `BOT_EMOJI` in ui/src/bridge/management.ts.
pub const BOT_EMOJI: [&str; 12] = [
    "🧾", "📄", "🌐", "🗂️", "✍️", "📣", "📊", "🛒", "🧮", "📅", "💬", "🤖",
];

/// A bot profile. Deserializing does not validate: use [`bot_ok`] / [`list_ok`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Bot {
    pub id: String,
    pub name: String,
    pub emoji: String,
    pub folder: String,
    /// A model id that passed the id syntax; null = the default. Catalog membership is decided
    /// when the bot is used, never here.
    #[serde(deserialize_with = "required")]
    pub model: Option<String>,
}

/// A nullable key that must still be present.
fn required<'de, D: Deserializer<'de>>(input: D) -> Result<Option<String>, D::Error> {
    Option::<String>::deserialize(input)
}

/// One profile: id `[a-z0-9-]{1,40}`, a name of 1..=40 characters with no edge space and no
/// control or format character, an emoji from [`BOT_EMOJI`], a folder as a recent folder may be
/// (syntax only, never probed) and a model that passes the id syntax or is null.
pub fn bot_ok(bot: &Bot) -> bool {
    let id_ok = (1..=MAX_BOT_ID_BYTES).contains(&bot.id.len())
        && bot
            .id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    let name_chars = bot.name.chars().count();
    id_ok
        && (1..=MAX_BOT_NAME_CHARS).contains(&name_chars)
        && bot.name == bot.name.trim()
        && !folder::spoofable(&bot.name)
        && BOT_EMOJI.contains(&bot.emoji.as_str())
        && !bot.folder.is_empty()
        && bot.folder.len() <= MAX_FOLDER
        && !folder::spoofable(&bot.folder)
        && bot
            .model
            .as_deref()
            .is_none_or(|m| models::check(m).is_ok())
}

/// A whole list: at most [`MAX_BOTS`], every entry valid, no repeated id.
pub fn list_ok(bots: &[Bot]) -> bool {
    bots.len() <= MAX_BOTS
        && bots.iter().all(bot_ok)
        && bots
            .iter()
            .enumerate()
            .all(|(i, b)| bots[..i].iter().all(|earlier| earlier.id != b.id))
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(crate) fn bot(id: &str) -> Bot {
        Bot {
            id: id.into(),
            name: "Accounting bot".into(),
            emoji: "🧾".into(),
            folder: "~/Accounts".into(),
            model: None,
        }
    }

    #[test]
    fn a_plain_bot_is_valid() {
        assert!(bot_ok(&bot("abc-123")));
        let mut thai = bot("a");
        thai.name = "บอทบัญชี".into();
        thai.model = Some("glm-5.2".into());
        assert!(bot_ok(&thai));
    }

    #[test]
    fn each_field_rule_refuses() {
        let mutate = |f: fn(&mut Bot)| {
            let mut b = bot("a");
            f(&mut b);
            bot_ok(&b)
        };
        assert!(!mutate(|b| b.id = String::new()));
        assert!(!mutate(|b| b.id = "A".into()));
        assert!(!mutate(|b| b.id = "a".repeat(41)));
        assert!(!mutate(|b| b.name = String::new()));
        assert!(!mutate(|b| b.name = "x".repeat(41)));
        assert!(!mutate(|b| b.name = " pad".into()));
        assert!(!mutate(|b| b.name = "a\nb".into()));
        assert!(!mutate(|b| b.name = "a\u{202e}b".into()));
        assert!(!mutate(|b| b.emoji = "😀".into()));
        assert!(!mutate(|b| b.folder = String::new()));
        assert!(!mutate(|b| b.folder = "a".repeat(MAX_FOLDER + 1)));
        assert!(!mutate(|b| b.folder = "a\u{0}b".into()));
        assert!(!mutate(|b| b.model = Some("-bad".into())));
        assert!(!mutate(|b| b.model = Some(String::new())));
        assert!(mutate(|b| b.name = "x".repeat(40)));
    }

    #[test]
    fn a_list_is_capped_and_ids_are_unique() {
        let many: Vec<Bot> = (0..MAX_BOTS).map(|i| bot(&format!("b{i}"))).collect();
        assert!(list_ok(&many));
        let mut over = many.clone();
        over.push(bot("extra"));
        assert!(!list_ok(&over));
        assert!(!list_ok(&[bot("a"), bot("a")]));
        let mut bad = many;
        bad[3].emoji = "x".into();
        assert!(!list_ok(&bad));
    }

    #[test]
    fn json_keys_are_closed_and_model_is_required() {
        let ok = r#"{"id":"a","name":"n","emoji":"🧾","folder":"~/f","model":null}"#;
        assert!(serde_json::from_str::<Bot>(ok).is_ok());
        let extra = r#"{"id":"a","name":"n","emoji":"🧾","folder":"~/f","model":null,"x":1}"#;
        assert!(serde_json::from_str::<Bot>(extra).is_err());
        let missing = r#"{"id":"a","name":"n","emoji":"🧾","folder":"~/f"}"#;
        assert!(serde_json::from_str::<Bot>(missing).is_err());
    }
}
