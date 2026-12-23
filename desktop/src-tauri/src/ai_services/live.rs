//! The live OpenCode model list for Settings › AI services › Add a model (#491).
//!
//! `GET {base}/models` through the host's own HTTP client (macOS: the OS trust store and the system
//! proxy; other targets are http-only, which is enough for the loopback tests). It is a public
//! endpoint, so the first request carries no key. The key is sent once, to the same URL, and only
//! when that URL answered 401. No redirect is followed, the answer is capped, and any failure is a
//! bare `Err(())`: no URL, id, status text or client error text is kept, logged or returned (rule
//! #21), because the client's own errors quote the URL. A failed fetch is not cached.
use crate::keys::{ApiKey, KeyProvider, SecretStore};
use chela_bridge::models::{self, Provider};
use std::io::Read;
use std::net::ToSocketAddrs;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;
use url::{Host, Url};

/// Where chela itself sends OpenCode requests when `OPENCODE_BASE_URL` is unset.
const DEFAULT_BASE: &str = "https://opencode.ai/inference/openai/v1";
/// The variable chela reads the base URL from.
const BASE_ENV: &str = "OPENCODE_BASE_URL";
/// The whole request, including the body, and any retry, must finish within this.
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
    if !url.username().is_empty() || url.password().is_some() {
        return Err(());
    }
    match url.scheme() {
        "https" if url.host().is_some() => Ok(url),
        "http" if url.host().is_some_and(is_loopback) => Ok(url),
        _ => Err(()),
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

/// Fetches and filters the list. `key` is asked for only after a 401, and its value is used once.
pub(crate) fn fetch(base: &Url, key: impl FnOnce() -> Option<ApiKey>) -> Result<Vec<String>, ()> {
    fetch_within(base, LIST_WAIT, key)
}

/// [`fetch`] with the time limit as a seam for tests.
fn fetch_within(
    base: &Url,
    wait: Duration,
    key: impl FnOnce() -> Option<ApiKey>,
) -> Result<Vec<String>, ()> {
    use reqwest::blocking::Client;
    use reqwest::redirect::Policy;

    let url = models_url(base)?;
    let mut builder = Client::builder()
        .redirect(Policy::none())
        .timeout(wait)
        .connect_timeout(CONNECT_WAIT.min(wait))
        .user_agent("chela-app");
    // Loopback needs no proxy, and a system proxy must not see a local fake or a local endpoint.
    if url.host().is_some_and(is_loopback) {
        builder = builder.no_proxy();
    }
    // Plain http is allowed for loopback only, and a name like `localhost` is resolved here, to its
    // loopback addresses only, so the key can never go in clear text to another machine.
    if url.scheme() == "http" {
        let Some(Host::Domain(name)) = url.host() else {
            // An IP literal was checked as loopback by `resolve`; anything else is refused.
            return if url.host().is_some_and(is_loopback) {
                fetch_with(builder, &url, wait, key)
            } else {
                Err(())
            };
        };
        let port = url.port_or_known_default().ok_or(())?;
        let addrs: Vec<std::net::SocketAddr> = (name, port)
            .to_socket_addrs()
            .map_err(|_| ())?
            .filter(|a| a.ip().is_loopback())
            .collect();
        if addrs.is_empty() {
            return Err(());
        }
        builder = builder.resolve_to_addrs(name, &addrs);
    }
    fetch_with(builder, &url, wait, key)
}

fn fetch_with(
    builder: reqwest::blocking::ClientBuilder,
    url: &Url,
    wait: Duration,
    key: impl FnOnce() -> Option<ApiKey>,
) -> Result<Vec<String>, ()> {
    let client = builder.build().map_err(|_| ())?;
    let started = std::time::Instant::now();
    let send = |bearer: Option<&ApiKey>| {
        // One limit for both requests: the retry gets what is left, not a second full wait.
        let left = wait.saturating_sub(started.elapsed());
        if left.is_zero() {
            return Err(());
        }
        let mut request = client
            .get(url.clone())
            .timeout(left)
            .header("accept", "application/json");
        if let Some(key) = bearer {
            request = request.bearer_auth(key.expose());
        }
        request.send().map_err(|_| ())
    };
    let mut response = send(None)?;
    // The key this answer was asked with, if any: no id may contain it (it stays in the host).
    let mut used: Option<ApiKey> = None;
    if response.status().as_u16() == 401 {
        // The one retry: same URL, the key, then it is dropped (and zeroed by `ApiKey`).
        let key = key().ok_or(())?;
        response = send(Some(&key))?;
        used = Some(key);
    }
    if response.status().as_u16() != 200 {
        return Err(());
    }
    if response.content_length().is_some_and(|n| n > MAX_BODY) {
        return Err(());
    }
    let mut body = Vec::new();
    response
        .take(MAX_BODY + 1)
        .read_to_end(&mut body)
        .map_err(|_| ())?;
    if body.len() as u64 > MAX_BODY {
        return Err(());
    }
    parse(&body, used.as_ref().map(ApiKey::expose)).ok_or(())
}

/// The ids chela can run: `type` chat, a chat-completions API, tools supported. Each is
/// prefixed and must pass the host's one id rule. Host order is kept; repeats and anything beyond
/// [`MAX_LISTED`] are dropped. Names, prices and every other field are ignored. `None` when the
/// body is not the expected shape or nothing is left. Tools must be stated as supported: a missing
/// or non-true value is refused. An id that contains `key` (the key the answer was asked with) is
/// dropped, so a hostile answer cannot reflect the key into the cache or the page.
fn parse(body: &[u8], key: Option<&str>) -> Option<Vec<String>> {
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
        if key.is_some_and(|k| id.contains(k)) {
            continue;
        }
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

/// The OpenCode key chela would send: the saved one, else the host's environment.
pub(crate) fn key_for_retry(store: &dyn SecretStore) -> Option<ApiKey> {
    if let Ok(Some(key)) = store.get(KeyProvider::Opencode) {
        return Some(key);
    }
    env_key(std::env::var(KeyProvider::Opencode.env()).ok().as_deref())
}

/// A usable key from an environment value: `ApiKey::parse`'s rule, so blank is none.
fn env_key(value: Option<&str>) -> Option<ApiKey> {
    ApiKey::parse(value?).ok()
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

/// The session's list for `base`: kept, or fetched once. The fetch starts only if `key` gives a
/// usable key (`ApiKey::parse`'s rule) at that moment, read when the miss actually starts, so a
/// request queued before the key was removed, or a blank value, fetches nothing. The key is sent
/// only after a 401, by [`fetch`].
pub(crate) fn list_cached(
    base: &Url,
    key: impl FnOnce() -> Option<ApiKey>,
) -> Result<Vec<String>, ()> {
    list_in(&CACHE, base, key)
}

fn list_in(
    cache: &Cache,
    base: &Url,
    key: impl FnOnce() -> Option<ApiKey>,
) -> Result<Vec<String>, ()> {
    cache.get(base, || {
        let usable = key().ok_or(())?;
        fetch(base, || Some(usable))
    })
}

#[cfg(test)]
mod tests;
