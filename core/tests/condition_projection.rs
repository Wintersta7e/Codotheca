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

// ---------------------------------------------------------------------------------------------
// §53.2 — the six NULL conditions, each alone, through the production `projects.get` route.
// ---------------------------------------------------------------------------------------------

#[path = "support/detail_rig.rs"]
mod detail_rig;

use codotheca_core::detail::get::handle_project_get;
use codotheca_core::protocol::{DebtSource, ProjectDetail, ProjectLifecycle};
use detail_rig::{Rig, NOW};
use serde_json::{json, Value};

const DAY: i64 = 86_400;

/// One project, one present copy, its stored band `dormant` and its clock forty days old — none
/// of the NULL conditions holds. Written to the columns: this reads the stored band, it does not
/// derive one.
fn base() -> Rig {
    let rig = Rig::new();
    rig.project(1, "alpha");
    rig.location(1, 1, "/alpha", "present", None, None, Some(NOW));
    rig.conn()
        .execute(
            "UPDATE project SET condition_signal = 'dormant', last_interaction_at = ?1
              WHERE id = 1",
            [NOW - 40 * DAY],
        )
        .unwrap();
    rig
}

fn set(rig: &Rig, sql: &str) {
    rig.conn().execute(sql, []).unwrap();
}

/// The detail and its wire `conditionProjection`, the key asserted present so a missing key
/// cannot pass for NULL.
fn answer(rig: &Rig) -> (ProjectDetail, Value) {
    let detail = handle_project_get(&rig.ctx(), json!({ "id": 1 })).expect("detail");
    let payload = serde_json::to_value(&detail).expect("encode");
    assert!(
        payload
            .as_object()
            .is_some_and(|o| o.contains_key("conditionProjection")),
        "the field must be present, never absent"
    );
    let projection = payload["conditionProjection"].clone();
    eprintln!("conditionProjection = {projection}");
    (detail, projection)
}

fn holds() -> Value {
    json!({ "horizonDays": 90, "signal": "neglected" })
}

#[test]
fn ac_p4_53_2_none_holds() {
    let (_, projection) = answer(&base());
    assert_eq!(projection, holds());
}

#[test]
fn ac_p4_53_2_band_null() {
    let rig = base();
    set(
        &rig,
        "UPDATE project SET condition_signal = NULL WHERE id = 1",
    );
    assert_eq!(answer(&rig).1, Value::Null);
}

#[test]
fn ac_p4_53_2_band_offline() {
    let rig = base();
    set(
        &rig,
        "UPDATE project SET condition_signal = 'offline' WHERE id = 1",
    );
    assert_eq!(answer(&rig).1, Value::Null);
}

#[test]
fn ac_p4_53_2_band_empty() {
    let rig = base();
    set(
        &rig,
        "UPDATE project SET condition_signal = 'empty' WHERE id = 1",
    );
    assert_eq!(answer(&rig).1, Value::Null);
}

#[test]
fn ac_p4_53_2_clock_null() {
    let rig = base();
    set(
        &rig,
        "UPDATE project SET last_interaction_at = NULL WHERE id = 1",
    );
    assert_eq!(answer(&rig).1, Value::Null);
}

#[test]
fn ac_p4_53_2_reference() {
    let rig = base();
    set(&rig, "UPDATE project SET is_reference = 1 WHERE id = 1");
    assert_eq!(answer(&rig).1, Value::Null);
}

#[test]
fn ac_p4_53_2_archived() {
    let rig = base();
    set(&rig, "UPDATE project SET is_archived = 1 WHERE id = 1");
    assert_eq!(answer(&rig).1, Value::Null);
}

/// A live, all-`ok` reading: authored, enrolled, and a complete sweep with zero items for every
/// source. The band stays `dormant`, because `live` and `idle` hold `done` off.
#[test]
fn ac_p4_53_2_lifecycle_done() {
    let rig = base();
    rig.conn()
        .execute(
            "UPDATE project SET authored_by_user = 1, lineage_key = 'abc123',
                                acknowledged_at = ?1
              WHERE id = 1",
            [NOW],
        )
        .unwrap();
    for source in DebtSource::ALL {
        let Value::String(slug) = serde_json::to_value(source).unwrap() else {
            panic!("{source:?} must serialise to its slug");
        };
        rig.conn()
            .execute(
                "INSERT INTO debt_sweep (project_id, source, outcome, item_count, observed_at)
                 VALUES (1, ?1, 'complete', 0, ?2)",
                rusqlite::params![slug, NOW - 60],
            )
            .unwrap();
    }
    let (detail, projection) = answer(&rig);
    eprintln!(
        "lifecycle = {:?}, health = {}",
        detail.row.lifecycle,
        serde_json::to_value(&detail.health).unwrap()
    );
    assert_eq!(
        detail.row.lifecycle,
        ProjectLifecycle::Done,
        "the fixture must reach done"
    );
    assert_eq!(projection, Value::Null);
}

/// An open session: a launch target first, because a session row without one cannot be described
/// over the protocol and the route answers `INTERNAL`.
#[test]
fn ac_p4_53_2_session_open() {
    let rig = base();
    set(
        &rig,
        "INSERT INTO launch_target (id, project_id, location_id, kind, name, exec_bytes,
                                    sort_index)
         VALUES (1, 1, 1, 'editor', 'an editor', X'2F65', 0)",
    );
    rig.conn()
        .execute(
            "INSERT INTO session (project_id, location_id, target_id, started_at)
             VALUES (1, 1, 1, ?1)",
            [NOW - 600],
        )
        .unwrap();
    let (detail, projection) = answer(&rig);
    assert!(
        detail.live_session.is_some(),
        "the fixture must hold a session open"
    );
    assert_eq!(projection, Value::Null);
}

#[test]
fn ac_p4_53_2_fully_excluded() {
    let rig = base();
    set(
        &rig,
        "UPDATE location SET excluded = 1 WHERE project_id = 1",
    );
    let (detail, projection) = answer(&rig);
    assert!(detail.row.is_excluded, "the fixture must read excluded");
    assert_eq!(projection, Value::Null);
}

#[test]
fn ac_p4_53_2_partially_excluded() {
    let rig = base();
    rig.location(2, 1, "/alpha-copy", "present", None, None, Some(NOW));
    set(&rig, "UPDATE location SET excluded = 1 WHERE id = 2");
    let (detail, projection) = answer(&rig);
    assert!(
        !detail.row.is_excluded,
        "one allowed copy keeps the project in"
    );
    assert_eq!(projection, holds());
}
