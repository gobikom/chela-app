use base64::{Engine, engine::general_purpose::STANDARD};
use std::{
    fs,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    os::unix::fs::PermissionsExt,
    process::{Child, Command},
    time::Duration,
};

struct Server(Child);
impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
fn request(port: u16, method: &str, path: &str, host: &str, auth: &str, origin: &str) -> String {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(2)))
        .unwrap();
    write!(
        stream,
        "{method} {path} HTTP/1.1\r\nHost: {host}\r\n{auth}{origin}Connection: close\r\n\r\n"
    )
    .unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).unwrap();
    response
}
#[test]
fn auth_boundaries_and_loopback() {
    let runtime = tempfile::tempdir().unwrap();
    fs::set_permissions(runtime.path(), fs::Permissions::from_mode(0o700)).unwrap();
    let dir = runtime.path().join("chela-s0");
    fs::create_dir(&dir).unwrap();
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
    let password = dir.join("ui-password");
    fs::write(&password, "stale").unwrap();
    let fake = runtime.path().join("chela");
    fs::write(&fake, "#!/bin/sh\nread -r init\nread -r probe\nprintf '%s\\n' '{\"type\":\"process_start\",\"seq\":0}' '{\"type\":\"input_ack\",\"input_id\":\"probe-0\",\"status\":\"accepted\"}'\nwhile read -r frame; do : > unexpected; done\n").unwrap();
    fs::set_permissions(&fake, fs::Permissions::from_mode(0o700)).unwrap();
    let reserve = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = reserve.local_addr().unwrap().port();
    drop(reserve);
    let spawn = || {
        Command::new(env!("CARGO_BIN_EXE_opencode-adapter"))
            .env("XDG_RUNTIME_DIR", runtime.path())
            .arg("--port")
            .arg(port.to_string())
            .arg("--cwd")
            .arg(runtime.path())
            .arg("--chela")
            .arg(&fake)
            .spawn()
            .unwrap()
    };
    let mut server = Server(spawn());
    let secret = (0..200)
        .find_map(|_| {
            std::thread::sleep(Duration::from_millis(10));
            fs::read_to_string(&password).ok().filter(|s| s.len() == 43)
        })
        .expect("adapter did not replace the stale file");
    let mode = fs::metadata(&password).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o600);
    let host = format!("localhost:{port}");
    let auth = |user: &str, pass: &str| {
        format!(
            "Authorization: Basic {}\r\n",
            STANDARD.encode(format!("{user}:{pass}"))
        )
    };
    let valid = auth("opencode", &secret);
    let reply = "/api/session/ses_chela/permission/x/reply";
    let wrong = auth("opencode", "wrong");
    let foreign = "Origin: http://evil.example\r\n";
    for (method, path, h, a, o, code) in [
        ("GET", "/api/info", &*host, "", "", 401),
        ("GET", "/api/event", &host, "", "", 401),
        ("POST", reply, &host, "", "", 401),
        ("GET", "/api/info", &host, &wrong, "", 401),
        ("GET", "/api/info", &host, &auth("other", &secret), "", 401),
        ("GET", "/api/info", "evil.example", &valid, "", 421),
        ("POST", reply, &host, &valid, foreign, 403),
        ("GET", "/api/info", &host, &valid, "", 200),
    ] {
        let response = request(port, method, path, h, a, o);
        assert!(
            response.starts_with(&format!("HTTP/1.1 {code}")),
            "{path}: {response}"
        );
        assert!(!response.to_ascii_lowercase().contains("www-authenticate"));
    }
    assert!(!runtime.path().join("unexpected").exists());
    server.0.kill().unwrap();
    server.0.wait().unwrap();
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
    assert!(!spawn().wait().unwrap().success());
}
