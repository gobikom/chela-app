//! Security headers on every response the bridge serves (#231): a Content-Security-Policy
//! for the bundled UI, plus `nosniff` and `no-referrer`. Rule #21 (no raw agent text in the
//! DOM) stays the main XSS control; this is defence in depth, because the bridge origin
//! holds the desktop chat window's `pick_folder` IPC grant.
use axum::{
    extract::Request,
    http::{HeaderValue, header},
    middleware::Next,
    response::Response,
};

/// sha256 of the one inline `<style>` in `ui/index.html` (the dark paint before the CSS
/// loads). A test recomputes it from the file, so editing that block fails the build.
pub const INLINE_STYLE_HASH: &str = "'sha256-POoD2WY4YlpdASworWbo/JgqTcxqJBvJqMmEMoDLva8='";

/// The policy for a bridge listening on `127.0.0.1:{port}`. Each directive is the narrowest
/// the Vite build needs:
/// - `default-src 'none'`: anything not listed below (objects, frames, workers, media,
///   manifests) is refused.
/// - `script-src 'self'`: the one bundled module script; no inline script, no eval.
/// - `style-src 'self'` + the inline `<style>` hash: no `'unsafe-inline'`. React's `style`
///   props go through the CSSOM, which CSP does not gate.
/// - `font-src 'self'`, `img-src 'self'`: bundled fonts; no `data:` or remote images.
/// - `connect-src`: the bridge's own WebSockets, spelled out for both loopback names the
///   Host guard accepts (WebKit's `'self'` is not relied on for `ws:`), and `ipc:` for the
///   desktop shell's Tauri IPC (`ipc://localhost/<cmd>` on macOS and Linux). That transport
///   is gated by the runtime capability and the command's own origin check; without `ipc:`
///   Tauri falls back to `postMessage` after a CSP violation, so allowing it grants nothing.
/// - `base-uri`, `form-action`, `frame-ancestors` `'none'`: no `<base>`, no form posts,
///   no framing (clickjacking).
pub(crate) fn content_security_policy(port: u16) -> String {
    format!(
        "default-src 'none'; script-src 'self'; style-src 'self' {INLINE_STYLE_HASH}; \
         font-src 'self'; img-src 'self'; \
         connect-src 'self' ws://127.0.0.1:{port} ws://localhost:{port} ipc:; \
         base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
    )
}

/// Middleware state: the header values, built once per listener.
#[derive(Clone)]
pub(crate) struct SecurityHeaders {
    csp: HeaderValue,
}

impl SecurityHeaders {
    pub(crate) fn new(port: u16) -> Self {
        Self {
            csp: HeaderValue::from_str(&content_security_policy(port))
                .expect("the policy is ASCII without control characters"),
        }
    }
}

pub(crate) async fn add(
    axum::extract::State(headers): axum::extract::State<SecurityHeaders>,
    req: Request,
    next: Next,
) -> Response {
    let mut response = next.run(req).await;
    let out = response.headers_mut();
    out.insert(header::CONTENT_SECURITY_POLICY, headers.csp);
    out.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    out.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{Engine, engine::general_purpose::STANDARD};
    use sha2::{Digest, Sha256};

    fn index_html() -> String {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../ui/index.html");
        std::fs::read_to_string(path).expect("ui/index.html is in the repo")
    }

    /// Bodies of every `<tag ...>...</tag>` in `html`, with the opening tag's attributes.
    fn blocks<'a>(html: &'a str, tag: &str) -> Vec<(&'a str, &'a str)> {
        let (open, close) = (format!("<{tag}"), format!("</{tag}>"));
        let mut out = Vec::new();
        let mut rest = html;
        while let Some(start) = rest.find(&open) {
            let after = &rest[start + open.len()..];
            let gt = after.find('>').expect("tag closes");
            let end = after.find(&close).expect("block closes");
            out.push((&after[..gt], &after[gt + 1..end]));
            rest = &after[end + close.len()..];
        }
        out
    }

    #[test]
    fn inline_style_hash_matches_ui_index_html() {
        let html = index_html();
        let styles = blocks(&html, "style");
        assert_eq!(
            styles.len(),
            1,
            "update INLINE_STYLE_HASH for every inline style"
        );
        let digest = STANDARD.encode(Sha256::digest(styles[0].1.as_bytes()));
        let want = format!("'sha256-{digest}'");
        assert_eq!(
            INLINE_STYLE_HASH, want,
            "ui/index.html's inline <style> changed: set INLINE_STYLE_HASH in \
             bridge/src/server/headers.rs to {want}"
        );
    }

    #[test]
    fn ui_index_html_has_no_inline_script() {
        let html = index_html();
        let scripts = blocks(&html, "script");
        assert!(!scripts.is_empty());
        for (attrs, body) in scripts {
            assert!(attrs.contains("src="), "inline script: {attrs}");
            assert!(body.trim().is_empty(), "inline script body: {body}");
        }
        let handler = html
            .split_whitespace()
            .find(|word| word.starts_with("on") && word.contains('='));
        assert_eq!(handler, None, "no inline event handlers");
    }

    #[test]
    fn policy_names_only_the_bridge_port_and_no_unsafe_source() {
        let csp = content_security_policy(4321);
        for want in [
            "default-src 'none'",
            "script-src 'self';",
            "connect-src 'self' ws://127.0.0.1:4321 ws://localhost:4321 ipc:;",
            "frame-ancestors 'none'",
            "base-uri 'none'",
            "form-action 'none'",
        ] {
            assert!(csp.contains(want), "{want} in {csp}");
        }
        for never in ["unsafe-", "*", "data:", "blob:", "http:", "https:"] {
            assert!(!csp.contains(never), "{never} in {csp}");
        }
    }
}
