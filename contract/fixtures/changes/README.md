Synthetic chela stream-json fixtures (one chela event per line) for the changed-files tracker
(item 5). `bridge/tests/changes.rs` replays each `*.jsonl` through `Session::with_root("/work")`
and compares the final snapshot with `*.expected.json` (one `changed_files` frame).

synthetic — tool names and input shapes follow chela 1.49.x (`write_file {path, content}`,
`edit_file {path, old_string, new_string}`); re-check against a real chela run.
