//! Private, process-local authority for byte snapshots attached to prompts.
//!
//! The host supplies scopes and trusted byte snapshots, never paths from the page. Cache files
//! are only a transport to chela; startup cleanup never rebuilds the in-memory authority.

pub use crate::prompt_file_protocol::Refusal;
use crate::prompt_file_protocol::hex_id;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

pub type Scope = str;
pub const MAX_FILE_BYTES: usize = 5 * 1024 * 1024;
pub const MAX_PREVIEW_BYTES: usize = MAX_FILE_BYTES;
pub const MAX_PROMPT_FILES: usize = 10;
pub const MAX_PROMPT_PICTURES: usize = 20;
pub const MAX_PROMPT_PICTURE_BYTES: usize = 15 * 1024 * 1024;
pub const MAX_TEXT_BYTES: usize = 100_000;
const MAX_PIXELS: u64 = 32_000_000;
const MAX_SCOPE_FILES: usize = 100;
const MAX_SCOPE_BYTES: usize = 64 * 1024 * 1024;
const MAX_CACHE_FILES: usize = 512;
const MAX_CACHE_BYTES: usize = 256 * 1024 * 1024;
const ID_LEN: usize = 32;
const FILE_PREFIX: &str = "prompt-";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    pub id: String,
    pub name: String,
    pub name_only: bool,
    pub size: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    pub preview: bool,
}

/// Only this type goes on the signed engine frame, never on the page wire.
#[derive(Clone, Serialize)]
pub struct PromptFile {
    pub path: PathBuf,
    pub sha256: String,
    pub name: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResolveError {
    pub code: Refusal,
    /// Zero-based index in the original prompt file list, when one file is responsible.
    pub ordinal: Option<usize>,
}

pub struct Preview {
    pub mime: &'static str,
    pub bytes: Vec<u8>,
}

#[derive(Clone, Copy)]
pub struct Content {
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub mime: Option<&'static str>,
    pub preview: bool,
    picture: Option<Picture>,
}

impl Content {
    pub fn extension(self) -> Option<&'static str> {
        self.picture.map(Picture::extension)
    }
}

/// Recognize raster signatures even when a file is truncated or has the wrong extension.
/// HEIF/HEIC uses ISO-BMFF; recognize HEIF brands without treating all MP4 or AVIF as HEIC.
pub fn looks_like_picture(bytes: &[u8]) -> bool {
    bytes.starts_with(b"\x89PNG\r\n\x1a\n")
        || bytes.starts_with(b"\xff\xd8")
        || bytes.starts_with(b"GIF87a")
        || bytes.starts_with(b"GIF89a")
        || (bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"))
        || is_heic(bytes)
}

pub fn is_heic(bytes: &[u8]) -> bool {
    if bytes.get(4..8) != Some(b"ftyp") {
        return false;
    }
    let Some(size) = bytes
        .get(..4)
        .and_then(|size| <[u8; 4]>::try_from(size).ok())
    else {
        return false;
    };
    let Some(brands) = bytes.get(8..(u32::from_be_bytes(size) as usize).min(bytes.len())) else {
        return false;
    };
    let is_hevc = |brand: &[u8]| {
        matches!(
            brand,
            b"heic" | b"heix" | b"hevc" | b"hevx" | b"heim" | b"heis" | b"hevm" | b"hevs"
        )
    };
    let brand = brands.get(..4);
    let (compatible, _) = brands.get(8..).unwrap_or_default().as_chunks::<4>();
    brand.is_some_and(is_hevc)
        || compatible.iter().any(|brand| is_hevc(brand))
        || (matches!(brand, Some(b"mif1" | b"msf1"))
            && !compatible
                .iter()
                .any(|brand| matches!(brand, b"avif" | b"avis")))
}

/// Check a snapshot without committing it or minting an id (e.g. before outside confirmation).
pub fn inspect(bytes: &[u8], require_picture: bool) -> Result<Content, Refusal> {
    if bytes.len() > MAX_FILE_BYTES {
        return Err(Refusal::TooLarge);
    }
    if let Some((picture, w, h)) = picture_header(bytes) {
        if w == 0 || h == 0 {
            return Err(Refusal::Unsupported);
        }
        let pixels = u64::from(w) * u64::from(h);
        if pixels > MAX_PIXELS {
            return Err(Refusal::TooLarge);
        }
        Ok(Content {
            width: Some(w),
            height: Some(h),
            mime: Some(picture.mime()),
            preview: true,
            picture: Some(picture),
        })
    } else if require_picture
        || looks_like_picture(bytes)
        || bytes.is_empty()
        || bytes.contains(&0)
        || std::str::from_utf8(bytes).is_err()
    {
        Err(Refusal::Unsupported)
    } else if bytes.len() > MAX_TEXT_BYTES {
        Err(Refusal::TooLarge)
    } else {
        Ok(Content {
            width: None,
            height: None,
            mime: None,
            preview: false,
            picture: None,
        })
    }
}

struct Entry {
    // None means revoked, with deletion to retry; it still counts toward the physical cache cap.
    scope: Option<String>,
    attachment: Attachment,
    file: PromptFile,
    mime: Option<&'static str>,
    #[cfg(unix)]
    identity: (u64, u64),
}

pub struct Cache {
    root: PathBuf,
    entries: Mutex<BTreeMap<String, Entry>>,
}

impl Cache {
    /// Only the profile-lock owner may initialize this dedicated directory. Nothing on disk is
    /// re-adopted; startup deletes only plain files of exactly the names this cache generates.
    pub fn new(root: impl AsRef<Path>) -> Result<Self, Refusal> {
        let root = prepare_root(root.as_ref()).map_err(|_| Refusal::Unreadable)?;
        sweep(&root).map_err(|_| Refusal::Unreadable)?;
        Ok(Self {
            root,
            entries: Mutex::new(BTreeMap::new()),
        })
    }

    fn entries(&self) -> MutexGuard<'_, BTreeMap<String, Entry>> {
        self.entries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    pub fn add(
        &self,
        scope: &Scope,
        name: &str,
        bytes: &[u8],
        require_picture: bool,
    ) -> Result<Attachment, Refusal> {
        if name.is_empty()
            || name.len() > 512
            || name.trim().is_empty()
            || name.contains(['/', '\\', '\u{2028}', '\u{2029}'])
            || matches!(name, "." | "..")
            || crate::folder::spoofable(name)
        {
            return Err(Refusal::Unsupported);
        }
        let content = inspect(bytes, require_picture)?;
        let mut entries = self.entries();
        entries.retain(|_, entry| entry.scope.is_some() || !unlink(&entry.file.path));
        let (n, used) = usage(
            entries
                .values()
                .filter(|e| e.scope.as_deref() == Some(scope)),
        );
        let (total, total_used) = usage(entries.values());
        if n >= MAX_SCOPE_FILES
            || used + bytes.len() > MAX_SCOPE_BYTES
            || total >= MAX_CACHE_FILES
            || total_used + bytes.len() > MAX_CACHE_BYTES
        {
            return Err(Refusal::NoRoom);
        }
        let extension = content.picture.map_or("txt", Picture::extension);
        let mut random = [0; ID_LEN / 2];
        getrandom::fill(&mut random).map_err(|_| Refusal::Unreadable)?;
        let id = hex(&random);
        let path = self.root.join(format!("{FILE_PREFIX}{id}.{extension}"));
        if entries.contains_key(&id) {
            return Err(Refusal::Unreadable);
        }
        let mut file = create_private(&path).map_err(|_| Refusal::Unreadable)?;
        #[cfg(unix)]
        let identity = match file.metadata() {
            Ok(metadata) => {
                use std::os::unix::fs::MetadataExt;
                (metadata.dev(), metadata.ino())
            }
            Err(_) => {
                unlink(&path);
                return Err(Refusal::Unreadable);
            }
        };
        let attachment = Attachment {
            id: id.clone(),
            name: name.to_owned(),
            name_only: false,
            size: bytes.len(),
            width: content.width,
            height: content.height,
            preview: content.preview,
        };
        let mut entry = Entry {
            scope: Some(scope.to_owned()),
            attachment: attachment.clone(),
            mime: content.mime,
            file: PromptFile {
                path,
                sha256: hex(&Sha256::digest(bytes)),
                name: name.to_owned(),
            },
            #[cfg(unix)]
            identity,
        };
        // The private, exclusive file is unreachable by any id until the complete write succeeds.
        let written = file.write_all(bytes).and_then(|_| file.sync_all());
        drop(file);
        if written.is_err() {
            entry.scope = None;
            if !unlink(&entry.file.path) {
                entries.insert(id, entry);
            }
            return Err(Refusal::Unreadable);
        }
        entries.insert(id, entry);
        Ok(attachment)
    }

    pub fn remove(&self, scope: &Scope, id: &str) -> Result<(), Refusal> {
        let mut entries = self.entries();
        let entry = entries
            .get_mut(id)
            .filter(|e| e.scope.as_deref() == Some(scope))
            .ok_or(Refusal::Gone)?;
        entry.scope = None;
        if !unlink(&entry.file.path) {
            return Err(Refusal::Unreadable);
        }
        entries.remove(id);
        Ok(())
    }

    pub fn drop_scope(&self, scope: &Scope) {
        self.entries().retain(|_, entry| {
            if entry.scope.as_deref() == Some(scope) {
                entry.scope = None;
            }
            entry.scope.is_some() || !unlink(&entry.file.path)
        });
    }

    /// Move authority atomically. File paths (including ones already resolved) do not change.
    pub fn transfer(&self, from: &Scope, to: &Scope) -> Result<(), Refusal> {
        if from == to {
            return Ok(());
        }
        let mut entries = self.entries();
        let (n, bytes) =
            usage(entries.values().filter(
                |e| matches!(e.scope.as_deref(), Some(scope) if scope == from || scope == to),
            ));
        if n > MAX_SCOPE_FILES || bytes > MAX_SCOPE_BYTES {
            return Err(Refusal::TooLarge);
        }
        for entry in entries
            .values_mut()
            .filter(|e| e.scope.as_deref() == Some(from))
        {
            entry.scope = Some(to.to_owned());
        }
        Ok(())
    }

    /// Ids are random capabilities for the authenticated preview route. Only validated, small
    /// pictures qualify, and a revoked snapshot or substituted cache file yields no response.
    pub fn preview(&self, id: &str) -> Option<Preview> {
        let entries = self.entries();
        let entry = entries
            .get(id)
            .filter(|e| e.scope.is_some() && e.attachment.preview)?;
        let mut bytes = Vec::with_capacity(entry.attachment.size);
        open_entry(entry)
            .ok()?
            .take((MAX_PREVIEW_BYTES + 1) as u64)
            .read_to_end(&mut bytes)
            .ok()?;
        if bytes.len() != entry.attachment.size || hex(&Sha256::digest(&bytes)) != entry.file.sha256
        {
            return None;
        }
        Some(Preview {
            mime: entry.mime?,
            bytes,
        })
    }

    /// Order is the page's list order. Resolution is all-or-nothing and exposes no foreign path.
    /// `None` means model support is unknown, so let chela decide.
    pub fn resolve(
        &self,
        scope: &Scope,
        ids: &[String],
        pictures: Option<bool>,
    ) -> Result<Vec<PromptFile>, ResolveError> {
        if ids.len() > MAX_PROMPT_FILES {
            return Err(ResolveError {
                code: Refusal::TooLarge,
                ordinal: None,
            });
        }
        let entries = self.entries();
        let mut result = Vec::with_capacity(ids.len());
        let mut picture_count = 0;
        let mut picture_bytes = 0;
        for (i, id) in ids.iter().enumerate() {
            let err = |code| ResolveError {
                code,
                ordinal: Some(i),
            };
            if !hex_id(id, ID_LEN) || ids[..i].contains(id) {
                return Err(err(Refusal::Gone));
            }
            let entry = entries
                .get(id)
                .filter(|e| e.scope.as_deref() == Some(scope))
                .ok_or_else(|| err(Refusal::Gone))?;
            if entry.mime.is_some() {
                if pictures == Some(false) {
                    return Err(err(Refusal::ModelWithoutPictures));
                }
                picture_count += 1;
                picture_bytes += entry.attachment.size;
                if picture_count > MAX_PROMPT_PICTURES {
                    return Err(err(Refusal::TooManyPictures));
                }
                if picture_bytes > MAX_PROMPT_PICTURE_BYTES {
                    return Err(err(Refusal::TooLarge));
                }
            }
            open_entry(entry).map_err(|_| err(Refusal::Gone))?;
            result.push(entry.file.clone());
        }
        Ok(result)
    }
}

impl Drop for Cache {
    fn drop(&mut self) {
        for entry in self.entries().values() {
            unlink(&entry.file.path);
        }
    }
}

fn usage<'a>(entries: impl Iterator<Item = &'a Entry>) -> (usize, usize) {
    entries.fold((0, 0), |(count, bytes), entry| {
        (count + 1, bytes + entry.attachment.size)
    })
}

fn hex(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 16] = b"0123456789abcdef";
    let mut text = String::with_capacity(2 * bytes.len());
    for &b in bytes {
        text.push(char::from(ALPHABET[usize::from(b >> 4)]));
        text.push(char::from(ALPHABET[usize::from(b & 0xf)]));
    }
    text
}

fn unlink(path: &Path) -> bool {
    match fs::remove_file(path) {
        Ok(()) => true,
        Err(err) => err.kind() == io::ErrorKind::NotFound,
    }
}

fn sweep(root: &Path) -> io::Result<()> {
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let name = entry.file_name();
        let allowed = name
            .to_str()
            .and_then(|s| s.strip_prefix(FILE_PREFIX))
            .and_then(|s| s.split_once('.'))
            .is_some_and(|(id, ext)| {
                hex_id(id, ID_LEN) && matches!(ext, "png" | "jpg" | "gif" | "webp" | "txt")
            });
        if allowed && entry.file_type()?.is_file() && !unlink(&entry.path()) {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
    }
    Ok(())
}

#[cfg(unix)]
fn prepare_root(root: &Path) -> io::Result<PathBuf> {
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
    if !root.is_absolute() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let name = root.file_name().ok_or(io::ErrorKind::InvalidInput)?;
    let parent = root.parent().ok_or(io::ErrorKind::InvalidInput)?;
    fs::create_dir_all(parent)?;
    let root = fs::canonicalize(parent)?.join(name);
    if root.to_str().is_none() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    match fs::DirBuilder::new().mode(0o700).create(&root) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(e),
    }
    // The host supplies the dedicated root under its own profile directory. Do not follow a
    // symlink at the root itself, and set the mode on the opened descriptor.
    let dir = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
        .open(&root)?;
    dir.set_permissions(fs::Permissions::from_mode(0o700))?;
    Ok(root)
}

#[cfg(not(unix))]
fn prepare_root(_: &Path) -> io::Result<PathBuf> {
    Err(io::ErrorKind::Unsupported.into())
}

#[cfg(unix)]
fn create_private(path: &Path) -> io::Result<File> {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)?;
    if let Err(err) = file.set_permissions(fs::Permissions::from_mode(0o600)) {
        unlink(path);
        return Err(err);
    }
    Ok(file)
}

#[cfg(not(unix))]
fn create_private(_: &Path) -> io::Result<File> {
    Err(io::ErrorKind::Unsupported.into())
}

#[cfg(unix)]
fn open_entry(entry: &Entry) -> io::Result<File> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    let path = &entry.file.path;
    if !fs::symlink_metadata(path)?.is_file() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file()
        || metadata.len() != entry.attachment.size as u64
        || (metadata.dev(), metadata.ino()) != entry.identity
        || metadata.nlink() != 1
        || metadata.mode() & 0o077 != 0
    {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(file)
}

#[cfg(not(unix))]
fn open_entry(_: &Entry) -> io::Result<File> {
    Err(io::ErrorKind::Unsupported.into())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Picture {
    Png,
    Jpeg,
    Webp,
    Gif,
}

impl Picture {
    fn extension(self) -> &'static str {
        match self {
            Self::Png => "png",
            Self::Jpeg => "jpg",
            Self::Webp => "webp",
            Self::Gif => "gif",
        }
    }

    fn mime(self) -> &'static str {
        match self {
            Self::Png => "image/png",
            Self::Jpeg => "image/jpeg",
            Self::Webp => "image/webp",
            Self::Gif => "image/gif",
        }
    }
}

fn le24(bytes: &[u8]) -> u32 {
    u32::from_le_bytes([bytes[0], bytes[1], bytes[2], 0])
}

/// Only the framing and dimensions are inspected. This is not a decoder: no pixel buffers,
/// metadata decompression or attacker-controlled allocations. The caller bounds input bytes.
fn picture_header(bytes: &[u8]) -> Option<(Picture, u32, u32)> {
    if let Some(png) = bytes.strip_prefix(b"\x89PNG\r\n\x1a\n") {
        let (w, h) = png_dimensions(png)?;
        Some((Picture::Png, w, h))
    } else if let Some(jpeg) = bytes.strip_prefix(b"\xff\xd8") {
        let (w, h) = jpeg_dimensions(jpeg)?;
        Some((Picture::Jpeg, w, h))
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        let (w, h) = webp_dimensions(bytes)?;
        Some((Picture::Webp, w, h))
    } else if let Some(gif) = bytes
        .strip_prefix(b"GIF87a")
        .or_else(|| bytes.strip_prefix(b"GIF89a"))
    {
        let (w, h) = gif_dimensions(gif)?;
        Some((Picture::Gif, w, h))
    } else {
        None
    }
}

fn gif_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    let screen = bytes.get(..7)?;
    let half = |b: &[u8]| u32::from(u16::from_le_bytes([b[0], b[1]]));
    let (w, h) = (half(&screen[..2]), half(&screen[2..4]));
    let color_table = |flags: u8| {
        if flags & 0x80 != 0 {
            3 << (usize::from(flags & 7) + 1)
        } else {
            0
        }
    };
    let mut blocks = bytes.get((7 + color_table(screen[4]))..)?;
    let mut frames = 0;
    loop {
        let (&tag, mut tail) = blocks.split_first()?;
        match tag {
            0x3b => return (frames != 0 && tail.is_empty()).then_some((w, h)),
            0x21 => {
                tail = tail.get(1..)?;
            } // extension label
            0x2c => {
                let head = tail.get(..9)?;
                let (x, y) = (half(&head[..2]), half(&head[2..4]));
                let (fw, fh) = (half(&head[4..6]), half(&head[6..8]));
                if fw == 0 || fh == 0 || x + fw > w || y + fh > h {
                    return None;
                }
                frames += 1;
                if frames > 256 || u64::from(w) * u64::from(h) * frames > 128 * 1024 * 1024 {
                    return None;
                }
                tail = tail.get((9 + color_table(head[8]))..)?;
                if !matches!(tail.first(), Some(2..=8)) || *tail.get(1)? == 0 {
                    return None;
                }
                tail = tail.get(1..)?; // LZW code size, then nonempty data sub-blocks
            }
            _ => return None,
        }
        loop {
            let (&len, next) = tail.split_first()?;
            tail = next.get(usize::from(len)..)?;
            if len == 0 {
                break;
            }
        }
        blocks = tail;
    }
}

fn png_dimensions(mut chunks: &[u8]) -> Option<(u32, u32)> {
    if chunks.get(..8)? != b"\0\0\0\rIHDR" {
        return None;
    }
    let ihdr = chunks.get(8..21)?;
    let w = u32::from_be_bytes(ihdr[..4].try_into().ok()?);
    let h = u32::from_be_bytes(ihdr[4..8].try_into().ok()?);
    let depth = ihdr[8];
    let valid_depth = match ihdr[9] {
        0 => matches!(depth, 1 | 2 | 4 | 8 | 16),
        2 | 4 | 6 => matches!(depth, 8 | 16),
        3 => matches!(depth, 1 | 2 | 4 | 8),
        _ => false,
    };
    if !valid_depth || ihdr[10] != 0 || ihdr[11] != 0 || ihdr[12] > 1 {
        return None;
    }
    chunks = chunks.get(25..)?; // length, type, IHDR, CRC
    let mut data = false;
    while let Some(header) = chunks.get(..8) {
        let len = u32::from_be_bytes(header[..4].try_into().ok()?) as usize;
        chunks = chunks.get(len.checked_add(12)?..)?; // include type and CRC
        match &header[4..8] {
            b"IHDR" | b"acTL" | b"fcTL" | b"fdAT" => return None,
            b"IDAT" => data |= len > 0,
            b"IEND" => return (data && len == 0 && chunks.is_empty()).then_some((w, h)),
            _ => {}
        }
    }
    None
}

fn jpeg_dimensions(mut bytes: &[u8]) -> Option<(u32, u32)> {
    if !bytes.ends_with(b"\xff\xd9") {
        return None;
    }
    let mut dimensions = None;
    let mut had_scan = false;
    loop {
        bytes = bytes.strip_prefix(b"\xff")?;
        while let Some(rest) = bytes.strip_prefix(b"\xff") {
            bytes = rest; // marker fill bytes
        }
        let (&marker, after_marker) = bytes.split_first()?;
        if marker == 0xd9 {
            return if had_scan && after_marker.is_empty() {
                dimensions
            } else {
                None
            };
        }
        if matches!(marker, 0x00 | 0x01 | 0xd0..=0xd8) {
            return None;
        }
        let len = usize::from(u16::from_be_bytes(after_marker.get(..2)?.try_into().ok()?));
        let segment = after_marker.get(2..len)?;
        bytes = after_marker.get(len..)?;
        match marker {
            // Baseline, extended sequential and progressive Huffman JPEG.
            0xc0..=0xc2 => {
                let prefix = segment.get(..6)?;
                let components = usize::from(prefix[5]);
                if dimensions.is_some()
                    || prefix[0] != 8
                    || !matches!(components, 1 | 3 | 4)
                    || segment.len() != 6 + 3 * components
                {
                    return None;
                }
                let h = u32::from(u16::from_be_bytes(prefix[1..3].try_into().ok()?));
                let w = u32::from(u16::from_be_bytes(prefix[3..5].try_into().ok()?));
                dimensions = Some((w, h));
            }
            0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf | 0xdc => return None,
            0xda => {
                let components = usize::from(*segment.first()?);
                if dimensions.is_none()
                    || !(1..=4).contains(&components)
                    || segment.len() != 4 + 2 * components
                {
                    return None;
                }
                had_scan = true;
                // Skip entropy bytes, escaped 0xff and restart markers; return to the framing
                // loop for every other marker so a later SOF cannot override the dimensions.
                let mut saw_data = false;
                loop {
                    let at = bytes.iter().position(|&b| b == 0xff)?;
                    saw_data |= at != 0;
                    bytes = &bytes[at..];
                    let marker_at = bytes.iter().position(|&b| b != 0xff)?;
                    match bytes[marker_at] {
                        0x00 => saw_data = true,
                        0xd0..=0xd7 => {}
                        _ => break,
                    }
                    bytes = &bytes[marker_at + 1..];
                }
                if !saw_data {
                    return None;
                }
            }
            _ => {}
        }
    }
}

fn webp_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    let len = u32::from_le_bytes(bytes.get(4..8)?.try_into().ok()?) as usize;
    if len.checked_add(8)? != bytes.len() {
        return None;
    }
    let mut chunks = bytes.get(12..)?;
    let mut canvas = None;
    let mut image = None;
    let mut first = true;
    while !chunks.is_empty() {
        let head = chunks.get(..8)?;
        let size = u32::from_le_bytes(head[4..8].try_into().ok()?) as usize;
        let padded = size.checked_add(size % 2)?;
        let payload = chunks.get(8..padded.checked_add(8)?)?;
        if size != padded && payload[size] != 0 {
            return None;
        }
        let data = &payload[..size];
        chunks = chunks.get((padded + 8)..)?;
        match &head[..4] {
            b"VP8X" => {
                if !first || data.len() != 10 || data[0] & 0xc3 != 0 || data[1..4] != [0; 3] {
                    return None;
                }
                canvas = Some((1 + le24(&data[4..7]), 1 + le24(&data[7..10])));
            }
            b"VP8 " | b"VP8L" => {
                if image.is_some() || (!first && canvas.is_none()) {
                    return None;
                }
                image = Some(if &head[..4] == b"VP8 " {
                    let prefix = data.get(..10)?;
                    if prefix[0] & 1 != 0 || prefix[3..6] != [0x9d, 0x01, 0x2a] {
                        return None;
                    }
                    let w = u32::from(u16::from_le_bytes(prefix[6..8].try_into().ok()?) & 0x3fff);
                    let h = u32::from(u16::from_le_bytes(prefix[8..10].try_into().ok()?) & 0x3fff);
                    (w, h)
                } else {
                    if *data.first()? != 0x2f {
                        return None;
                    }
                    let dims = u32::from_le_bytes(data.get(1..5)?.try_into().ok()?);
                    if dims >> 29 != 0 {
                        return None;
                    }
                    (1 + (dims & 0x3fff), 1 + ((dims >> 14) & 0x3fff))
                });
            }
            b"ANIM" | b"ANMF" => return None,
            _ if canvas.is_some() => {}
            _ => return None,
        }
        first = false;
    }
    let image = image?;
    canvas.is_none_or(|canvas| canvas == image).then_some(image)
}

#[cfg(test)]
mod tests {
    use super::*;

    // One pixel GIF89a, including an actual LZW payload.
    const GIF: &[u8] = b"GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff\x2c\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02\x44\x01\x00\x3b";

    fn png_header(width: u32, height: u32, padding: usize) -> Vec<u8> {
        // Framing fixture: the parser neither decompresses payloads nor verifies their CRC.
        let mut data = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
        data.extend(width.to_be_bytes());
        data.extend(height.to_be_bytes());
        data.extend([8, 2, 0, 0, 0, 0, 0, 0, 0]);
        if padding > 0 {
            data.extend((padding as u32).to_be_bytes());
            data.extend(b"tEXt");
            data.resize(data.len() + padding + 4, 0);
        }
        data.extend(b"\0\0\0\x01IDATx\0\0\0\0\0\0\0\0IEND\0\0\0\0");
        data
    }

    #[test]
    fn sniffs_raster_formats_by_content_and_rejects_truncated_framing() {
        let jpeg = b"\xff\xd8\xff\xc0\0\x0b\x08\0\x01\0\x02\x01\x01\x11\0\xff\xda\0\x08\x01\x01\0\0\x3f\0\x01\xff\xd9";
        let webp = b"RIFF\x12\0\0\0WEBPVP8L\x05\0\0\0\x2f\x02\0\0\0\0";
        let png = png_header(4, 1, 0);
        for (bytes, mime, w) in [
            (png.as_slice(), "image/png", 4),
            (jpeg.as_slice(), "image/jpeg", 2),
            (webp.as_slice(), "image/webp", 3),
            (GIF, "image/gif", 1),
        ] {
            let content = inspect(bytes, true).unwrap();
            assert_eq!(
                (content.mime, content.width, content.height),
                (Some(mime), Some(w), Some(1))
            );
            assert!(content.preview);
            for n in 0..bytes.len() {
                assert_eq!(inspect(&bytes[..n], true).err(), Some(Refusal::Unsupported));
            }
        }
        for bytes in [
            b"<svg></svg>".as_slice(),
            b"\0\0\xff",
            b"GIF89a",
            b"%PDF-1.7",
        ] {
            assert_eq!(inspect(bytes, true).err(), Some(Refusal::Unsupported));
        }
    }

    #[test]
    fn checks_shared_picture_and_preview_limits() {
        let padded = png_header(1, 1, MAX_FILE_BYTES - png_header(1, 1, 0).len() - 12);
        assert_eq!(padded.len(), MAX_FILE_BYTES);
        assert!(inspect(&padded, true).unwrap().preview);
        assert!(inspect(&png_header(8000, 4000, 0), true).unwrap().preview);
        assert!(inspect(&png_header(10000, 1, 0), true).unwrap().preview);
        for (w, h) in [(8000, 4001), (u32::MAX, u32::MAX)] {
            assert_eq!(
                inspect(&png_header(w, h, 0), true).err(),
                Some(Refusal::TooLarge)
            );
        }
        assert_eq!(
            inspect(&png_header(1, 0, 0), true).err(),
            Some(Refusal::Unsupported)
        );
        assert_eq!(
            inspect(&vec![0; MAX_FILE_BYTES + 1], true).err(),
            Some(Refusal::TooLarge)
        );
        assert_eq!(inspect(b"one line\n", false).unwrap().mime, None);
        assert_eq!(
            inspect(&vec![b'a'; MAX_TEXT_BYTES + 1], false).err(),
            Some(Refusal::TooLarge)
        );
        assert_eq!(inspect(b"GIF89a", false).err(), Some(Refusal::Unsupported));
    }

    #[cfg(unix)]
    #[test]
    fn scope_transfer_resolve_revoke_and_snapshot_integrity() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("files");
        let cache = Cache::new(&root).unwrap();
        let mut supplied = GIF.to_vec();
        let image = cache
            .add("draft:d", "visible.gif", &supplied, true)
            .unwrap();
        supplied.fill(0);
        let text = cache.add("draft:d", "note.txt", b"abc", false).unwrap();
        let ids = [text.id.clone(), image.id.clone()];
        assert_eq!(cache.preview(&image.id).unwrap().bytes, GIF);
        assert!(cache.preview(&text.id).is_none());
        let failure = |code, ordinal| {
            Some(ResolveError {
                code,
                ordinal: Some(ordinal),
            })
        };
        assert_eq!(
            cache.resolve("task:1", &ids, None).err(),
            failure(Refusal::Gone, 0)
        );
        assert_eq!(
            cache.resolve("draft:d", &ids, Some(false)).err(),
            failure(Refusal::ModelWithoutPictures, 1)
        );
        assert_eq!(cache.remove("task:1", &image.id), Err(Refusal::Gone));
        cache.transfer("draft:d", "task:1").unwrap();
        assert_eq!(
            cache.resolve("draft:d", &ids, None).err(),
            failure(Refusal::Gone, 0)
        );
        assert_eq!(
            cache
                .resolve("task:1", &[text.id.clone(), text.id.clone()], None)
                .err(),
            failure(Refusal::Gone, 1)
        );
        let files = cache.resolve("task:1", &ids, None).unwrap();
        assert_eq!(fs::read(&files[1].path).unwrap(), GIF);
        let json = serde_json::to_value(&files[0]).unwrap();
        assert_eq!(json.as_object().unwrap().len(), 3);
        assert_eq!(json["name"], "note.txt");
        assert_eq!(
            json["sha256"],
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert!(
            files[1]
                .path
                .file_name()
                .unwrap()
                .to_str()
                .unwrap()
                .ends_with(".gif")
        );
        assert_eq!(
            fs::metadata(&root).unwrap().permissions().mode() & 0o777,
            0o700
        );
        assert_eq!(
            fs::metadata(&files[1].path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        fs::write(&files[1].path, &supplied).unwrap();
        assert!(cache.preview(&image.id).is_none());
        cache.drop_scope("task:1");
        assert!(files.iter().all(|f| !f.path.exists()));
        assert_eq!(
            cache.resolve("task:1", &ids, None).err(),
            failure(Refusal::Gone, 0)
        );
    }

    #[cfg(unix)]
    #[test]
    fn startup_whitelists_names_without_following_links() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("files");
        fs::create_dir(&root).unwrap();
        let allowed = root.join(format!("prompt-{}.gif", "1".repeat(ID_LEN)));
        let unknown = root.join(format!("prompt-{}.json", "2".repeat(ID_LEN)));
        let almost = root.join(format!("prompt-{}.jpg", "A".repeat(ID_LEN)));
        let link = root.join(format!("prompt-{}.png", "3".repeat(ID_LEN)));
        let nested = root.join(format!("prompt-{}.txt", "4".repeat(ID_LEN)));
        for path in [&allowed, &unknown, &almost] {
            fs::write(path, b"unused").unwrap();
        }
        fs::create_dir(&nested).unwrap();
        symlink(&unknown, &link).unwrap();
        let alias = tmp.path().join("alias");
        symlink(&root, &alias).unwrap();
        assert_eq!(Cache::new(alias).err(), Some(Refusal::Unreadable));
        assert!(allowed.exists());
        let cache = Cache::new(&root).unwrap();
        assert!(!allowed.exists());
        assert!(unknown.exists() && almost.exists() && link.is_symlink() && nested.is_dir());
        assert!(cache.preview(&"1".repeat(ID_LEN)).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn prompt_limits_and_scope_limits_are_independent() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = Cache::new(tmp.path().join("files")).unwrap();
        let padded = png_header(1, 1, MAX_FILE_BYTES - png_header(1, 1, 0).len() - 12);
        assert_eq!(padded.len(), MAX_FILE_BYTES);
        let ids: Vec<_> = (0..4)
            .map(|_| cache.add("a", "image", &padded, true).unwrap().id)
            .collect();
        assert_eq!(cache.preview(&ids[0]).unwrap().bytes.len(), MAX_FILE_BYTES);
        assert!(cache.resolve("a", &ids[..3], None).is_ok());
        assert_eq!(
            cache.resolve("a", &ids, None).err(),
            Some(ResolveError {
                code: Refusal::TooLarge,
                ordinal: Some(3),
            })
        );
        let over_count = vec![ids[0].clone(); MAX_PROMPT_FILES + 1];
        assert_eq!(
            cache.resolve("a", &over_count, None).err(),
            Some(ResolveError {
                code: Refusal::TooLarge,
                ordinal: None,
            })
        );
        for _ in ids.len()..MAX_SCOPE_FILES {
            cache.add("a", "line", b"x", false).unwrap();
        }
        assert_eq!(
            cache.add("a", "image", &padded, true).err(),
            Some(Refusal::NoRoom)
        );
        let other = cache.add("b", "line", b"x", false).unwrap();
        assert_eq!(cache.transfer("b", "a"), Err(Refusal::TooLarge));
        assert!(cache.resolve("b", &[other.id], None).is_ok());
        cache.remove("a", &ids[0]).unwrap();
        assert!(cache.add("a", "image", &padded, true).is_ok());
        assert!(cache.resolve("a", &ids[1..], None).is_ok());
    }
}
