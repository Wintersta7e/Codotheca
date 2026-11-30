//! §53.2 — the condition ladder has one statement, and the projection reads it.
//!
//! Compiled only under `testkit`, as every `projects.get` rig in this directory is.
#![cfg(feature = "testkit")]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use std::fs;
use std::path::{Path, PathBuf};

/// The four bounded arms of §5.4's ladder; the fifth is the catch-all and has no text to find.
const ARMS: [&str; 4] = ["0..=7 =>", "8..=30 =>", "31..=90 =>", "91..=365 =>"];

fn rust_files(dir: &Path, out: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            rust_files(&path, out);
        } else if path.extension().is_some_and(|e| e == "rs") {
            out.push(path);
        }
    }
}

#[test]
fn ac_p4_53_1_one_ladder_in_core_src() {
    let root = Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/src"));
    let mut files = Vec::new();
    rust_files(root, &mut files);
    files.sort();
    eprintln!("scanned {} files under core/src", files.len());
    assert!(
        !files.is_empty(),
        "the scan read no file, so it proves nothing"
    );

    for arm in ARMS {
        let mut hits = Vec::new();
        for file in &files {
            let text = fs::read_to_string(file).unwrap();
            for (n, line) in text.lines().enumerate() {
                if !line.trim_start().starts_with("//") && line.contains(arm) {
                    let rel = file.strip_prefix(root).unwrap().display().to_string();
                    hits.push(format!("{}:{}", rel.replace('\\', "/"), n + 1));
                }
            }
        }
        eprintln!("{arm} found {} {hits:?}", hits.len());
        assert_eq!(hits.len(), 1, "{arm} must be stated once, found {hits:?}");
        assert!(
            hits[0].starts_with("derive/condition.rs:"),
            "{arm} must live in derive/condition.rs, found {hits:?}"
        );
    }
}
