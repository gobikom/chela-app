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
fn stage_failure_never_attempts_cleanup() {
    let dir = tempdir().unwrap();
    let settings = fixture(dir.path());
    let missing = dir.path().join("missing");
    let store = SettingsStore::new(missing.join("settings.json")).unwrap();
    assert_eq!(
        store.save_with(
            &settings,
            |_, _| panic!("no write"),
            |_| panic!("no sync"),
            |_, _| panic!("no persist"),
            |_| panic!("no cleanup")
        ),
        Err(SettingsError::Stage(io::ErrorKind::NotFound))
    );
    assert!(!missing.exists());
}

#[test]
fn failed_staged_operations_preserve_record_and_report_cleanup_outcome() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("settings.json");
    let store = SettingsStore::new(path.clone()).unwrap();
    let mut settings = fixture(dir.path());
    store.save(&settings).unwrap();
    let before = fs::read(&path).unwrap();
    settings.model = "replacement".into();
    let blocked = dir.path().join("blocked");
    fs::create_dir(&blocked).unwrap();
    let sentinel = blocked.join("keep");
    fs::write(&sentinel, b"untouched").unwrap();

    for phase in [SavePhase::Write, SavePhase::Sync, SavePhase::Persist] {
        for cleanup in [None, Some(io::ErrorKind::PermissionDenied)] {
            let injected = || io::Error::other("synthetic private diagnostic");
            let mut primary = io::ErrorKind::Other;
            let mut cleanup_calls = 0;
            let result = store.save_with(
                &settings,
                |file, bytes| {
                    if phase == SavePhase::Write {
                        file.write_all(&bytes[..1])?;
                        return Err(injected());
                    }
                    file.write_all(bytes)
                },
                |file| {
                    assert_ne!(phase, SavePhase::Write);
                    if phase == SavePhase::Sync {
                        Err(injected())
                    } else {
                        file.sync_all()
                    }
                },
                |staged, destination| {
                    assert_eq!(phase, SavePhase::Persist);
                    assert_eq!(destination, path);
                    assert_eq!(staged.path().parent(), destination.parent());
                    let failure = staged.persist(&blocked).unwrap_err();
                    primary = failure.error.kind();
                    Err(failure)
                },
                |staged| {
                    cleanup_calls += 1;
                    let name = staged.path().to_owned();
                    assert!(name.is_file());
                    close_stage(staged)?;
                    assert!(!name.exists());
                    cleanup.map_or(Ok(()), |kind| {
                        Err(io::Error::new(kind, "private cleanup error"))
                    })
                },
            );
            assert_eq!(
                result,
                Err(SettingsError::Staged {
                    phase,
                    primary,
                    cleanup
                })
            );
            assert_eq!(cleanup_calls, 1);
            assert_eq!(fs::read(&path).unwrap(), before);
            assert_eq!(fs::read(&sentinel).unwrap(), b"untouched");
            assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 3);
        }
    }
}

#[test]
fn close_stage_surfaces_real_removal_error() {
    let dir = tempdir().unwrap();
    let absent = dir.path().join("absent-stage");
    let path = tempfile::TempPath::try_from_path(&absent).unwrap();
    let file = tempfile::tempfile_in(dir.path()).unwrap();
    let staged = NamedTempFile::from_parts(file, path);

    assert_eq!(
        close_stage(staged).unwrap_err().kind(),
        io::ErrorKind::NotFound
    );
    assert!(!absent.exists());
}

#[test]
fn real_persist_failure_does_not_remove_destination() {
    let dir = tempdir().unwrap();
    let settings = fixture(dir.path());
    let path = dir.path().join("settings.json");
    fs::create_dir(&path).unwrap();
    let sentinel = path.join("keep");
    fs::write(&sentinel, b"untouched").unwrap();
    let store = SettingsStore::new(path).unwrap();
    assert!(matches!(
        store.save(&settings),
        Err(SettingsError::Staged {
            phase: SavePhase::Persist,
            cleanup: None,
            ..
        })
    ));
    assert_eq!(fs::read(sentinel).unwrap(), b"untouched");
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
}
