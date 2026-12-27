//! The choices a desktop host remembers: UI language and appearance, Safety and model. The bridge
//! never stores them; it only checks a `/manage` `preferences` command against
//! these closed sets and shows the host's current values in the snapshot.

use crate::models::ModelId;
use crate::wire::SandboxPreset;
use serde::{Deserialize, Serialize};

/// The UI languages. Closed set: anything else is refused by serde.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Language {
    En,
    Th,
    Ja,
    /// Simplified Chinese. The wire value is the BCP 47 tag, like `en`/`th`.
    #[serde(rename = "zh-Hans")]
    ZhHans,
}

/// The UI theme; System follows the computer's appearance.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Theme {
    Dark,
    Light,
    System,
}

// Deserialize a string first: Serde's default enum deserializer also accepts tagged objects.
impl<'de> Deserialize<'de> for Theme {
    fn deserialize<D: serde::Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
        match String::deserialize(input)?.as_str() {
            "dark" => Ok(Self::Dark),
            "light" => Ok(Self::Light),
            "system" => Ok(Self::System),
            _ => Err(serde::de::Error::custom("invalid theme")),
        }
    }
}

/// The UI text size.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TextSize {
    S,
    M,
    L,
}

impl<'de> Deserialize<'de> for TextSize {
    fn deserialize<D: serde::Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
        match String::deserialize(input)?.as_str() {
            "s" => Ok(Self::S),
            "m" => Ok(Self::M),
            "l" => Ok(Self::L),
            _ => Err(serde::de::Error::custom("invalid text size")),
        }
    }
}

/// A remembered Safety level. There is deliberately no Full access variant: a saved value can only
/// be the default or something stricter, so `"danger-full-access"` never deserializes and can
/// never be remembered or reach a launch.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SafetyPreference {
    ReadOnly,
    WorkspaceWrite,
}

impl From<SafetyPreference> for SandboxPreset {
    fn from(value: SafetyPreference) -> Self {
        match value {
            SafetyPreference::ReadOnly => Self::ReadOnly,
            SafetyPreference::WorkspaceWrite => Self::WorkspaceWrite,
        }
    }
}

/// The host's remembered choices. `None` means the default. `model` is a [`ModelId`], so it can only
/// come from a [`crate::models::Catalog`]; `model_reset` tells the UI a saved model was dropped
/// because the catalog no longer offers it (D4). `first_run` is the host's own flag that it has no
/// saved preferences yet (item 7, D3); the bridge only carries it to the snapshot, and it is never
/// part of a `preferences` command.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Preferences {
    pub language: Option<Language>,
    pub sandbox: Option<SafetyPreference>,
    pub model: Option<ModelId>,
    pub theme: Option<Theme>,
    pub text_size: Option<TextSize>,
    pub notifications: Option<bool>,
    pub sidebar_collapsed: Option<bool>,
    /// "Ask before running commands". `None` and `Some(false)` are both off.
    pub ask_commands: Option<bool>,
    pub model_reset: bool,
    pub first_run: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn languages_are_a_closed_set() {
        for (json, value) in [
            (r#""en""#, Some(Language::En)),
            (r#""th""#, Some(Language::Th)),
            (r#""ja""#, Some(Language::Ja)),
            (r#""zh-Hans""#, Some(Language::ZhHans)),
            ("null", None),
        ] {
            assert_eq!(
                serde_json::from_str::<Option<Language>>(json).unwrap(),
                value
            );
            assert_eq!(serde_json::to_string(&value).unwrap(), json);
        }
        for bad in [
            r#""fr""#,
            r#""EN""#,
            r#""zh_hans""#,
            r#""zh-hans""#,
            r#""ZH-HANS""#,
            r#""zh""#,
            r#""zh-CN""#,
            r#""zh-Hant""#,
            r#""jp""#,
            r#""JA""#,
            r#""""#,
            "1",
            "true",
            r#"["th"]"#,
            r#"["ja"]"#,
        ] {
            assert!(
                serde_json::from_str::<Option<Language>>(bad).is_err(),
                "{bad}"
            );
        }
    }

    #[test]
    fn appearances_are_closed_sets() {
        for (json, value) in [
            (r#""dark""#, Some(Theme::Dark)),
            (r#""light""#, Some(Theme::Light)),
            (r#""system""#, Some(Theme::System)),
            ("null", None),
        ] {
            assert_eq!(serde_json::from_str::<Option<Theme>>(json).unwrap(), value);
            assert_eq!(serde_json::to_string(&value).unwrap(), json);
        }
        for (json, value) in [
            (r#""s""#, Some(TextSize::S)),
            (r#""m""#, Some(TextSize::M)),
            (r#""l""#, Some(TextSize::L)),
            ("null", None),
        ] {
            assert_eq!(
                serde_json::from_str::<Option<TextSize>>(json).unwrap(),
                value
            );
            assert_eq!(serde_json::to_string(&value).unwrap(), json);
        }
        for bad in [r#""Light""#, r#""blue""#, r#""""#, "1", r#"["s"]"#] {
            assert!(serde_json::from_str::<Option<Theme>>(bad).is_err());
            assert!(serde_json::from_str::<Option<TextSize>>(bad).is_err());
        }
        assert!(serde_json::from_str::<Option<Theme>>(r#"{"light":null}"#).is_err());
        assert!(serde_json::from_str::<Option<TextSize>>(r#"{"l":null}"#).is_err());
    }

    #[test]
    fn a_safety_preference_is_never_full_access() {
        for (json, value) in [
            (r#""read-only""#, Some(SafetyPreference::ReadOnly)),
            (
                r#""workspace-write""#,
                Some(SafetyPreference::WorkspaceWrite),
            ),
            ("null", None),
        ] {
            assert_eq!(
                serde_json::from_str::<Option<SafetyPreference>>(json).unwrap(),
                value
            );
            assert_eq!(serde_json::to_string(&value).unwrap(), json);
        }
        for bad in [
            r#""danger-full-access""#,
            r#""DangerFullAccess""#,
            r#""full""#,
            r#""read_only""#,
            r#""ReadOnly""#,
            r#""""#,
            "0",
        ] {
            assert!(
                serde_json::from_str::<Option<SafetyPreference>>(bad).is_err(),
                "{bad}"
            );
        }
    }

    #[test]
    fn a_safety_preference_maps_to_the_same_chela_preset() {
        for (preference, preset) in [
            (SafetyPreference::ReadOnly, SandboxPreset::ReadOnly),
            (
                SafetyPreference::WorkspaceWrite,
                SandboxPreset::WorkspaceWrite,
            ),
        ] {
            assert_eq!(SandboxPreset::from(preference), preset);
            // One wire spelling on both types.
            assert_eq!(
                serde_json::to_string(&preference).unwrap(),
                format!("\"{}\"", preset.as_arg())
            );
        }
    }
}
