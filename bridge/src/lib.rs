//! chela-bridge: owns the signed stream-json wire to ONE chela child and the
//! typed events the UI sees. The UI never learns the HMAC secret and never
//! hands the bridge a raw frame (plan: chela-app-p2a-webui, Invariant).
pub mod protocol;
pub mod session;
pub mod wire;

pub(crate) type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

pub(crate) fn error(message: &str) -> std::io::Error {
    std::io::Error::other(message)
}
