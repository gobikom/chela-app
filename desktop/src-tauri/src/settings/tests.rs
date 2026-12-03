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
    let settings = fixture(dir.path());
    assert_eq!(settings.validate(), Ok(()));
    let executable = serde_json::to_string(&settings.executable).unwrap();
    let working_directory = serde_json::to_string(&settings.working_directory).unwrap();
    let paths = format!(r#""executable":{executable},"working_directory":{working_directory}"#);
    fs::write(&path, format!(r#"{{{paths},"model":"valid"}}"#)).unwrap();
    assert!(matches!(store.load(), Ok(Some(_))));
    for bad in [
        "{\"executable\":".into(),
        format!(r#"[{executable},{working_directory},"valid"]"#),
        format!(r#"{{{paths}}}"#),
        format!(r#"{{{paths},"model":"valid","extra":true}}"#),
        format!(r#"{{{paths},"model":"valid","model":"other"}}"#),
        format!(r#"{{{paths},"model":" "}}"#),
    ] {
        fs::write(&path, bad).unwrap();
        assert!(matches!(store.load(), Err(SettingsError::InvalidRecord)));
    }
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
fn real_stage_and_persist_failures_are_distinct() {
    let dir = tempdir().unwrap();
    let settings = fixture(dir.path());
    let missing = dir.path().join("missing");
    let store = SettingsStore::new(missing.join("settings.json")).unwrap();
    assert_eq!(
        store.save(&settings),
        Err(SettingsError::Stage(io::ErrorKind::NotFound))
    );
    assert!(!missing.exists());

    let destination = dir.path().join("settings.json");
    fs::create_dir(&destination).unwrap();
    let sentinel = destination.join("keep");
    fs::write(&sentinel, b"untouched").unwrap();
    let store = SettingsStore::new(destination).unwrap();
    assert!(matches!(
        store.save(&settings),
        Err(SettingsError::Persist(_))
    ));
    assert_eq!(fs::read(sentinel).unwrap(), b"untouched");
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
}

#[cfg(unix)]
#[test]
fn non_utf8_store_and_record_paths_are_rejected_independently() {
    use std::os::unix::ffi::OsStrExt;
    let dir = tempdir().unwrap();
    let path = dir
        .path()
        .join(std::ffi::OsStr::from_bytes(b"settings-\xff.json"));
    assert!(matches!(
        SettingsStore::new(path),
        Err(SettingsError::UnsupportedPath)
    ));
    let path = dir.path().join("settings.json");
    let store = SettingsStore::new(path.clone()).unwrap();
    assert!(matches!(store.load(), Ok(None)));
    let settings = fixture(dir.path());
    store.save(&settings).unwrap();
    assert!(store.load().unwrap().is_some_and(|saved| saved == settings));
    let before = fs::read(&path).unwrap();
    let non_utf8 = dir
        .path()
        .join(std::ffi::OsStr::from_bytes(b"missing-\xff"));
    for (executable, working_directory) in [
        (non_utf8.clone(), settings.working_directory.clone()),
        (settings.executable.clone(), non_utf8),
    ] {
        let record = Settings {
            executable,
            working_directory,
            model: settings.model.clone(),
        };
        assert_eq!(record.validate(), Err(SettingsError::UnsupportedPath));
        assert_eq!(store.save(&record), Err(SettingsError::UnsupportedPath));
        assert_eq!(fs::read(&path).unwrap(), before);
    }
}

#[test]
fn oversized_save_and_load_share_the_size_error() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("settings.json");
    let store = SettingsStore::new(path.clone()).unwrap();
    let mut record = fixture(dir.path());
    store.save(&record).unwrap();
    let mut bytes = fs::read(&path).unwrap();
    let before = bytes.clone();
    record
        .working_directory
        .as_mut_os_string()
        .push("x".repeat(MAX_BYTES - bytes.len()));
    assert_eq!(encode(&record).unwrap().len(), MAX_BYTES);
    record.working_directory.as_mut_os_string().push("x");
    let save_error = store.save(&record).unwrap_err();
    assert_eq!(save_error, SettingsError::TooLarge);
    assert_eq!(fs::read(&path).unwrap(), before);
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);

    bytes.resize(MAX_BYTES, b' ');
    fs::write(&path, &bytes).unwrap();
    assert!(matches!(store.load(), Ok(Some(_))));
    bytes.push(b' ');
    fs::write(&path, &bytes).unwrap();
    assert!(matches!(store.load(), Err(error) if error == save_error));
}

#[test]
fn failed_save_keeps_previous_record_and_cleans_staging_file() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("settings.json");
    let store = SettingsStore::new(path.clone()).unwrap();
    let mut settings = fixture(dir.path());
    store.save(&settings).unwrap();
    let before = fs::read(&path).unwrap();
    settings.model = "replacement".into();
    let denied = || {
        io::Error::new(
            io::ErrorKind::PermissionDenied,
            "synthetic private diagnostic",
        )
    };
    for expected in [
        SettingsError::Write(denied().kind()),
        SettingsError::Sync(denied().kind()),
        SettingsError::Persist(denied().kind()),
    ] {
        let result = store.save_with(
            &settings,
            |file, bytes| {
                if matches!(expected, SettingsError::Write(_)) {
                    file.write_all(&bytes[..1])?;
                    return Err(denied());
                }
                file.write_all(bytes)
            },
            |file| {
                assert!(!matches!(expected, SettingsError::Write(_)));
                if matches!(expected, SettingsError::Sync(_)) {
                    return Err(denied());
                }
                file.sync_all()
            },
            |staged, destination| {
                assert!(matches!(expected, SettingsError::Persist(_)));
                assert_eq!(destination, path);
                assert_eq!(staged.path().parent(), destination.parent());
                assert!(fs::read(staged.path()).unwrap() != before);
                Err(denied())
            },
        );
        assert_eq!(result, Err(expected));
        assert_eq!(fs::read(&path).unwrap(), before);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }
}
