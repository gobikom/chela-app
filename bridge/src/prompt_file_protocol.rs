//! Signed prompt file protocol and fixed refusals.
//!
//! Cache scopes: `task:<16 lowercase hex>` and `draft:<32 lowercase hex>`.
//! Desktop mounts `Option<Arc<Cache>>` via `TaskServer::bind_with_prompt_files`.
//! Native `attach_files` uses `{scope,request:{op,folder?,...}}`; desktop owns dialog/drop,
//! confirmation, draft promotion and binding to a host-resolved folder. Paste uses the same
//! native command with a raw byte body and attachment scope/folder/name headers. UI sends `file_ids`
//! on `managed_prompt`, `attachment_draft` on create. Preview is `/prompt-picture/<id>`;
//! POST `/prompt-picture/session` with Authorization Bearer launch token installs the
//! same-origin HttpOnly preview cookie. Unknown model picture support must allow send.
//! The user explicitly approved PR3-pictures-and-files.png. Proceed with its visual
//! placement, gallery, and localized `notsent.file_${rule}` / `notsent.files_readd` copy.
//! Offline model contract: `chela models --pictures <model>... --json` (1–600 names),
//! returns `{"pictures":{"<model as given>":bool}}`. Missing/invalid is unknown, not false.
//! `Session::prompt_files() -> bool` and `Session::pictures() -> Option<bool>` are required
//! for dispatch. Engine checkout or changes are not needed. Per-file size 5 MiB;
//! combined pictures 15 MiB, max 20; text 100,000 bytes. GIF is supported, as are PNG/JPEG/WebP.
//! Normal in-folder non-picture attachments remain id-less and use the existing quoted
//! relative names in prompt text. Outside text may be staged after consent. Staged IDs
//! indicate delivery by reference; positive width/height indicate pictures (text has neither).
//! Use generic outside-file copy if any pending entry has no dimensions. The UI must
//! accept dimensionless staged files (`preview:false`) and use IDs, not dimensions,
//! for confirm/remove/delivery. Apply `imageSupport` only to files with dimensions.
//! For a staged attachment send the id, not its label in
//! model text. `shown` can keep names only. A refused prompt's card restores text AND
//! chips while still scoped; if an id was lost, show it gone and require removal or re-add.
//! Fixed result: `{type:"prompt_file_refused",prompt_id?,rule,index?}` (zero-based staged index).
//! Desktop owns `apply_management` promotion and folder binding, and cleanup for any
//! task closed before it gains a driver. Bridge driver drop cleans up ordinary tasks.
//! Desktop and UI agree the native request DTO in `ui/src/bridge/attach.ts`; cache agent
//! owns exact cache signatures in `prompt_files.rs`. Images are PNG/JPEG/GIF/WebP.

use serde::Serialize;

#[derive(Clone)]
pub(crate) struct TaskFiles {
    pub(crate) cache: std::sync::Arc<crate::prompt_files::Cache>,
    pub(crate) scope: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Refusal {
    Unreadable,
    TooLarge,
    NoRoom,
    Unsupported,
    TooManyPictures,
    ModelWithoutPictures,
    SecretContent,
    SecretScanUnavailable,
    NeedsUpdate,
    Gone,
    Other,
}

fn ordinal(raw: &str) -> Option<usize> {
    (raw.len() <= 2 && !raw.starts_with('0') && raw.bytes().all(|b| b.is_ascii_digit()))
        .then(|| raw.parse::<usize>().ok())
        .flatten()
}

/// No engine text ever leaves this function. Even a malformed event with this code
/// is treated as a refusal, never as a generic engine error or as a successful turn.
pub(crate) fn refusal(event: &serde_json::Value, count: usize) -> Option<(Refusal, Option<usize>)> {
    if event["type"] != "error" || event["code"] != "prompt_file_refused" || event["fatal"] != false
    {
        return None;
    }
    let parsed = (|| {
        let raw = event["message"].as_str()?.strip_prefix("file ")?;
        let (pair, rule) = raw.split_once(" refused: prompt_file.")?;
        let (i, n) = pair.split_once('/')?;
        let (i, n) = (ordinal(i)?, ordinal(n)?);
        if n != count || n > 10 || !(1..=n).contains(&i) {
            return None;
        }
        let code = match rule {
            "unreadable" => Refusal::Unreadable,
            "too_large" => Refusal::TooLarge,
            "unsupported" => Refusal::Unsupported,
            "too_many_pictures" => Refusal::TooManyPictures,
            "model_without_pictures" => Refusal::ModelWithoutPictures,
            "secret_content" => Refusal::SecretContent,
            "secret_scan_unavailable" => Refusal::SecretScanUnavailable,
            _ => Refusal::Other,
        };
        Some((code, Some(i - 1)))
    })();
    Some(parsed.unwrap_or((Refusal::Other, None)))
}

pub(crate) fn hex_id(raw: &str, len: usize) -> bool {
    raw.len() == len
        && raw
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn strictly_maps_engine_text_to_closed_codes_and_index() {
        for (rule, code) in [
            ("unreadable", Refusal::Unreadable),
            ("too_large", Refusal::TooLarge),
            ("unsupported", Refusal::Unsupported),
            ("too_many_pictures", Refusal::TooManyPictures),
            ("model_without_pictures", Refusal::ModelWithoutPictures),
            ("secret_content", Refusal::SecretContent),
            ("secret_scan_unavailable", Refusal::SecretScanUnavailable),
            ("/private/name", Refusal::Other),
        ] {
            let event = json!({"type":"error", "code":"prompt_file_refused", "fatal":false,
                "message":format!("file 2/3 refused: prompt_file.{rule}")});
            assert_eq!(refusal(&event, 3), Some((code, Some(1))));
            assert_eq!(refusal(&event, 2), Some((Refusal::Other, None)));
            assert!(!serde_json::to_string(&code).unwrap().contains("private"));
        }
        let bad = json!({"type":"error", "code":"prompt_file_refused", "fatal":false,
            "message":"file 01/1 refused: prompt_file.unreadable"});
        assert_eq!(refusal(&bad, 1), Some((Refusal::Other, None)));
    }
}
