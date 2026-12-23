use base64::{Engine, engine::general_purpose::STANDARD};
use hmac::{Hmac, Mac};
use serde_json::{Value, json};
use sha2::Sha256;

pub fn canonical_json(value: &Value) -> String {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<_> = map.keys().collect();
            keys.sort();
            let parts: Vec<_> = keys
                .into_iter()
                .map(|key| format!("{}:{}", json!(key), canonical_json(&map[key])))
                .collect();
            format!("{{{}}}", parts.join(","))
        }
        Value::Array(items) => format!(
            "[{}]",
            items
                .iter()
                .map(canonical_json)
                .collect::<Vec<_>>()
                .join(",")
        ),
        other => other.to_string(),
    }
}

// Deliberately not Debug: this owns the in-memory session secret.
pub struct Signer {
    secret: [u8; 32],
    n: u64,
}

impl Signer {
    pub fn new(secret: [u8; 32]) -> Self {
        Self { secret, n: 0 }
    }

    pub fn auth_init(&self) -> String {
        format!(
            "{{\"type\":\"auth_init\",\"key\":\"{}\"}}\n",
            STANDARD.encode(self.secret)
        )
    }

    /// Like `line`, but `None` (and the counter untouched) when the signed line, without its newline, would be
    /// longer than `max` bytes. chela refuses a longer one as `input_rejected`, so it is never written (#507).
    pub fn line_within(
        &mut self,
        max: usize,
        kind: &str,
        id: Option<&str>,
        frame: Value,
    ) -> Option<String> {
        let before = self.n;
        let line = self.line(kind, id, frame);
        if line.len() - 1 > max {
            self.n = before;
            return None;
        }
        Some(line)
    }

    pub fn line(&mut self, kind: &str, id: Option<&str>, mut frame: Value) -> String {
        self.n += 1;
        frame["id"] = json!(id.map_or_else(|| format!("frame-{}", self.n), str::to_owned));
        frame["type"] = json!(kind);
        frame["epoch"] = json!(0);
        frame["n"] = json!(self.n);
        frame.as_object_mut().expect("frame object").remove("mac");
        let mut mac = Hmac::<Sha256>::new_from_slice(&self.secret).expect("valid HMAC key");
        mac.update(canonical_json(&frame).as_bytes());
        frame["mac"] = json!(STANDARD.encode(mac.finalize().into_bytes()));
        format!("{frame}\n")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_matches_chela_vector() {
        assert_eq!(
            canonical_json(&json!({"b":1,"a":{"d":[2,1],"c":"x"}})),
            r#"{"a":{"c":"x","d":[2,1]},"b":1}"#
        );
    }

    #[test]
    fn mac_vector_and_counter() {
        let mut signer = Signer::new([7; 32]);
        assert!(
            signer
                .auth_init()
                .starts_with("{\"type\":\"auth_init\",\"key\":")
        );
        let first: Value =
            serde_json::from_str(&signer.line("prompt", Some("m1"), json!({"text":"hello ✓"})))
                .unwrap();
        assert_eq!(first["mac"], "CymNXriAi1EocNC4lwVdNiFTkAnaDHkDOLoGthHc5C8=");
        let next: Value = serde_json::from_str(&signer.line("interrupt", None, json!({}))).unwrap();
        assert_eq!(
            (next["n"].clone(), next["id"].clone()),
            (json!(2), json!("frame-2"))
        );
    }

    #[test]
    fn a_max_prompt_full_of_escapes_signs_within_chela_cap() {
        use crate::protocol::{INPUT_LINE_MAX, MAX_TEXT, escaped_len, valid_prompt};
        // Newlines, quotes, a backslash, a control character and Thai: every one escapes or is multibyte.
        let unit = "\"a\n\\\u{1}ก\n";
        let mut text = String::new();
        while escaped_len(&text) + escaped_len(unit) <= MAX_TEXT {
            text.push_str(unit);
        }
        assert!(valid_prompt(&text));
        assert!(!valid_prompt(&format!("{text}{unit}")));
        let mut signer = Signer::new([7; 32]);
        let line = signer
            .line_within(
                INPUT_LINE_MAX,
                "prompt",
                Some("bridge-prompt-4294967295"),
                json!({"text": text}),
            )
            .expect("fits");
        assert!(line.len() - 1 <= INPUT_LINE_MAX, "{}", line.len());
    }

    #[test]
    fn an_oversized_line_is_refused_and_the_counter_is_not_spent() {
        let mut signer = Signer::new([7; 32]);
        let big = json!({"text": "a".repeat(70_000)});
        assert!(
            signer
                .line_within(64 * 1024, "prompt", Some("p"), big)
                .is_none()
        );
        let next: Value = serde_json::from_str(&signer.line("interrupt", None, json!({}))).unwrap();
        assert_eq!(next["n"], json!(1));
    }
}
