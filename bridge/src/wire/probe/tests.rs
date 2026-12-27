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

fn answers(body: &str) -> bool {
    let dir = tempfile::tempdir().unwrap();
    available(&script(dir.path(), "chela", body), WAIT)
}

const YES: &str = r#"echo '{"approval_channel":{"available":true,"reason":null},"ready":false}'"#;

#[test]
fn only_a_literal_true_is_available_and_the_exit_code_is_not_read() {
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
