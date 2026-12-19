use super::*;

const VERSION: ChelaVersion = ChelaVersion {
    major: 1,
    minor: 51,
    patch: 0,
};

#[test]
fn only_a_known_launch_version_yields_a_check() {
    let mut inputs = Inputs {
        version: None,
        reads_file: true,
        config: ConfigNow::Complete,
        folder: FolderCode::Ok,
    };
    assert!(compute(&inputs).is_none());
    inputs.version = Some(VERSION);
    let check = compute(&inputs).unwrap();
    assert_eq!(check.chela, ChelaCode::Works);
    assert_eq!(check.sign_in, SignInCode::NoProblemSeen);
    inputs.version = Some(ChelaVersion {
        minor: 50,
        ..VERSION
    });
    assert_eq!(compute(&inputs).unwrap().chela, ChelaCode::NoGrokLogin);
}

#[cfg(unix)]
fn saved_fixture(dir: &Path) -> (PathBuf, PathBuf) {
    use std::os::unix::fs::PermissionsExt;
    let exe = dir.join("fixture-executable");
    let work = dir.join("work");
    let config = dir.join("config.json");
    std::fs::File::create(&exe).unwrap();
    std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o700)).unwrap();
    std::fs::create_dir(&work).unwrap();
    std::fs::write(
        &config,
        serde_json::to_vec(&serde_json::json!({
            "executable": exe, "working_directory": work, "model": "fixture"
        }))
        .unwrap(),
    )
    .unwrap();
    (config, work)
}

#[cfg(unix)]
#[test]
fn removed_or_malformed_settings_are_changed() {
    let dir = tempfile::tempdir().unwrap();
    let (file, _) = saved_fixture(dir.path());
    let config_code = || {
        compute(&Inputs {
            version: Some(VERSION),
            reads_file: true,
            config: config_now(Some(dir.path())),
            folder: FolderCode::Ok,
        })
        .unwrap()
        .config
    };
    assert_eq!(config_code(), ConfigCode::Complete);
    std::fs::remove_file(&file).unwrap();
    assert_eq!(config_code(), ConfigCode::Changed);
    std::fs::write(file, b"{").unwrap();
    assert_eq!(config_code(), ConfigCode::Changed);
}

#[test]
fn an_unanswered_config_check_is_unknown_not_changed() {
    let code = |reads_file| {
        compute(&Inputs {
            version: Some(VERSION),
            reads_file,
            config: ConfigNow::Unknown,
            folder: FolderCode::Ok,
        })
        .unwrap()
        .config
    };
    assert_eq!(code(true), ConfigCode::Unknown);
    assert_eq!(code(false), ConfigCode::DevEnv);
}

#[test]
fn dev_environment_ignores_the_file_status() {
    assert_eq!(
        compute(&Inputs {
            version: Some(VERSION),
            reads_file: false,
            config: ConfigNow::Changed,
            folder: FolderCode::Ok,
        })
        .unwrap()
        .config,
        ConfigCode::DevEnv
    );
}

#[cfg(unix)]
#[tokio::test]
async fn gather_leaves_config_and_work_folder_unchanged() {
    fn listing(dir: &Path) -> Vec<(PathBuf, std::time::SystemTime)> {
        let mut entries: Vec<_> = std::fs::read_dir(dir)
            .unwrap()
            .map(|entry| {
                let entry = entry.unwrap();
                (
                    entry.file_name().into(),
                    entry.metadata().unwrap().modified().unwrap(),
                )
            })
            .collect();
        entries.push((PathBuf::new(), dir.metadata().unwrap().modified().unwrap()));
        entries.sort();
        entries
    }
    let dir = tempfile::tempdir().unwrap();
    let config_dir = dir.path().canonicalize().unwrap();
    let (_, work) = saved_fixture(&config_dir);
    std::fs::write(work.join("fixture"), b"unchanged").unwrap();
    let before = (listing(&config_dir), listing(&work));
    let check = gather(Some(config_dir.clone()), true, work.clone(), Some(VERSION))
        .await
        .unwrap();
    assert_eq!(check.config, ConfigCode::Complete);
    assert_eq!(check.folder, FolderCode::Ok);
    assert_eq!((listing(&config_dir), listing(&work)), before);
}

#[test]
fn source_has_no_spawn_or_write_calls() {
    let source = include_str!("../setup_check.rs");
    for forbidden in [
        "std::process",
        "Command",
        "version_output",
        "check_chela",
        "save(",
        "write(",
        "write_all(",
        "create(",
        "create_dir",
        "OpenOptions",
        "set_permissions",
        "remove_file",
    ] {
        assert!(
            !source.contains(forbidden),
            "setup check must not use {forbidden}"
        );
    }
}

#[cfg(unix)]
#[test]
fn classifies_missing_read_only_refused_and_shared_folders() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().canonicalize().unwrap();
    assert_eq!(folder_now(&path.join("missing")), FolderCode::Missing);
    if let Some(home) = std::env::home_dir().and_then(|p| p.canonicalize().ok()) {
        assert_eq!(folder_now(&home), FolderCode::Refused);
    }
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o500)).unwrap();
    // Root can use the directory even without its write bit; access reports actual permission.
    if unsafe { libc::getuid() } != 0 {
        assert_eq!(folder_now(&path), FolderCode::NotWritable);
    }
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o770)).unwrap();
    assert_eq!(folder_now(&path), FolderCode::Shared);
}

/// A deadline the test fires itself, so no clock decides the outcome.
async fn fired(rx: tokio::sync::oneshot::Receiver<()>) {
    let _ = rx.await;
}

#[tokio::test]
async fn folder_deadline_returns_unknown_while_the_worker_is_blocked() {
    let (started, started_rx) = tokio::sync::oneshot::channel();
    let (fire, deadline) = tokio::sync::oneshot::channel();
    let (release, wait) = std::sync::mpsc::channel::<()>();
    static SLOT: Slot = Slot::new();
    let check = tokio::spawn(bounded(
        &SLOT,
        move || {
            started.send(()).unwrap();
            let _ = wait.recv();
            FolderCode::Ok
        },
        FolderCode::Unknown,
        fired(deadline),
        "folder",
    ));
    started_rx.await.unwrap();
    fire.send(()).unwrap();
    assert_eq!(check.await.unwrap(), FolderCode::Unknown);
    drop(release);
    SLOT.1.notified().await;
}

#[tokio::test]
async fn config_deadline_returns_unknown_while_the_worker_is_blocked() {
    let (started, started_rx) = tokio::sync::oneshot::channel();
    let (fire, deadline) = tokio::sync::oneshot::channel();
    let (release, wait) = std::sync::mpsc::channel::<()>();
    static SLOT: Slot = Slot::new();
    let check = tokio::spawn(bounded(
        &SLOT,
        move || {
            started.send(()).unwrap();
            let _ = wait.recv();
            ConfigNow::Complete
        },
        ConfigNow::Unknown,
        fired(deadline),
        "config",
    ));
    started_rx.await.unwrap();
    fire.send(()).unwrap();
    assert_eq!(check.await.unwrap(), ConfigNow::Unknown);
    drop(release);
    SLOT.1.notified().await;
}

#[tokio::test]
async fn a_failed_config_worker_is_unknown_and_frees_its_slot() {
    static SLOT: Slot = Slot::new();
    let now = bounded(
        &SLOT,
        || -> ConfigNow { panic!("fixture worker failure") },
        ConfigNow::Unknown,
        std::future::pending(),
        "config",
    )
    .await;
    assert_eq!(now, ConfigNow::Unknown);
    // The slot says so itself when the worker has exited.
    SLOT.1.notified().await;
    assert!(!SLOT.occupied());
}

#[tokio::test]
async fn a_retry_after_the_deadline_starts_no_second_worker_until_the_first_exits() {
    use std::sync::atomic::AtomicUsize;
    static SLOT: Slot = Slot::new();
    static STARTED: AtomicUsize = AtomicUsize::new(0);
    let run = |wait: Option<std::sync::mpsc::Receiver<()>>,
               started: Option<tokio::sync::oneshot::Sender<()>>,
               deadline: Option<tokio::sync::oneshot::Receiver<()>>| {
        bounded(
            &SLOT,
            move || {
                STARTED.fetch_add(1, Ordering::AcqRel);
                if let Some(started) = started {
                    started.send(()).unwrap();
                }
                if let Some(wait) = wait {
                    let _ = wait.recv();
                }
                FolderCode::Ok
            },
            FolderCode::Unknown,
            async move {
                match deadline {
                    Some(rx) => {
                        let _ = rx.await;
                    }
                    None => std::future::pending().await,
                }
            },
            "folder",
        )
    };
    let (started, started_rx) = tokio::sync::oneshot::channel();
    let (fire, deadline) = tokio::sync::oneshot::channel();
    let (release, wait) = std::sync::mpsc::channel::<()>();
    let first = tokio::spawn(run(Some(wait), Some(started), Some(deadline)));
    started_rx.await.unwrap();
    fire.send(()).unwrap();
    assert_eq!(first.await.unwrap(), FolderCode::Unknown);
    // The deadline passed but the worker is still stuck: "Check again" starts nothing new.
    assert_eq!(run(None, None, None).await, FolderCode::Unknown);
    assert_eq!(STARTED.load(Ordering::Acquire), 1);
    // Once the worker has exited (the slot says so), a retry runs normally.
    release.send(()).unwrap();
    SLOT.1.notified().await;
    assert_eq!(run(None, None, None).await, FolderCode::Ok);
    assert_eq!(STARTED.load(Ordering::Acquire), 2);
}

// ---- #366: "Check again" ----

fn inputs() -> Option<crate::managed::SetupInputs> {
    Some(crate::managed::SetupInputs {
        cwd: PathBuf::from("work"),
        version: Some(VERSION),
    })
}

#[tokio::test]
async fn a_recheck_without_launch_inputs_is_unavailable_and_frees_the_gate() {
    let flag = AtomicBool::new(false);
    let ran = recheck_with(&flag, None, |_| async { Ok(()) }).await;
    assert_eq!(ran, Err("unavailable"));
    assert!(!flag.load(Ordering::Acquire));
}

#[tokio::test]
async fn a_second_recheck_while_one_runs_is_busy_and_the_gate_frees_afterwards() {
    let flag = AtomicBool::new(false);
    let (started, started_rx) = tokio::sync::oneshot::channel::<()>();
    let (release, released) = tokio::sync::oneshot::channel::<()>();
    let first = recheck_with(&flag, inputs(), |_| async move {
        started.send(()).unwrap();
        let _ = released.await;
        Ok(())
    });
    let second = async {
        // Only starts once the first run holds the gate.
        started_rx.await.unwrap();
        let busy = recheck_with(&flag, inputs(), |_| async { Ok(()) }).await;
        release.send(()).unwrap();
        busy
    };
    let (first, second) = tokio::join!(first, second);
    assert_eq!(first, Ok(()));
    assert_eq!(second, Err("busy"));
    assert!(!flag.load(Ordering::Acquire));
    assert_eq!(
        recheck_with(&flag, inputs(), |_| async { Err("failed") }).await,
        Err("failed")
    );
}
