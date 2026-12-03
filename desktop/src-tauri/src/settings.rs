use serde::{Deserialize, Serialize};
use std::{
    ffi::OsStr,
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
};

#[derive(Clone, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    pub chela: PathBuf,
    pub cwd: PathBuf,
    pub model: String,
}

const MAX_BYTES: u64 = 64 * 1024;

fn executable(path: &Path) -> bool {
    if !path.is_absolute() || !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        path.metadata()
            .is_ok_and(|m| m.permissions().mode() & 0o111 != 0)
    }
    #[cfg(windows)]
    {
        path.extension()
            .and_then(OsStr::to_str)
            .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
    }
}

impl Settings {
    pub fn validate(&self) -> Result<(), &'static str> {
        if !executable(&self.chela) {
            return Err("invalidExecutable");
        }
        if !self.cwd.is_absolute() || !self.cwd.is_dir() {
            return Err("invalidDirectory");
        }
        if self.model.trim().is_empty()
            || self.model.chars().count() > 200
            || self.model.chars().any(char::is_control)
        {
            return Err("invalidModel");
        }
        Ok(())
    }
}

// Return invalid-but-decodable records too, so the setup form can show values for repair.
pub fn load(dir: &Path) -> Result<Option<Settings>, &'static str> {
    let file = match File::open(dir.join("settings.json")) {
        Ok(file) => file,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("invalidSettings"),
    };
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "invalidSettings")?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("invalidSettings");
    }
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|_| "invalidSettings")
}

pub fn save(dir: &Path, settings: &Settings) -> Result<(), &'static str> {
    settings.validate()?;
    let bytes = serde_json::to_vec(settings).map_err(|_| "saveFailed")?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("saveFailed");
    }
    fs::create_dir_all(dir).map_err(|_| "saveFailed")?;
    let mut temp = tempfile::NamedTempFile::new_in(dir).map_err(|_| "saveFailed")?;
    temp.write_all(&bytes)
        .and_then(|()| temp.as_file().sync_all())
        .map_err(|_| "saveFailed")?;
    temp.persist(dir.join("settings.json"))
        .map_err(|_| "saveFailed")?;
    Ok(())
}

fn discover(path: &OsStr) -> Option<PathBuf> {
    let name = if cfg!(windows) { "chela.exe" } else { "chela" };
    std::env::split_paths(path)
        .map(|dir| dir.join(name))
        .find(|file| executable(file))
}

pub fn defaults() -> Settings {
    Settings {
        chela: std::env::var_os("PATH")
            .as_deref()
            .and_then(discover)
            .unwrap_or_default(),
        cwd: std::env::current_dir().unwrap_or_default(),
        model: String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(dir: &Path) -> Settings {
        let chela = dir.join(if cfg!(windows) { "chela.exe" } else { "chela" });
        fs::write(&chela, []).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&chela, fs::Permissions::from_mode(0o700)).unwrap();
        }
        Settings {
            chela,
            cwd: dir.into(),
            model: "synthetic-model".into(),
        }
    }

    #[test]
    fn round_trip_replace_and_discovery() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path();
        let mut s = fixture(path);
        assert!(load(path).unwrap().is_none());
        assert_eq!(discover(path.as_os_str()), Some(s.chela.clone()));
        save(path, &s).unwrap();
        s.model = "other-model".into();
        save(path, &s).unwrap();
        assert!(load(path).unwrap().is_some_and(|loaded| loaded == s));
        let value: serde_json::Value =
            serde_json::from_slice(&fs::read(path.join("settings.json")).unwrap()).unwrap();
        let fields = value.as_object().unwrap();
        assert_eq!(fields.len(), 3);
        assert!(
            ["chela", "cwd", "model"]
                .iter()
                .all(|k| fields.contains_key(*k))
        );
    }

    #[test]
    fn failed_validation_does_not_replace_settings() {
        let dir = tempfile::tempdir().unwrap();
        let mut s = fixture(dir.path());
        save(dir.path(), &s).unwrap();
        let file = dir.path().join("settings.json");
        let before = fs::read(&file).unwrap();
        s.cwd = PathBuf::from("relative");
        assert_eq!(save(dir.path(), &s), Err("invalidDirectory"));
        s.cwd = dir.path().into();
        for bad in [" ".into(), "x".repeat(201), "x\ny".into()] {
            s.model = bad;
            assert_eq!(save(dir.path(), &s), Err("invalidModel"));
        }
        assert_eq!(fs::read(&file).unwrap(), before);
        for malformed in [
            b"{".as_slice(),
            br#"{"chela":"x","cwd":"y","model":"z","extra":"no"}"#,
        ] {
            fs::write(&file, malformed).unwrap();
            assert_eq!(load(dir.path()).err(), Some("invalidSettings"));
        }
        fs::write(file, vec![b' '; (MAX_BYTES + 1) as usize]).unwrap();
        assert_eq!(load(dir.path()).err(), Some("invalidSettings"));
    }
}
