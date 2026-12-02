//! Who may open the control socket: Host (B2), Origin (B3), per-launch token (B1).
use axum::http::{HeaderMap, StatusCode, header};
use subtle::ConstantTimeEq;

/// WebSocket subprotocol prefix; the token rides in the subprotocol, never the URL.
pub const PROTOCOL_PREFIX: &str = "chela.v1.";

pub struct Guard {
    token: String,
    port: u16,
}

impl Guard {
    pub fn new(token: String, port: u16) -> Self {
        Self { token, port }
    }

    /// Checked in order Host -> Origin -> token; returns the subprotocol to echo.
    pub fn check(&self, headers: &HeaderMap) -> Result<String, StatusCode> {
        let port = self.port;
        let text = |name| headers.get(name).and_then(|v| v.to_str().ok());
        let loopback = |value: Option<&str>, prefix: &str| {
            ["127.0.0.1", "localhost"]
                .iter()
                .any(|h| value == Some(&format!("{prefix}{h}:{port}")))
        };
        if !loopback(text(header::HOST), "") {
            return Err(StatusCode::MISDIRECTED_REQUEST);
        }
        if !loopback(text(header::ORIGIN), "http://") {
            return Err(StatusCode::FORBIDDEN);
        }
        let offered = text(header::SEC_WEBSOCKET_PROTOCOL).unwrap_or_default();
        let wanted = format!("{PROTOCOL_PREFIX}{}", self.token);
        let mut matched = false;
        for p in offered.split(',').map(str::trim) {
            matched |= bool::from(p.as_bytes().ct_eq(wanted.as_bytes()));
        }
        if matched {
            Ok(wanted)
        } else {
            Err(StatusCode::UNAUTHORIZED)
        }
    }
}

/// 32 random bytes, URL-safe, for the launch URL fragment.
pub fn new_token() -> std::io::Result<String> {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    let mut random = [0; 32];
    getrandom::fill(&mut random).map_err(std::io::Error::other)?;
    Ok(URL_SAFE_NO_PAD.encode(random))
}
