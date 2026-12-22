//! #214: the plain-text preview of a listed file, over a real controller socket. One test per
//! boundary case B1-B16 of the plan where a socket can reach it; the cases that need a seam
//! inside the read (a folder swapped mid-read, a stalled mount, a file growing mid-read, the
//! per-task busy flag) are unit tests next to the code (`preview::tests`, `lifecycle::tests`).
//! #268: the preview also works after chela has ended, until the task closes; writes do not.
//! Every wait is on a positive event with a 20 s bound; none is a fixed sleep.
#![cfg(unix)]
mod support;
use chela_bridge::{protocol::UiEvent, wire};
use futures_util::StreamExt;
use serde_json::{Value, json};
use std::{
    os::unix::fs::symlink,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::Duration,
};
use support::{Rig, Ws, rig_task_between, send};
use tokio_tungstenite::tungstenite::Message;

const PROMPT: &str = r#"{"type":"prompt","text":"go"}"#;
const WAIT: Duration = Duration::from_secs(20);

/// A fake chela whose one turn writes every path in `paths` with its file tool, then goes on
/// reading its stdin (`tail` is shell run after the turn, before that).
fn turn(paths: &[&str], tail: &str) -> String {
    let mut lines = vec![json!({"type":"turn_start"}).to_string()];
    for (n, path) in paths.iter().enumerate() {
        let input = json!({"path": path, "content": "x"}).to_string();
        lines.push(
            json!({"type":"tool_call","id":format!("w{n}"),"name":"write_file","input":input})
                .to_string(),
        );
        lines.push(
            json!({"type":"tool_result","id":format!("w{n}"),"output":"ok","is_error":false})
                .to_string(),
        );
    }
    lines.push(json!({"type":"turn_end","stop_reason":"end_turn"}).to_string());
    let quoted: Vec<String> = lines
        .iter()
        .map(|line| {
            assert!(!line.contains('\''));
            format!("'{line}'")
        })
        .collect();
    format!(
        "read -r go; printf '%s\\n' {}; {tail}; cat >> \"$REC\"",
        quoted.join(" ")
    )
}

/// The next frame, whatever it is; fails after [`WAIT`].
async fn frame(ws: &mut Ws) -> Value {
    loop {
        let message = tokio::time::timeout(WAIT, ws.next())
            .await
            .expect("timed out waiting for a frame")
            .expect("socket closed")
            .unwrap();
        if let Message::Text(text) = message {
            return serde_json::from_str(text.as_str()).unwrap();
        }
    }
}

/// Frames until one of `kind`.
async fn frame_of(ws: &mut Ws, kind: &str) -> Value {
    loop {
        let next = frame(ws).await;
        if next["type"] == kind {
            return next;
        }
    }
}

/// A rig whose task folder is made by `fixture`, whose turn lists `paths`, connected and past
/// the point where the list holds all of them.
async fn listed(
    paths: &[&str],
    sandbox: Option<wire::SandboxPreset>,
    tail: &str,
    fixture: impl FnOnce(&Path),
) -> (Rig, Ws, Vec<String>) {
    let rig = rig_task_between(
        &turn(paths, tail),
        wire::WRITE_TIMEOUT,
        None,
        sandbox,
        fixture,
    )
    .await;
    let mut ws = rig.connect().await;
    send(&mut ws, PROMPT).await;
    let mut seen = Vec::new();
    loop {
        let files = loop {
            let next = frame(&mut ws).await;
            seen.push(next["type"].as_str().unwrap_or_default().to_owned());
            if next["type"] == "changed_files" {
                break next;
            }
        };
        let have: Vec<&str> = files["files"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        let shown = paths
            .iter()
            .filter(|p| !p.contains("..") && !p.starts_with('/'));
        if shown.clone().all(|p| have.contains(p)) {
            return (rig, ws, seen);
        }
    }
}

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

/// One request with a fresh id; the reply must echo that id. It is returned without it, so a test
/// states only what the reply says about the file.
async fn ask(ws: &mut Ws, path: &str) -> Value {
    let id = format!("t-{}", NEXT_ID.fetch_add(1, Ordering::Relaxed));
    send(
        ws,
        &json!({"type":"preview","id":id,"path":path}).to_string(),
    )
    .await;
    let mut reply = frame_of(ws, "preview").await;
    let echoed = reply.as_object_mut().unwrap().remove("id");
    assert_eq!(echoed, Some(json!(id)), "the reply echoes the request's id");
    reply
}

fn put(root: &Path, rel: &str, bytes: &[u8]) {
    let path = root.join(rel);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, bytes).unwrap();
}

fn refused(path: &str, code: &str) -> Value {
    json!({"type":"preview","path":path,"refused":code})
}

fn mkfifo(path: &Path) {
    let c = std::ffi::CString::new(path.to_str().unwrap()).unwrap();
    // SAFETY: a valid NUL-terminated path.
    assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
}

const NONE: Option<wire::SandboxPreset> = None;

/// The invariant's happy arm, and what the reply looks like on the wire. A file is read as it is
/// at the click, not as it was when listed.
#[tokio::test]
async fn preview_returns_the_listed_files_current_text() {
    let (rig, mut ws, _) = listed(&["notes/a.md", "b.txt"], NONE, ":", |work| {
        put(work, "notes/a.md", "# หัวข้อ\r\n\ttab\n".as_bytes());
        put(work, "b.txt", b"");
    })
    .await;
    assert_eq!(
        ask(&mut ws, "notes/a.md").await,
        json!({"type":"preview","path":"notes/a.md","text":"# หัวข้อ\r\n\ttab\n"})
    );
    assert_eq!(
        ask(&mut ws, "b.txt").await,
        json!({"type":"preview","path":"b.txt","text":""}),
        "an empty file is an empty preview"
    );
    put(&rig.work(), "notes/a.md", b"changed since");
    assert_eq!(
        ask(&mut ws, "notes/a.md").await["text"],
        "changed since",
        "each click reads the file as it is now"
    );
}

/// B1: the final component is a link, to a file in the folder or outside it.
#[tokio::test]
async fn preview_refuses_symlink_final() {
    let outside = tempfile::tempdir().unwrap();
    put(outside.path(), "out.txt", b"outside content");
    let out = outside.path().join("out.txt");
    let (_rig, mut ws, _) = listed(
        &["to_out.txt", "to_in.txt", "real.txt"],
        NONE,
        ":",
        |work| {
            put(work, "real.txt", b"inside");
            symlink(&out, work.join("to_out.txt")).unwrap();
            symlink("real.txt", work.join("to_in.txt")).unwrap();
        },
    )
    .await;
    assert_eq!(
        ask(&mut ws, "to_out.txt").await,
        refused("to_out.txt", "not_found")
    );
    assert_eq!(
        ask(&mut ws, "to_in.txt").await,
        refused("to_in.txt", "not_found")
    );
    assert_eq!(ask(&mut ws, "real.txt").await["text"], "inside");
}

/// B2: an intermediate folder is a link.
#[tokio::test]
async fn preview_refuses_symlink_dir() {
    let outside = tempfile::tempdir().unwrap();
    put(outside.path(), "x.txt", b"outside content");
    let out = outside.path().to_owned();
    let (_rig, mut ws, _) = listed(&["linked/x.txt", "deep/linked/x.txt"], NONE, ":", |work| {
        symlink(&out, work.join("linked")).unwrap();
        std::fs::create_dir(work.join("deep")).unwrap();
        symlink(&out, work.join("deep/linked")).unwrap();
    })
    .await;
    for path in ["linked/x.txt", "deep/linked/x.txt"] {
        assert_eq!(ask(&mut ws, path).await, refused(path, "not_found"));
    }
}

/// B4: a FIFO, or a socket, answers at once; the test would hang on a blocking open.
#[tokio::test]
async fn preview_fifo_does_not_block() {
    let (_rig, mut ws, _) = listed(&["pipe", "after.txt"], NONE, ":", |work| {
        mkfifo(&work.join("pipe"));
        put(work, "after.txt", b"still served");
    })
    .await;
    assert_eq!(ask(&mut ws, "pipe").await, refused("pipe", "not_found"));
    assert_eq!(ask(&mut ws, "after.txt").await["text"], "still served");
}

/// B5: the entry was deleted, or became a folder, after it was listed.
#[tokio::test]
async fn preview_deleted_or_dir() {
    let (rig, mut ws, _) = listed(&["gone.txt", "now_dir", "late.txt"], NONE, ":", |work| {
        std::fs::create_dir(work.join("now_dir")).unwrap();
        put(work, "late.txt", b"here");
    })
    .await;
    assert_eq!(
        ask(&mut ws, "gone.txt").await,
        refused("gone.txt", "not_found")
    );
    assert_eq!(
        ask(&mut ws, "now_dir").await,
        refused("now_dir", "not_found")
    );
    assert_eq!(ask(&mut ws, "late.txt").await["text"], "here");
    std::fs::remove_file(rig.work().join("late.txt")).unwrap();
    assert_eq!(
        ask(&mut ws, "late.txt").await,
        refused("late.txt", "not_found")
    );
}

/// B6, the accepted residual: an in-folder name that is a hard link reads as that name's content.
#[tokio::test]
async fn preview_hardlink_reads_in_folder_name_only() {
    let outside = tempfile::tempdir().unwrap();
    put(outside.path(), "orig.txt", b"shared content");
    let orig = outside.path().join("orig.txt");
    let (_rig, mut ws, _) = listed(&["hard.txt"], NONE, ":", |work| {
        std::fs::hard_link(&orig, work.join("hard.txt")).unwrap();
    })
    .await;
    assert_eq!(ask(&mut ws, "hard.txt").await["text"], "shared content");
    let outside_name = orig.to_str().unwrap();
    assert_eq!(ask(&mut ws, outside_name).await, refused("", "not_listed"));
}

/// B7: only a name in the current list is read: not an unlisted file that exists, not `..`, not
/// an absolute path, not an outside or unshown change, not text that merely resembles a name.
#[tokio::test]
async fn preview_refuses_unlisted() {
    let (rig, mut ws, _) = listed(
        &["listed.txt", "/etc/elsewhere", "a/../up.txt"],
        NONE,
        ":",
        |work| {
            put(work, "listed.txt", b"ok");
            put(work, "unlisted.txt", b"never");
            put(work, "up.txt", b"never");
            put(work, "sub/x.txt", b"never");
        },
    )
    .await;
    assert_eq!(
        rig.changes().borrow().files,
        ["listed.txt"],
        "outside and unshown changes are not listed"
    );
    for path in [
        "unlisted.txt",
        "up.txt",
        "../listed.txt",
        "sub/../listed.txt",
        "a/../up.txt",
        "/etc/elsewhere",
        "/etc/passwd",
        "./listed.txt",
        "listed.txt/",
        "Listed.txt",
        "listed.txt ",
        "sub",
        "sub/x.txt",
        "listed.txt\0",
    ] {
        assert_eq!(
            ask(&mut ws, path).await,
            refused("", "not_listed"),
            "{path:?}"
        );
    }
    assert_eq!(ask(&mut ws, "listed.txt").await["text"], "ok");
}

/// A request the command parser refuses never reaches the list: empty, or longer than a path may be.
#[tokio::test]
async fn preview_command_is_closed_and_bounded() {
    let (_rig, mut ws, _) = listed(&["a.txt"], NONE, ":", |work| put(work, "a.txt", b"a")).await;
    let long = "a".repeat(chela_bridge::protocol::MAX_PREVIEW_PATH + 1);
    let long_id = "i".repeat(33);
    for bad in [
        json!({"type":"preview","id":"r1","path":""}),
        json!({"type":"preview","id":"r1","path":long}),
        json!({"type":"preview","id":"r1"}),
        json!({"type":"preview","path":"a.txt"}),
        json!({"type":"preview","id":"r1","path":"a.txt","extra":1}),
        json!({"type":"preview","id":"r1","path":7}),
        json!({"type":"preview","id":"","path":"a.txt"}),
        json!({"type":"preview","id":long_id,"path":"a.txt"}),
        json!({"type":"preview","id":"a b","path":"a.txt"}),
        json!({"type":"preview","id":"a/b","path":"a.txt"}),
        json!({"type":"preview","id":"é","path":"a.txt"}),
        json!({"type":"preview","id":7,"path":"a.txt"}),
    ] {
        send(&mut ws, &bad.to_string()).await;
        assert_eq!(
            frame_of(&mut ws, "error").await["code"],
            "bad_command",
            "{bad}"
        );
    }
    // The longest id of valid characters is a command.
    let longest = format!("{}_-", "Az09".repeat(7));
    assert_eq!(longest.len(), 30);
    for id in [longest.as_str(), "x", &"y".repeat(32)] {
        send(
            &mut ws,
            &json!({"type":"preview","id":id,"path":"a.txt"}).to_string(),
        )
        .await;
        assert_eq!(frame_of(&mut ws, "preview").await["id"], id);
    }
    assert_eq!(ask(&mut ws, "a.txt").await["text"], "a");
}

/// A path of up to `MAX_PREVIEW_PATH` bytes is a command, not a bad one: a file tool's path is
/// listed up to 1024 bytes, a folder comparison's row up to 300 characters (1200 bytes of 4-byte
/// ones). The longest file-tool path is listed and answered for that very path (the file need
/// not exist: `not_found`); an unlisted one of 300 characters is `not_listed`; one byte past
/// what any row can be is a bad command.
#[tokio::test]
async fn preview_accepts_every_listable_path_length() {
    assert_eq!(chela_bridge::protocol::MAX_PREVIEW_PATH, 1200);
    // Four folders of 63 four-byte characters (252 bytes, under a name's 255), then 3: 1024 bytes.
    let part = |n: usize| "\u{1D400}".repeat(n);
    let longest = [part(63), part(63), part(63), part(63), part(3)].join("/");
    assert_eq!(longest.len(), 1024);
    let rows = [part(63), part(63), part(63), part(63), part(44)].join("/");
    assert_eq!((rows.chars().count(), rows.len()), (300, 1188));
    // A file tool's input of that length is not listed (past `MAX_INPUT_PATH`).
    let input = |p: &str| json!({"path": p, "content": "x"}).to_string();
    assert_eq!(
        chela_bridge::changes::classify(None, &input(&rows)),
        chela_bridge::changes::Classified::Unshown
    );
    let (_rig, mut ws, _) = listed(&[longest.as_str()], NONE, ":", |_| {}).await;
    assert_eq!(ask(&mut ws, &longest).await, refused(&longest, "not_found"));
    assert_eq!(ask(&mut ws, &rows).await, refused("", "not_listed"));
    let past = part(301);
    send(
        &mut ws,
        &json!({"type":"preview","id":"r-past","path":past}).to_string(),
    )
    .await;
    // The refusal is tied to the request that caused it: it carries its id (and never its path).
    let error = frame_of(&mut ws, "error").await;
    assert_eq!(error["code"], "bad_command");
    assert_eq!(error["id"], "r-past");
    assert!(error.get("path").is_none());
}

/// A folder comparison lists a row of 1028 bytes (under 300 characters) that a file tool's path
/// could not; it can be previewed. The files are made by a command, one folder at a time (a
/// path this long cannot be named in one call).
#[cfg(target_os = "macos")]
#[tokio::test]
async fn preview_reads_a_snapshot_row_longer_than_a_tool_path() {
    let part = "\u{1D400}".repeat(63);
    let file = "\u{1D400}".repeat(4);
    let long = format!("{part}/{part}/{part}/{part}/{file}");
    assert!(
        long.len() > 1024 && long.chars().count() <= 300,
        "{}",
        long.len()
    );
    let commands = format!(
        "cd \"$W\"\nfor d in {part} {part} {part} {part}; do mkdir \"$d\"; cd \"$d\"; done\necho made > {file}"
    );
    let lines = [
        r#"{"type":"turn_start"}"#,
        r#"{"type":"tool_call","id":"b1","name":"bash","input":"{\"command\":\"x\"}"}"#,
    ];
    let end = [
        r#"{"type":"tool_result","id":"b1","output":"","is_error":false}"#,
        r#"{"type":"turn_end","stop_reason":"end_turn"}"#,
    ];
    let quote = |ls: &[&str]| {
        ls.iter()
            .map(|l| format!("'{l}'"))
            .collect::<Vec<_>>()
            .join(" ")
    };
    // The fake holds still until the baseline walk is taken: the files cannot land inside it.
    let script = format!(
        "W=\"$(dirname \"$REC\")/work\"\nread -r go\nuntil [ -e \"$(dirname \"$REC\")/go1\" ]; do sleep 0.01; done\nprintf '%s\\n' {}\n{commands}\nprintf '%s\\n' {}\ncat >> \"$REC\"",
        quote(&lines),
        quote(&end)
    );
    let rig = rig_task_between(
        &script,
        wire::WRITE_TIMEOUT,
        None,
        wire::DEFAULT_SANDBOX,
        |_| {},
    )
    .await;
    let mut ws = rig.connect().await;
    send(&mut ws, PROMPT).await;
    rig.baseline_resolved(1).await;
    std::fs::write(rig.work().with_file_name("go1"), "").unwrap();
    rig.compared(1).await;
    assert_eq!(
        rig.changes().borrow().files,
        std::slice::from_ref(&long),
        "the comparison lists it"
    );
    assert_eq!(
        ask(&mut ws, &long).await,
        json!({"type":"preview","path":long,"text":"made\n"})
    );
}

/// B8: a file of another task is never reachable from this task's socket, even when it is
/// listed there and exists nowhere in this task's folder.
#[tokio::test]
async fn preview_other_task_socket() {
    let (_a, mut a, _) = listed(&["a-only.txt"], NONE, ":", |work| {
        put(work, "a-only.txt", b"task a")
    })
    .await;
    let (_b, mut b, _) = listed(&["b-only.txt"], NONE, ":", |work| {
        put(work, "b-only.txt", b"task b")
    })
    .await;
    assert_eq!(ask(&mut a, "b-only.txt").await, refused("", "not_listed"));
    assert_eq!(ask(&mut b, "a-only.txt").await, refused("", "not_listed"));
    assert_eq!(ask(&mut a, "a-only.txt").await["text"], "task a");
    assert_eq!(ask(&mut b, "b-only.txt").await["text"], "task b");
}

/// B9: a secret-like name stays listed, its content is never read or sent.
#[tokio::test]
async fn preview_refuses_env() {
    const MARKER: &str = "token_marker_5b1e";
    let names = [
        ".env",
        ".env.local",
        "server.pem",
        "tls.key",
        "id_rsa",
        "credentials.json",
        ".aws/credentials",
        ".ssh/config",
        ".netrc",
        ".git/config",
        ".git/hooks/pre-commit",
        "sub/.git/config",
        "id_dsa",
        "keys/id_xmss.pub",
    ];
    let (_rig, mut ws, _) = listed(&names, NONE, ":", |work| {
        for name in names {
            put(work, name, MARKER.as_bytes());
        }
    })
    .await;
    for name in names {
        send(
            &mut ws,
            &json!({"type":"preview","id":"r-secret","path":name}).to_string(),
        )
        .await;
        let mut raw = loop {
            let next = frame(&mut ws).await;
            if next["type"] == "preview" {
                break next;
            }
        };
        assert_eq!(raw["id"], "r-secret");
        raw.as_object_mut().unwrap().remove("id");
        assert_eq!(raw, refused(name, "secret"), "{name}");
        assert!(!raw.to_string().contains(MARKER));
    }
}

/// APFS reads `credentialſ.json` (U+017F) as `credentials.json`, and `.ßh` as `.ssh`: the
/// denylist is matched on what the disk reads, so neither opens. The folding spellings are
/// created on the real volume here; the reply is `secret` and carries no content either way.
#[cfg(target_os = "macos")]
#[tokio::test]
async fn preview_refuses_a_case_folded_secret_spelling() {
    const MARKER: &str = "token_marker_77c2";
    let names = ["credentialſ.json", ".ſſh/id_rsa", ".ßh/id_rsa"];
    let (_rig, mut ws, _) = listed(&names, NONE, ":", |work| {
        put(work, "credentials.json", MARKER.as_bytes());
        put(work, ".ssh/id_rsa", MARKER.as_bytes());
    })
    .await;
    for name in names {
        let reply = ask(&mut ws, name).await;
        assert_eq!(reply, refused(name, "secret"), "{name}");
        assert!(!reply.to_string().contains(MARKER));
    }
}

/// B10 and its edge: exactly 64 KiB is shown; a byte more is `too_large`.
#[tokio::test]
async fn preview_too_large() {
    let (_rig, mut ws, _) = listed(&["at.txt", "over.txt"], NONE, ":", |work| {
        put(work, "at.txt", &vec![b'a'; 64 * 1024]);
        put(work, "over.txt", &vec![b'a'; 64 * 1024 + 1]);
    })
    .await;
    let at = ask(&mut ws, "at.txt").await;
    assert_eq!(at["text"].as_str().unwrap().len(), 64 * 1024);
    assert_eq!(
        ask(&mut ws, "over.txt").await,
        refused("over.txt", "too_large")
    );
}

/// B11: a NUL byte or invalid UTF-8 is `binary`.
#[tokio::test]
async fn preview_binary_nul_and_invalid_utf8() {
    let (_rig, mut ws, _) = listed(&["nul.dat", "latin1.txt", "ok.txt"], NONE, ":", |work| {
        put(work, "nul.dat", b"abc\0def");
        put(work, "latin1.txt", b"caf\xe9");
        put(work, "ok.txt", "\u{feff}bom kept".as_bytes());
    })
    .await;
    assert_eq!(ask(&mut ws, "nul.dat").await, refused("nul.dat", "binary"));
    assert_eq!(
        ask(&mut ws, "latin1.txt").await,
        refused("latin1.txt", "binary")
    );
    assert_eq!(ask(&mut ws, "ok.txt").await["text"], "\u{feff}bom kept");
}

/// B13: a read-only task has no preview, and its reply names nothing.
#[tokio::test]
async fn preview_read_only_unavailable() {
    let (_rig, mut ws, _) = listed(
        &["a.txt"],
        Some(wire::SandboxPreset::ReadOnly),
        ":",
        |work| put(work, "a.txt", b"a"),
    )
    .await;
    assert_eq!(ask(&mut ws, "a.txt").await, refused("", "unavailable"));
}

/// A rig whose chela has ended (it sent `process_end`), connected past the stop.
async fn ended(
    paths: &[&str],
    sandbox: Option<wire::SandboxPreset>,
    fixture: impl FnOnce(&Path),
) -> (Rig, Ws) {
    let tail = r#"printf '%s\n' '{"type":"process_end"}'"#;
    let (rig, mut ws, seen) = listed(paths, sandbox, tail, fixture).await;
    if !seen.iter().any(|t| t == "agent_stopped") {
        frame_of(&mut ws, "agent_stopped").await;
    }
    (rig, ws)
}

/// #268: the list stays on screen after chela has ended, and a listed file still opens (until
/// the task closes), under the same read rules.
#[tokio::test]
async fn preview_after_chela_has_ended_reads_the_listed_file() {
    let (_rig, mut ws) = ended(&["a.txt"], NONE, |work| put(work, "a.txt", b"x")).await;
    assert_eq!(
        ask(&mut ws, "a.txt").await,
        json!({"type":"preview","path":"a.txt","text":"x"})
    );
}

/// #268: the #214 refusals are the same after the stop.
#[tokio::test]
async fn preview_after_chela_has_ended_still_refuses_unlisted_and_secret() {
    let (_rig, mut ws) = ended(&["a.txt", ".env"], NONE, |work| {
        put(work, "a.txt", b"x");
        put(work, ".env", b"TOKEN=1");
        put(work, "b.txt", b"unlisted");
    })
    .await;
    assert_eq!(ask(&mut ws, ".env").await, refused(".env", "secret"));
    for path in ["b.txt", "../a.txt"] {
        assert_eq!(
            ask(&mut ws, path).await,
            refused("", "not_listed"),
            "{path}"
        );
    }
}

/// #268: a read-only task has no pin, so no preview after the stop either.
#[tokio::test]
async fn preview_read_only_unavailable_after_stop() {
    let (_rig, mut ws) = ended(&["a.txt"], Some(wire::SandboxPreset::ReadOnly), |work| {
        put(work, "a.txt", b"a")
    })
    .await;
    assert_eq!(ask(&mut ws, "a.txt").await, refused("", "unavailable"));
}

/// #268: only `preview` is admitted after the stop; every write is refused and reaches nothing.
#[tokio::test]
async fn writes_after_chela_has_ended_are_refused() {
    let (rig, mut ws) = ended(&["a.txt"], NONE, |work| put(work, "a.txt", b"x")).await;
    for write in [
        r#"{"type":"prompt","text":"late"}"#,
        r#"{"type":"interrupt"}"#,
        r#"{"type":"approval_reply","id":"i","nonce":"n","decision":"approve"}"#,
    ] {
        send(&mut ws, write).await;
        let error = frame_of(&mut ws, "error").await;
        assert_eq!(error["code"], "agent_stopped", "{write}");
        assert!(error.get("id").is_none(), "{write}");
    }
    // Admission is in order: once this reply is back, a write would have reached chela by now.
    assert_eq!(ask(&mut ws, "a.txt").await["text"], "x");
    assert!(rig.recorded().is_empty(), "nothing was written to chela");
}

/// The shared wire fixtures (also read by the UI tests) are exactly what the bridge sends and
/// accepts.
#[test]
fn preview_matches_its_contract_fixtures() {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../contract/fixtures/task");
    let golden = |name: &str| std::fs::read_to_string(dir.join(name)).unwrap();
    let ok = UiEvent::Preview {
        id: "r1".into(),
        path: "notes/todo.md".into(),
        text: Some("# Todo\n- one\n".into()),
        refused: None,
    };
    assert_eq!(
        serde_json::to_string(&ok).unwrap(),
        golden("preview_ok.json").trim_end()
    );
    let refusal = UiEvent::Preview {
        id: "r2".into(),
        path: ".env".into(),
        text: None,
        refused: Some("secret"),
    };
    assert_eq!(
        serde_json::to_string(&refusal).unwrap(),
        golden("preview_refused.json").trim_end()
    );
    let command = chela_bridge::protocol::parse_command(golden("preview_command.json").trim_end());
    assert_eq!(
        command,
        Ok(chela_bridge::protocol::UiCommand::Preview {
            id: "r1".into(),
            path: "notes/todo.md".into()
        })
    );
}

/// The skill details wire (D2): the shared fixtures are exactly what the bridge sends and accepts.
#[test]
fn skill_info_matches_its_contract_fixtures() {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../contract/fixtures/task");
    let golden = |name: &str| std::fs::read_to_string(dir.join(name)).unwrap();
    let ok = UiEvent::SkillInfo {
        id: "s1".into(),
        status: "ok",
        description: Some("Reviews the staged diff for obvious bugs.".into()),
    };
    assert_eq!(
        serde_json::to_string(&ok).unwrap(),
        golden("skill_info_ok.json").trim_end()
    );
    let none = UiEvent::SkillInfo {
        id: "s2".into(),
        status: "none",
        description: None,
    };
    assert_eq!(
        serde_json::to_string(&none).unwrap(),
        golden("skill_info_none.json").trim_end()
    );
    assert_eq!(
        chela_bridge::protocol::parse_command(golden("skill_info_command.json").trim_end()),
        Ok(chela_bridge::protocol::UiCommand::SkillInfo {
            id: "s1".into(),
            name: "review:quick".into()
        })
    );
}
