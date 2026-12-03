//! B2-B4: the launch token never reaches a non-terminal stdout. Runs the real binary
//! with stdout piped (so not a TTY) against a fake chela.
mod support;
use std::{
    io::{BufRead, BufReader},
    os::unix::fs::{PermissionsExt, symlink},
    path::Path,
    process::{Command, Output, Stdio},
    time::Duration,
};

const BIN: &str = env!("CARGO_BIN_EXE_chela-bridge");

fn base(chela: &Path) -> Command {
    let mut cmd = Command::new(BIN);
    cmd.args(["--model", "m1", "--cwd", "/tmp", "--chela"])
        .arg(chela)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    cmd
}

fn working_chela(dir: &Path) -> std::path::PathBuf {
    support::fake_chela(dir, &dir.join("rec"), "cat > /dev/null")
}

fn is_launch_url(text: &str) -> bool {
    let Some(rest) = text.strip_prefix("http://127.0.0.1:") else {
        return false;
    };
    let Some((port, tail)) = rest.split_once("/#t=") else {
        return false;
    };
    let Some(token) = tail.strip_suffix('\n') else {
        return false;
    };
    !port.is_empty()
        && port.bytes().all(|b| b.is_ascii_digit())
        && token.len() == 43
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn stdout_text(out: &Output) -> String {
    String::from_utf8_lossy(&out.stdout).into_owned()
}

#[test]
fn url_file_gets_the_url_with_mode_0600_and_stdout_has_no_token() {
    let dir = tempfile::tempdir().unwrap();
    let chela = working_chela(dir.path());
    let url_file = dir.path().join("launch.url");
    let mut child = base(&chela)
        .arg("--url-file")
        .arg(&url_file)
        .spawn()
        .unwrap();
    let mut content = String::new();
    for _ in 0..100 {
        content = std::fs::read_to_string(&url_file).unwrap_or_default();
        if content.ends_with('\n') {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let mut line = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    let mode = std::fs::metadata(&url_file).unwrap().permissions().mode() & 0o777;
    child.kill().unwrap();
    child.wait().unwrap();
    assert!(is_launch_url(&content), "{content:?}");
    assert_eq!(mode, 0o600);
    let token = content.split("#t=").nth(1).unwrap().trim_end();
    assert!(!line.contains(token) && !line.contains("#t="), "{line:?}");
    assert_eq!(
        line,
        format!("launch URL written to {}\n", url_file.display())
    );
}

#[test]
fn non_tty_without_url_file_refuses_before_spawning_chela() {
    // `--chela /nonexistent` would fail to spawn: the url-file error must come first.
    let out = base(Path::new("/nonexistent")).output().unwrap();
    assert_eq!(out.status.code(), Some(1));
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stderr.contains("pass --url-file"), "{stderr}");
    assert!(!stderr.contains("cannot start chela"), "{stderr}");
    assert!(stdout_text(&out).is_empty());
}

#[test]
fn existing_url_file_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let chela = working_chela(dir.path());
    let existing = dir.path().join("exists.url");
    std::fs::write(&existing, "orig").unwrap();
    let target = dir.path().join("target.txt");
    std::fs::write(&target, "orig").unwrap();
    let link = dir.path().join("link.url");
    symlink(&target, &link).unwrap();
    for path in [&existing, &link] {
        let out = base(&chela).arg("--url-file").arg(path).output().unwrap();
        assert_eq!(out.status.code(), Some(1), "{}", path.display());
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(stderr.contains(&path.display().to_string()), "{stderr}");
        assert!(!stdout_text(&out).contains("#t="));
        assert!(!stderr.contains("#t="), "{stderr}");
    }
    assert_eq!(std::fs::read_to_string(&existing).unwrap(), "orig");
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "orig");
}
