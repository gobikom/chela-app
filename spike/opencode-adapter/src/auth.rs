use crate::{Result, error};
use axum::{
    extract::{Request, State},
    http::{HeaderValue, Method, StatusCode, header},
    middleware::Next,
    response::{IntoResponse, Response},
};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use std::{
    fs::{self, File, OpenOptions},
    io::Write,
    os::unix::fs::{DirBuilderExt, MetadataExt},
    path::{Path, PathBuf},
    sync::Arc,
};
use subtle::ConstantTimeEq;

pub const ORIGINS: [&str; 2] = ["http://localhost:3000", "http://127.0.0.1:3000"];
pub struct Auth {
    expected: String,
    hosts: [String; 2],
    path: PathBuf,
    _lock: File,
}

impl Auth {
    pub fn create(runtime: &Path, port: u16) -> Result<Self> {
        let uid = fs::metadata("/proc/self")?.uid();
        let dir = runtime.join("chela-s0");
        private(runtime, uid)?;
        if let Err(err) = fs::DirBuilder::new().mode(0o700).create(&dir)
            && err.kind() != std::io::ErrorKind::AlreadyExists
        {
            return Err(err.into());
        }
        private(&dir, uid)?;
        let lock = OpenOptions::new().read(true).open(&dir)?;
        fs2::FileExt::try_lock_exclusive(&lock)?;
        let path = dir.join("ui-password");
        let mut bytes = [0; 32];
        getrandom::fill(&mut bytes).map_err(std::io::Error::other)?;
        let password = URL_SAFE_NO_PAD.encode(bytes);
        let mut file = tempfile::NamedTempFile::new_in(&dir)?;
        file.as_file()
            .set_permissions(std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
        file.write_all(password.as_bytes())?;
        file.persist(&path)?;
        let expected = format!("Basic {}", STANDARD.encode(format!("opencode:{password}")));
        tracing::info!(path = %path.display(), "OpenCode credential file created");
        Ok(Self {
            expected,
            hosts: [format!("127.0.0.1:{port}"), format!("localhost:{port}")],
            path,
            _lock: lock,
        })
    }
}

impl Drop for Auth {
    fn drop(&mut self) {
        if let Err(err) = fs::remove_file(&self.path)
            && err.kind() != std::io::ErrorKind::NotFound
        {
            tracing::error!(path = %self.path.display(), %err, "failed to delete OpenCode credential file");
        }
    }
}
fn private(path: &Path, uid: u32) -> Result<()> {
    let md = fs::symlink_metadata(path)?;
    if !md.is_dir() || md.uid() != uid || md.mode() & 0o777 != 0o700 {
        return Err(error("runtime directory must be owned by us and mode 0700").into());
    }
    Ok(())
}

pub async fn guard(State(auth): State<Arc<Auth>>, req: Request, next: Next) -> Response {
    let headers = req.headers();
    let preflight = req.method() == Method::OPTIONS
        && headers.contains_key(header::ACCESS_CONTROL_REQUEST_METHOD);
    let value = |name| {
        headers
            .get(name)
            .and_then(|value: &HeaderValue| value.to_str().ok())
            .unwrap_or_default()
    };
    if !preflight
        && !bool::from(
            auth.expected
                .as_bytes()
                .ct_eq(value(header::AUTHORIZATION).as_bytes()),
        )
    {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if !auth.hosts.iter().any(|host| host == value(header::HOST)) {
        return StatusCode::MISDIRECTED_REQUEST.into_response();
    }
    if !matches!(*req.method(), Method::GET | Method::HEAD)
        && !ORIGINS.contains(&value(header::ORIGIN))
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    next.run(req).await
}
