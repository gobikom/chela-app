//! Task-local totals, independent of any one chela process or socket.
use crate::protocol::UiEvent;
use serde_json::Value;

const MAX_TOTAL: u64 = (1 << 53) - 1;

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct Usage {
    read: u64,
    written: u64,
    counted: bool,
    missing: bool,
    helpers: bool,
    continued: bool,
}

impl Usage {
    pub(crate) fn new(continued: bool) -> Self {
        Self {
            continued,
            ..Self::default()
        }
    }

    pub(crate) fn event(self) -> Option<UiEvent> {
        self.counted.then_some(UiEvent::TaskUsage {
            read: self.read,
            written: self.written,
            missing: self.missing,
            helpers: self.helpers,
            continued: self.continued,
        })
    }

    /// Before the first count, remember a helper without waking the sockets.
    pub(crate) fn helper_started(&mut self) -> bool {
        !std::mem::replace(&mut self.helpers, true) && self.counted
    }

    /// Returns whether the visible snapshot changed. Malformed counts invalidate the whole call.
    /// Chela's optional input buckets don't overlap; only add numbers it actually reported.
    pub(crate) fn observe(&mut self, event: &Value) -> bool {
        if event["type"] != "provider_usage" {
            return false; // turn_end repeats these calls; never add it
        }
        let before = *self;
        let mut counts = [0; 4];
        let mut reported = false;
        for (count, key) in counts.iter_mut().zip([
            "input_tokens",
            "cache_creation_input_tokens",
            "cache_read_input_tokens",
            "output_tokens",
        ]) {
            if let Some(value) = event.get(key) {
                let Some(n) = value.as_u64() else {
                    self.missing = true;
                    return self.counted && *self != before;
                };
                *count = n;
                reported = true;
            }
        }
        self.missing |= !reported || event["usage_missing"] == true;
        if reported {
            self.counted = true;
            let [input, cache_creation, cache_read, output] = counts;
            self.read = self
                .read
                .saturating_add(input)
                .saturating_add(cache_creation)
                .saturating_add(cache_read)
                .min(MAX_TOTAL);
            self.written = self.written.saturating_add(output).min(MAX_TOTAL);
        }
        self.counted && *self != before
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn adds_distinct_input_buckets_and_side_calls_but_not_turn_end() {
        let mut usage = Usage::default();
        assert!(usage.observe(&json!({"type":"provider_usage","input_tokens":10,"output_tokens":2,"cache_creation_input_tokens":20,"cache_read_input_tokens":30})));
        assert!(usage.observe(
            &json!({"type":"provider_usage","side_call":true,"input_tokens":4,"output_tokens":1})
        ));
        assert!(!usage.observe(&json!({"type":"turn_end","input_tokens":64,"output_tokens":3})));
        assert_eq!(
            usage.event(),
            Some(UiEvent::TaskUsage {
                read: 64,
                written: 3,
                missing: false,
                helpers: false,
                continued: false,
            })
        );
    }

    #[test]
    fn missing_waits_for_a_count_and_stays_set() {
        let mut usage = Usage::new(true);
        assert!(!usage.observe(&json!({"type":"provider_usage","usage_missing":true})));
        assert!(!usage.helper_started());
        assert_eq!(usage.event(), None);
        assert!(usage.observe(&json!({"type":"provider_usage","input_tokens":0})));
        assert_eq!(
            usage.event(),
            Some(UiEvent::TaskUsage {
                read: 0,
                written: 0,
                missing: true,
                helpers: true,
                continued: true,
            })
        );
        assert!(!usage.observe(&json!({"type":"provider_usage","usage_missing":true})));
        assert!(!usage.observe(&json!({"type":"provider_usage","input_tokens":0})));
        assert!(!usage.helper_started());
        assert!(
            usage.observe(&json!({"type":"provider_usage","output_tokens":2,"usage_missing":true}))
        );
        assert_eq!(usage.written, 2);
    }

    #[test]
    fn one_invalid_field_discards_the_call_and_saturation_is_exact() {
        for bad in [json!(-1), json!(1.5), json!("2"), Value::Null, json!(true)] {
            let mut usage = Usage::default();
            assert!(usage.observe(&json!({"type":"provider_usage","input_tokens":5})));
            assert!(
                usage.observe(
                    &json!({"type":"provider_usage","input_tokens":99,"output_tokens":bad})
                )
            );
            assert_eq!((usage.read, usage.written, usage.missing), (5, 0, true));
        }
        let mut usage = Usage::default();
        let huge = json!({"type":"provider_usage","input_tokens":u64::MAX,"cache_read_input_tokens":u64::MAX,"output_tokens":u64::MAX});
        assert!(usage.observe(&huge));
        assert_eq!((usage.read, usage.written), (MAX_TOTAL, MAX_TOTAL));
        assert!(!usage.observe(&huge));
    }
}
