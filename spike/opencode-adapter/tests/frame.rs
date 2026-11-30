use opencode_adapter::frame::{Signer, canonical_json};
use serde_json::{Value, json};

#[test]
fn canonical_matches_chela_vector() {
    assert_eq!(
        canonical_json(&json!({"b":1,"a":{"d":[2,1],"c":"x"}})),
        r#"{"a":{"c":"x","d":[2,1]},"b":1}"#
    );
}

#[test]
fn mac_roundtrip() {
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
    assert_eq!(next["n"], 2);
    assert_eq!(next["id"], "frame-2");
}
