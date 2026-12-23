//! The live OpenCode model list for Settings › AI services › Add a model (#491).
//!
//! One keyless `GET {base}/models` through the host's own HTTP client (macOS: the OS trust store
//! and the system proxy; other targets are http-only, which is enough for the loopback tests). The
//! endpoint is public and the host never sends a key to it. Any other answer than a 200 with a
//! valid, capped body, a redirect, or a timeout is a bare `Err(())` and the bundled list is shown:
//! no URL, id, status text or client error text is kept, logged or returned (rule #21), because
//! the client's own errors quote the URL. A failed fetch is not cached.
use crate::keys::{ApiKey, KeyProvider, SecretStore};
use chela_bridge::models::{self, Provider};
use std::io::Read;
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;
use url::{Host, Url};

/// Where chela itself sends OpenCode requests when `OPENCODE_BASE_URL` is unset.
const DEFAULT_BASE: &str = "https://opencode.ai/inference/openai/v1";
/// The variable chela reads the base URL from.
const BASE_ENV: &str = "OPENCODE_BASE_URL";
/// The whole request, body included, must finish within this.
const LIST_WAIT: Duration = Duration::from_secs(10);
/// Connecting alone gets at most this much of it.
const CONNECT_WAIT: Duration = Duration::from_secs(5);
/// A longer answer is refused (today's is about 190 KB).
const MAX_BODY: u64 = 2 * 1024 * 1024;
/// The list holds at most this many ids.
const MAX_LISTED: usize = 500;

/// The base URL chela would use for OpenCode, checked the way chela checks it (https, or http on
/// loopback, no user info). Unset or blank is the default. A refused value is `Err`: the caller
/// shows the bundled list, so the host never lists from a URL chela itself would refuse.
pub(crate) fn base_url() -> Result<Url, ()> {
    resolve(std::env::var_os(BASE_ENV))
}

fn resolve(raw: Option<std::ffi::OsString>) -> Result<Url, ()> {
    let value = match raw {
        None => DEFAULT_BASE.to_owned(),
        Some(os) => {
            let text = os.into_string().map_err(|_| ())?;
            let text = text.trim();
            if text.is_empty() {
                DEFAULT_BASE.to_owned()
            } else {
                text.to_owned()
            }
        }
    };
    let url = Url::parse(&value).map_err(|_| ())?;
    if allowed(&url) { Ok(url) } else { Err(()) }
}

/// https, or http on loopback, with a host and no user info: chela's own rule for this URL.
fn allowed(url: &Url) -> bool {
    url.username().is_empty()
        && url.password().is_none()
        && match url.scheme() {
            "https" => url.host().is_some(),
            "http" => url.host().is_some_and(is_loopback),
            _ => false,
        }
}

fn is_loopback(host: Host<&str>) -> bool {
    match host {
        Host::Domain(name) => name.eq_ignore_ascii_case("localhost"),
        Host::Ipv4(address) => address.is_loopback(),
        Host::Ipv6(address) => address.is_loopback(),
    }
}

/// `{base}/models`, without the base's query or fragment.
fn models_url(base: &Url) -> Result<Url, ()> {
    let mut url = base.clone();
    url.set_query(None);
    url.set_fragment(None);
    url.path_segments_mut()
        .map_err(|_| ())?
        .pop_if_empty()
        .push("models");
    Ok(url)
}

/// Fetches and filters the list: one keyless GET, no redirect. Any other answer than a 200 with
/// a valid body is `Err`, and the caller shows the bundled list.
pub(crate) fn fetch(base: &Url) -> Result<Vec<String>, ()> {
    fetch_within(base, LIST_WAIT)
}

/// [`fetch`] with the time limit as a seam for tests.
fn fetch_within(base: &Url, wait: Duration) -> Result<Vec<String>, ()> {
    use reqwest::blocking::Client;
    use reqwest::redirect::Policy;

    // The allowlist, checked here at the boundary and not only when the URL was resolved: https,
    // or http on loopback, and no user info.
    if !allowed(base) {
        return Err(());
    }
    let url = models_url(base)?;
    let mut builder = Client::builder()
        .redirect(Policy::none())
        .timeout(wait)
        .connect_timeout(CONNECT_WAIT.min(wait))
        .user_agent("chela-app");
    if url.host().is_some_and(is_loopback) {
        // Loopback needs no proxy, and a proxy must not see a local endpoint.
        builder = builder.no_proxy();
        // `localhost` is pinned to the loopback addresses with no lookup, so it can never resolve
        // to another machine.
        if let Some(Host::Domain(name)) = url.host() {
            let port = url.port_or_known_default().ok_or(())?;
            let pinned = [
                SocketAddr::from((Ipv4Addr::LOCALHOST, port)),
                SocketAddr::from((Ipv6Addr::LOCALHOST, port)),
            ];
            builder = builder.resolve_to_addrs(name, &pinned);
        }
    }
    let client = builder.build().map_err(|_| ())?;
    // One deadline for the whole answer: reqwest's timeout restarts on every body read, so a
    // server that trickles bytes is cut off here instead.
    let deadline = std::time::Instant::now() + wait;
    let response = client
        .get(url)
        .header("accept", "application/json")
        .send()
        .map_err(|_| ())?;
    if response.status().as_u16() != 200 {
        return Err(());
    }
    if response.content_length().is_some_and(|n| n > MAX_BODY) {
        return Err(());
    }
    let mut body = Vec::new();
    let mut reader = response.take(MAX_BODY + 1);
    let mut chunk = [0u8; 16 * 1024];
    loop {
        if std::time::Instant::now() >= deadline {
            return Err(());
        }
        let n = reader.read(&mut chunk).map_err(|_| ())?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    if body.len() as u64 > MAX_BODY {
        return Err(());
    }
    parse(&body).ok_or(())
}

/// The ids chela can run: `type` chat, a chat-completions API, tools supported. Each is
/// prefixed and must pass the host's one id rule. Host order is kept; repeats and anything beyond
/// [`MAX_LISTED`] are dropped. Names, prices and every other field are ignored. `None` when the
/// body is not the expected shape or nothing is left. Tools must be stated as supported: a missing
/// or non-true value is refused.
fn parse(body: &[u8]) -> Option<Vec<String>> {
    let root: serde_json::Value = serde_json::from_slice(body).ok()?;
    let mut ids: Vec<String> = Vec::new();
    for entry in root.get("data")?.as_array()? {
        let chat = entry.get("type").and_then(|v| v.as_str()) == Some("chat");
        let completions = entry
            .get("api")
            .and_then(|v| v.as_object())
            .is_some_and(|api| api.contains_key("chat-completions"));
        let tools = entry
            .pointer("/capabilities/tools/supported")
            .and_then(|v| v.as_bool())
            == Some(true);
        if !(chat && completions && tools) {
            continue;
        }
        let Some(id) = entry.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        let id = format!("opencode/{id}");
        if models::addable_id(Provider::Opencode, &id) && !ids.contains(&id) {
            ids.push(id);
            if ids.len() == MAX_LISTED {
                break;
            }
        }
    }
    (!ids.is_empty()).then_some(ids)
}

/// A usable OpenCode key is set (saved by the app, or in the host's environment), by
/// `ApiKey::parse`'s rule, so a blank value is none. Only its presence is used: the key is never
/// read into a request, a log or a reply.
pub(crate) fn key_usable(store: &dyn SecretStore) -> bool {
    matches!(store.get(KeyProvider::Opencode), Ok(Some(_)))
        || env_usable(std::env::var(KeyProvider::Opencode.env()).ok().as_deref())
}

fn env_usable(value: Option<&str>) -> bool {
    value.is_some_and(|v| ApiKey::parse(v).is_ok())
}

/// One fetch in flight. Overlapping callers wait on it and share its result, a failure too, so
/// none waits longer than that one fetch's own limit.
struct Flight {
    base: String,
    result: Mutex<Option<Result<Vec<String>, ()>>>,
    done: Condvar,
}

#[derive(Default)]
struct State {
    /// The list kept for this app session, with the base it came from.
    kept: Option<(String, Vec<String>)>,
    flight: Option<Arc<Flight>>,
}

/// The list for this app session, per base URL, fetched by one caller at a time.
#[derive(Default)]
struct Cache {
    state: Mutex<State>,
    /// Tests: told when a caller joins a flight that is already running.
    #[cfg(test)]
    joined: Mutex<Option<std::sync::mpsc::Sender<()>>>,
}

static CACHE: std::sync::LazyLock<Cache> = std::sync::LazyLock::new(Cache::default);

/// Ends a flight whatever happens, so a panic in the fetch cannot leave waiters stuck.
struct Leader<'a> {
    cache: &'a Cache,
    flight: Arc<Flight>,
    finished: bool,
}

impl Leader<'_> {
    fn finish(mut self, result: Result<Vec<String>, ()>) {
        self.end(result);
    }

    fn end(&mut self, result: Result<Vec<String>, ()>) {
        if std::mem::replace(&mut self.finished, true) {
            return;
        }
        {
            let mut state = self.cache.state.lock().unwrap_or_else(|e| e.into_inner());
            if let Ok(ids) = &result {
                state.kept = Some((self.flight.base.clone(), ids.clone()));
            }
            state.flight = None;
        }
        *self.flight.result.lock().unwrap_or_else(|e| e.into_inner()) = Some(result);
        self.flight.done.notify_all();
    }
}

impl Drop for Leader<'_> {
    fn drop(&mut self) {
        self.end(Err(()));
    }
}

impl Cache {
    /// The kept list for `base`, else the result of one fetch shared by every caller that arrives
    /// while it runs. A failure is shared with them but not kept: a later call retries. No lock
    /// is held while fetching, and none of these locks is ever held with the catalog, saving or
    /// session locks.
    fn get(
        &self,
        base: &Url,
        fetch: impl FnOnce() -> Result<Vec<String>, ()>,
    ) -> Result<Vec<String>, ()> {
        loop {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((kept_base, ids)) = state.kept.as_ref()
                && kept_base == base.as_str()
            {
                return Ok(ids.clone());
            }
            let Some(flight) = state.flight.clone() else {
                let flight = Arc::new(Flight {
                    base: base.as_str().to_owned(),
                    result: Mutex::new(None),
                    done: Condvar::new(),
                });
                state.flight = Some(flight.clone());
                drop(state);
                let leader = Leader {
                    cache: self,
                    flight,
                    finished: false,
                };
                let result = fetch();
                leader.finish(result.clone());
                return result;
            };
            drop(state);
            #[cfg(test)]
            if let Some(tx) = self.joined.lock().unwrap().as_ref() {
                let _ = tx.send(());
            }
            let mut result = flight.result.lock().unwrap_or_else(|e| e.into_inner());
            while result.is_none() {
                result = flight.done.wait(result).unwrap_or_else(|e| e.into_inner());
            }
            if flight.base == base.as_str() {
                return result.clone().unwrap_or(Err(()));
            }
            // A flight for another base: its result is not ours. Look again.
        }
    }
}

/// The session's list for `base`: kept, or fetched once. The fetch starts only if `usable` says
/// a usable key is set at the moment the miss starts (the product gate: no fetch while the card
/// has no key). The fetch itself never carries the key.
pub(crate) fn list_cached(base: &Url, usable: impl FnOnce() -> bool) -> Result<Vec<String>, ()> {
    list_in(&CACHE, base, usable)
}

fn list_in(cache: &Cache, base: &Url, usable: impl FnOnce() -> bool) -> Result<Vec<String>, ()> {
    cache.get(base, || if usable() { fetch(base) } else { Err(()) })
}

#[cfg(test)]
mod tests;
