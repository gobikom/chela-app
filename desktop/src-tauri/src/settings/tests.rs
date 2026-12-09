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
        models: Vec::new(),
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
fn strict_schema_requires_an_object_with_exactly_three_string_fields() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("settings.json");
    let store = SettingsStore::new(path.clone()).unwrap();
    let settings = fixture(dir.path());
    assert_eq!(settings.validate(), Ok(()));
    let exe = serde_json::to_string(&settings.executable).unwrap();
    let cwd = serde_json::to_string(&settings.working_directory).unwrap();
    let fields = [
        format!(r#""executable":{exe}"#),
        format!(r#""working_directory":{cwd}"#),
        r#""model":"synthetic-model""#.to_owned(),
    ];
    let all = fields.join(",");
    fs::write(&path, format!(" \n\t{{{all}}}\r\n")).unwrap();
    assert!(
        store
            .load()
            .unwrap()
            .is_some_and(|record| record == settings)
    );
    let mut invalid = vec![
        ("truncated JSON", "{\"executable\":".to_owned()),
        (
            "positional array",
            format!(r#"[{exe},{cwd},"synthetic-model"]"#),
        ),
        ("unknown field", format!(r#"{{{all},"extra":true}}"#)),
    ];
    for (i, name) in ["executable", "working_directory", "model"]
        .into_iter()
        .enumerate()
    {
        invalid.push(("duplicate field", format!("{{{all},{}}}", fields[i])));
        let mut missing = fields.to_vec();
        missing.remove(i);
        invalid.push(("missing field", format!("{{{}}}", missing.join(","))));
        let mut wrong_type = fields.clone();
        wrong_type[i] = format!(r#""{name}":42"#);
        invalid.push(("wrong field type", format!("{{{}}}", wrong_type.join(","))));
    }
    for (case, bytes) in invalid {
        fs::write(&path, bytes).unwrap();
        assert!(
            matches!(store.load(), Err(SettingsError::InvalidRecord)),
            "{case}"
        );
    }
    fs::remove_file(&path).unwrap();
    fs::create_dir(&path).unwrap();
    assert!(matches!(store.load(), Err(SettingsError::Read(_))));
}

#[test]
fn escaped_json_obeys_the_inclusive_save_and_load_size_limit() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("settings.json");
    let store = SettingsStore::new(path.clone()).unwrap();
    let mut record = fixture(dir.path());
    store.save(&record).unwrap();
    let before = fs::read(&path).unwrap();
    let room = MAX_BYTES - before.len();
    // Backslashes are one native code unit but two JSON bytes on all supported hosts.
    record
        .working_directory
        .as_mut_os_string()
        .push("\\".repeat(room / 2));
    record
        .working_directory
        .as_mut_os_string()
        .push("x".repeat(room % 2));
    assert_eq!(encode(&record).unwrap().len(), MAX_BYTES);
    record.working_directory.as_mut_os_string().push("x");
    assert_eq!(store.save(&record), Err(SettingsError::TooLarge));
    assert_eq!(fs::read(&path).unwrap(), before);
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);

    let mut padded = before;
    padded.resize(MAX_BYTES, b' ');
    fs::write(&path, &padded).unwrap();
    assert!(matches!(store.load(), Ok(Some(_))));
    padded.push(b' ');
    fs::write(&path, padded).unwrap();
    assert!(matches!(store.load(), Err(SettingsError::TooLarge)));
}

#[test]
fn native_non_utf8_paths_are_supported_only_for_the_store_location() {
    #[cfg(unix)]
    let native = {
        use std::os::unix::ffi::OsStringExt;
        std::ffi::OsString::from_vec(b"native-\xff".to_vec())
    };
    #[cfg(windows)]
    let native = {
        use std::os::windows::ffi::OsStringExt;
        std::ffi::OsString::from_wide(&[b'n' as u16, 0xd800])
    };
    let dir = tempdir().unwrap();
    let path = dir.path().join(&native);
    assert!(path.to_str().is_none());
    assert!(SettingsStore::new(path.clone()).is_ok());
    let dest = dir.path().join("settings.json");
    let store = SettingsStore::new(dest.clone()).unwrap();
    let mut record = fixture(dir.path());
    store.save(&record).unwrap();
    let before = fs::read(&dest).unwrap();
    // Linux filesystems used by CI support byte-oriented filenames. Elsewhere the
    // constructor contract is still tested without assuming native filesystem acceptance.
    #[cfg(target_os = "linux")]
    {
        let native_store = SettingsStore::new(path.clone()).unwrap();
        native_store.save(&record).unwrap();
        assert!(
            native_store
                .load()
                .unwrap()
                .is_some_and(|saved| saved == record)
        );
    }
    let executable = record.executable.clone();
    record.executable = path.with_extension("exe");
    assert_eq!(record.validate(), Err(SettingsError::UnsupportedPath));
    assert_eq!(store.save(&record), Err(SettingsError::UnsupportedPath));
    // A missing executable would win if inspection happened before checking cwd encoding.
    record.executable = executable.with_file_name("absent.exe");
    record.working_directory = path;
    assert_eq!(record.validate(), Err(SettingsError::UnsupportedPath));
    assert_eq!(store.save(&record), Err(SettingsError::UnsupportedPath));
    assert_eq!(fs::read(dest).unwrap(), before);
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
            models: Vec::new(),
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

#[test]
fn optional_models_are_checked_with_the_catalog_rule_and_omitted_when_empty() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("settings.json");
    let store = SettingsStore::new(path.clone()).unwrap();
    let mut settings = fixture(dir.path());
    settings.model = "agent/claude-sonnet-5".into();
    settings.models = vec!["chatgpt-codex/gpt-6.2".into(), "glm-5.2".into()];
    assert_eq!(settings.validate(), Ok(()));
    store.save(&settings).unwrap();
    let json: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(
        json["models"],
        serde_json::json!(["chatgpt-codex/gpt-6.2", "glm-5.2"])
    );
    assert!(store.load().unwrap().is_some_and(|saved| saved == settings));
    // An empty list is not written: the record keeps its three-field shape.
    settings.models.clear();
    store.save(&settings).unwrap();
    let json: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert!(json.get("models").is_none());
    // Without extras a legacy default (fails the catalog rule, passes the old one) still validates.
    settings.model = "legacy model".into();
    assert_eq!(settings.validate(), Ok(()));
    let seven: Vec<String> = (0..7).map(|i| format!("m{i}")).collect();
    let eight: Vec<String> = (0..8).map(|i| format!("m{i}")).collect();
    for (model, models) in [
        ("legacy model", vec!["glm-5.2".to_owned()]), // extras need a catalog-valid default
        ("glm-5.2", eight),
        ("glm-5.2", vec!["-x".to_owned()]),
        ("glm-5.2", vec!["@x".to_owned()]),
        ("@glm-5.2", vec!["glm-5.2".to_owned()]),
        ("glm-5.2", vec!["a b".to_owned()]),
        ("glm-5.2", vec![String::new()]),
        ("glm-5.2", vec!["x".repeat(129)]),
        ("glm-5.2", vec!["a/../b".to_owned()]),
    ] {
        settings.model = model.into();
        settings.models = models.clone();
        assert_eq!(
            settings.validate(),
            Err(SettingsError::InvalidModels),
            "{models:?}"
        );
    }
    settings.model = "glm-5.2".into();
    settings.models = seven;
    assert_eq!(settings.validate(), Ok(()));
    // Loading keeps a bad list's own error (AC7); wrong types are refused by the schema.
    let exe = serde_json::to_string(&settings.executable).unwrap();
    let cwd = serde_json::to_string(&settings.working_directory).unwrap();
    let nine = format!(
        "[{}]",
        (0..8)
            .map(|i| format!("\"m{i}\""))
            .collect::<Vec<_>>()
            .join(",")
    );
    for models in [r#"["-x"]"#, r#"["@x"]"#, r#"["a b"]"#, nine.as_str()] {
        fs::write(
            &path,
            format!(r#"{{"executable":{exe},"working_directory":{cwd},"model":"glm-5.2","models":{models}}}"#),
        )
        .unwrap();
        assert_eq!(
            store.load().err(),
            Some(SettingsError::InvalidModels),
            "{models}"
        );
    }
    // Other field errors still read as an invalid record while loading.
    fs::write(
        &path,
        format!(r#"{{"executable":{exe},"working_directory":{cwd},"model":"  "}}"#),
    )
    .unwrap();
    assert_eq!(store.load().err(), Some(SettingsError::InvalidRecord));
    for models in [r#""glm-5.2""#, "[1]", "null", r#"[["glm-5.2"]]"#] {
        fs::write(
            &path,
            format!(r#"{{"executable":{exe},"working_directory":{cwd},"model":"glm-5.2","models":{models}}}"#),
        )
        .unwrap();
        assert_eq!(
            store.load().err(),
            Some(SettingsError::InvalidRecord),
            "{models}"
        );
    }
}
