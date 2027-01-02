use super::*;

const DRAFT: &str = "draft:00000000000000000000000000000001";
const OTHER: &str = "draft:00000000000000000000000000000002";
// A 1×1 PNG fixture, inspected by the same cache as live input.
const PNG: &[u8] = &[
    137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0,
    0, 0, 31, 21, 196, 137, 0, 0, 0, 13, 73, 68, 65, 84, 120, 156, 99, 248, 207, 192, 240, 31, 0,
    5, 0, 1, 255, 137, 153, 61, 29, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
];

fn snapshot(outside: bool) -> Snapshot {
    Snapshot {
        name: "sample.png".into(),
        display: "sample.png".into(),
        bytes: if outside {
            b"outside text\n".to_vec()
        } else {
            PNG.to_vec()
        },
        needs_consent: outside,
    }
}

#[test]
fn a_draft_cannot_switch_folders_and_a_retired_task_is_not_known() {
    let scopes = Scopes::default();
    let first = Path::new("/first");
    let second = Path::new("/second");
    scopes.bind_draft(DRAFT, first.into(), None, None).unwrap();
    assert!(scopes.bind_draft(DRAFT, second.into(), None, None).is_err());
    assert!(!scopes.matches_draft(DRAFT, second));
    assert!(scopes.matches_draft(DRAFT, first));
    assert!(!scopes.matches_started_draft(DRAFT, Some(first), Some(DirId { dev: 1, ino: 2 })));
    scopes.activate(5, second.into(), None);
    assert_eq!(scopes.folder(&task(5)).unwrap().path, second);
    scopes.forget_task(5);
    assert!(scopes.folder(&task(5)).is_err());
}

#[cfg(unix)]
#[test]
fn pending_bytes_are_not_cached_and_confirm_is_scoped_and_single_use() {
    let root = tempfile::tempdir().unwrap();
    let cache = Cache::new(root.path().join("cache")).unwrap();
    let scopes = Scopes::default();
    let folder = scopes
        .bind_draft(DRAFT, "/first".into(), None, Some(&cache))
        .unwrap();
    let mut found = Found::default();
    scopes
        .add(
            DRAFT,
            &folder,
            Some(&cache),
            &mut found,
            vec![snapshot(true)],
        )
        .unwrap();
    assert!(found.files.is_empty());
    assert_eq!(
        std::fs::read_dir(root.path().join("cache"))
            .unwrap()
            .count(),
        0
    );
    let pending = found.pending[0].image.as_ref().unwrap();
    assert!(!pending.preview);
    assert_eq!(
        scopes.confirm(OTHER, &pending.id, &cache),
        Err(PENDING_EXPIRED)
    );
    let attached = scopes.confirm(DRAFT, &pending.id, &cache).unwrap();
    let id = attached.image.unwrap().id;
    assert_eq!(
        scopes.confirm(DRAFT, &pending.id, &cache),
        Err(PENDING_EXPIRED)
    );
    assert!(cache.preview(&id).is_none());
    let files = cache.resolve(DRAFT, &[id], None).unwrap();
    assert_eq!(std::fs::read(&files[0].path).unwrap(), b"outside text\n");
}

#[cfg(unix)]
#[test]
fn pending_expiry_is_distinct_from_invalid_ids_and_cache_errors() {
    let root = tempfile::tempdir().unwrap();
    let cache_path = root.path().join("cache");
    let cache = Cache::new(&cache_path).unwrap();
    let scopes = Scopes::default();
    let folder = scopes
        .bind_draft(DRAFT, "/first".into(), None, Some(&cache))
        .unwrap();
    let mut found = Found::default();
    scopes
        .add(
            DRAFT,
            &folder,
            Some(&cache),
            &mut found,
            vec![snapshot(true), snapshot(true)],
        )
        .unwrap();
    let expired = &found.pending[0].image.as_ref().unwrap().id;
    let live = &found.pending[1].image.as_ref().unwrap().id;
    scopes.lock().pending[0].expires = Instant::now();
    assert_eq!(scopes.confirm(DRAFT, expired, &cache), Err(PENDING_EXPIRED));
    assert_eq!(scopes.discard(DRAFT, expired), Err(PENDING_EXPIRED));
    assert_eq!(scopes.confirm(DRAFT, "invalid", &cache), Err(FAILED));
    assert_eq!(scopes.discard(DRAFT, "invalid"), Err(FAILED));
    std::fs::remove_dir(cache_path).unwrap();
    assert_eq!(scopes.confirm(DRAFT, live, &cache), Err(FAILED));
}

#[cfg(unix)]
#[test]
fn promotion_moves_only_confirmed_files_and_invalidates_old_workers() {
    let root = tempfile::tempdir().unwrap();
    let cache = Cache::new(root.path().join("cache")).unwrap();
    let scopes = Scopes::default();
    let folder = scopes
        .bind_draft(DRAFT, "/first".into(), None, Some(&cache))
        .unwrap();
    let mut found = Found::default();
    scopes
        .add(
            DRAFT,
            &folder,
            Some(&cache),
            &mut found,
            vec![snapshot(false), snapshot(true)],
        )
        .unwrap();
    let id = found.files[0].image.as_ref().unwrap().id.clone();
    let pending = found.pending[0].image.as_ref().unwrap();
    assert!(
        scopes
            .promote(DRAFT, Path::new("/other"), 5, Some(&cache))
            .is_err()
    );
    scopes
        .promote(DRAFT, folder.path.as_path(), 5, Some(&cache))
        .unwrap();
    assert!(scopes.confirm(DRAFT, &pending.id, &cache).is_err());
    assert!(
        cache
            .resolve(DRAFT, std::slice::from_ref(&id), None)
            .is_err()
    );
    assert!(
        cache
            .resolve(&task(5), std::slice::from_ref(&id), None)
            .is_ok()
    );
    scopes
        .bind_draft(DRAFT, "/first".into(), None, Some(&cache))
        .unwrap();
    assert!(
        scopes
            .add(
                DRAFT,
                &folder,
                Some(&cache),
                &mut Found::default(),
                vec![snapshot(false)]
            )
            .is_err()
    );
    scopes.close(Some(&cache));
    assert!(
        cache
            .resolve(&task(5), std::slice::from_ref(&id), None)
            .is_err()
    );
    assert!(
        scopes
            .bind_draft(DRAFT, "/first".into(), None, Some(&cache))
            .is_err()
    );
}

#[cfg(unix)]
#[test]
fn paste_names_are_content_based_and_survive_promotion_until_task_retirement() {
    let root = tempfile::tempdir().unwrap();
    let cache = Cache::new(root.path().join("cache")).unwrap();
    let scopes = Scopes::default();
    let path = Path::new("/first");
    let binding = scopes
        .bind_draft(DRAFT, path.into(), None, Some(&cache))
        .unwrap();
    let mut found = Found::default();
    scopes
        .add_paste(
            DRAFT,
            &binding,
            Some(&cache),
            None,
            b"\0binary".to_vec(),
            &mut found,
        )
        .unwrap();
    assert!(found.files.is_empty());
    assert!(found.pending.is_empty());
    assert_eq!(found.reasons["unsupported"], 1);
    scopes
        .add_paste(
            DRAFT,
            &binding,
            Some(&cache),
            Some("renamed.png".into()),
            b"text".to_vec(),
            &mut found,
        )
        .unwrap();
    assert!(found.files.is_empty());
    assert_eq!(found.pending[0].name, "renamed.png");
    let pending = found.pending[0].image.as_ref().unwrap();
    assert!(!pending.preview && pending.width.is_none() && pending.height.is_none());
    assert_eq!(
        std::fs::read_dir(root.path().join("cache"))
            .unwrap()
            .count(),
        0
    );
    let staged = scopes
        .confirm(DRAFT, &pending.id, &cache)
        .unwrap()
        .image
        .unwrap()
        .id;
    let files = cache.resolve(DRAFT, &[staged], Some(false)).unwrap();
    assert_eq!(std::fs::read(&files[0].path).unwrap(), b"text");
    scopes
        .add_paste(
            DRAFT,
            &binding,
            Some(&cache),
            None,
            vec![b'x'; MAX_TEXT_BYTES + 1],
            &mut found,
        )
        .unwrap();
    assert_eq!(found.reasons["outside_text_too_large"], 1);
    scopes
        .add_paste(
            DRAFT,
            &binding,
            Some(&cache),
            None,
            PNG.to_vec(),
            &mut found,
        )
        .unwrap();
    assert_eq!(found.files[0].name, "image.png");
    assert_eq!(found.files[0].size, PNG.len() as u64);
    let first_id = found.files[0].image.as_ref().unwrap().id.clone();
    scopes.promote(DRAFT, path, 5, Some(&cache)).unwrap();
    assert!(scopes.folder(&task(5)).is_err());
    scopes.activate(5, path.into(), None);
    let live = scopes.folder(&task(5)).unwrap();
    let gif = b"GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff\x2c\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02\x44\x01\x00\x3b";
    scopes
        .add_paste(
            &task(5),
            &live,
            Some(&cache),
            Some("/not/a/name".into()),
            gif.to_vec(),
            &mut found,
        )
        .unwrap();
    assert_eq!(found.files[1].name, "image-2.gif");
    scopes
        .add_paste(
            &task(5),
            &live,
            Some(&cache),
            Some("name from paste.png".into()),
            PNG.to_vec(),
            &mut found,
        )
        .unwrap();
    assert_eq!(found.files[2].name, "name from paste.png");
    assert_eq!(cache.preview(&first_id).unwrap().bytes, PNG);
    scopes.forget_task(5);
    cache.drop_scope(&task(5));
    assert!(cache.preview(&first_id).is_none());
    assert!(
        scopes
            .add_paste(
                &task(5),
                &live,
                Some(&cache),
                None,
                PNG.to_vec(),
                &mut found
            )
            .is_err()
    );
}

#[cfg(unix)]
#[test]
fn a_failed_start_revokes_promoted_cache_authority_without_affecting_other_drafts() {
    let root = tempfile::tempdir().unwrap();
    let cache = Cache::new(root.path().join("cache")).unwrap();
    let scopes = Scopes::default();
    let draft = scopes
        .bind_draft(DRAFT, "/first".into(), None, Some(&cache))
        .unwrap();
    let other = scopes
        .bind_draft(OTHER, "/other".into(), None, Some(&cache))
        .unwrap();
    let mut failed = Found::default();
    let mut kept = Found::default();
    scopes
        .add(
            DRAFT,
            &draft,
            Some(&cache),
            &mut failed,
            vec![snapshot(false)],
        )
        .unwrap();
    scopes
        .add(
            OTHER,
            &other,
            Some(&cache),
            &mut kept,
            vec![snapshot(false)],
        )
        .unwrap();
    let failed = &failed.files[0].image.as_ref().unwrap().id;
    let kept = &kept.files[0].image.as_ref().unwrap().id;
    scopes
        .promote(DRAFT, Path::new("/first"), 5, Some(&cache))
        .unwrap();
    assert!(
        cache
            .resolve(&task(5), std::slice::from_ref(failed), None)
            .is_ok()
    );
    scopes.retire_startup(5, Some(&cache));
    assert!(cache.preview(failed).is_none());
    assert!(cache.preview(kept).is_some());
    assert!(scopes.folder(&task(5)).is_err());
    assert!(
        scopes
            .add(
                DRAFT,
                &draft,
                Some(&cache),
                &mut Found::default(),
                vec![snapshot(false)]
            )
            .is_err()
    );
}

#[cfg(unix)]
#[test]
fn clearing_home_scope_for_folder_switch_revokes_existing_and_late_results() {
    let root = tempfile::tempdir().unwrap();
    let cache = Cache::new(root.path().join("cache")).unwrap();
    let scopes = Scopes::default();
    let before = scopes
        .bind_draft(DRAFT, "/first".into(), None, Some(&cache))
        .unwrap();
    let mut found = Found::default();
    scopes
        .add(
            DRAFT,
            &before,
            Some(&cache),
            &mut found,
            vec![snapshot(false), snapshot(true)],
        )
        .unwrap();
    let image = &found.files[0].image.as_ref().unwrap().id;
    let pending = &found.pending[0].image.as_ref().unwrap().id;
    scopes.clear_draft(DRAFT, Some(&cache)).unwrap();
    let after = scopes
        .bind_draft(OTHER, "/other".into(), None, Some(&cache))
        .unwrap();
    assert!(cache.preview(image).is_none());
    assert!(scopes.confirm(DRAFT, pending, &cache).is_err());
    assert!(scopes.confirm(OTHER, pending, &cache).is_err());
    assert!(
        scopes
            .add(
                DRAFT,
                &before,
                Some(&cache),
                &mut Found::default(),
                vec![snapshot(false)]
            )
            .is_err()
    );
    assert!(
        scopes
            .add(
                OTHER,
                &after,
                Some(&cache),
                &mut Found::default(),
                vec![snapshot(false)]
            )
            .is_ok()
    );
}

#[cfg(unix)]
#[test]
fn a_stopped_tasks_file_can_be_removed_but_never_through_another_scope() {
    let root = tempfile::tempdir().unwrap();
    let cache = Cache::new(root.path().join("cache")).unwrap();
    let scopes = Scopes::default();
    scopes.activate(5, "/first".into(), None);
    scopes.activate(6, "/other".into(), None);
    let id = cache.add(&task(5), "sample.png", PNG, true).unwrap().id;
    scopes.forget_task(5);
    // Another task (one never seen too), a draft that is bound and one that is not, and a scope of no known shape.
    assert!(scopes.remove(&task(6), &id, &cache).is_err());
    assert!(scopes.remove(&task(7), &id, &cache).is_err());
    scopes
        .bind_draft(DRAFT, "/first".into(), None, Some(&cache))
        .unwrap();
    assert!(scopes.remove(DRAFT, &id, &cache).is_err());
    assert!(scopes.remove(OTHER, &id, &cache).is_err());
    assert!(scopes.remove("task:5", &id, &cache).is_err());
    assert!(cache.preview(&id).is_some());
    scopes.remove(&task(5), &id, &cache).unwrap();
    assert!(cache.preview(&id).is_none());
}

#[cfg(unix)]
#[test]
fn a_draft_without_its_binding_cannot_remove_its_file() {
    let root = tempfile::tempdir().unwrap();
    let cache = Cache::new(root.path().join("cache")).unwrap();
    let scopes = Scopes::default();
    let id = cache.add(DRAFT, "sample.png", PNG, true).unwrap().id;
    assert!(scopes.remove(DRAFT, &id, &cache).is_err());
    assert!(cache.preview(&id).is_some());
}
