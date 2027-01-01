//! One test per boundary case of #483 (B1-B22). No sleeps: order comes from explicit `closed_at` values.
use super::*;

#[test]
fn terminal_import_is_continuable_and_rechecks_kept_and_open_engine_files() {
    use crate::chat_sources::{ItemOutcome, ReadChat};
    let (tmp, store) = store();
    let cwd = std::fs::canonicalize(tmp.path()).unwrap();
    let cwd = cwd.to_str().unwrap();
    let mut state = State::new();
    let chat = |session: &str| ReadChat {
        engine: engine::Engine::new(session, cwd).unwrap(),
        title: Some("A Terminal chat".into()),
        messages: vec![
            message(Role::User, "Question"),
            message(Role::Assistant, "Reply"),
        ],
        truncated: true,
        cut: true,
    };
    let kept = save_terminal(&store, &mut state, chat("terminal-session"), 100)
        .ok()
        .unwrap();
    let wire = serde_json::to_string(&kept).unwrap();
    assert!(
        !wire.contains("terminal-session") && !wire.contains(cwd) && !wire.contains("Question")
    );
    assert!(kept.cut && kept.truncated);
    let saved = store.get(&kept.id).ok().unwrap();
    assert!(saved.source == Source::Closed && saved.origin.is_none());
    assert_eq!(saved.messages.len(), 2);
    assert!(store.continuable(&kept.id).is_some());
    assert_eq!(
        save_terminal(&store, &mut state, chat("terminal-session"), 101).err(),
        Some(ItemOutcome::AlreadyImported)
    );

    let open = id(42);
    std::fs::File::create(store.open_path(&open)).unwrap();
    store
        .keep_engine(&open, &chat("open-session").engine)
        .unwrap();
    assert_eq!(
        save_terminal(&store, &mut state, chat("open-session"), 102).err(),
        Some(ItemOutcome::AlreadyImported)
    );

    store.remove(&mut state, &kept.id).unwrap();
    assert!(save_terminal(&store, &mut state, chat("terminal-session"), 103).is_ok());
}

#[cfg(unix)]
#[test]
fn terminal_import_evicted_at_the_limit_is_not_saved() {
    use crate::chat_sources::{ItemOutcome, ReadChat};
    let (tmp, store) = store();
    let cwd = std::fs::canonicalize(tmp.path()).unwrap();
    let mut state = State::new();
    let cap = CLOSED_LIMIT as u32;
    for n in 1..=cap {
        store
            .put(&mut state, &closed(n, 200 + i64::from(n)))
            .unwrap();
    }
    let before = ids(&store.list(&mut state).unwrap());
    let files = names(&store.dir());
    let chat = ReadChat {
        engine: engine::Engine::new("terminal-session", cwd.to_str().unwrap()).unwrap(),
        title: None,
        messages: vec![message(Role::User, "Question")],
        truncated: false,
        cut: true,
    };
    assert_eq!(
        save_terminal_with(&store, &mut state, chat, 100, id(cap + 1), Store::put).err(),
        Some(ItemOutcome::Failed)
    );
    assert_eq!(names(&store.dir()), files);
    assert_eq!(ids(&store.list(&mut state).unwrap()), before);
    for n in 1..=cap {
        let entry = closed(n, 200 + i64::from(n));
        assert!(std::fs::read(store.path(&entry.id)).unwrap() == encode(&entry).unwrap());
    }
}

#[test]
fn terminal_import_stamps_keep_picker_order_and_are_clamped() {
    let now = 1_000_000;
    let stamp = 999_000;
    assert_eq!(
        [0, 1, 2].map(|index| import_closed_at(now, Some(stamp), index)),
        [stamp, stamp - 1, stamp - 2]
    );
    assert_eq!(import_closed_at(now, None, 1), now - 1);
    assert_eq!(import_closed_at(now, Some(now + 1), 2), now - 2);
    assert_eq!(import_closed_at(now, Some(now - 300_001), 2), now - 300_002);
    assert_eq!(import_closed_at(1, Some(-1), 2), 0);
}

#[cfg(unix)]
pub(crate) fn open_terminal_chat(store: &Store, session: &str, cwd: &str) {
    let id = id(42);
    std::fs::File::create(store.open_path(&id)).unwrap();
    store
        .keep_engine(&id, &engine::Engine::new(session, cwd).unwrap())
        .unwrap();
}

/// Exercises the real store writes with a fixed destination for the engine failure, or
/// an injected write error at the chat's existing staged-write seam.
#[cfg(unix)]
pub(crate) fn fail_terminal_write(
    store: &Store,
    state: &mut State,
    chat: crate::chat_sources::ReadChat,
    engine_fails: bool,
) -> Result<Summary, crate::chat_sources::ItemOutcome> {
    let id = id(43);
    if engine_fails {
        std::fs::create_dir_all(store.engine_path(&id)).unwrap();
    }
    let mut tried_chat_write = false;
    let result = save_terminal_with(store, state, chat, 100, id, |store, state, entry| {
        assert!(
            !engine_fails,
            "must not try writing the chat after an engine failure"
        );
        assert!(
            store.engine(&entry.id).is_some(),
            "engine was written before the chat"
        );
        store.put_with(
            state,
            entry,
            |_, _| {
                tried_chat_write = true;
                Err(io::Error::other("injected chat write failure"))
            },
            std::fs::File::sync_all,
            |_, _| panic!("failed chat write must not reach rename"),
        )
    });
    assert_eq!(tried_chat_write, !engine_fails);
    result
}

const SENTINEL: &str = "SENTINEL-ก-𝔘";

fn id(n: u32) -> String {
    format!("{n:032x}")
}

fn message(role: Role, text: &str) -> StoredMessage {
    StoredMessage {
        role,
        text: text.to_owned(),
        incomplete: false,
        prompt_status: None,
        note: None,
    }
}

fn closed(n: u32, closed_at: i64) -> Entry {
    Entry {
        version: 1,
        id: id(n),
        source: Source::Closed,
        number: n.min(99),
        name: None,
        folder: Some("~/proj".to_owned()),
        closed_at,
        truncated: false,
        too_long: false,
        messages: vec![message(Role::User, "hi"), message(Role::Assistant, "hello")],
        origin: None,
        recovered: false,
    }
}

/// A store in a fresh temp folder; the folder is the data folder (`<tmp>/data`).
fn store() -> (tempfile::TempDir, Store) {
    let tmp = tempfile::tempdir().unwrap();
    let store = Store::new(tmp.path().join("data"));
    (tmp, store)
}

fn ids(listing: &Listing) -> Vec<String> {
    listing.entries.iter().map(|e| e.id.clone()).collect()
}

#[cfg(unix)]
fn mode(path: &Path) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path).unwrap().permissions().mode() & 0o777
}

fn names(dir: &Path) -> Vec<String> {
    let mut out: Vec<String> = std::fs::read_dir(dir)
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    out.sort();
    out
}

fn is_root() -> bool {
    #[cfg(unix)]
    {
        unsafe { libc::geteuid() == 0 }
    }
    #[cfg(not(unix))]
    {
        false
    }
}

/// B1
#[cfg(unix)]
#[test]
fn first_put_creates_owner_only_folder_and_file() {
    let (_tmp, store) = store();
    let mut st = State::new();
    assert_eq!(store.list(&mut st).unwrap().entries.len(), 0);
    assert!(!store.dir().exists(), "a list creates nothing");
    store.put(&mut st, &closed(1, 10)).unwrap();
    assert_eq!(mode(&store.dir()), 0o700);
    assert_eq!(mode(&store.path(&id(1))), 0o600);
    let listing = store.list(&mut st).unwrap();
    assert_eq!(ids(&listing), [id(1)]);
}

/// B2
#[cfg(unix)]
#[test]
fn write_repairs_loose_modes() {
    use std::os::unix::fs::PermissionsExt;
    let (_tmp, store) = store();
    let mut st = State::new();
    store.put(&mut st, &closed(1, 10)).unwrap();
    std::fs::set_permissions(store.dir(), std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::set_permissions(store.path(&id(1)), std::fs::Permissions::from_mode(0o644)).unwrap();
    store.put(&mut st, &closed(1, 11)).unwrap();
    assert_eq!(mode(&store.dir()), 0o700);
    assert_eq!(mode(&store.path(&id(1))), 0o600);
}

/// B3
#[test]
fn failed_write_keeps_old_file_and_no_temp() {
    let (_tmp, store) = store();
    let mut st = State::new();
    store.put(&mut st, &closed(1, 10)).unwrap();
    let before = std::fs::read(store.path(&id(1))).unwrap();
    let newer = closed(1, 99);
    let fail = || io::Error::other("injected");
    let r = store.put_with(
        &mut st,
        &newer,
        |_, _| Err(fail()),
        |_| Ok(()),
        |s, p| s.persist(p).map(drop).map_err(|f| f.file),
    );
    assert_eq!(r, Err(HistoryError::NotSaved));
    let r = store.put_with(
        &mut st,
        &newer,
        io::Write::write_all,
        |_| Err(fail()),
        |s, p| s.persist(p).map(drop).map_err(|f| f.file),
    );
    assert_eq!(r, Err(HistoryError::NotSaved));
    let r = store.put_with(
        &mut st,
        &newer,
        io::Write::write_all,
        std::fs::File::sync_all,
        |s, _| Err(s),
    );
    assert_eq!(r, Err(HistoryError::NotSaved));
    assert_eq!(std::fs::read(store.path(&id(1))).unwrap(), before);
    assert_eq!(names(&store.dir()), [format!("chat-{}.json", id(1))]);
}

/// B4
#[test]
fn orphaned_staged_files_are_swept() {
    let (_tmp, store) = store();
    let mut st = State::new();
    store.put(&mut st, &closed(1, 10)).unwrap();
    let staged = store.dir().join(".chat-leftover.tmp");
    let other = store.dir().join("keep-me.txt");
    std::fs::write(&staged, b"x").unwrap();
    std::fs::write(&other, b"x").unwrap();
    store.list(&mut st).unwrap();
    assert!(!staged.exists());
    assert!(other.exists(), "only this app's staging names are swept");
    std::fs::write(&staged, b"x").unwrap();
    store.put(&mut st, &closed(2, 11)).unwrap();
    assert!(!staged.exists());
}

/// B5
#[cfg(unix)]
#[test]
fn symlinked_history_folder_is_refused() {
    let (tmp, store) = store();
    let target = tmp.path().join("elsewhere");
    std::fs::create_dir_all(&target).unwrap();
    std::fs::create_dir_all(&store.data).unwrap();
    std::os::unix::fs::symlink(&target, store.dir()).unwrap();
    let mut st = State::new();
    assert_eq!(
        store.put(&mut st, &closed(1, 10)),
        Err(HistoryError::Unavailable)
    );
    assert_eq!(store.list(&mut st).err(), Some(HistoryError::Unavailable));
    assert_eq!(store.clear(&mut st), Err(HistoryError::Unavailable));
    assert!(names(&target).is_empty(), "nothing written behind the link");
}

/// B6
#[cfg(unix)]
#[test]
fn symlinked_data_folder_is_refused() {
    let (tmp, store) = store();
    let target = tmp.path().join("elsewhere");
    std::fs::create_dir_all(&target).unwrap();
    std::os::unix::fs::symlink(&target, &store.data).unwrap();
    let mut st = State::new();
    assert_eq!(
        store.put(&mut st, &closed(1, 10)),
        Err(HistoryError::Unavailable)
    );
    assert_eq!(store.list(&mut st).err(), Some(HistoryError::Unavailable));
    assert!(names(&target).is_empty());
}

/// B7
#[cfg(unix)]
#[test]
fn chat_file_symlink_is_not_followed() {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let (tmp, store) = store();
    let mut st = State::new();
    store.put(&mut st, &closed(1, 10)).unwrap();
    // A link to a perfectly valid chat elsewhere, a pipe and a folder, all named like chats.
    let outside = tmp.path().join("outside.json");
    std::fs::write(&outside, encode(&closed(2, 5)).unwrap()).unwrap();
    std::os::unix::fs::symlink(&outside, store.path(&id(2))).unwrap();
    let fifo = CString::new(store.path(&id(3)).as_os_str().as_bytes()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
    std::fs::create_dir(store.path(&id(4))).unwrap();
    let listing = store.list(&mut st).unwrap();
    assert_eq!(ids(&listing), [id(1)]);
    assert_eq!(Notice::word(st.notice()), "set_aside");
    assert!(std::fs::symlink_metadata(format!("{}.bad", store.path(&id(2)).display())).is_ok());
    assert!(outside.exists(), "the link's target is untouched");
    assert_eq!(
        std::fs::read(&outside).unwrap(),
        encode(&closed(2, 5)).unwrap()
    );
}

/// B8
#[test]
fn corrupt_file_is_set_aside_with_one_notice() {
    let (_tmp, store) = store();
    let mut st = State::new();
    store.put(&mut st, &closed(1, 10)).unwrap();
    let good = String::from_utf8(encode(&closed(5, 1)).unwrap()).unwrap();
    let bad = [
        (2, "{ not json".to_owned()),
        (3, good.replace("\"version\":1", "\"version\":2")),
        (
            4,
            good.replace("\"version\":1", "\"version\":1,\"extra\":true"),
        ),
        (5, good.clone()), // the id inside is 5, the name says 6
    ];
    for (n, text) in &bad {
        let n = if *n == 5 { 6 } else { *n };
        std::fs::write(store.path(&id(n)), text).unwrap();
    }
    let listing = store.list(&mut st).unwrap();
    assert_eq!(ids(&listing), [id(1)]);
    assert_eq!(Notice::word(st.notice()), "set_aside");
    let on_disk = names(&store.dir());
    assert_eq!(
        on_disk.iter().filter(|n| n.ends_with(".json.bad")).count(),
        4
    );
    // Listed again: nothing new to set aside, the notice is the same single one until dismissed.
    store.list(&mut st).unwrap();
    assert_eq!(Notice::word(st.notice()), "set_aside");
    st.dismiss();
    assert_eq!(Notice::word(st.notice()), "none");
    store.list(&mut st).unwrap();
    assert_eq!(Notice::word(st.notice()), "none");
}

/// B9
#[cfg(unix)]
#[test]
fn failed_set_aside_leaves_file_and_says_not_kept() {
    use std::os::unix::fs::PermissionsExt;
    if is_root() {
        return;
    }
    let (_tmp, store) = store();
    let mut st = State::new();
    store.put(&mut st, &closed(1, 10)).unwrap();
    std::fs::write(store.path(&id(2)), "{ nope").unwrap();
    std::fs::set_permissions(store.dir(), std::fs::Permissions::from_mode(0o500)).unwrap();
    let listing = store.list(&mut st);
    std::fs::set_permissions(store.dir(), std::fs::Permissions::from_mode(0o700)).unwrap();
    assert_eq!(ids(&listing.unwrap()), [id(1)]);
    assert_eq!(Notice::word(st.notice()), "not_kept");
    assert!(store.path(&id(2)).exists(), "left in place");
}

/// B10
#[test]
fn oversized_file_is_set_aside() {
    let (_tmp, store) = store();
    let mut st = State::new();
    store.put(&mut st, &closed(1, 10)).unwrap();
    std::fs::write(store.path(&id(2)), vec![b' '; FILE_MAX as usize + 1]).unwrap();
    let listing = store.list(&mut st).unwrap();
    assert_eq!(ids(&listing), [id(1)]);
    assert_eq!(Notice::word(st.notice()), "set_aside");
}

/// B11
#[test]
fn text_over_cap_is_refused_and_too_long_row_round_trips() {
    let (_tmp, store) = store();
    let mut st = State::new();
    let mut exact = closed(1, 10);
    exact.messages = vec![message(Role::User, &"a".repeat(TEXT_MAX))];
    store.put(&mut st, &exact).unwrap();
    let mut over = closed(2, 10);
    over.messages = vec![message(Role::User, &"a".repeat(TEXT_MAX + 1))];
    assert_eq!(store.put(&mut st, &over), Err(HistoryError::Invalid));
    let mut long = closed(3, 10);
    long.too_long = true;
    long.messages = vec![];
    store.put(&mut st, &long).unwrap();
    let mut contradictory = closed(4, 10);
    contradictory.too_long = true;
    assert_eq!(
        store.put(&mut st, &contradictory),
        Err(HistoryError::Invalid)
    );
    let listing = store.list(&mut st).unwrap();
    let kept: Vec<_> = listing
        .entries
        .iter()
        .map(|e| (e.id.clone(), e.too_long))
        .collect();
    assert_eq!(kept, [(id(1), false), (id(3), true)]);
}

/// B12
#[test]
fn chat_over_the_limit_evicts_the_oldest() {
    let (_tmp, store) = store();
    let mut st = State::new();
    let cap = CLOSED_LIMIT as u32;
    for n in 1..=cap {
        store.put(&mut st, &closed(n, 100)).unwrap();
    }
    // All tie on time: the highest id goes first (tie -> id ascending is kept).
    store.put(&mut st, &closed(cap + 1, 100)).unwrap();
    assert!(
        !store.path(&id(cap + 1)).exists(),
        "tie: newest id sorts last and is evicted"
    );
    store.put(&mut st, &closed(cap + 2, 200)).unwrap();
    assert!(store.path(&id(cap + 2)).exists());
    assert!(!store.path(&id(cap)).exists(), "the oldest of the tie goes");
    assert_eq!(store.list(&mut st).unwrap().entries.len(), CLOSED_LIMIT);
    // Eviction also runs on load: an extra file placed by hand goes at the next list.
    std::fs::write(
        store.path(&id(cap + 3)),
        encode(&closed(cap + 3, 1)).unwrap(),
    )
    .unwrap();
    let listing = store.list(&mut st).unwrap();
    assert_eq!(listing.entries.len(), CLOSED_LIMIT);
    assert!(!store.path(&id(cap + 3)).exists());
}

/// #511: fifty chats are kept, the 51st evicts the oldest.
#[test]
fn fifty_chats_are_kept_and_the_fifty_first_evicts_the_oldest() {
    assert_eq!(CLOSED_LIMIT, 50);
    let (_tmp, store) = store();
    let mut st = State::new();
    for n in 1..=50 {
        store.put(&mut st, &closed(n, 1000 + i64::from(n))).unwrap();
    }
    assert_eq!(store.list(&mut st).unwrap().entries.len(), 50);
    assert!(store.path(&id(1)).exists());
    store.put(&mut st, &closed(51, 1051)).unwrap();
    assert!(!store.path(&id(1)).exists(), "the oldest goes");
    assert!(store.path(&id(2)).exists());
    let listing = store.list(&mut st).unwrap();
    assert_eq!(listing.entries.len(), 50);
    assert_eq!(listing.entries[0].id, id(51));
    assert_eq!(listing.entries[49].id, id(2));
}

/// #511: the list carries no message text; `get` returns one chat whole.
#[test]
fn list_reply_has_no_text_and_get_returns_one_chat_whole() {
    let (_tmp, store) = store();
    let mut st = State::new();
    let mut entry = closed(1, 10);
    entry.messages = vec![message(Role::User, SENTINEL)];
    store.put(&mut st, &entry).unwrap();
    let list = command::handle(&store, &mut st, command::Request::List {});
    let json = serde_json::to_string(&list).unwrap();
    assert!(
        !json.contains(SENTINEL),
        "the list never carries message text"
    );
    assert!(json.contains("\"messageCount\":1"));
    assert!(!json.contains("\"messages\""));
    let got = command::handle(&store, &mut st, command::Request::Get { id: id(1) });
    assert!(serde_json::to_string(&got).unwrap().contains(SENTINEL));
    for bad in [id(2), "../x".to_owned(), String::new()] {
        let miss = command::handle(&store, &mut st, command::Request::Get { id: bad });
        assert!(matches!(miss, command::Reply::Invalid));
    }
}

/// #511 real check, run by hand: `cargo test --lib -- --ignored --nocapture history_cost`. Real store, temp folder,
/// never the app's data folder. Fifty chats of ~2 MiB each (the per-chat cap); prints the reply sizes and timings.
#[test]
#[ignore]
fn history_cost_of_fifty_large_chats() {
    use std::time::Instant;
    let text = "x".repeat(20 * 1024);
    let big = |n: u32, at: i64| {
        let mut e = closed(n, at);
        e.messages = (0..100).map(|_| message(Role::User, &text)).collect();
        e
    };
    let (tmp, store) = store();
    let mut st = State::new();
    for n in 1..=51 {
        store.put(&mut st, &big(n, 1000 + i64::from(n))).unwrap();
    }
    let files = names(&tmp.path().join("data/chat-history")).len();
    let t = Instant::now();
    let list = command::handle(&store, &mut st, command::Request::List {});
    let listed = t.elapsed();
    let list_bytes = serde_json::to_vec(&list).unwrap().len();
    let full: Vec<Entry> = store.list(&mut State::new()).unwrap().entries;
    let old_bytes = serde_json::to_vec(&full).unwrap().len();
    let t = Instant::now();
    let got = command::handle(&store, &mut st, command::Request::Get { id: id(30) });
    let opened = t.elapsed();
    let get_bytes = serde_json::to_vec(&got).unwrap().len();
    println!("files on disk after 51 puts: {files}");
    println!(
        "list: {listed:?} on the host, reply {list_bytes} bytes (was {old_bytes} bytes with every transcript)"
    );
    println!("get one chat: {opened:?}, reply {get_bytes} bytes");
    assert_eq!(files, 50);
}

/// A save that runs while Remove's disk work is off the history lock cannot bring the chat back.
#[test]
fn a_save_during_a_remove_is_refused_and_the_chat_stays_gone() {
    let (_tmp, store) = store();
    let mut st = State::new();
    store.put(&mut st, &closed(1, 10)).unwrap();
    let job = store.remove_begin(&mut st, &id(1)).unwrap();
    let mut late = closed(1, 11);
    late.messages = vec![message(Role::User, "late")];
    assert_eq!(
        store.put(&mut st, &late),
        Err(HistoryError::Stale),
        "a slow save during Remove is dropped"
    );
    let part = super::resume::PagePart {
        whole: true,
        prompt_ids: vec![None],
        unsure_prompt_ids: Default::default(),
        name_reset: false,
    };
    assert_eq!(
        store.put_part(&mut st, &late, &part, |_| None),
        Err(HistoryError::Stale),
        "the journaled close path is refused too"
    );
    let disk = job.disk();
    job.finish(&mut st, disk).unwrap();
    assert!(!store.path(&id(1)).exists());
    assert_eq!(store.put(&mut st, &closed(1, 12)), Err(HistoryError::Stale));
}

#[cfg(unix)]
#[test]
fn a_failed_remove_clears_its_mark_so_a_later_save_still_works() {
    if is_root() {
        return;
    }
    let (_tmp, store) = store();
    let mut st = State::new();
    store.put(&mut st, &closed(1, 10)).unwrap();
    let stuck = stuck_bad_copy(&store, 1);
    let job = store.remove_begin(&mut st, &id(1)).unwrap();
    assert!(st.removing.contains(&id(1)));
    let disk = job.disk();
    assert_eq!(job.finish(&mut st, disk), Err(HistoryError::NotRemoved));
    assert!(!st.removing.contains(&id(1)));
    let mut again = closed(1, 11);
    again.messages = vec![message(Role::User, "refreshed")];
    store.put(&mut st, &again).unwrap();
    release(&stuck);
}

/// A removal that died on its way keeps its mark, so nothing brings the chat back, and can be asked for again.
#[test]
fn a_removal_that_never_finished_can_be_tried_again() {
    let (_tmp, store) = store();
    let mut st = State::new();
    store.put(&mut st, &closed(1, 10)).unwrap();
    drop(store.remove_begin(&mut st, &id(1)).unwrap());
    assert_eq!(store.put(&mut st, &closed(1, 11)), Err(HistoryError::Stale));
    store.remove(&mut st, &id(1)).unwrap();
    assert!(!store.path(&id(1)).exists());
    assert!(st.removing.is_empty());
}

/// A save from before Clear is stale while Clear's disk work is off the lock; the new generation saves after.
#[test]
fn a_clear_takes_its_generation_before_the_disk_work() {
    let (_tmp, store) = store();
    let mut st = State::new();
    store.put(&mut st, &closed(1, 10)).unwrap();
    let seen = st.generation();
    let job = store.clear_begin(&mut st);
    let late = command::handle(
        &store,
        &mut st,
        command::Request::Put {
            entry: closed(1, 11),
            generation: seen,
            part: None,
        },
    );
    assert_eq!(late.code(), "stale");
    let outcome = job.disk(|| None, || {});
    job.finish(&mut st, outcome).unwrap();
    assert!(!store.path(&id(1)).exists());
    let generation = st.generation();
    let saved = command::handle(
        &store,
        &mut st,
        command::Request::Put {
            entry: closed(2, 12),
            generation,
            part: None,
        },
    );
    assert_eq!(saved.code(), "saved");
}

/// B13
#[test]
fn remove_deletes_and_refuses_late_put() {
    let (_tmp, store) = store();
    let mut st = State::new();
    store.put(&mut st, &closed(1, 10)).unwrap();
    store.remove(&mut st, &id(1)).unwrap();
    assert!(!store.path(&id(1)).exists());
    assert_eq!(store.put(&mut st, &closed(1, 11)), Err(HistoryError::Stale));
    assert!(!store.path(&id(1)).exists());
    store.remove(&mut st, &id(1)).unwrap();
    assert_eq!(store.remove(&mut st, "../x"), Err(HistoryError::Invalid));
}

/// B14
#[test]
fn clear_deletes_everything_and_refuses_late_puts() {
    let (_tmp, store) = store();
    let mut st = State::new();
    store.put(&mut st, &closed(1, 10)).unwrap();
    store.put(&mut st, &closed(2, 11)).unwrap();
    std::fs::write(store.path(&id(3)), "{ nope").unwrap();
    store.list(&mut st).unwrap();
    assert!(std::fs::metadata(format!("{}.bad", store.path(&id(3)).display())).is_ok());
    store.clear(&mut st).unwrap();
    assert!(
        names(&store.dir()).is_empty(),
        "chats, .bad copies and staged files are gone"
    );
    assert_eq!(Notice::word(st.notice()), "none");
    assert_eq!(store.put(&mut st, &closed(1, 12)), Err(HistoryError::Stale));
    assert_eq!(store.put(&mut st, &closed(2, 12)), Err(HistoryError::Stale));
    store.put(&mut st, &closed(4, 13)).unwrap();
    assert_eq!(store.list(&mut st).unwrap().entries.len(), 1);
}

/// B17
#[test]
fn debug_and_errors_carry_no_content() {
    let mut entry = closed(1, 10);
    entry.name = Some(SENTINEL.to_owned());
    entry.folder = Some(format!("~/{SENTINEL}"));
    entry.messages = vec![message(Role::User, SENTINEL)];
    let request = command::Request::Put {
        entry: entry.clone(),
        generation: 0,
        part: None,
    };
    let mut shown = vec![format!("{entry:?}"), format!("{request:?}")];
    for e in [
        HistoryError::Unavailable,
        HistoryError::NotSaved,
        HistoryError::Invalid,
        HistoryError::Stale,
        HistoryError::NotRemoved,
    ] {
        shown.push(format!("{e:?}"));
        shown.push(e.code().to_owned());
        shown.push(command::log_line("put", e.code()));
    }
    for r in command::Reply::all_failures() {
        shown.push(r.code().to_owned());
    }
    for text in &shown {
        assert!(!text.contains("SENTINEL") && !text.contains('ก'), "{text}");
    }
    // The page's request that does not decode never echoes the content either.
    let bad = serde_json::json!({"action": "put", "entry": {"id": SENTINEL, "extra": SENTINEL}});
    let reply = command::decode(bad).unwrap_err();
    assert!(!reply.code().contains("SENTINEL"));
    // A put that fails validation names only a code.
    let (_tmp, store) = store();
    let mut st = State::new();
    let mut loose = entry;
    loose.id = SENTINEL.to_owned();
    let err = store.put(&mut st, &loose).unwrap_err();
    assert_eq!(err.code(), "invalid");
}

/// B17
#[test]
fn log_lines_are_fixed_ascii() {
    for action in [
        "list",
        "put",
        "remove",
        "clear",
        "dismiss_notice",
        "request",
    ] {
        for code in [
            "unavailable",
            "not_saved",
            "invalid",
            "removed",
            "not_offered",
            "refused",
            "failed",
        ] {
            let line = command::log_line(action, code);
            assert!(line.starts_with("chela-app: chat history "), "{line}");
            assert!(line.ends_with('\n') && line.is_ascii());
            assert!(
                line.trim_end().bytes().all(|b| b.is_ascii_lowercase()
                    || b == b' '
                    || b == b'_'
                    || b == b':'
                    || b == b'-'),
                "{line}"
            );
        }
    }
}

/// B18
#[test]
fn writes_only_inside_the_history_folder() {
    let (tmp, store) = store();
    let mut st = State::new();
    store.put(&mut st, &closed(1, 10)).unwrap();
    store.put(&mut st, &closed(2, 11)).unwrap();
    std::fs::write(store.path(&id(3)), "{ nope").unwrap();
    store.list(&mut st).unwrap();
    store.remove(&mut st, &id(1)).unwrap();
    let mut seen = Vec::new();
    fn walk(dir: &Path, root: &Path, out: &mut Vec<String>) {
        for e in std::fs::read_dir(dir).unwrap().flatten() {
            let rel = e
                .path()
                .strip_prefix(root)
                .unwrap()
                .to_string_lossy()
                .into_owned();
            out.push(rel);
            if e.file_type().unwrap().is_dir() {
                walk(&e.path(), root, out);
            }
        }
    }
    walk(tmp.path(), tmp.path(), &mut seen);
    seen.sort();
    let expected = [
        "data".to_owned(),
        "data/chat-history".to_owned(),
        format!("data/chat-history/chat-{}.json", id(2)),
        format!("data/chat-history/chat-{}.json.bad", id(3)),
    ];
    assert_eq!(seen, expected);
}

/// B19
#[test]
fn not_offered_without_init_or_off_macos() {
    assert!(!offered(false));
    assert_eq!(offered(true), cfg!(target_os = "macos"));
}

/// B20
#[test]
fn concurrent_puts_keep_both_chats() {
    let (_tmp, store) = store();
    let store = std::sync::Arc::new(store);
    let st = std::sync::Arc::new(Mutex::new(State::new()));
    let handles: Vec<_> = (1..=2u32)
        .map(|n| {
            let (store, st) = (store.clone(), st.clone());
            std::thread::spawn(move || {
                for round in 0..5 {
                    let mut guard = st.lock().unwrap();
                    store.put(&mut guard, &closed(n, 10 + round)).unwrap();
                }
            })
        })
        .collect();
    for h in handles {
        h.join().unwrap();
    }
    let mut guard = st.lock().unwrap();
    assert_eq!(ids(&store.list(&mut guard).unwrap()), [id(1), id(2)]);
}

/// B21
#[test]
fn put_on_one_chat_leaves_the_other_untouched() {
    let (_tmp, store) = store();
    let mut st = State::new();
    store.put(&mut st, &closed(1, 10)).unwrap();
    store.put(&mut st, &closed(2, 11)).unwrap();
    let before = std::fs::read(store.path(&id(2))).unwrap();
    let mtime = std::fs::metadata(store.path(&id(2)))
        .unwrap()
        .modified()
        .unwrap();
    let mut changed = closed(1, 12);
    changed.messages.push(message(Role::User, "more"));
    store.put(&mut st, &changed).unwrap();
    assert_eq!(std::fs::read(store.path(&id(2))).unwrap(), before);
    assert_eq!(
        std::fs::metadata(store.path(&id(2)))
            .unwrap()
            .modified()
            .unwrap(),
        mtime
    );
}

/// B22
#[test]
fn ids_must_be_32_lowercase_hex() {
    let (_tmp, store) = store();
    let mut st = State::new();
    for bad in [
        "../x".to_owned(),
        "a".repeat(31),
        "a".repeat(33),
        "A".repeat(32),
        "é".repeat(16),
        format!("{}/../..", "a".repeat(25)),
        String::new(),
    ] {
        let mut entry = closed(1, 10);
        entry.id = bad.clone();
        assert_eq!(
            store.put(&mut st, &entry),
            Err(HistoryError::Invalid),
            "{bad:?}"
        );
        assert_eq!(
            store.remove(&mut st, &bad),
            Err(HistoryError::Invalid),
            "{bad:?}"
        );
    }
    assert!(!store.dir().exists(), "nothing was created for a bad id");
}

#[test]
fn round_trip_keeps_every_field() {
    let (_tmp, store) = store();
    let mut st = State::new();
    let mut entry = closed(1, 1_797_292_800_000);
    entry.name = Some("งาน 🐚 שלום".to_owned());
    entry.folder = Some("~/โปรเจกต์".to_owned());
    entry.messages = vec![
        StoredMessage {
            role: Role::User,
            text: "สวัสดี 🌏 مرحبا".to_owned(),
            incomplete: false,
            prompt_status: Some(PromptStatus::Queued),
            note: Some(Note::Codex),
        },
        StoredMessage {
            role: Role::Assistant,
            text: "…".to_owned(),
            incomplete: true,
            prompt_status: None,
            note: None,
        },
    ];
    store.put(&mut st, &entry).unwrap();
    let listed = store.list(&mut st).unwrap().entries.remove(0);
    assert!(listed == entry);
    let mut imported = closed(2, 5);
    imported.source = Source::ImportedClaudeCode;
    imported.number = 0;
    imported.folder = None;
    imported.truncated = true;
    store.put(&mut st, &imported).unwrap();
    let mut bad_imported = imported.clone();
    bad_imported.number = 3;
    assert_eq!(
        store.put(&mut st, &bad_imported),
        Err(HistoryError::Invalid)
    );
    let json = serde_json::to_value(
        store
            .list(&mut st)
            .unwrap()
            .entries
            .iter()
            .find(|e| e.id == id(2))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(json["source"], "imported-claude-code");
    assert_eq!(json["closedAt"], 5);
}

#[test]
fn folder_and_name_limits_are_enforced() {
    let (_tmp, store) = store();
    let mut st = State::new();
    let mut e = closed(1, 10);
    e.folder = Some("~/a\u{202e}b".to_owned());
    assert_eq!(store.put(&mut st, &e), Err(HistoryError::Invalid));
    e.folder = Some("a".repeat(folder::MAX_FOLDER + 1));
    assert_eq!(store.put(&mut st, &e), Err(HistoryError::Invalid));
    e.folder = None;
    e.name = Some("n".repeat(NAME_MAX + 1));
    assert_eq!(store.put(&mut st, &e), Err(HistoryError::Invalid));
    e.name = None;
    e.number = NUMBER_MAX + 1;
    assert_eq!(store.put(&mut st, &e), Err(HistoryError::Invalid));
    e.number = 3;
    e.version = 2;
    assert_eq!(store.put(&mut st, &e), Err(HistoryError::Invalid));
}

#[test]
fn request_is_closed() {
    use serde_json::json;
    assert!(command::decode(json!({"action": "list"})).is_ok());
    assert!(command::decode(json!({"action": "clear"})).is_ok());
    assert!(command::decode(json!({"action": "dismiss_notice"})).is_ok());
    assert!(command::decode(json!({"action": "remove", "id": id(1)})).is_ok());
    assert!(command::decode(json!({"action": "wipe"})).is_err());
    assert!(command::decode(json!({"action": "list", "extra": 1})).is_err());
    assert!(command::decode(json!({"action": "remove"})).is_err());
    assert!(
        command::decode(json!({"action": "put", "generation": 0, "entry": {"id": id(1)}})).is_err()
    );
    let full = serde_json::to_value(closed(1, 5)).unwrap();
    assert!(command::decode(json!({"action": "put", "generation": 0, "entry": full})).is_ok());
}

/// The command's handler end to end: list/put/remove/clear/dismiss as the page sees them.
#[test]
fn handler_answers_with_closed_words() {
    use serde_json::json;
    let (_tmp, store) = store();
    let mut st = State::new();
    let say = |st: &mut State, v: serde_json::Value| {
        let reply = command::handle(&store, st, command::decode(v).unwrap());
        serde_json::to_value(&reply).unwrap()
    };
    let entry = serde_json::to_value(closed(1, 5)).unwrap();
    assert_eq!(
        say(
            &mut st,
            json!({"action": "put", "generation": 0, "entry": entry})
        )["outcome"],
        "saved"
    );
    let listed = say(&mut st, json!({"action": "list"}));
    assert_eq!(listed["outcome"], "ok");
    assert_eq!(listed["notice"], "none");
    assert_eq!(listed["entries"][0]["id"], id(1));
    assert_eq!(
        say(&mut st, json!({"action": "remove", "id": id(1)}))["outcome"],
        "removed"
    );
    let entry = serde_json::to_value(closed(1, 6)).unwrap();
    assert_eq!(
        say(
            &mut st,
            json!({"action": "put", "generation": 0, "entry": entry})
        )["outcome"],
        "stale"
    );
    assert_eq!(
        say(&mut st, json!({"action": "remove", "id": "x"}))["outcome"],
        "invalid"
    );
    let cleared = say(&mut st, json!({"action": "clear"}));
    assert_eq!(cleared["outcome"], "cleared");
    assert_eq!(cleared["generation"], 1);
    assert_eq!(listed["generation"], 0);
    assert_eq!(
        say(&mut st, json!({"action": "dismiss_notice"}))["outcome"],
        "dismissed"
    );
}

/// Round 1: the host is the one authority over write order.
#[test]
fn a_write_from_before_a_clear_is_stale_whatever_its_id() {
    use serde_json::json;
    let (_tmp, store) = store();
    let mut st = State::new();
    let say = |st: &mut State, v: serde_json::Value| {
        serde_json::to_value(command::handle(&store, st, command::decode(v).unwrap())).unwrap()
    };
    let listed = say(&mut st, json!({"action": "list"}));
    let seen = listed["generation"].as_u64().unwrap();
    // A first save that the page started before Clear, with an id the host never saw.
    assert_eq!(
        say(&mut st, json!({"action": "clear"}))["generation"],
        seen + 1
    );
    let late = serde_json::to_value(closed(9, 5)).unwrap();
    assert_eq!(
        say(
            &mut st,
            json!({"action": "put", "generation": seen, "entry": late.clone()})
        )["outcome"],
        "stale"
    );
    assert!(!store.path(&id(9)).exists());
    assert_eq!(
        say(
            &mut st,
            json!({"action": "put", "generation": seen + 1, "entry": late})
        )["outcome"],
        "saved"
    );
}

#[test]
fn a_quarantined_folder_is_cleared_too_without_following_links() {
    let (tmp, store) = store();
    let mut st = State::new();
    store.put(&mut st, &closed(1, 10)).unwrap();
    // A folder named like a chat is set aside as `.json.bad` (see `chat_file_symlink_is_not_followed`).
    std::fs::create_dir(store.path(&id(4))).unwrap();
    std::fs::write(store.path(&id(4)).join("inner.txt"), "x").unwrap();
    let outside = tmp.path().join("outside");
    std::fs::create_dir(&outside).unwrap();
    std::fs::write(outside.join("keep.txt"), "k").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(
        &outside,
        store.dir().join(format!("chat-{}.json.bad", id(5))),
    )
    .unwrap();
    store.list(&mut st).unwrap();
    let bad = format!("{}.bad", store.path(&id(4)).display());
    assert!(std::fs::symlink_metadata(&bad).unwrap().is_dir());
    store.clear(&mut st).unwrap();
    assert!(
        names(&store.dir()).is_empty(),
        "the quarantined folder and the link are gone"
    );
    assert!(
        outside.join("keep.txt").exists(),
        "a link's target is never followed"
    );
}

#[test]
fn a_time_a_date_cannot_hold_is_refused_and_set_aside() {
    let (_tmp, store) = store();
    let mut st = State::new();
    let mut e = closed(1, TIME_MAX);
    assert!(store.put(&mut st, &e).is_ok());
    e.closed_at = TIME_MAX + 1;
    assert_eq!(store.put(&mut st, &e), Err(HistoryError::Invalid));
    let mut file = closed(2, 5);
    file.closed_at = TIME_MAX + 1;
    std::fs::write(store.path(&id(2)), serde_json::to_vec(&file).unwrap()).unwrap();
    assert_eq!(ids(&store.list(&mut st).unwrap()), [id(1)]);
    assert_eq!(Notice::word(st.notice()), "set_aside");
}

fn bad_path(store: &Store, n: u32) -> PathBuf {
    store.dir().join(format!("chat-{}.json.bad", id(n)))
}

/// A set-aside copy that cannot be deleted: a folder with content inside a folder that is read-only.
#[cfg(unix)]
fn stuck_bad_copy(store: &Store, n: u32) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let path = bad_path(store, n);
    std::fs::create_dir(&path).unwrap();
    std::fs::write(path.join("inner"), "x").unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o500)).unwrap();
    path
}

#[cfg(unix)]
fn release(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700));
}

#[test]
fn remove_deletes_both_exact_paths() {
    let (_tmp, store) = store();
    let mut st = State::new();
    store.put(&mut st, &closed(1, 10)).unwrap();
    std::fs::write(bad_path(&store, 1), "{ old").unwrap();
    std::fs::write(bad_path(&store, 2), "{ other").unwrap();
    store.remove(&mut st, &id(1)).unwrap();
    assert!(!store.path(&id(1)).exists());
    assert!(!bad_path(&store, 1).exists(), "its set-aside copy goes too");
    assert!(bad_path(&store, 2).exists(), "another chat's copy stays");
}

#[cfg(unix)]
#[test]
fn a_failed_remove_records_nothing_and_a_later_write_still_works() {
    if is_root() {
        return;
    }
    let (_tmp, store) = store();
    let mut st = State::new();
    store.put(&mut st, &closed(1, 10)).unwrap();
    let stuck = stuck_bad_copy(&store, 1);
    assert_eq!(store.remove(&mut st, &id(1)), Err(HistoryError::NotRemoved));
    // Nothing was recorded as removed: a Refresh of the same chat is still saved.
    let mut again = closed(1, 11);
    again.messages = vec![message(Role::User, "refreshed")];
    store.put(&mut st, &again).unwrap();
    release(&stuck);
    assert_eq!(
        store.list(&mut st).unwrap().entries[0].messages[0].text,
        "refreshed"
    );
    // Once the copy can go, Remove succeeds and then refuses late writes.
    store.remove(&mut st, &id(1)).unwrap();
    assert_eq!(store.put(&mut st, &closed(1, 12)), Err(HistoryError::Stale));
}

#[cfg(unix)]
#[test]
fn a_partial_clear_records_only_what_it_deleted_and_still_moves_the_generation() {
    if is_root() {
        return;
    }
    let (_tmp, store) = store();
    let mut st = State::new();
    store.put(&mut st, &closed(1, 10)).unwrap();
    store.put(&mut st, &closed(2, 11)).unwrap();
    let stuck = stuck_bad_copy(&store, 2);
    let before = st.generation();
    assert_eq!(store.clear(&mut st), Err(HistoryError::NotSaved));
    assert_eq!(st.generation(), before + 1);
    assert!(!store.path(&id(1)).exists());
    assert_eq!(
        store.put(&mut st, &closed(1, 12)),
        Err(HistoryError::Stale),
        "deleted: refused"
    );
    // Chat 2's copy could not go, so 2 is not recorded and can still be written.
    store.put(&mut st, &closed(2, 13)).unwrap();
    release(&stuck);
    store.clear(&mut st).unwrap();
    assert!(names(&store.dir()).is_empty());
}

/// The chats went, but the writer could not delete all of its own files: Clear does not claim that it did.
#[test]
fn a_clear_whose_journals_could_not_all_go_fails() {
    let (_tmp, store) = store();
    let mut st = State::new();
    store.put(&mut st, &closed(1, 10)).unwrap();
    assert_eq!(
        store.clear_with(&mut st, || Some(false), || {}),
        Err(HistoryError::NotSaved)
    );
    assert!(!store.path(&id(1)).exists());
    store.clear_with(&mut st, || Some(true), || {}).unwrap();
}

/// The list was read again while Clear was still deleting: what it remembers of those chats goes when Clear ends.
#[test]
fn a_list_read_during_a_clear_is_forgotten_when_it_ends() {
    let (_tmp, store) = store();
    let mut st = State::new();
    store
        .put(&mut st, &imported(1, Source::ImportedCodex, Some(ORIGIN)))
        .unwrap();
    let job = store.clear_begin(&mut st);
    store.scan(&mut st).unwrap();
    assert!(!origins_in(&st).is_empty(), "the list was read again");
    let outcome = job.disk(|| Some(true), || {});
    job.finish(&mut st, outcome).unwrap();
    assert!(origins_in(&st).is_empty());
}

#[test]
fn only_exact_chat_names_are_ever_deleted() {
    let (_tmp, store) = store();
    let mut st = State::new();
    store.put(&mut st, &closed(1, 10)).unwrap();
    let keep = [
        "chat-foo.json",
        "chat-foo.json.bad",
        &format!("chat-{}.json", "a".repeat(31)),
        &format!("chat-{}.json.bad", "A".repeat(32)),
        &format!("chat-{}.json.bak", id(7)),
    ];
    for name in keep {
        let dir = store.dir().join(name);
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(dir.join("inner"), "x").unwrap();
    }
    store.clear(&mut st).unwrap();
    for name in keep {
        assert!(
            store.dir().join(name).join("inner").exists(),
            "{name} survives Clear"
        );
    }
    assert!(!store.path(&id(1)).exists());
    // The set-aside trim is as strict: twelve odd folders are never counted or removed.
    store.list(&mut st).unwrap();
    for name in keep {
        assert!(store.dir().join(name).exists(), "{name} survives the trim");
    }
}

#[test]
fn quit_ready_is_a_closed_request_and_a_fixed_reply() {
    use serde_json::json;
    assert!(command::decode(json!({"action": "quit_ready"})).is_ok());
    assert!(command::decode(json!({"action": "quit_ready", "x": 1})).is_err());
    let (_tmp, store) = store();
    let mut st = State::new();
    let reply = command::handle(
        &store,
        &mut st,
        command::decode(json!({"action": "quit_ready"})).unwrap(),
    );
    assert_eq!(reply.code(), "ready");
}

#[test]
fn a_folder_entry_that_cannot_be_read_fails_the_clear_and_records_only_confirmed_ids() {
    let (_tmp, store) = store();
    let mut st = State::new();
    store.put(&mut st, &closed(1, 10)).unwrap();
    store.put(&mut st, &closed(2, 11)).unwrap();
    store.list(&mut st).unwrap();
    // The walk sees chat 1, then an entry it cannot read; chat 2 is never named.
    let walk = vec![
        Ok(std::ffi::OsString::from(format!("chat-{}.json", id(1)))),
        Err(io::Error::other("unreadable entry")),
    ];
    st.generation += 1;
    st.index = None;
    assert_eq!(
        store.clear_walk(&mut st, Vec::new(), walk.into_iter(), true),
        Err(HistoryError::NotSaved)
    );
    assert!(!store.path(&id(1)).exists());
    assert!(store.path(&id(2)).exists(), "never reached, so it stays");
    assert_eq!(store.put(&mut st, &closed(1, 12)), Err(HistoryError::Stale));
    // Chat 2 was not confirmed absent (it is not even recorded): it can still be written.
    store.put(&mut st, &closed(2, 13)).unwrap();
}

#[test]
fn an_id_is_recorded_only_when_both_exact_paths_are_confirmed_absent() {
    let (_tmp, store) = store();
    let mut st = State::new();
    // Chat 1 is listed in the index, but a set-aside copy of it is a name the walk does not return.
    store.put(&mut st, &closed(1, 10)).unwrap();
    std::fs::write(bad_path(&store, 1), "{ old").unwrap();
    st.generation += 1;
    let known = vec![id(1)];
    st.index = None;
    let walk = vec![Ok(std::ffi::OsString::from(format!("chat-{}.json", id(1))))];
    assert_eq!(
        store.clear_walk(&mut st, known, walk.into_iter(), true),
        Err(HistoryError::NotSaved)
    );
    assert_eq!(
        store.put(&mut st, &closed(1, 12)),
        Ok(()),
        "its .bad copy is still there, so it is not recorded"
    );
}

/// A staged file is renamed or deleted by its writer at any moment.
#[test]
fn a_staged_file_that_is_gone_when_the_walk_reaches_it_does_not_fail_the_clear() {
    let (_tmp, store) = store();
    let mut st = State::new();
    store.put(&mut st, &closed(1, 10)).unwrap();
    let walk = [".chat-gone.tmp", ".engine-gone.tmp"].map(|n| Ok(std::ffi::OsString::from(n)));
    assert_eq!(
        store.clear_walk(&mut st, Vec::new(), walk.into_iter(), true),
        Ok(())
    );
}

#[test]
fn sources_are_not_offered_off_macos() {
    assert!(!offered(false));
    assert!(!cfg!(not(target_os = "macos")) || !offered(true));
}

// ---- origin of an imported chat (#492) ---------------------------------------------------------------------

const ORIGIN: &str = "649b28cc-0000-4000-8000-000000000001";

fn imported(n: u32, source: Source, origin: Option<&str>) -> Entry {
    Entry {
        source,
        number: 0,
        origin: origin.map(str::to_owned),
        ..closed(n, 500)
    }
}

#[test]
fn an_origin_survives_a_write_and_a_read() {
    let (_tmp, store) = store();
    let mut st = State::new();
    let entry = imported(1, Source::ImportedClaudeCode, Some(ORIGIN));
    store.put(&mut st, &entry).unwrap();
    assert!(
        origins_in(&st).contains(&(crate::chat_sources::Source::ClaudeCode, ORIGIN.to_owned()))
    );
    // A new process reads it back from the file.
    let mut fresh = State::new();
    let listing = store.list(&mut fresh).unwrap();
    assert_eq!(listing.entries.len(), 1);
    assert_eq!(listing.entries[0].origin.as_deref(), Some(ORIGIN));
    assert_eq!(origins_in(&fresh).len(), 1);
    // A Codex chat with the same id is a different key.
    store
        .put(&mut st, &imported(2, Source::ImportedCodex, Some(ORIGIN)))
        .unwrap();
    assert_eq!(origins_in(&st).len(), 2);
}

#[test]
fn origin_must_have_the_uuid_shape_and_belong_to_an_imported_chat() {
    let (_tmp, store) = store();
    let mut st = State::new();
    for (source, origin) in [
        (Source::Closed, ORIGIN),
        (Source::ImportedCodex, "not-a-uuid"),
        (
            Source::ImportedCodex,
            "649B28CC-0000-4000-8000-000000000001",
        ),
        (Source::ImportedCodex, "../../etc/passwd-000000000000000000"),
    ] {
        let entry = imported(1, source, Some(origin));
        assert_eq!(
            store.put(&mut st, &entry).unwrap_err(),
            HistoryError::Invalid,
            "{origin}"
        );
    }
    // A file on disk with a bad origin is set aside when read.
    store.put(&mut st, &closed(3, 10)).unwrap();
    let path = store.path(&id(3));
    let bad = std::fs::read_to_string(&path).unwrap().replacen(
        "\"truncated\"",
        "\"origin\":\"nope\",\"truncated\"",
        1,
    );
    std::fs::write(&path, bad).unwrap();
    let mut fresh = State::new();
    assert!(store.list(&mut fresh).unwrap().entries.is_empty());
    assert_eq!(Notice::word(fresh.notice()), "set_aside");
}

#[test]
fn removing_or_clearing_drops_the_origin() {
    let (_tmp, store) = store();
    let mut st = State::new();
    store
        .put(
            &mut st,
            &imported(1, Source::ImportedClaudeCode, Some(ORIGIN)),
        )
        .unwrap();
    store.remove(&mut st, &id(1)).unwrap();
    assert!(origins_in(&st).is_empty());
    store
        .put(&mut st, &imported(2, Source::ImportedCodex, Some(ORIGIN)))
        .unwrap();
    store.clear(&mut st).unwrap();
    assert!(origins_in(&st).is_empty());
}

#[test]
fn the_origins_lookup_never_reads_the_disk() {
    let (_tmp, store) = store();
    let mut st = State::new();
    store
        .put(&mut st, &imported(1, Source::ImportedCodex, Some(ORIGIN)))
        .unwrap();
    // A process whose index is not built yet knows none: it does not scan (and so never evicts or sets aside).
    let cold = State::new();
    assert!(origins_in(&cold).is_empty());
    assert!(cold.index.is_none());
}

#[test]
fn an_entry_without_an_origin_reads_unchanged_and_writes_none() {
    let json = serde_json::to_string(&closed(1, 5)).unwrap();
    assert!(!json.contains("origin"));
    let back: Entry = serde_json::from_str(&json).unwrap();
    assert_eq!(back.origin, None);
}

// #509: the page writes a continued closed chat's prompt as plain text with no `note`, in the one form every build accepts;
// a `closed` note is not a stored kind (an older build would set the whole chat aside as `.bad`).
#[test]
fn a_continued_closed_chats_message_parses_without_a_note_and_a_closed_note_is_not_stored() {
    let plain = r#"{"role":"user","text":"Do the next part"}"#;
    let message: StoredMessage = serde_json::from_str(plain).unwrap();
    assert!(message.note.is_none() && message.text == "Do the next part");
    assert!(
        serde_json::from_str::<StoredMessage>(r#"{"role":"user","text":"x","note":"closed"}"#)
            .is_err()
    );
    assert!(
        serde_json::from_str::<StoredMessage>(r#"{"role":"user","text":"x","note":"codex"}"#)
            .is_ok()
    );
}

// ---- an imported chat keeps its title and work folder (owner decision 2026-12-24) --------------------------
//
// Compatibility both ways: this change adds no key and no enum value to the stored entry. `Entry`, `Source` and `check` are the
// ones of main@7f41335, so an older build reads what this one writes; these tests pin that. `name` holds the title (80
// characters at most, far under `NAME_MAX`) and `folder` the chat's own work folder, never the session file's path.

/// The keys of main@7f41335's entry (`Entry` with `deny_unknown_fields`): an older build rejects any other.
const MAIN_KEYS: [&str; 11] = [
    "closedAt",
    "folder",
    "id",
    "messages",
    "name",
    "number",
    "origin",
    "source",
    "tooLong",
    "truncated",
    "version",
];

fn titled_import(n: u32) -> Entry {
    Entry {
        name: Some("ซ่อมหน้า login ของร้าน ".repeat(3).trim().to_owned()),
        folder: Some("/Users/a/Downloads/ร้านค้า".to_owned()),
        ..imported(n, Source::ImportedClaudeCode, Some(ORIGIN))
    }
}

#[test]
fn an_imported_entry_with_a_title_and_a_folder_round_trips_and_adds_no_key() {
    let (_tmp, store) = store();
    let mut st = State::new();
    let entry = titled_import(1);
    store.put(&mut st, &entry).unwrap();
    let listing = store.list(&mut st).unwrap();
    assert_eq!(listing.entries[0].name, entry.name);
    assert_eq!(listing.entries[0].folder, entry.folder);
    assert_eq!(listing.entries[0].origin.as_deref(), Some(ORIGIN));
    // The file holds exactly the keys main@7f41335 has, no more.
    let on_disk: serde_json::Value =
        serde_json::from_slice(&std::fs::read(store.path(&id(1))).unwrap()).unwrap();
    let mut keys: Vec<&str> = on_disk
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort_unstable();
    assert_eq!(keys, MAIN_KEYS);
    assert_eq!(on_disk["source"], "imported-claude-code");
}

#[test]
fn a_stored_imported_entry_parses_with_main_7f41335_rules() {
    // Written by hand in main's shape (its `Entry`, `Source` and `check` are unchanged by this PR, `git diff main --
    // desktop/src-tauri/src/chat_history.rs` is empty): both sources, a title and a folder, strict decode.
    for source in ["imported-claude-code", "imported-codex"] {
        let json = format!(
            r#"{{"version":1,"id":"{}","source":"{source}","number":0,"name":"Fix the login page","folder":"/Users/a/Downloads","closedAt":1000,"truncated":false,"tooLong":false,"messages":[{{"role":"user","text":"hi"}}],"origin":"{ORIGIN}"}}"#,
            id(7)
        );
        let entry = decode(json.as_bytes(), &id(7)).unwrap_or_else(|_| panic!("{source} refused"));
        assert_eq!(entry.name.as_deref(), Some("Fix the login page"));
        assert_eq!(entry.folder.as_deref(), Some("/Users/a/Downloads"));
    }
    // What this build writes is read by the same strict decode.
    let written = serde_json::to_vec(&titled_import(8)).unwrap();
    assert!(decode(&written, &id(8)).is_ok());
}

#[test]
fn an_imported_entry_with_a_folder_the_old_rules_refuse_is_refused_by_both() {
    // The cap and the spoof rule are the ones `check` has always had: a folder over the cap, or with a control or bidi
    // character, never reaches the disk (the page and the host's `clean_folder` drop it first).
    for folder in [
        "x".repeat(folder::MAX_FOLDER + 1),
        "/a/b\u{202E}c".to_owned(),
    ] {
        let entry = Entry {
            folder: Some(folder),
            ..titled_import(2)
        };
        assert_eq!(check(&entry), Err(HistoryError::Invalid));
    }
    assert_eq!(check(&titled_import(3)), Ok(()));
}
