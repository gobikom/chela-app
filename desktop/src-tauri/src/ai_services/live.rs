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
use std::sync::Mutex;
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
    if response.status().as_u16() == 401 {
        // The one retry: same URL, the key, then it is dropped (and zeroed by `ApiKey`).
        let key = key().ok_or(())?;
        response = send(Some(&key))?;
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
    parse(&body).ok_or(())
}

/// The ids chela can run: `type` chat, a chat-completions API, tools not refused. Each is
/// prefixed and must pass the host's one id rule. Host order is kept; repeats and anything beyond
/// [`MAX_LISTED`] are dropped. Names, prices and every other field are ignored. `None` when the
/// body is not the expected shape or nothing is left.
fn parse(body: &[u8]) -> Option<Vec<String>> {
    let root: serde_json::Value = serde_json::from_slice(body).ok()?;
    let mut ids: Vec<String> = Vec::new();
    for entry in root.get("data")?.as_array()? {
        let chat = entry.get("type").and_then(|v| v.as_str()) == Some("chat");
        let completions = entry
            .get("api")
            .and_then(|v| v.as_object())
            .is_some_and(|api| api.contains_key("chat-completions"));
        let tools_refused = entry
            .pointer("/capabilities/tools/supported")
            .and_then(|v| v.as_bool())
            == Some(false);
        if !(chat && completions) || tools_refused {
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

/// The OpenCode key chela would send: the saved one, else the host's environment.
pub(crate) fn key_for_retry(store: &dyn SecretStore) -> Option<ApiKey> {
    if let Ok(Some(key)) = store.get(KeyProvider::Opencode) {
        return Some(key);
    }
    let value = std::env::var(KeyProvider::Opencode.env()).ok()?;
    ApiKey::parse(&value).ok()
}

/// The list for this app session, per base URL.
struct Cache(Mutex<Option<(String, Vec<String>)>>);

static CACHE: Cache = Cache(Mutex::new(None));

impl Cache {
    /// The cached list for `base`, else one fetch. The lock is held across the fetch, so two
    /// opens do not fetch twice; the fetch is bounded by its own time limit, and this lock is never
    /// held together with the catalog, saving or session locks. A failure is not cached.
    fn get(
        &self,
        base: &Url,
        fetch: impl FnOnce() -> Result<Vec<String>, ()>,
    ) -> Result<Vec<String>, ()> {
        let mut slot = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((cached_base, ids)) = slot.as_ref()
            && cached_base == base.as_str()
        {
            return Ok(ids.clone());
        }
        let ids = fetch()?;
        *slot = Some((base.as_str().to_owned(), ids.clone()));
        Ok(ids)
    }
}

/// The session's list for `base`: cached, or fetched once.
pub(crate) fn list_cached(
    base: &Url,
    key: impl FnOnce() -> Option<ApiKey>,
) -> Result<Vec<String>, ()> {
    CACHE.get(base, || fetch(base, key))
}

#[cfg(test)]
mod tests;
