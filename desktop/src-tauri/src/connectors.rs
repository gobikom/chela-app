//! The connector names for the Connectors screen (#223): `chela mcp list --json`, run through the
//! app's one chela-CLI runner (`setup_cmd::cli_output`: no stdin, own process group, killed past
//! the deadline), by an app command the `chat` window may call (`picker::authorize`, as the other
//! chat commands do).
//!
//! Rule #21 / secrets: chela's rows also carry a program or address (`target`) and whether a token
//! is set (`auth_token`). They are never deserialised: [`Row`] has only `name`, `valid`, `enabled`
//! and `transport`, and serde skips every other key without keeping it. The raw output buffer is
//! dropped as soon as it is parsed. The page gets names that pass `[A-Za-z0-9_-]{1,64}`, a flag,
//! a closed kind and a count of the rows that were not shown. Nothing from chela is logged, and a
//! failure is one fixed word: an older chela (no `--json`), a failed run, a late answer or a
//! shape this app does not know all read as `unavailable`, and the page then shows only counts.
use crate::{run, setup_cmd};
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::{Manager, WebviewWindow};

/// How long `chela mcp list --json` may take.
const LIST_WAIT: Duration = Duration::from_secs(5);
/// The most of its output that is read. More is not a list this app understands.
const MAX_BYTES: u64 = 256 * 1024;
/// The most names sent; the rest count as hidden.
const MAX_SHOWN: usize = 100;

#[derive(Deserialize)]
struct Doc {
    servers: Vec<Row>,
}

/// The only fields of a row that are read. `name` is `null` for a name chela itself refuses.
#[derive(Deserialize)]
struct Row {
    name: Option<String>,
    #[serde(default)]
    valid: bool,
    #[serde(default)]
    enabled: bool,
    #[serde(default)]
    transport: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Kind {
    Stdio,
    Http,
    Other,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub(crate) struct Connector {
    name: String,
    enabled: bool,
    kind: Kind,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub(crate) struct ConnectorList {
    items: Vec<Connector>,
    hidden: u32,
}

/// `[A-Za-z0-9_-]{1,64}`
fn name_ok(name: &str) -> bool {
    (1..=64).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// The list in `chela mcp list --json` output, or `None` when it is not that shape (an older
/// chela, odd output). Never keeps the output or an error text.
pub(crate) fn parse(out: &[u8]) -> Option<ConnectorList> {
    let doc: Doc = serde_json::from_slice(out).ok()?;
    let mut items: Vec<Connector> = Vec::new();
    let mut hidden = 0u32;
    for row in doc.servers {
        let name = row.name.filter(|n| row.valid && name_ok(n));
        match name {
            Some(name) if items.len() < MAX_SHOWN && !items.iter().any(|c| c.name == name) => {
                let kind = match row.transport.as_deref() {
                    Some("stdio") => Kind::Stdio,
                    Some("http") => Kind::Http,
                    _ => Kind::Other,
                };
                items.push(Connector {
                    name,
                    enabled: row.enabled,
                    kind,
                });
            }
            _ => hidden = hidden.saturating_add(1),
        }
    }
    Some(ConnectorList { items, hidden })
}

/// One run at a time: a second request while one is running is refused as `busy`.
static RUNNING: AtomicBool = AtomicBool::new(false);

struct Running;

impl Running {
    fn take() -> Option<Self> {
        RUNNING
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| Running)
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        RUNNING.store(false, Ordering::Release);
    }
}

/// Blocking: run `chela mcp list --json` at `chela` and read the safe fields.
fn list_with(chela: &std::path::Path, wait: Duration) -> Option<ConnectorList> {
    let out = setup_cmd::cli_output(
        chela,
        &["mcp", "list", "--json"],
        setup_cmd::CliEnv::Inherit,
        MAX_BYTES + 1,
        wait,
    )?;
    if out.len() as u64 > MAX_BYTES {
        return None;
    }
    let list = parse(&out);
    drop(out);
    list
}

/// The connectors chela has configured, names only. `Err("unavailable")`: the page keeps showing
/// counts only; `Err("busy")`: a run is already in progress.
#[tauri::command]
pub async fn list_connectors(window: WebviewWindow) -> Result<ConnectorList, &'static str> {
    let url = window.url().ok();
    if crate::picker::authorize(window.label(), url.as_ref(), crate::picker::granted()).is_err() {
        crate::stop_log::warning("chela-app: connector list refused\n".into());
        return Err("unavailable");
    }
    let Some(chela) = run::managed(window.app_handle()).chela_path() else {
        return Err("unavailable");
    };
    let Some(running) = Running::take() else {
        return Err("busy");
    };
    let done = tauri::async_runtime::spawn_blocking(move || {
        let _running = running; // held until the child is reaped
        list_with(&chela, LIST_WAIT)
    })
    .await;
    match done {
        Ok(Some(list)) => Ok(list),
        _ => Err("unavailable"),
    }
}

#[cfg(test)]
mod tests;
