//! Compiled only under `testkit`: these link `codotheca_core::testing`, which the feature gates.
#![cfg(feature = "testkit")]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

//! §56.8 as amended by GA20, GA22 and GA34: what every read surface answers after an add. A
//! fully excluded project leaves the shelf and answers *not computed* wherever a purged fact sat
//! while its kept facts stand; a project with one copy excluded keeps its page, except the facts
//! only that copy supplied, which read *not computed* until an allowed copy's walk. Driven
//! through the commands a core process answers, over one gate shared by its handler and its job
//! pump.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use codotheca_core::assembly::jobs::JobPump;
use codotheca_core::assembly::{CoreDeps, CoreHandler};
use codotheca_core::clock::LocalInstant;
use codotheca_core::completion::evaluate_and_write;
use codotheca_core::exclusion::gate::ExclusionGate;
use codotheca_core::exclusion::purge::{PurgeClass, PURGED_CHECKS, PURGE_CLASSES};
use codotheca_core::identity::submodule::{link_submodule, SubmoduleLink};
use codotheca_core::index::path::native_platform;
use codotheca_core::index::sidecar::Entry;
use codotheca_core::index::Index;
use codotheca_core::paths::{path_bytes, path_display, path_key};
use codotheca_core::proto::dispatch::CommandHandler as _;
use codotheca_core::proto::pubsub::{Publisher, PublisherSink};
use codotheca_core::proto::txguard::TxGuard;
use codotheca_core::protocol::{Bytes, ProjectId};
use codotheca_core::testing::zone::FixedZone;
use codotheca_core::testing::{
    FakeClock, FakeGitBackend, GitReply, RecordingGitBackend, ScanLauncherFake,
};
use serde_json::{json, Value};

/// Seconds in a day.
const DAY: i64 = 86_400;

/// Noon UTC on a day in late 2024.
const NOW: i64 = 20_000 * DAY + DAY / 2;

/// The host's `location.kind` and `scan_root.kind`.
const fn host_kind() -> &'static str {
    if cfg!(windows) {
        "win"
    } else {
        "linux"
    }
}

/// A directory shaped as a repository's work tree.
fn repo_at(path: &Path) {
    std::fs::create_dir_all(path.join(".git/objects")).unwrap();
    std::fs::create_dir_all(path.join(".git/refs")).unwrap();
    std::fs::write(path.join(".git/HEAD"), b"ref: refs/heads/main\n").unwrap();
}

/// What J1 reads at an allowed copy: branch `main`, no operation in progress.
fn ref_state() -> codotheca_core::git::RefState {
    codotheca_core::git::RefState {
        head_oid: Some("a".repeat(40)),
        branch: Some("main".to_owned()),
        upstream: None,
        ahead: None,
        behind: None,
        tag_count: 0,
        stash_count: Some(0),
        is_shallow: false,
        is_bare: false,
        interrupted_op: None,
        fetch_head_at: None,
        reflog_tail_at: None,
        basis: codotheca_core::git::RefFingerprint::from_hex(&"0".repeat(64)).unwrap(),
        observed_at: NOW,
        push: codotheca_core::git::PushObservation::without_push(
            codotheca_core::git::PushRecord::NoRemote,
        ),
    }
}

/// A library under one root, and the core process over it.
struct Rig {
    _dir: tempfile::TempDir,
    zone: PathBuf,
    index: Arc<Mutex<Index>>,
    pump: JobPump,
    handler: CoreHandler,
}

#[expect(
    clippy::too_many_lines,
    reason = "the core process's whole dependency set"
)]
fn rig() -> Rig {
    let dir = tempfile::tempdir().unwrap();
    let zone = dir.path().join("zone");
    std::fs::create_dir_all(&zone).unwrap();
    let index = Index::open_at(&dir.path().join("index"), NOW).unwrap();
    index
        .conn()
        .execute(
            "INSERT INTO scan_root (kind, distro, path_bytes, path_key, path_display, enabled,
                                    added_by, descend_into_repos, added_at)
             VALUES (?1, '', ?2, ?3, ?4, 1, 'user', 0, 1)",
            rusqlite::params![
                host_kind(),
                path_bytes(&zone),
                path_key(&zone, native_platform()),
                path_display(&zone)
            ],
        )
        .unwrap();
    let index = Arc::new(Mutex::new(index));
    let clock = Arc::new(FakeClock::new(NOW));
    let fake = FakeGitBackend::new();
    fake.always_ref_state(GitReply::Ok(ref_state()));
    fake.always_divergence(GitReply::Ok(None));
    fake.always_archive_reach(GitReply::Ok(false));
    let git = Arc::new(RecordingGitBackend::new(fake));
    let launcher = Arc::new(ScanLauncherFake::new());
    let gate = Arc::new(ExclusionGate::default());
    let events = Arc::new(PublisherSink::new(Publisher::detached()));
    let pump = JobPump::start(
        Arc::clone(&index),
        git.clone(),
        clock.clone(),
        events.clone(),
        Arc::new(FixedZone(0)),
        Arc::clone(&gate),
    );
    let http: Arc<dyn codotheca_core::http::HttpTransport> =
        Arc::new(codotheca_core::testing::FakeTransport::new());
    let sync_observing = Arc::new(codotheca_core::sync::http::ObservingTransport::new(
        Arc::clone(&http),
        clock.clone(),
    ));
    let sync_http: Arc<dyn codotheca_core::http::HttpTransport> = sync_observing.clone();
    let handler = CoreHandler::new(CoreDeps {
        exclusions: Arc::clone(&gate),
        index: Arc::clone(&index),
        provider: Arc::new(codotheca_core::provider::GitHubProvider::new(
            Arc::clone(&http),
            codotheca_core::provider::listing::GITHUB_CANONICAL_HOST.to_owned(),
        )),
        tokens: Arc::new(codotheca_core::testing::FakeTokenStore::unavailable()),
        http,
        client_id: "test-client-id".to_owned(),
        clock: clock.clone(),
        git,
        write_git: Arc::new(codotheca_core::testing::FakeMutatingGit::new(
            codotheca_core::testing::CloneBehaviour::Succeed,
        )),
        trash: Arc::new(codotheca_core::testing::CountingTrash::new()),
        mount: Arc::new(codotheca_core::testing::FakeMountResolver::default()),
        spawner: Box::new(codotheca_core::launch::spawn::RecordingSpawner::new()),
        sessions: codotheca_core::session::manager::SessionManager::new(
            clock.clone(),
            events.clone(),
            Box::new(codotheca_core::session::watch::FakeActivitySource::new()),
            Arc::new(codotheca_core::session::activity::FakeIgnoreCheck::new(&[])),
            Arc::new(FixedZone(0)),
            Arc::clone(&gate),
        ),
        scans: codotheca_core::scan::ScanSupervisor::new(launcher),
        scan_store: Arc::new(codotheca_core::testing::MemScanStore::new()),
        firstrun: codotheca_core::firstrun::FirstRunEnv {
            sources: codotheca_core::firstrun::sources::SourceEnv {
                home: dir.path().to_path_buf(),
                app_data: None,
                xdg_config: None,
            },
            classifier: Arc::new(codotheca_core::firstrun::classify::FixedClassifier::new(
                vec![],
            )),
            distros: Arc::new(codotheca_core::firstrun::classify::NoDistros),
            platform: native_platform(),
            exclusions: Arc::clone(&gate),
            cache: codotheca_core::firstrun::roots::SuggestionCache::new(),
        },
        jobs: pump.clone(),
        sync: codotheca_core::assembly::sync::SyncPump::start(
            Arc::clone(&index),
            codotheca_core::sync::SyncDeps {
                exclusions: Arc::clone(&gate),
                provider: Arc::new(codotheca_core::provider::GitHubProvider::new(
                    Arc::clone(&sync_http),
                    codotheca_core::provider::listing::GITHUB_CANONICAL_HOST.to_owned(),
                )),
                transport: sync_observing,
                tokens: Arc::new(codotheca_core::testing::FakeTokenStore::unavailable()),
                clock,
                cancel: codotheca_core::cancel::CancelToken::new(),
                zone: Arc::new(FixedZone(0)),
            },
            events.clone(),
        ),
        events,
        tz_offset_min: 0,
        zone: Arc::new(FixedZone(0)),
    });
    Rig {
        _dir: dir,
        zone,
        index,
        pump,
        handler,
    }
}

impl Rig {
    fn exec(&self, sql: &str, params: impl rusqlite::Params) -> i64 {
        let guard = self.index.lock().unwrap();
        guard.conn().execute(sql, params).unwrap();
        let id = guard.conn().last_insert_rowid();
        drop(guard);
        id
    }

    fn count(&self, sql: &str, params: impl rusqlite::Params) -> i64 {
        let guard = self.index.lock().unwrap();
        let n = guard.conn().query_row(sql, params, |r| r.get(0)).unwrap();
        drop(guard);
        n
    }

    /// Every row of one table, as text, for a before/after comparison.
    fn fingerprint(&self, table: &str) -> String {
        let guard = self.index.lock().unwrap();
        let rows: Vec<String> = guard
            .conn()
            .prepare(&format!("SELECT * FROM {table} ORDER BY rowid"))
            .unwrap()
            .query_map([], |r| {
                let n = r.as_ref().column_count();
                (0..n)
                    .map(|i| {
                        r.get::<_, rusqlite::types::Value>(i)
                            .map(|v| format!("{v:?}"))
                    })
                    .collect::<Result<Vec<_>, _>>()
                    .map(|cols| cols.join(","))
            })
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        drop(guard);
        rows.join("|")
    }

    fn project(&self, name: &str) -> i64 {
        self.exec(
            "INSERT INTO project (name, seed_basename, created_at, updated_at, last_touched_at)
             VALUES (?1, ?1, ?2, ?2, ?2)",
            rusqlite::params![name, NOW - DAY],
        )
    }

    /// A present copy of `project` at `<zone>/<dir>`, its refs read at `observed`.
    fn copy(&self, project: i64, dir: &str, branch: Option<&str>, observed: Option<i64>) -> i64 {
        let path = self.zone.join(dir);
        repo_at(&path);
        self.exec(
            "INSERT INTO location (project_id, kind, path_bytes, path_key, path_display,
                                   store_key, presence, repo_kind, branch, refstate_observed_at,
                                   last_seen_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 'store', 'present', 'worktree', ?6, ?7, ?8)",
            rusqlite::params![
                project,
                host_kind(),
                path_bytes(&path),
                path_key(&path, native_platform()),
                path_display(&path),
                branch,
                observed,
                NOW - 60
            ],
        )
    }

    fn ask(&mut self, command: &str, args: Value) -> Value {
        self.handler
            .handle(command, args)
            .map_err(|f| f.code)
            .unwrap_or_else(|code| panic!("{command} refused: {code:?}"))
    }

    /// Pump the handler once and wait for every job it queued to settle.
    fn tick(&mut self) {
        self.handler.pump();
        let start = Instant::now();
        while !self.pump.is_idle() {
            assert!(
                start.elapsed() < Duration::from_secs(20),
                "the pump never settled"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    fn list(&mut self, query: Option<&str>) -> Vec<Value> {
        self.ask("projects.list", json!({ "query": query }))["rows"]
            .as_array()
            .unwrap()
            .clone()
    }

    fn ids(&mut self, query: Option<&str>) -> BTreeSet<i64> {
        self.list(query)
            .iter()
            .map(|row| row["id"].as_i64().unwrap())
            .collect()
    }

    /// The page, read the way an open page reads it; its jobs settle before this returns.
    fn page(&mut self, id: i64) -> Value {
        let page = self.ask("projects.get", json!({ "id": id }));
        self.tick();
        page
    }

    /// The page once what its own opening queued has settled: read until two reads agree.
    fn settled_page(&mut self, id: i64) -> Value {
        let mut last = self.page(id);
        for _ in 0..5 {
            let next = self.page(id);
            if next == last {
                return next;
            }
            last = next;
        }
        panic!("the page never settled: {last}");
    }

    /// Exclude the folder `<zone>/<dir>` through the add a user makes.
    fn exclude(&mut self, dir: &str) -> Value {
        let bytes = serde_json::to_value(Bytes(path_bytes(&self.zone.join(dir)))).unwrap();
        let added = self.ask(
            "exclusions.addPath",
            json!({ "pathBytes": bytes, "distro": "" }),
        );
        self.tick();
        added
    }

    fn rows_of(&self, table: &str, project: i64) -> i64 {
        self.count(
            &format!("SELECT count(*) FROM {table} WHERE project_id = ?1"),
            [project],
        )
    }

    /// Ten evaluated check rows for `project`, as the settle writes them.
    fn evaluate(&self, project: i64) {
        let guard = self.index.lock().unwrap();
        let _tx_guard = TxGuard::enter();
        let tx = guard.conn().unchecked_transaction().unwrap();
        evaluate_and_write(
            &tx,
            ProjectId(project),
            LocalInstant {
                unix: NOW,
                offset_min: 0,
            },
        )
        .unwrap();
        tx.commit().unwrap();
        drop(guard);
    }
}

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

/// One row of every project-scope table for `project`, the text a read leaves behind.
fn seed_read_text(rig: &Rig, p: i64) {
    let commits = json!([{ "sha": "c".repeat(40), "subject": "fix: a secret", "at": NOW - DAY,
                           "tzOffsetMin": 0 }])
    .to_string();
    rig.exec(
        "INSERT INTO peek_cache (project_id, readme_excerpt, readme_read_at, recent_commits_json,
                                 computed_at)
         VALUES (?1, 'a readme line', ?2, ?3, ?2)",
        rusqlite::params![p, NOW - DAY, commits],
    );
    rig.exec(
        "INSERT INTO fts_commits (project_id, subjects) VALUES (?1, 'fix: a secret')",
        [p],
    );
    rig.exec(
        "INSERT INTO project_content_scan
           (project_id, head_oid, complete_head_oid, blobs_total, blobs_pending,
            predicate_version, has_readme, has_license, has_tests, has_ci,
            presence_observed_at, enumerated_at, completed_at)
         VALUES (?1, 'h', 'h', 10, 0, 1, 'present', 'present', 'present', 'present', ?2, ?2, ?2)",
        rusqlite::params![p, NOW - DAY],
    );
    rig.exec(
        "INSERT INTO debt_item
           (project_id, subject_key, source, fingerprint, state, scoring, salient_text,
            first_seen_at, last_seen_at)
         VALUES (?1, ?2, 'todo_marker', 'f', 'open', 'scored', 'TODO a secret', ?3, ?3)",
        rusqlite::params![p, format!("s{p}"), NOW - DAY],
    );
    rig.exec(
        "INSERT INTO debt_sweep (project_id, source, outcome, item_count, observed_at)
         VALUES (?1, 'todo_marker', 'complete', 1, ?2)",
        rusqlite::params![p, NOW - DAY],
    );
    rig.exec(
        "INSERT INTO project_dependency
           (project_id, ecosystem, package_name, version, source_path, observed_at)
         VALUES (?1, 'npm', 'a-package', '1.0.0', 'package-lock.json', ?2)",
        rusqlite::params![p, NOW - DAY],
    );
    rig.exec(
        "INSERT INTO project_dependency_scan
           (project_id, observed_at, files_matched, dirs_entered, unresolved_manifests, complete)
         VALUES (?1, ?2, 1, 1, 0, 1)",
        rusqlite::params![p, NOW - DAY],
    );
    rig.exec(
        "INSERT INTO project_lockfile (project_id, source_path, ecosystem, read_state, observed_at)
         VALUES (?1, 'package-lock.json', 'npm', 'parsed', ?2)",
        rusqlite::params![p, NOW - DAY],
    );
    rig.exec(
        "INSERT INTO project_job_state (project_id, job, state, at, cursor)
         VALUES (?1, 'j7', 'ok', ?2, '10')",
        rusqlite::params![p, NOW - DAY],
    );
    rig.exec(
        "UPDATE project SET last_commit_subject = 'fix: a secret', last_commit_at = ?2,
                            condition_signal = 'live', condition_material = 'live',
                            description = 'from the readme', description_source = 'readme',
                            authored_by_user = 1, acknowledged_at = ?2
          WHERE id = ?1",
        rusqlite::params![p, NOW - DAY],
    );
    rig.exec(
        "INSERT INTO blob_scan (blob_oid, scanner_version, outcome, size_bytes, scanned_at)
         VALUES (?1, 1, 'scanned', 10, ?2)",
        rusqlite::params![format!("b{p}"), NOW - DAY],
    );
    rig.evaluate(p);
}

/// The rows and columns U35 keeps: the user's own words, flags, time and XP, and authorship.
const KEPT_TABLES: &[&str] = &["project_committer", "session", "xp_events"];

fn seed_kept(rig: &Rig, p: i64) {
    rig.exec(
        "INSERT INTO project_committer (project_id, email, commits)
         VALUES (?1, 'me@example.org', 3)",
        [p],
    );
    rig.exec(
        "INSERT INTO session (project_id, location_id, started_at, ended_at, credited_seconds,
                              close_reason)
         VALUES (?1, NULL, ?2, ?3, 600, 'stop')",
        rusqlite::params![p, NOW - 3 * DAY, NOW - 3 * DAY + 600],
    );
    rig.exec(
        "INSERT INTO xp_events (ts, tz_offset_min, project_id, subject_key, kind, dedupe_key,
                                track, meta)
         VALUES (?1, 0, ?2, 'lineage:k|remote:', 'focus', ?3, 'session', NULL)",
        rusqlite::params![NOW - 3 * DAY, p, format!("focus:{p}")],
    );
    rig.exec(
        "UPDATE project SET notes = 'mine', is_pinned = 1 WHERE id = ?1",
        [p],
    );
}

/// Every leaf of `value` keyed by its path; `locations` are keyed by their id, not their order.
fn leaves(value: &Value, path: &str, out: &mut BTreeMap<String, Value>) {
    match value {
        Value::Object(map) => {
            for (key, child) in map {
                leaves(child, &format!("{path}.{key}"), out);
            }
        }
        Value::Array(items) if path == ".locations" => {
            for item in items {
                let id = &item["location"]["id"];
                leaves(item, &format!("{path}[{id}]"), out);
            }
        }
        Value::Array(items) if !items.is_empty() => {
            for (i, item) in items.iter().enumerate() {
                // A check, a sweep or an item by its name, so a list reads as what moved.
                let name = ["key", "id", "source"]
                    .iter()
                    .find_map(|k| item[*k].as_str())
                    .map_or_else(|| i.to_string(), str::to_owned);
                leaves(item, &format!("{path}[{name}]"), out);
            }
        }
        _ => {
            out.insert(path.to_owned(), value.clone());
        }
    }
}

/// One page fact before and after; `None` where the page had no such leaf.
type Moved = (Option<Value>, Option<Value>);

/// The paths at which two pages differ with both values, and the paths at which they agree.
fn diff(before: &Value, after: &Value) -> (BTreeMap<String, Moved>, BTreeSet<String>) {
    let (mut a, mut b) = (BTreeMap::new(), BTreeMap::new());
    leaves(before, "", &mut a);
    leaves(after, "", &mut b);
    let paths: BTreeSet<String> = a.keys().chain(b.keys()).cloned().collect();
    let (mut changed, mut same) = (BTreeMap::new(), BTreeSet::new());
    for path in paths {
        let (old, new) = (a.get(&path).cloned(), b.get(&path).cloned());
        if old == new {
            same.insert(path);
        } else {
            changed.insert(path, (old, new));
        }
    }
    (changed, same)
}

/// AC-P4-56-16 as amended by GA20 and GA22: a fully excluded project leaves every population,
/// answers *not computed* on every surface a purged fact sat, and keeps what U35 keeps.
#[test]
#[expect(
    clippy::too_many_lines,
    reason = "every read surface of one fully excluded project, checked in one place"
)]
fn ac_p4_56_16_a_fully_excluded_project_answers_not_computed_and_keeps_its_own_facts() {
    let mut rig = rig();
    let widget = rig.project("widget");
    rig.copy(widget, "widget", Some("main"), Some(NOW - DAY));
    rig.exec(
        "UPDATE location SET interrupted_op = 'rebase', latest_tag_name = 'v1',
                             latest_tag_basis = 'basis'",
        [],
    );
    let other = rig.project("other");
    rig.copy(other, "other", Some("main"), Some(NOW - DAY));
    seed_read_text(&rig, widget);
    seed_kept(&rig, widget);

    // Before: the page carries the read text, so its absence afterwards is the purge's.
    let before = rig.page(widget);
    eprintln!("before: health {}", before["health"]);
    assert_eq!(before["row"]["conditionSignal"], json!("live"));
    assert_eq!(before["row"]["lastCommitSubject"], json!("fix: a secret"));
    assert!(before["row"]["completionApplicable"].is_u64());
    assert_eq!(before["readme"]["state"], json!("present"));
    assert_eq!(before["recentCommits"].as_array().unwrap().len(), 1);
    assert_ne!(before["debtSweeps"], json!([]), "no sweep was recorded");
    let playtime = before["playtimeSeconds"].clone();
    assert_eq!(playtime, json!(600));
    let kept_before: Vec<String> = KEPT_TABLES.iter().map(|t| rig.fingerprint(t)).collect();
    assert_eq!(rig.ids(None), BTreeSet::from([widget, other]));
    let reveal_before = rig.ask("stats.reveal", json!({}))["projectCount"].clone();

    let added = rig.exclude("widget");
    assert_eq!(added["projectsLeaving"], json!(1), "{added}");

    // The populations: the bare query and the reveal lose it, `is:excluded` reaches it.
    assert_eq!(rig.ids(None), BTreeSet::from([other]));
    let excluded = rig.list(Some("is:excluded"));
    assert_eq!(excluded.len(), 1, "{excluded:?}");
    let listed = &excluded[0];
    assert_eq!(listed["id"], json!(widget));
    assert_eq!(listed["isExcluded"], json!(true));
    assert_eq!(
        listed["healthSummary"]["state"],
        json!("absent"),
        "{listed}"
    );
    let reveal_after = rig.ask("stats.reveal", json!({}))["projectCount"].clone();
    eprintln!("reveal projectCount: before {reveal_before}, after {reveal_after}");
    assert_ne!(reveal_before, reveal_after, "the reveal still counts it");

    // Every project-scope row is gone, the library cache with them.
    for table in project_tables() {
        assert_eq!(rig.rows_of(table, widget), 0, "{table} kept a row");
    }
    assert_eq!(rig.count("SELECT count(*) FROM blob_scan", []), 0);

    // The page: every purged fact *not computed* — NULL or the empty state that says nobody
    // looked — and never a zero, a clean reading or a stored band.
    let page = rig.page(widget);
    let row = &page["row"];
    assert_eq!(row["isExcluded"], json!(true));
    for key in [
        "conditionSignal",
        "completionLit",
        "completionApplicable",
        "lastCommitSubject",
        "description",
        "branch",
        "interruptedOp",
    ] {
        assert_eq!(row[key], Value::Null, "row.{key} after the add: {row}");
    }
    assert_eq!(row["presence"], json!("unscanned"));
    assert_eq!(page["conditionMaterial"], Value::Null);
    assert_eq!(
        page["health"],
        json!({ "state": "absent", "scoredOpen": null, "basis": null, "checks": [] }),
        "the health reading"
    );
    assert_eq!(page["debt"], json!([]));
    assert_eq!(page["debtSweeps"], json!([]), "a sweep record survived");
    assert_eq!(page["readme"]["state"], json!("not_indexed"));
    assert_eq!(page["recentCommits"], json!([]));
    assert_ne!(
        page["dependencyVerdict"],
        json!("clean"),
        "{}",
        page["dependencyVerdict"]
    );
    // GA22: the eight repository-read keys `unknown` / `notObserved`; the forge keys stand.
    let purged: BTreeSet<String> = PURGED_CHECKS
        .iter()
        .map(|k| {
            serde_json::to_value(k)
                .unwrap()
                .as_str()
                .unwrap()
                .to_owned()
        })
        .collect();
    let checks = page["completion"]["checks"].as_array().unwrap();
    assert_eq!(checks.len(), 10);
    for check in checks {
        if purged.contains(check["key"].as_str().unwrap()) {
            assert_eq!(check["state"], json!("unknown"), "{check}");
            assert_eq!(check["unknownReason"], json!("notObserved"), "{check}");
        }
    }

    let peek = rig.ask("projects.peek", json!({ "id": widget }));
    assert_eq!(peek["readme"]["state"], json!("not_indexed"), "{peek}");
    assert_eq!(peek["commits"], json!([]));
    assert_eq!(peek["interruptedOp"], Value::Null);

    // Kept (U35): the user's note, flags, time and XP, and authorship.
    assert_eq!(page["notes"], json!("mine"));
    assert_eq!(row["isPinned"], json!(true));
    assert_eq!(page["playtimeSeconds"], playtime);
    let kept_after: Vec<String> = KEPT_TABLES.iter().map(|t| rig.fingerprint(t)).collect();
    assert_eq!(
        kept_after, kept_before,
        "a kept table changed: {KEPT_TABLES:?}"
    );
    assert_eq!(rig.rows_of("project_committer", widget), 1);
}

/// AC-P4-56-17 as amended by GA34: one copy excluded, one allowed. The project stays, every
/// page fact the allowed copy can answer is unchanged, and the facts only the excluded copy
/// supplied read *not computed* until the allowed copy's next walk, then return.
#[test]
#[expect(
    clippy::too_many_lines,
    reason = "one page read three times: before, after the add, after the walk"
)]
fn ac_p4_56_17_a_project_with_one_copy_excluded_keeps_its_page_but_the_copys_own_facts() {
    let mut rig = rig();
    let mixed = rig.project("mixed");
    // The excluded copy is primary: refs read, newest tree, the gitlink recorded there. The
    // allowed copy has never had its refs read.
    let secret = rig.copy(mixed, "secret-mixed", Some("main"), Some(NOW - DAY));
    let open = rig.copy(mixed, "open-mixed", None, None);
    rig.exec(
        "UPDATE location SET interrupted_op = 'rebase', latest_tag_name = 'v1',
                             latest_tag_basis = 'basis', worktree_newest_mtime = ?2
          WHERE id = ?1",
        rusqlite::params![secret, NOW - 60],
    );
    let child = rig.project("lib");
    rig.copy(child, "lib", Some("main"), Some(NOW - DAY));
    seed_read_text(&rig, mixed);
    seed_kept(&rig, mixed);
    let link = |location: i64| SubmoduleLink {
        parent_project_id: mixed,
        parent_location_id: location,
        child_project_id: child,
        path_bytes: b"lib".to_vec(),
        gitlink_oid: Some("g".repeat(40)),
    };
    {
        let guard = rig.index.lock().unwrap();
        let _tx_guard = TxGuard::enter();
        let tx = guard.conn().unchecked_transaction().unwrap();
        link_submodule(&tx, &link(secret), NOW).unwrap();
        tx.commit().unwrap();
        drop(guard);
    }

    let before = rig.settled_page(mixed);
    assert_eq!(before["row"]["primaryLocation"]["id"], json!(secret));
    assert!(rig.ids(Some("has:submodules")).contains(&mixed));
    let rows_before: Vec<i64> = project_tables()
        .iter()
        .map(|t| rig.rows_of(t, mixed))
        .collect();

    let added = rig.exclude("secret-mixed");
    assert_eq!(added["locationsCovered"], json!(1), "{added}");
    assert_eq!(added["projectsLeaving"], json!(0), "{added}");

    let after = rig.settled_page(mixed);
    assert_eq!(after["row"]["isExcluded"], json!(false));
    assert!(rig.ids(None).contains(&mixed), "the project left the shelf");
    let rows_after: Vec<i64> = project_tables()
        .iter()
        .map(|t| rig.rows_of(t, mixed))
        .collect();
    assert_eq!(
        rows_after,
        rows_before,
        "a project-keyed row went: {:?}",
        project_tables()
    );
    assert_eq!(
        rig.count("SELECT count(*) FROM blob_scan", []),
        0,
        "the blob cache stayed"
    );
    let stored: (Option<String>, Option<String>, Option<String>, String) = {
        let guard = rig.index.lock().unwrap();
        let row = guard
            .conn()
            .query_row(
                "SELECT branch, latest_tag_name, latest_tag_basis, presence FROM location
                  WHERE id = ?1",
                [secret],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        drop(guard);
        row
    };
    assert_eq!(stored, (None, None, None, "unscanned".to_owned()));
    let detail = |page: &Value, id: i64| -> Value {
        page["locations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|l| l["location"]["id"] == json!(id))
            .unwrap()
            .clone()
    };
    assert_eq!(detail(&after, secret)["isPrimary"], json!(false));
    assert_eq!(after["row"]["primaryLocation"]["id"], json!(open));

    // GA34: everything else on the page is unchanged; what only the excluded copy supplied
    // reads *not computed*.
    let (changed, same) = diff(&before, &after);
    eprintln!("unchanged ({}): {same:?}", same.len());
    eprintln!(
        "not computed until an allowed copy's walk ({}):",
        changed.len()
    );
    for (path, (old, new)) in &changed {
        eprintln!("  {path}: {old:?} -> {new:?}");
    }
    let secret_at = |field: &str| format!(".locations[{secret}].{field}");
    let open_at = |field: &str| format!(".locations[{open}].{field}");
    // Which copy ranks first, and so the copy every primary-copy fact below is read from.
    let mut rank: BTreeSet<String> = [secret_at("isPrimary"), open_at("isPrimary")].into();
    rank.extend(
        changed
            .keys()
            .filter(|p| p.starts_with(".row.primaryLocation."))
            .cloned(),
    );
    // Tallies over the checks below, which move because the checks do.
    let tallies: BTreeSet<String> = [
        ".completion.evaluable",
        ".completion.unknown",
        ".health.basis.ran",
        ".health.basis.unknown",
        ".health.scoredOpen",
        ".row.healthSummary.scoredOpen",
        ".row.healthSummary.unknownChecks",
        ".row.healthSummary.unverified",
    ]
    .map(str::to_owned)
    .into();
    // The touch clock is the newest of what is still known: the excluded copy's tree time
    // goes, the session's end stands. It is never NULL (`ProjectRow.lastTouchedAt`).
    // The band ninety days ahead is cut from that same interaction clock, so it moves with it.
    let clock: BTreeSet<String> = [
        ".row.lastTouchedAt",
        ".row.lastInteractionAt",
        ".conditionProjection.signal",
    ]
    .map(str::to_owned)
    .into();
    // What only the excluded copy supplied: its own refs, and every fact read at the primary
    // copy's refs — the allowed copy's have not been read yet.
    let not_computed: BTreeSet<String> = [
        secret_at("branch"),
        secret_at("presence"),
        ".row.branch".to_owned(),
        ".row.refstateObservedAt".to_owned(),
        ".row.stashCount".to_owned(),
        ".row.completionLit".to_owned(),
        ".row.completionApplicable".to_owned(),
        ".completion.checks[remote].state".to_owned(),
        ".completion.checks[remote].unknownReason".to_owned(),
        ".completion.checks[release].state".to_owned(),
        ".completion.checks[release].unknownReason".to_owned(),
        ".health.checks[no_release].outcome".to_owned(),
        ".health.checks[no_release].unknownReason".to_owned(),
        ".debtSweeps[no_release].outcome".to_owned(),
        ".debtSweeps[no_release].itemCount".to_owned(),
        ".debt[no_release].state".to_owned(),
    ]
    .into();
    let expected: BTreeSet<String> = rank
        .iter()
        .chain(&tallies)
        .chain(&clock)
        .chain(&not_computed)
        .cloned()
        .collect();
    let moved: BTreeSet<String> = changed.keys().cloned().collect();
    assert_eq!(moved, expected, "an unexpected page fact moved");
    let unknown = [
        Value::Null,
        json!("unknown"),
        json!("notObserved"),
        json!("unobservable"),
        json!("unverified"),
        json!("unscanned"),
    ];
    for path in &not_computed {
        let new = changed[path].1.clone().unwrap_or(Value::Null);
        assert!(
            unknown.contains(&new),
            "{path} reads {new}, not *not computed*"
        );
    }
    assert!(
        !rig.ids(Some("has:submodules")).contains(&mixed),
        "the excluded copy's gitlink still answers"
    );

    // The allowed copy's walk: J1 reads its refs, and the walk records its gitlink.
    let recheck = rig.ask("projects.recheck", json!({ "id": mixed }));
    assert_eq!(recheck, json!({ "queued": true }));
    rig.tick();
    {
        let guard = rig.index.lock().unwrap();
        let _tx_guard = TxGuard::enter();
        let tx = guard.conn().unchecked_transaction().unwrap();
        link_submodule(&tx, &link(open), NOW).unwrap();
        tx.commit().unwrap();
        drop(guard);
    }
    let walked = rig.settled_page(mixed);
    let (still, _) = diff(&before, &walked);
    eprintln!(
        "still moved after the allowed copy's walk ({}):",
        still.len()
    );
    for (path, (old, new)) in &still {
        eprintln!("  {path}: {old:?} -> {new:?}");
    }
    // Every fact the allowed copy can supply is back as it was; what stays moved is the rank,
    // the excluded copy's own refs, the touch clock and what the walk read new at the allowed
    // copy.
    for path in not_computed.iter().chain(&tallies) {
        if path.starts_with(&format!(".locations[{secret}].")) {
            continue;
        }
        assert!(
            !still.contains_key(path),
            "{path} did not return: {:?}",
            still[path]
        );
    }
    assert_eq!(walked["row"]["branch"], json!("main"));
    assert!(
        rig.ids(Some("has:submodules")).contains(&mixed),
        "the gitlink did not return"
    );
    assert_eq!(
        (
            &detail(&walked, secret)["branch"],
            &detail(&walked, secret)["presence"]
        ),
        (&Value::Null, &json!("unscanned")),
        "the excluded copy was read"
    );
}
