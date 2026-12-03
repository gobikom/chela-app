use super::*;
use tempfile::tempdir;

fn fixture(root: &Path) -> Settings {
    let executable = root.join(if cfg!(windows) { "chela.exe" } else { "chela" });
    fs::write(&executable, b"synthetic fixture").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&executable, fs::Permissions::from_mode(0o700)).unwrap();
    }
    Settings {
        executable,
        working_directory: root.to_owned(),
        model: "synthetic-model".into(),
    }
}

#[test]
fn construction_load_and_validation_write_nothing() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("absent").join("settings.json");
    let store = SettingsStore::new(path).unwrap();
    assert!(matches!(store.load(), Ok(None)));
    let settings = fixture(dir.path());
    assert_eq!(settings.validate(), Ok(()));
    assert!(!dir.path().join("absent").exists());
}

#[test]
fn saves_exact_schema_and_replaces_record() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("settings.json");
    let store = SettingsStore::new(path.clone()).unwrap();
    let mut settings = fixture(dir.path());
    store.save(&settings).unwrap();
    assert!(store.load().unwrap().is_some_and(|saved| saved == settings));
    let json: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(
        json,
        serde_json::json!({"executable": settings.executable, "working_directory": settings.working_directory, "model": settings.model})
    );
    settings.model = "replacement".into();
    store.save(&settings).unwrap();
    fs::remove_file(&settings.executable).unwrap();
    assert!(store.load().unwrap().is_some_and(|saved| saved == settings));
    assert_eq!(settings.validate(), Err(SettingsError::InvalidExecutable));
}

#[test]
fn invalid_records_are_not_missing_or_io_errors() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("settings.json");
    let store = SettingsStore::new(path.clone()).unwrap();
    for bad in [
        b"{\"executable\":".as_slice(),
        br#"{"executable":"x","working_directory":"y"}"#,
        br#"{"executable":"x","working_directory":"y","model":"z","extra":true}"#,
        br#"{"executable":"x","working_directory":"y","model":"z","model":"w"}"#,
    ] {
        fs::write(&path, bad).unwrap();
        assert!(matches!(store.load(), Err(SettingsError::InvalidRecord)));
    }
    fs::write(&path, vec![b' '; MAX_BYTES as usize + 1]).unwrap();
    assert!(matches!(store.load(), Err(SettingsError::InvalidRecord)));
    fs::remove_file(&path).unwrap();
    fs::create_dir(&path).unwrap();
    assert!(matches!(store.load(), Err(SettingsError::Read(_))));
}

#[test]
fn local_validation_is_explicit_and_invalid_saves_leave_the_record_intact() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("settings.json");
    let store = SettingsStore::new(path.clone()).unwrap();
    let mut settings = fixture(dir.path());
    store.save(&settings).unwrap();
    let before = fs::read(&path).unwrap();
    settings.working_directory = settings.executable.clone();
    assert_eq!(
        store.save(&settings),
        Err(SettingsError::InvalidWorkingDirectory)
    );
    settings.working_directory = dir.path().to_owned();
    settings.executable = dir.path().join("absent");
    assert_eq!(store.save(&settings), Err(SettingsError::InvalidExecutable));
    settings = fixture(dir.path());
    for invalid in ["  ".into(), "x\ny".into(), "x".repeat(201)] {
        settings.model = invalid;
        assert_eq!(store.save(&settings), Err(SettingsError::InvalidModel));
    }
    assert_eq!(fs::read(path).unwrap(), before);
}

#[test]
fn unsupported_syntax_is_classified_before_any_probe() {
    #[cfg(windows)]
    let unsupported = [
        r"\\server\share\chela.exe",
        r"\\?\UNC\server\share\chela.exe",
        r"\\.\PhysicalDrive0",
    ];
    #[cfg(unix)]
    let unsupported = [
        "//server/share/chela",
        "smb://server/share/chela",
        "relative/chela",
    ];
    for path in unsupported {
        let path = PathBuf::from(path);
        let settings = Settings {
            executable: path.clone(),
            working_directory: path.clone(),
            model: "test".into(),
        };
        assert_eq!(settings.validate(), Err(SettingsError::UnsupportedPath));
        assert!(matches!(
            SettingsStore::new(path),
            Err(SettingsError::UnsupportedPath)
        ));
    }
}

#[test]
fn failed_replace_keeps_previous_record_and_cleans_staging_file() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("settings.json");
    let store = SettingsStore::new(path.clone()).unwrap();
    let mut settings = fixture(dir.path());
    store.save(&settings).unwrap();
    let before = fs::read(&path).unwrap();
    settings.model = "replacement".into();
    let result = store.save_with(&settings, |staged, destination| {
        assert_eq!(destination, path);
        assert_eq!(staged.path().parent(), destination.parent());
        assert!(fs::read(staged.path()).unwrap() != before);
        Err(SettingsError::Write(io::ErrorKind::PermissionDenied))
    });
    assert_eq!(
        result,
        Err(SettingsError::Write(io::ErrorKind::PermissionDenied))
    );
    assert_eq!(fs::read(path).unwrap(), before);
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
}
