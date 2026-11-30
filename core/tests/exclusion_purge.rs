//! §56.6 as amended by U35, GA19, GA22 and GA24: what an exclusion add purges of the text already
//! read from the copies it newly covers, the class every derivable registry entry takes, and the
//! evaluator guard that keeps a purged check purged.

#![cfg(feature = "testkit")]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

#[path = "support/detail_rig.rs"]
mod detail_rig;

use codotheca_core::clock::LocalInstant;
use codotheca_core::completion::inputs::NotScorable;
use codotheca_core::completion::{evaluate_and_write, set_check_na, Written};
use codotheca_core::detail::dispatch_detail_command;
use codotheca_core::exclusion::purge::{
    purge_newly_covered, PurgeClass, PurgeReport, PURGED_CHECKS, PURGE_CLASSES,
};
use codotheca_core::exclusion::store::CoverageDelta;
use codotheca_core::index::sidecar::{Classification, Entry, CLASSIFIED};
use codotheca_core::proto::txguard::TxGuard;
use codotheca_core::protocol::{CompletionCheck, LocationId, ProjectId};
use detail_rig::{Rig, NOW};
use rusqlite::{params, Connection};

fn wire<T: serde::Serialize>(value: &T) -> String {
    serde_json::to_value(value)
        .unwrap()
        .as_str()
        .unwrap()
        .to_owned()
}

/// Every distinct derivable entry of the sidecar registry, in registry order.
fn derivable_entries() -> Vec<Entry> {
    let mut out: Vec<Entry> = Vec::new();
    for (entry, class) in CLASSIFIED {
        if matches!(class, Classification::Derivable { .. }) && !out.contains(entry) {
            out.push(*entry);
        }
    }
    out
}

/// AC-P4-56-24: every derivable entry carries exactly one purge class, and no class names an
/// entry the registry does not hold as derivable.
#[test]
fn ac_p4_56_24_every_derivable_registry_entry_has_a_purge_class() {
    let derivable = derivable_entries();
    let mut missing = Vec::new();
    for entry in &derivable {
        let classes = PURGE_CLASSES.iter().filter(|(e, _)| e == entry).count();
        if classes != 1 {
            missing.push(format!("{entry:?} carries {classes} purge classes"));
        }
    }
    let stray: Vec<String> = PURGE_CLASSES
        .iter()
        .filter(|(e, _)| !derivable.contains(e))
        .map(|(e, _)| format!("{e:?}"))
        .collect();
    let count = |wanted: fn(&PurgeClass) -> bool| {
        PURGE_CLASSES
            .iter()
            .filter(|(_, class)| wanted(class))
            .count()
    };
    let location = count(|c| *c == PurgeClass::Location);
    let project = count(|c| *c == PurgeClass::Project);
    let cache = count(|c| *c == PurgeClass::LibraryCache);
    let kept = count(|c| *c == PurgeClass::KeptU35);
    let none = count(|c| matches!(c, PurgeClass::NoRepositoryText(_)));
    eprintln!(
        "purge classes: {} classified ({location} location, {project} project, {cache} cache, \
         {kept} kept, {none} none)",
        PURGE_CLASSES.len()
    );
    eprintln!("project_check: Section(\"check_na\"), derived columns purged");

    assert!(
        !derivable.is_empty(),
        "the registry holds no derivable entry"
    );
    assert!(!PURGE_CLASSES.is_empty(), "no entry carries a purge class");
    assert!(missing.is_empty(), "unclassified: {missing:?}");
    assert!(stray.is_empty(), "classified but not derivable: {stray:?}");
    let silent: Vec<String> = PURGE_CLASSES
        .iter()
        .filter(|(_, c)| matches!(c, PurgeClass::NoRepositoryText(why) if why.trim().is_empty()))
        .map(|(e, _)| format!("{e:?}"))
        .collect();
    assert!(
        silent.is_empty(),
        "a none class without its reason: {silent:?}"
    );
    assert!(
        CLASSIFIED.contains(&(
            Entry::Table("project_check"),
            Classification::Section("check_na")
        )),
        "project_check is no longer the check_na section the purge writes the derived columns of"
    );
}

/// GA22: the eight keys whose evidence is read from the repository are purged; the two whose
/// evidence is forge data stay.
#[test]
fn the_check_keys_split_eight_purged_and_two_kept() {
    let purged: Vec<String> = PURGED_CHECKS.iter().map(wire).collect();
    let kept: Vec<String> = CompletionCheck::ALL
        .iter()
        .filter(|k| !PURGED_CHECKS.contains(k))
        .map(wire)
        .collect();
    eprintln!(
        "purged {}: {}; kept {}: {}",
        purged.len(),
        purged.join(" "),
        kept.len(),
        kept.join(" ")
    );
    assert_eq!(
        purged,
        ["remote", "readme", "license", "tests", "ci", "pushed", "deps", "release"]
    );
    assert_eq!(kept, ["description", "ciGreen"]);
}

const ALPHA: i64 = 1; // one copy, covered: leaves the shelf
const BETA: i64 = 2; // one copy covered, one allowed: partially excluded
const GAMMA: i64 = 3; // untouched, its content scan incomplete
const DELTA: i64 = 4; // one copy, covered: leaves, its description the user's own note

const AT: LocalInstant = LocalInstant {
    unix: NOW,
    offset_min: 0,
};

/// The project-scope tables, read from the registry rather than restated.
fn project_tables() -> Vec<&'static str> {
    PURGE_CLASSES
        .iter()
        .filter_map(|(entry, class)| match (entry, class) {
            (Entry::Table(table), PurgeClass::Project) => Some(*table),
            _ => None,
        })
        .collect()
}

/// One row of every project-scope table for `project`; the set seeded must equal the registry's.
fn seed_project_rows(conn: &Connection, project: i64) -> Vec<&'static str> {
    let p = project;
    conn.execute(
        "INSERT INTO peek_cache (project_id, readme_excerpt, recent_commits_json, computed_at)
         VALUES (?1, 'a readme line', '[\"a subject\"]', ?2)",
        params![p, NOW],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO fts_commits (project_id, subjects) VALUES (?1, 'a subject')",
        [p],
    )
    .unwrap();
    // BETA's scan is complete, every other one is not.
    let complete = (p == BETA).then_some("h");
    conn.execute(
        "INSERT INTO project_content_scan
           (project_id, head_oid, complete_head_oid, blobs_total, blobs_pending,
            predicate_version, has_readme, has_license, has_tests, has_ci,
            presence_observed_at, enumerated_at, completed_at)
         VALUES (?1, 'h', ?2, 10, ?3, 1, 'present', 'present', 'present', 'present', ?4, ?4, ?5)",
        params![
            p,
            complete,
            if complete.is_some() { 0 } else { 4 },
            NOW,
            complete.map(|_| NOW)
        ],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO debt_item
           (project_id, subject_key, source, fingerprint, state, scoring, salient_text,
            first_seen_at, last_seen_at)
         VALUES (?1, ?2, 'todo_marker', 'f', 'open', 'scored', 'TODO a secret', ?3, ?3)",
        params![p, format!("s{p}"), NOW],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO debt_sweep (project_id, source, outcome, item_count, observed_at)
         VALUES (?1, 'todo_marker', 'complete', 1, ?2)",
        params![p, NOW],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO project_dependency
           (project_id, ecosystem, package_name, version, source_path, observed_at)
         VALUES (?1, 'npm', ?2, '1.0.0', 'package-lock.json', ?3)",
        params![p, format!("pkg-{p}"), NOW],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO project_dependency_scan
           (project_id, observed_at, files_matched, dirs_entered, unresolved_manifests, complete)
         VALUES (?1, ?2, 1, 1, 0, 1)",
        params![p, NOW],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO project_lockfile (project_id, source_path, ecosystem, read_state, observed_at)
         VALUES (?1, 'package-lock.json', 'npm', 'parsed', ?2)",
        params![p, NOW],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO project_job_state (project_id, job, state, at, cursor)
         VALUES (?1, 'j7', 'ok', ?2, '4')",
        params![p, NOW],
    )
    .unwrap();
    vec![
        "peek_cache",
        "fts_commits",
        "project_content_scan",
        "debt_item",
        "debt_sweep",
        "project_dependency",
        "project_dependency_scan",
        "project_lockfile",
        "project_job_state",
    ]
}

/// The rows U35 keeps, one of each per project.
fn seed_kept_rows(conn: &Connection, project: i64) {
    let p = project;
    conn.execute(
        "INSERT INTO project_committer (project_id, email, commits) VALUES (?1, 'me@example.org', 3)",
        [p],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO session (project_id, location_id, started_at, ended_at, credited_seconds,
                              close_reason)
         VALUES (?1, NULL, ?2, ?3, 60, 'stop')",
        params![p, NOW - 120, NOW - 60],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO art_scene (project_id, scene_hash, scene_json, schema_version, state)
         VALUES (?1, 'hash', '{}', 1, 'ready')",
        [p],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO health_delta (project_id, ts, layer, from_value, to_value, detected_in)
         VALUES (?1, ?2, 'dust', 1.0, 0.5, 'background')",
        params![p, NOW],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO advisory_notified (project_id, advisory_id, at, seeded) VALUES (?1, 'ADV-1', ?2, 0)",
        params![p, NOW],
    )
    .unwrap();
}

/// What one test reads back: the rig after the purge and the report it returned.
struct Purged {
    rig: Rig,
    report: PurgeReport,
    /// Every kept table's fingerprint before the purge, to compare against after.
    kept_before: Vec<(&'static str, String)>,
    /// `(project, table, rows)` for every project-scope table of BETA and GAMMA before the purge.
    rows_before: Vec<(i64, &'static str, i64)>,
}

const KEPT_TABLES: &[&str] = &[
    "project_committer",
    "session",
    "art_scene",
    "health_delta",
    "advisory_notified",
    "advisory",
    "scan_run",
    "scan_problem",
    "remote_repo",
    "collection_member",
];

/// Four projects (see the constants), every project-scope row, kept rows, a library cache, two
/// advisory triples and three gitlinks; then the copies of ALPHA and DELTA and BETA's first copy
/// are covered — `excluded = 1` and the delta, as `apply_coverage` writes them — and purged in
/// one transaction.
#[expect(clippy::too_many_lines, reason = "one fixture, read top to bottom")]
fn purged() -> Purged {
    let rig = Rig::new();
    for (id, name) in [
        (ALPHA, "alpha"),
        (BETA, "beta"),
        (GAMMA, "gamma"),
        (DELTA, "delta"),
    ] {
        rig.project(id, name);
    }
    rig.location(
        1,
        ALPHA,
        "/r/secret/alpha",
        "present",
        Some("main"),
        Some(0),
        Some(NOW),
    );
    rig.location(
        2,
        BETA,
        "/r/secret/beta",
        "present",
        Some("hidden-work"),
        Some(0),
        Some(NOW),
    );
    rig.location(
        3,
        BETA,
        "/r/open/beta",
        "present",
        Some("main"),
        Some(0),
        Some(NOW),
    );
    rig.location(
        4,
        GAMMA,
        "/r/open/gamma",
        "present",
        Some("main"),
        Some(0),
        Some(NOW),
    );
    rig.location(
        5,
        DELTA,
        "/r/secret/delta",
        "present",
        Some("main"),
        Some(0),
        Some(NOW),
    );
    let conn = rig.conn();
    conn.execute(
        "UPDATE location SET interrupted_op = 'rebase', latest_tag_name = 'v1-secret',
                             latest_tag_basis = 'basis', refstate_observed_at = ?1",
        [NOW],
    )
    .unwrap();
    conn.execute(
        "UPDATE project SET authored_by_user = 1, archetype = 'library',
                            last_commit_subject = 'fix: a secret', condition_signal = 'live',
                            condition_material = 'live', description = 'from the readme',
                            description_source = 'readme', is_pinned = 1, notes = 'mine'",
        [],
    )
    .unwrap();
    conn.execute(
        "UPDATE project SET description = 'my own words', description_source = 'note'
          WHERE id = ?1",
        [DELTA],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO collection (id, name, kind) VALUES (1, 'mine', 'manual')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO collection_member (collection_id, project_id) VALUES (1, ?1)",
        [ALPHA],
    )
    .unwrap();

    // Ten check rows each, and the user's ruling on ALPHA's `license` (GA24: kept).
    {
        let _guard = TxGuard::enter();
        let tx = conn.unchecked_transaction().unwrap();
        for p in [ALPHA, BETA, GAMMA, DELTA] {
            evaluate_and_write(&tx, ProjectId(p), AT).unwrap();
        }
        set_check_na(
            &tx,
            ProjectId(ALPHA),
            CompletionCheck::License,
            Some(true),
            AT,
        )
        .unwrap();
        tx.commit().unwrap();
    }

    for p in [ALPHA, BETA, GAMMA, DELTA] {
        let seeded = seed_project_rows(conn, p);
        let mut registry = project_tables();
        let mut seeded_sorted = seeded.clone();
        registry.sort_unstable();
        seeded_sorted.sort_unstable();
        assert_eq!(
            seeded_sorted, registry,
            "the fixture seeds a different set of project-scope tables than the registry names"
        );
        seed_kept_rows(conn, p);
    }
    // The library: a cache, one triple only ALPHA reads and one BETA reads too.
    conn.execute_batch(&format!(
        "INSERT INTO blob_scan (blob_oid, scanner_version, outcome, size_bytes, scanned_at)
           VALUES ('b1', 1, 'scanned', 10, {NOW});
         INSERT INTO blob_finding (blob_oid, scanner_version, ordinal_in_blob, marker,
                                   salient_sha256, salient_text_capped, line, \"column\")
           VALUES ('b1', 1, 0, 'TODO', 'x', 'TODO a secret', 1, 1);
         INSERT INTO advisory_sweep (id, started_at, complete) VALUES (1, {NOW}, 1);
         INSERT INTO advisory (advisory_id, summary, url, observed_at)
           VALUES ('ADV-1', 'a summary', 'https://advisories.invalid/1', {NOW});
         INSERT INTO advisory_triple (ecosystem, package_name, version, sweep_id, observed_at,
                                      answered)
           VALUES ('npm', 'only-alpha', '1.0.0', 1, {NOW}, 1),
                  ('npm', 'shared', '2.0.0', 1, {NOW}, 1);
         INSERT INTO advisory_match (ecosystem, package_name, version, advisory_id,
                                     fix_available)
           VALUES ('npm', 'only-alpha', '1.0.0', 'ADV-1', 0),
                  ('npm', 'shared', '2.0.0', 'ADV-1', 0);
         INSERT INTO project_dependency
           (project_id, ecosystem, package_name, version, source_path, observed_at)
           VALUES ({ALPHA}, 'npm', 'only-alpha', '1.0.0', 'package-lock.json', {NOW}),
                  ({ALPHA}, 'npm', 'shared', '2.0.0', 'package-lock.json', {NOW}),
                  ({BETA}, 'npm', 'shared', '2.0.0', 'package-lock.json', {NOW});
         INSERT INTO submodule_edge
           (parent_project_id, child_project_id, parent_location_id, path_bytes, gitlink_oid)
           VALUES ({ALPHA}, {GAMMA}, 1, X'6C6962', 'g'),
                  ({BETA}, {GAMMA}, 2, X'6C6962', 'g'),
                  ({BETA}, {GAMMA}, 3, X'766E64', 'g');
         INSERT INTO scan_run (id, generation, started_at, mode, roots_json)
           VALUES (1, 1, {NOW}, 'full', '[]');
         INSERT INTO scan_problem (scan_run_id, kind, path_display, detail)
           VALUES (1, 'unreadable_repo', '/r/secret/alpha', 'a detail');
         INSERT INTO remote_repo (provider, provider_repo_id, description, observed_at)
           VALUES ('forge', '1', 'a forge description', {NOW});"
    ))
    .unwrap();

    let kept_before = KEPT_TABLES
        .iter()
        .map(|t| (*t, rig.fingerprint(t)))
        .collect();
    let rows_before = [BETA, GAMMA]
        .into_iter()
        .flat_map(|p| project_tables().into_iter().map(move |t| (p, t)))
        .map(|(p, t)| (p, t, rows_of(conn, t, p)))
        .collect();
    let covered = [1, 2, 5];
    let report = {
        let _guard = TxGuard::enter();
        let tx = conn.unchecked_transaction().unwrap();
        for id in covered {
            tx.execute("UPDATE location SET excluded = 1 WHERE id = ?1", [id])
                .unwrap();
        }
        let delta = CoverageDelta {
            newly_covered: covered.iter().map(|id| LocationId(*id)).collect(),
            newly_uncovered: Vec::new(),
        };
        let report = purge_newly_covered(&tx, &delta).unwrap();
        tx.commit().unwrap();
        report
    };
    Purged {
        rig,
        report,
        kept_before,
        rows_before,
    }
}

fn count(conn: &Connection, sql: &str, project: i64) -> i64 {
    conn.query_row(sql, [project], |r| r.get(0)).unwrap()
}

fn rows_of(conn: &Connection, table: &str, project: i64) -> i64 {
    count(
        conn,
        &format!("SELECT count(*) FROM {table} WHERE project_id = ?1"),
        project,
    )
}

/// `(key, state, user_na, unknown_reason, observed_at)` for each of a project's check rows.
type CheckRow = (String, String, Option<i64>, Option<String>, i64);

fn checks(conn: &Connection, project: i64) -> Vec<CheckRow> {
    conn.prepare(
        "SELECT check_key, state, user_na, unknown_reason, observed_at FROM project_check
          WHERE project_id = ?1 ORDER BY check_key",
    )
    .unwrap()
    .query_map([project], |r| {
        Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
    })
    .unwrap()
    .collect::<Result<_, _>>()
    .unwrap()
}

fn completion(conn: &Connection, project: i64) -> (Option<i64>, Option<i64>) {
    conn.query_row(
        "SELECT completion_lit, completion_applicable FROM project WHERE id = ?1",
        [project],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .unwrap()
}

/// A fully excluded project loses every project-scope row and column, its covered copy its read
/// text; what U35 keeps is untouched, and the library cache is gone.
#[test]
#[expect(
    clippy::too_many_lines,
    reason = "every scope of one purge, checked against one fixture"
)]
fn a_fully_excluded_project_loses_every_project_scope_row_and_keeps_the_rest() {
    let Purged {
        rig,
        report,
        kept_before,
        ..
    } = purged();
    let conn = rig.conn();
    eprintln!("{report:?}");
    assert_eq!(
        report.locations,
        vec![LocationId(1), LocationId(2), LocationId(5)]
    );
    assert_eq!(
        report.projects_leaving,
        vec![ProjectId(ALPHA), ProjectId(DELTA)]
    );
    assert!(report.cache_cleared);

    for p in [ALPHA, DELTA] {
        for table in project_tables() {
            assert_eq!(
                rows_of(conn, table, p),
                0,
                "{table} kept a row of project {p}"
            );
        }
        let (subject, signal, material): (Option<String>, Option<String>, Option<String>) = conn
            .query_row(
                "SELECT last_commit_subject, condition_signal, condition_material
                   FROM project WHERE id = ?1",
                [p],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!((subject, signal, material), (None, None, None));
        assert_eq!(completion(conn, p), (None, None), "project {p}");
        // Eight keys read unknown / notObserved; the two forge keys stand as evaluated.
        for (key, state, _, reason, _) in checks(conn, p) {
            if ["description", "ciGreen"].contains(&key.as_str()) {
                continue;
            }
            assert_eq!(
                (state.as_str(), reason.as_deref()),
                ("unknown", Some("notObserved")),
                "project {p} key {key}"
            );
        }
    }
    // The user's ruling is kept (GA24); the user's own description too, a read one is not.
    let license = checks(conn, ALPHA)
        .into_iter()
        .find(|row| row.0 == "license")
        .unwrap();
    assert_eq!(license.2, Some(1));
    let description = |p: i64| -> (Option<String>, Option<String>) {
        conn.query_row(
            "SELECT description, description_source FROM project WHERE id = ?1",
            [p],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap()
    };
    assert_eq!(description(ALPHA), (None, None));
    assert_eq!(
        description(DELTA),
        (Some("my own words".to_owned()), Some("note".to_owned()))
    );
    let (pinned, notes): (i64, Option<String>) = conn
        .query_row(
            "SELECT is_pinned, notes FROM project WHERE id = ?1",
            [ALPHA],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!((pinned, notes.as_deref()), (1, Some("mine")));

    // Each covered copy: its ref names, tag pair and gitlinks gone, `unscanned`; the allowed
    // copy is untouched.
    for id in [1, 2, 5] {
        let row: (
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            String,
        ) = conn
            .query_row(
                "SELECT branch, interrupted_op, latest_tag_name, latest_tag_basis, presence
                   FROM location WHERE id = ?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .unwrap();
        assert_eq!(
            row,
            (None, None, None, None, "unscanned".to_owned()),
            "location {id}"
        );
        assert_eq!(
            count(
                conn,
                "SELECT count(*) FROM submodule_edge WHERE parent_location_id = ?1",
                id
            ),
            0
        );
    }
    let allowed: (Option<String>, Option<String>, String) = conn
        .query_row(
            "SELECT branch, latest_tag_name, presence FROM location WHERE id = 3",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!(
        allowed,
        (
            Some("main".to_owned()),
            Some("v1-secret".to_owned()),
            "present".to_owned()
        )
    );
    assert_eq!(
        count(
            conn,
            "SELECT count(*) FROM submodule_edge WHERE parent_location_id = ?1",
            3
        ),
        1
    );

    // The library: the cache is gone; ALPHA's own triple and its match are gone, the one BETA
    // still references stays.
    for table in ["blob_scan", "blob_finding"] {
        let rows: i64 = conn
            .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
            .unwrap();
        assert_eq!(rows, 0, "{table}");
    }
    let triples: Vec<String> = conn
        .prepare("SELECT package_name FROM advisory_triple ORDER BY package_name")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(triples, ["shared"]);
    let matches: Vec<String> = conn
        .prepare("SELECT package_name FROM advisory_match ORDER BY package_name")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(matches, ["shared"]);

    for (table, before) in kept_before {
        assert_eq!(rig.fingerprint(table), before, "{table} changed");
    }
}

/// [p4-gaps GA19] the cache delete restarts every incomplete scan left in view, and a complete
/// one stays complete; BETA, only partially excluded, keeps every project-keyed row (U35).
#[test]
fn a_partially_excluded_project_keeps_every_project_keyed_row() {
    let Purged {
        rig, rows_before, ..
    } = purged();
    let conn = rig.conn();
    assert!(
        !rows_before.is_empty(),
        "no project-scope table was counted"
    );
    for (p, table, before) in rows_before {
        assert!(
            before > 0,
            "the fixture seeded no {table} row for project {p}"
        );
        assert_eq!(
            rows_of(conn, table, p),
            before,
            "{table} lost a row of project {p}"
        );
    }
    let scan = |p: i64| -> (Option<i64>, Option<String>, Option<i64>) {
        conn.query_row(
            "SELECT blobs_pending, complete_head_oid, completed_at FROM project_content_scan
              WHERE project_id = ?1",
            [p],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap()
    };
    assert_eq!(
        scan(GAMMA),
        (Some(10), None, None),
        "GAMMA's scan did not restart"
    );
    assert_eq!(
        scan(BETA),
        (Some(0), Some("h".to_owned()), Some(NOW)),
        "BETA's complete scan was reset"
    );
    let subject: Option<String> = conn
        .query_row(
            "SELECT last_commit_subject FROM project WHERE id = ?1",
            [BETA],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(subject.as_deref(), Some("fix: a secret"));
    assert!(
        completion(conn, BETA).1.is_some(),
        "BETA's completion was cleared"
    );
    assert!(
        checks(conn, BETA)
            .iter()
            .any(|(_, _, _, reason, _)| reason.as_deref() != Some("notObserved")),
        "BETA's checks were purged"
    );
}

/// Disagreement 8 / PW2: after the purge, `projects.setCheckNa` and the settle/sync evaluator
/// leave `state` and `unknown_reason` as the purge wrote them and `completion_lit` NULL; the
/// user's ruling itself lands, because it is the user's.
#[test]
fn no_evaluator_trigger_rewrites_a_purged_check() {
    let Purged { rig, .. } = purged();
    let conn = rig.conn();
    let before = checks(conn, ALPHA);

    let args = serde_json::json!({ "id": ALPHA, "check": "readme", "na": true });
    dispatch_detail_command(&rig.ctx(), "projects.setCheckNa", args)
        .expect("the detail module owns this command")
        .unwrap();
    // The scheduler's settle and the sync runner's settle both call this, and only this.
    let written = {
        let _guard = TxGuard::enter();
        let tx = conn.unchecked_transaction().unwrap();
        let written = evaluate_and_write(&tx, ProjectId(ALPHA), AT).unwrap();
        tx.commit().unwrap();
        written
    };
    eprintln!("settle over a fully excluded project: {written:?}");

    let after = checks(conn, ALPHA);
    for (old, new) in before.iter().zip(&after) {
        assert_eq!(
            (&old.0, &old.1, &old.3, old.4),
            (&new.0, &new.1, &new.3, new.4),
            "a trigger rewrote {}",
            old.0
        );
    }
    let readme = after.iter().find(|row| row.0 == "readme").unwrap();
    assert_eq!(readme.2, Some(1), "the user's ruling did not land");
    assert_eq!(completion(conn, ALPHA), (None, None));
    assert!(matches!(
        written,
        Written::Skipped(NotScorable::NotComputed)
    ));
}
