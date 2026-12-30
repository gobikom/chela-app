use super::*;
use std::os::unix::fs::PermissionsExt as _;

/// Generous: every answering script ends on its own; only the hanging ones wait this out.
const WAIT: Duration = Duration::from_secs(20);

fn script(dir: &Path, name: &str, body: &str) -> PathBuf {
    let path = dir.join(name);
    // Written by a child `sh`, so no descriptor of ours is open for writing at exec (ETXTBSY).
    let status = Command::new("/bin/sh")
        .args(["-c", "printf '%s' \"$1\" > \"$2\"", "sh"])
        .arg(format!("#!/bin/sh\n{body}\n"))
        .arg(&path)
        .status()
        .unwrap();
    assert!(status.success());
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}

#[test]
fn only_a_report_with_a_version_that_has_it_enables_progress() {
    let dir = tempfile::tempdir().unwrap();
    for (name, body, supported) in [
        ("old", r#"echo '{"version":"1.64.9"}'"#, false),
        ("new", r#"echo '{"version":"1.65.0+build"}'"#, true),
        ("none", "echo '{}'", false),
        ("not-text", r#"echo '{"version":1.65}'"#, false),
        ("no-doctor", "exit 2", false),
        ("no-answer", "exit 1", false),
    ] {
        let exe = script(dir.path(), name, body);
        // The same file gives the same answer again, remembered or asked anew.
        for _ in 0..2 {
            let check = look(&exe, WAIT);
            assert_eq!(check.tool_progress, supported, "{name}");
            assert!(!check.of_program(&dir.path().join("missing")).tool_progress);
        }
    }
}

fn answers(body: &str) -> bool {
    let dir = tempfile::tempdir().unwrap();
    available(&script(dir.path(), "chela", body), WAIT)
}

const YES: &str = r#"echo '{"approval_channel":{"available":true,"reason":null},"ready":false}'"#;

#[test]
fn only_a_literal_true_is_available_and_a_report_counts_whatever_the_exit_code() {
    assert!(answers(YES));
    assert!(answers(&format!("{YES}; exit 1")));
}

#[test]
fn every_other_answer_is_unavailable() {
    for body in [
        r#"echo '{"approval_channel":{"available":false,"reason":"x"}}'"#,
        r#"echo '{"approval_channel":{"available":"true"}}'"#,
        r#"echo '{"approval_channel":{"available":1}}'"#,
        r#"echo '{"approval_channel":true}'"#,
        r#"echo '{"ready":true}'"#,
        r#"echo '[{"approval_channel":{"available":true}}]'"#,
        r#"echo 'not json {"approval_channel":{"available":true}}'"#,
        r#"echo '{"approval_channel":{"available":true}} trailing'"#,
        // The older chela: nothing on stdout, exit 2.
        r#"echo "chela: supported: doctor" >&2; exit 2"#,
        // The answer on stderr only is not an answer.
        r#"echo '{"approval_channel":{"available":true}}' >&2"#,
    ] {
        assert!(!answers(body), "{body}");
    }
    let dir = tempfile::tempdir().unwrap();
    assert!(!available(&dir.path().join("missing"), WAIT));
}

#[test]
fn huge_output_is_unavailable_even_when_it_is_valid_json() {
    let pad = "a".repeat(1024);
    let body = format!(
        "printf '{{\"approval_channel\":{{\"available\":true}},\"pad\":\"'\n\
         i=0; while [ $i -lt 80 ]; do printf '%s' {pad}; i=$((i+1)); done\n\
         printf '\"}}'"
    );
    assert!(!answers(&body));
    // Endless output ends too.
    assert!(!answers(
        "while :; do echo aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; done"
    ));
}

#[test]
fn a_chela_that_hangs_is_unavailable_and_is_killed() {
    let dir = tempfile::tempdir().unwrap();
    let fifo = dir.path().join("alive");
    assert!(
        Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .unwrap()
            .success()
    );
    // A grandchild holds the fifo open for as long as the group lives; it never writes.
    let body = format!("exec 3>'{}'; sleep 600 & wait", fifo.display());
    let exe = script(dir.path(), "chela", &body);
    let (tx, rx) = mpsc::channel();
    let watcher = std::thread::spawn(move || {
        // Blocks until the script opens the write end, then until every holder is gone.
        let mut all = Vec::new();
        std::fs::File::open(fifo)
            .unwrap()
            .read_to_end(&mut all)
            .unwrap();
        tx.send(()).unwrap();
    });
    assert!(!available(&exe, Duration::from_secs(2)));
    rx.recv_timeout(WAIT).expect("the whole group was killed");
    watcher.join().unwrap();
}

#[test]
fn a_yes_is_remembered_only_for_the_same_file() {
    let dir = tempfile::tempdir().unwrap();
    let ran = dir.path().join("ran");
    let count = || std::fs::read_to_string(&ran).map_or(0, |s| s.lines().count());
    let exe = script(
        dir.path(),
        "chela",
        &format!("echo >> '{}'; {YES}", ran.display()),
    );
    assert!(available(&exe, WAIT));
    assert!(available(&exe, WAIT));
    assert_eq!(count(), 1);
    // Replaced: asked again, and the new one has no channel.
    std::fs::remove_file(&exe).unwrap();
    let exe = script(
        dir.path(),
        "chela",
        &format!("echo >> '{}'; exit 2", ran.display()),
    );
    assert!(!available(&exe, WAIT));
    // A "no" is asked again every time.
    assert!(!available(&exe, WAIT));
    assert_eq!(count(), 3);
}

#[test]
fn a_refusal_at_start_overrides_the_report_for_that_file() {
    let dir = tempfile::tempdir().unwrap();
    let exe = script(dir.path(), "chela", YES);
    assert!(available(&exe, WAIT));
    refused(&exe);
    assert!(!available(&exe, WAIT));
    std::fs::remove_file(&exe).unwrap();
    assert!(available(&script(dir.path(), "chela", YES), WAIT));
}

fn check(body: &str, wait: Duration) -> Option<bool> {
    let dir = tempfile::tempdir().unwrap();
    allows_set_model(&script(dir.path(), "chela", body), wait)
}

#[test]
fn only_a_literal_true_allows_set_model_and_a_no_is_a_no() {
    assert_eq!(
        check(r#"echo '{"allow_set_model":true}'; exit 1"#, WAIT),
        Some(true)
    );
    for no in [
        r#"echo '{"allow_set_model":false}'"#,
        r#"echo '{"allow_set_model":"true"}'"#,
        r#"echo '{"ready":true}'"#,
        // The older chela: no `doctor`, nothing on stdout.
        r#"echo "chela: unknown command" >&2; exit 2"#,
    ] {
        assert_eq!(check(no, WAIT), Some(false), "{no}");
    }
}

#[test]
fn garbage_is_not_an_answer_about_set_model() {
    for garbage in [
        "echo 'not json'",
        r#"echo '[{"allow_set_model":true}]'"#,
        r#"echo '{"allow_set_model":true} trailing'"#,
        "printf '{\"allow_set'",
    ] {
        assert_eq!(check(garbage, WAIT), None, "{garbage}");
    }
    let dir = tempfile::tempdir().unwrap();
    assert_eq!(allows_set_model(&dir.path().join("missing"), WAIT), None);
}

#[test]
fn a_doctor_that_never_answers_is_not_an_answer_and_is_asked_again() {
    let dir = tempfile::tempdir().unwrap();
    let ran = dir.path().join("ran");
    // The first run never ends by itself; the second one answers.
    let body = format!(
        "if [ -f '{ran}' ]; then echo '{{\"allow_set_model\":true}}'; else : > '{ran}'; exec sleep 600; fi",
        ran = ran.display()
    );
    let exe = script(dir.path(), "chela", &body);
    // Long enough for the script to have made its mark before it is killed.
    assert_eq!(allows_set_model(&exe, Duration::from_secs(2)), None);
    assert!(ran.exists());
    assert_eq!(allows_set_model(&exe, WAIT), Some(true));
}

#[test]
fn a_report_answers_both_questions_from_one_run_and_is_remembered_for_that_file() {
    for set_model in [true, false] {
        let dir = tempfile::tempdir().unwrap();
        let ran = dir.path().join("ran");
        let count = || std::fs::read_to_string(&ran).map_or(0, |s| s.lines().count());
        let body = format!(
            "echo >> '{}'; echo '{{\"approval_channel\":{{\"available\":true}},\"allow_set_model\":{set_model}}}'",
            ran.display()
        );
        let exe = script(dir.path(), "chela", &body);
        let want = (Some(true), Some(set_model));
        let look = |exe: &Path| {
            let check = look(exe, WAIT);
            (check.available, check.set_model)
        };
        assert_eq!(look(&exe), want);
        assert_eq!(look(&exe), want);
        assert_eq!(count(), 1);
        // A rewritten file is asked again.
        script(dir.path(), "chela", &format!("{body}\n# changed"));
        assert_eq!(look(&exe), want);
        assert_eq!(count(), 2);
    }
}

/// A script that records each run, then waits to be released before it says yes.
fn gated(dir: &Path) -> (PathBuf, PathBuf, PathBuf) {
    let (ran, release) = (dir.join("ran"), dir.join("release"));
    let body = format!(
        "echo >> '{ran}'; while [ ! -f '{release}' ]; do sleep 0.02; done; \
         echo '{{\"approval_channel\":{{\"available\":true}},\"allow_set_model\":true}}'",
        ran = ran.display(),
        release = release.display()
    );
    (script(dir, "chela", &body), ran, release)
}

fn until(mut done: impl FnMut() -> bool) {
    while !done() {
        std::thread::yield_now();
    }
}

#[test]
fn checks_of_one_file_at_once_share_one_run() {
    let dir = tempfile::tempdir().unwrap();
    let (exe, ran, release) = gated(dir.path());
    std::thread::scope(|scope| {
        let first = scope.spawn(|| look(&exe, WAIT));
        let second = scope.spawn(|| look(&exe, WAIT));
        // Both hold the one run, or each made its own.
        until(|| {
            callers(&exe) == 2 || std::fs::read_to_string(&ran).is_ok_and(|s| s.lines().count() > 1)
        });
        std::fs::write(&release, "").unwrap();
        for check in [first.join().unwrap(), second.join().unwrap()] {
            assert_eq!(check.available, Some(true));
        }
    });
    assert_eq!(std::fs::read_to_string(&ran).unwrap().lines().count(), 1);
}

#[test]
fn a_caller_that_joins_a_run_waits_no_longer_than_its_own_limit() {
    let dir = tempfile::tempdir().unwrap();
    let (exe, _ran, release) = gated(dir.path());
    std::thread::scope(|scope| {
        let first = scope.spawn(|| look(&exe, WAIT));
        until(|| callers(&exe) == 1);
        let joined = look(&exe, Duration::from_millis(100));
        assert!(!first.is_finished(), "the joiner waited out the first run");
        assert_eq!(joined.available, None);
        std::fs::write(&release, "").unwrap();
        assert_eq!(first.join().unwrap().available, Some(true));
    });
}

#[test]
fn an_answer_counts_only_for_the_file_that_gave_it() {
    let dir = tempfile::tempdir().unwrap();
    let body = r#"echo '{"approval_channel":{"available":true},"allow_set_model":true}'"#;
    let exe = script(dir.path(), "chela", body);
    let check = look(&exe, WAIT);
    assert_eq!(check.clone().of_program(&exe), check);
    let other = script(dir.path(), "other", body);
    assert_eq!(check.clone().of_program(&other), ChelaCheck::default());
    // Replaced while the answer was on its way, or since.
    script(dir.path(), "chela", &format!("{body}\n# changed"));
    assert_eq!(check.of_program(&exe), ChelaCheck::default());
}

/// What chela up to 1.55 does with `doctor --json`: an unknown argument.
const OLD: &str = r#"echo '{"type":"error","code":"usage","fatal":true,"message":"unrecognised argument: doctor"}'
echo '{"type":"turn_end","stop_reason":"error"}'; exit 10"#;

#[test]
fn a_chela_without_doctor_answers_no_to_both() {
    for body in [
        OLD,
        "exit 2",
        // The output ends before the process does.
        "exec 1>&-; sleep 0.2; exit 2",
    ] {
        let dir = tempfile::tempdir().unwrap();
        let check = look(&script(dir.path(), "chela", body), WAIT);
        assert!(check.answered(), "{body}");
        assert_eq!(
            (check.available, check.set_model),
            (Some(false), Some(false))
        );
    }
}

#[test]
fn a_doctor_that_crashed_gave_no_answer_and_is_asked_again() {
    for crash in [
        "kill -9 $$",
        "exit 1",
        "exit 0",
        "exit 10",
        "printf '{\"approval_chan'; kill -9 $$",
        "echo 'panicked'; exit 101",
        r#"echo '{"type":"error","code":"usage"}'; echo more; kill -9 $$"#,
    ] {
        let dir = tempfile::tempdir().unwrap();
        let recovered = dir.path().join("recovered");
        let body = format!(
            "if [ -f '{}' ]; then echo '{{\"approval_channel\":{{\"available\":true}},\"allow_set_model\":true}}'; \
             else {crash}; fi",
            recovered.display()
        );
        let exe = script(dir.path(), "chela", &body);
        let check = look(&exe, WAIT);
        assert_eq!((check.available, check.set_model), (None, None), "{crash}");
        std::fs::write(&recovered, "").unwrap();
        let check = look(&exe, WAIT);
        assert_eq!(
            (check.available, check.set_model),
            (Some(true), Some(true)),
            "{crash}"
        );
    }
}

#[test]
fn a_caller_that_joined_a_run_that_gave_nothing_asks_again() {
    let dir = tempfile::tempdir().unwrap();
    let (ran, release) = (dir.path().join("ran"), dir.path().join("release"));
    // The first run ends with nothing once released; the next one answers.
    let body = format!(
        "if [ -f '{ran}' ]; then echo >> '{ran}'; echo '{{\"approval_channel\":{{\"available\":true}}}}'; \
         else echo >> '{ran}'; while [ ! -f '{release}' ]; do sleep 0.02; done; exit 1; fi",
        ran = ran.display(),
        release = release.display()
    );
    let exe = script(dir.path(), "chela", &body);
    std::thread::scope(|scope| {
        let first = scope.spawn(|| look(&exe, WAIT));
        until(|| callers(&exe) == 1);
        let second = scope.spawn(|| look(&exe, WAIT));
        until(|| callers(&exe) == 2);
        std::fs::write(&release, "").unwrap();
        assert_eq!(first.join().unwrap().available, None);
        assert_eq!(second.join().unwrap().available, Some(true));
    });
    assert_eq!(std::fs::read_to_string(&ran).unwrap().lines().count(), 2);
}

#[test]
fn a_stop_ends_the_runs_under_way_and_starts_no_more() {
    let dir = tempfile::tempdir().unwrap();
    let fifo = dir.path().join("alive");
    assert!(
        Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .unwrap()
            .success()
    );
    // Its own end is far enough away for the test, near enough to leave nothing behind.
    // "Started" is said once the grandchild exists: a signal sent during a fork can miss it.
    let body = format!("exec 3>'{}'; sleep 60 & echo >&3; wait", fifo.display());
    let exe = script(dir.path(), "chela", &body);
    let runs = Arc::new(Runs::new());
    let (tx, rx) = mpsc::channel();
    let watcher = std::thread::spawn(move || {
        let mut all = Vec::new();
        let mut held = std::fs::File::open(fifo).unwrap();
        held.read_exact(&mut [0]).unwrap();
        tx.send(()).unwrap();
        held.read_to_end(&mut all).unwrap();
        tx.send(()).unwrap();
    });
    let asking = {
        let (runs, exe) = (runs.clone(), exe.clone());
        std::thread::spawn(move || report_in(&runs, &exe, Duration::from_secs(120)))
    };
    rx.recv_timeout(WAIT).expect("doctor started");
    runs.stop();
    rx.recv_timeout(WAIT).expect("the whole group was killed");
    assert_eq!(asking.join().unwrap(), None);
    watcher.join().unwrap();
    assert!(runs.live().groups.is_empty());
    let ran = dir.path().join("ran");
    let exe = script(dir.path(), "next", &format!("echo >> '{}'", ran.display()));
    assert_eq!(report_in(&runs, &exe, WAIT), None);
    assert!(!ran.exists());
}

/// A run that has ended is off the list before it is reaped, so a stop cannot signal its number.
#[test]
fn a_finished_run_is_not_listed_any_more() {
    let dir = tempfile::tempdir().unwrap();
    let runs = Runs::new();
    assert!(report_in(&runs, &script(dir.path(), "chela", YES), WAIT).is_some());
    assert!(runs.live().groups.is_empty());
}
