//! Closed, launch-time setup facts for the management snapshot.
use crate::wire::supports;
use semver::Version;
use serde::{Serialize, Serializer, ser::SerializeStruct};
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct ChelaVersion {
    pub major: u32,
    pub minor: u32,
    pub patch: u32,
}

impl ChelaVersion {
    pub fn from_start(start: &Value) -> Option<Self> {
        let version = Version::parse(start.get("version")?.as_str()?).ok()?;
        // Diagnostics have a narrower wire format than the launch readiness policy.
        const MAX_PART: u64 = 9999;
        if !supports(&version)
            || [version.major, version.minor, version.patch]
                .into_iter()
                .any(|part| part > MAX_PART)
        {
            return None;
        }
        Some(Self {
            major: version.major.try_into().ok()?,
            minor: version.minor.try_into().ok()?,
            patch: version.patch.try_into().ok()?,
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Ok,
    Warn,
    Fail,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ChelaCode {
    Works,
    NoGrokLogin,
}

impl ChelaCode {
    pub const fn state(self) -> State {
        match self {
            Self::Works => State::Ok,
            Self::NoGrokLogin => State::Warn,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ConfigCode {
    Complete,
    DevEnv,
    Changed,
    /// The settings file could not be checked in time; nothing is known about it.
    Unknown,
}

impl ConfigCode {
    pub const fn state(self) -> State {
        match self {
            Self::Complete => State::Ok,
            Self::DevEnv | Self::Changed | Self::Unknown => State::Warn,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SignInCode {
    NoProblemSeen,
}

impl SignInCode {
    pub const fn state(self) -> State {
        match self {
            Self::NoProblemSeen => State::Ok,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FolderCode {
    Ok,
    Missing,
    NotWritable,
    Shared,
    Refused,
    Unknown,
}

impl FolderCode {
    pub const fn state(self) -> State {
        match self {
            Self::Ok => State::Ok,
            Self::Missing | Self::NotWritable | Self::Shared | Self::Refused => State::Fail,
            Self::Unknown => State::Warn,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SetupCheck {
    pub chela: ChelaCode,
    pub version: ChelaVersion,
    pub config: ConfigCode,
    pub sign_in: SignInCode,
    pub folder: FolderCode,
}

impl Serialize for SetupCheck {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        #[derive(Serialize)]
        struct Row<C> {
            state: State,
            code: C,
        }
        #[derive(Serialize)]
        struct ChelaRow {
            #[serde(flatten)]
            row: Row<ChelaCode>,
            version: ChelaVersion,
        }

        let mut check = serializer.serialize_struct("SetupCheck", 4)?;
        check.serialize_field(
            "chela",
            &ChelaRow {
                row: Row {
                    state: self.chela.state(),
                    code: self.chela,
                },
                version: self.version,
            },
        )?;
        check.serialize_field(
            "config",
            &Row {
                state: self.config.state(),
                code: self.config,
            },
        )?;
        check.serialize_field(
            "sign_in",
            &Row {
                state: self.sign_in.state(),
                code: self.sign_in,
            },
        )?;
        check.serialize_field(
            "folder",
            &Row {
                state: self.folder.state(),
                code: self.folder,
            },
        )?;
        check.end()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, to_string, to_value};

    #[test]
    fn setup_check_never_serializes_launch_version_text() {
        let version = ChelaVersion::from_start(&json!({"version": "1.51.0+ac21-marker"})).unwrap();
        let check = SetupCheck {
            chela: ChelaCode::Works,
            version,
            config: ConfigCode::Complete,
            sign_in: SignInCode::NoProblemSeen,
            folder: FolderCode::Missing,
        };
        assert!(!to_string(&check).unwrap().contains("ac21-marker"));
        assert_eq!(
            to_value(check).unwrap(),
            json!({
                "chela": {"state": "ok", "code": "works", "version": {"major": 1, "minor": 51, "patch": 0}},
                "config": {"state": "ok", "code": "complete"},
                "sign_in": {"state": "ok", "code": "no_problem_seen"},
                "folder": {"state": "fail", "code": "missing"}
            })
        );
        for version in [
            "1.51.0-ac21_marker+ac21_marker",
            "1.51.0-rc1+ac21-marker",
            "1.49.0",
            "1.51.4294967296",
        ] {
            assert!(ChelaVersion::from_start(&json!({"version": version})).is_none());
        }
        assert!(ChelaVersion::from_start(&json!({"version": 151})).is_none());
        assert!(ChelaVersion::from_start(&json!({})).is_none());
    }

    #[test]
    fn config_unknown_serializes_as_a_warning() {
        let check = SetupCheck {
            chela: ChelaCode::Works,
            version: ChelaVersion {
                major: 1,
                minor: 51,
                patch: 0,
            },
            config: ConfigCode::Unknown,
            sign_in: SignInCode::NoProblemSeen,
            folder: FolderCode::Ok,
        };
        assert_eq!(
            to_value(check).unwrap()["config"],
            json!({"state": "warn", "code": "unknown"})
        );
    }

    #[test]
    fn setup_check_derives_each_state_from_its_code() {
        for chela in [ChelaCode::Works, ChelaCode::NoGrokLogin] {
            for config in [
                ConfigCode::Complete,
                ConfigCode::DevEnv,
                ConfigCode::Changed,
                ConfigCode::Unknown,
            ] {
                for folder in [
                    FolderCode::Ok,
                    FolderCode::Missing,
                    FolderCode::NotWritable,
                    FolderCode::Shared,
                    FolderCode::Refused,
                    FolderCode::Unknown,
                ] {
                    let sign_in = SignInCode::NoProblemSeen;
                    let check = SetupCheck {
                        chela,
                        config,
                        sign_in,
                        folder,
                        version: ChelaVersion {
                            major: 1,
                            minor: 51,
                            patch: 0,
                        },
                    };
                    let json = to_value(check).unwrap();
                    assert_eq!(json["chela"]["state"], to_value(chela.state()).unwrap());
                    assert_eq!(json["config"]["state"], to_value(config.state()).unwrap());
                    assert_eq!(json["sign_in"]["state"], to_value(sign_in.state()).unwrap());
                    assert_eq!(json["folder"]["state"], to_value(folder.state()).unwrap());
                }
            }
        }
    }
}
