//! chela-bridge: owns the signed stream-json wire to ONE chela child and the
//! typed events the UI sees. The UI never learns the HMAC secret and never
//! hands the bridge a raw frame (plan: chela-app-p2a-webui, Invariant).
pub mod app;
pub mod auth;
// Private owner contract, not wired yet (#19/#31 prerequisite). Remove the allow when the
// part B owner thread wires it in.
#[cfg_attr(not(test), allow(dead_code))]
mod child_owner;
// Private owned child process (#19/#31 prerequisite, part B), not wired yet.
#[cfg_attr(not(test), allow(dead_code))]
mod child_process;
pub mod lifecycle;
pub mod protocol;
pub mod server;
pub mod session;
pub mod wire;

pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

pub fn error(message: &str) -> std::io::Error {
    std::io::Error::other(message)
}
