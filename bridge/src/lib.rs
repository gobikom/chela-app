//! chela-bridge: owns the signed stream-json wire to ONE chela child and the
//! typed events the UI sees. The UI never learns the HMAC secret and never
//! hands the bridge a raw frame (plan: chela-app-p2a-webui, Invariant).
pub mod admission;
pub mod app;
pub mod auth;
pub mod bots;
pub mod changes;
pub mod codes;
// Private owner contract and owned child process (#19/#31), wired through `wire::start`.
// Some contract items (blocking waits, the informational pid) are used only by tests.
#[cfg_attr(not(test), allow(dead_code))]
mod child_owner;
#[cfg_attr(not(test), allow(dead_code))]
mod child_process;
pub mod command_mask;
mod descendants;
pub mod failure;
pub mod folder;
pub mod helper_text;
pub mod journal;
pub mod lifecycle;
pub mod manager;
pub mod manager_owner;
pub mod manager_receipt;
pub mod models;
mod name_chars;
pub mod preferences;
mod preview;
mod prompt_file_protocol;
pub mod prompt_files;
pub mod protocol;
mod safety;
pub mod server;
pub mod session;
pub mod setup_check;
mod skill_info;
mod snapshot;
mod start_lists;
#[cfg(all(test, unix))]
mod test_script;
pub mod tool_detail;
pub mod turn_view;
mod usage;
pub mod wire;

pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

pub fn error(message: &str) -> std::io::Error {
    std::io::Error::other(message)
}
