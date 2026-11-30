//! Compiled only under `testkit`: these link `codotheca_core::testing`, which the feature gates.
#![cfg(feature = "testkit")]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

//! §56.7 as amended: removing an exclusion returns the project to the shelf with its copy
//! uncovered, still `unscanned`, and what the add purged still *not computed* — and reads
//! nothing until one of the existing triggers asks. The handler is the one a core process runs,
//! its command arms and its job pump sharing one recording git backend and one gate.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use codotheca_core::assembly::jobs::JobPump;
use codotheca_core::assembly::{CoreDeps, CoreHandler};
use codotheca_core::exclusion::commands::fail_next_commit;
use codotheca_core::exclusion::gate::ExclusionGate;
use codotheca_core::index::path::native_platform;
use codotheca_core::index::Index;
use codotheca_core::paths::{path_bytes, path_display, path_key};
use codotheca_core::proto::dispatch::CommandHandler as _;
use codotheca_core::proto::pubsub::{Publisher, PublisherSink};
use codotheca_core::protocol::{Bytes, ErrorCode};
use codotheca_core::testing::zone::FixedZone;
use codotheca_core::testing::{FakeClock, FakeGitBackend, RecordingGitBackend, ScanLauncherFake};
use serde_json::{json, Value};

/// Seconds in a day.
const DAY: i64 = 86_400;

/// Noon UTC on a day in late 2024; the zone is UTC, so the next local midnight is half a day on.
const NOON: i64 = 20_000 * DAY + DAY / 2;

/// The host's `location.kind` and `scan_root.kind`.
const fn host_kind() -> &'static str {
    if cfg!(windows) {
        "win"
    } else {
        "linux"
    }
}

/// One plain project on one present copy under one root, and the core process over it.
struct Rig {
    _dir: tempfile::TempDir,
    copy: PathBuf,
    index: Arc<Mutex<Index>>,
    clock: Arc<FakeClock>,
    git: Arc<RecordingGitBackend<FakeGitBackend>>,
    launcher: Arc<ScanLauncherFake>,
    pump: JobPump,
    handler: CoreHandler,
    project: i64,
    location: i64,
}

fn exec(index: &Index, sql: &str, params: impl rusqlite::Params) -> i64 {
    index.conn().execute(sql, params).unwrap();
    index.conn().last_insert_rowid()
}

/// A directory shaped as a repository's work tree.
fn repo_at(path: &Path) {
    std::fs::create_dir_all(path.join(".git/objects")).unwrap();
    std::fs::create_dir_all(path.join(".git/refs")).unwrap();
    std::fs::write(path.join(".git/HEAD"), b"ref: refs/heads/main\n").unwrap();
}

/// The library under `dir`: `(index, copy, project, location)`. The copy carries a branch and
/// its project a commit subject, both of which an add's purge clears.
fn library(dir: &Path) -> (Index, PathBuf, i64, i64) {
    let zone = dir.join("zone");
    let copy = zone.join("widget");
    repo_at(&copy);
    let index = Index::open_at(&dir.join("index"), NOON).unwrap();
    let project = exec(
        &index,
        "INSERT INTO project (name, seed_basename, created_at, updated_at, last_commit_subject)
         VALUES ('widget', 'widget', 0, 0, 'fix the widget')",
        [],
    );
    let location = exec(
        &index,
        "INSERT INTO location (project_id, kind, path_bytes, path_key, path_display, store_key,
                               presence, repo_kind, branch)
         VALUES (?1, ?2, ?3, ?4, ?5, 'store', 'present', 'worktree', 'main')",
        rusqlite::params![
            project,
            host_kind(),
            path_bytes(&copy),
            path_key(&copy, native_platform()),
            path_display(&copy)
        ],
    );
    exec(
        &index,
        "INSERT INTO scan_root (kind, distro, path_bytes, path_key, path_display, enabled,
                                added_by, descend_into_repos, added_at)
         VALUES (?1, '', ?2, ?3, ?4, 1, 'user', 0, 1)",
        rusqlite::params![
            host_kind(),
            path_bytes(&zone),
            path_key(&zone, native_platform()),
            path_display(&zone)
        ],
    );
    (index, copy, project, location)
}

fn rig() -> Rig {
    let dir = tempfile::tempdir().unwrap();
    let (index, copy, project, location) = library(dir.path());
    let index = Arc::new(Mutex::new(index));
    let clock = Arc::new(FakeClock::new(NOON));
    let git = Arc::new(RecordingGitBackend::new(FakeGitBackend::new()));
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
        git: git.clone(),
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
        scans: codotheca_core::scan::ScanSupervisor::new(launcher.clone()),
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
                clock: clock.clone(),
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
        copy,
        index,
        clock,
        git,
        launcher,
        pump,
        handler,
        project,
        location,
    }
}

impl Rig {
    fn ask(&mut self, command: &str, args: Value) -> Result<Value, ErrorCode> {
        self.handler.handle(command, args).map_err(|f| f.code)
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

    /// The shelf's ids for `query`.
    fn shelf(&mut self, query: Option<&str>) -> Vec<Value> {
        let page = self
            .ask("projects.list", json!({ "query": query }))
            .unwrap();
        page["rows"].as_array().unwrap().clone()
    }

    /// The copy's `(excluded, presence, branch)` and the project's `last_commit_subject`.
    fn stored(&self) -> (bool, String, Option<String>, Option<String>) {
        let guard = self.index.lock().unwrap();
        let (excluded, presence, branch) = guard
            .conn()
            .query_row(
                "SELECT excluded, presence, branch FROM location WHERE id = ?1",
                [self.location],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        let subject = guard
            .conn()
            .query_row(
                "SELECT last_commit_subject FROM project WHERE id = ?1",
                [self.project],
                |r| r.get(0),
            )
            .unwrap();
        drop(guard);
        (excluded, presence, branch, subject)
    }

    fn spawns(&self) -> usize {
        self.git.calls().len()
    }

    /// Wait until git has been asked something, or the deadline passes.
    fn wait_for_spawn(&self, from: usize) -> bool {
        let start = Instant::now();
        while self.spawns() == from {
            if start.elapsed() >= Duration::from_secs(20) {
                return false;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        true
    }

    fn lifeline_open_day(&self) -> Option<String> {
        let guard = self.index.lock().unwrap();
        guard
            .conn()
            .query_row(
                "SELECT v FROM app_meta WHERE k = ?1",
                [codotheca_core::badges::lifeline::LIFELINE_RUN_KEY],
                |r| r.get::<_, String>(0),
            )
            .ok()
    }
}

#[test]
fn ac_p4_56_18_a_removed_exclusion_returns_the_project_and_reads_nothing_until_a_trigger() {
    let mut rig = rig();
    // The process's first tick, before the add: a core that has run a while.
    rig.tick();

    let bytes = serde_json::to_value(Bytes(path_bytes(&rig.copy))).unwrap();
    let added = rig
        .ask(
            "exclusions.addPath",
            json!({ "pathBytes": bytes, "distro": "" }),
        )
        .unwrap();
    assert_eq!(added["locationsCovered"], json!(1), "{added}");
    let id = added["exclusion"]["id"].clone();
    assert!(
        rig.shelf(None).is_empty(),
        "the add left the project on the shelf"
    );
    assert_eq!(
        rig.stored(),
        (true, "unscanned".to_owned(), None, None),
        "the add did not purge"
    );

    let at_remove = rig.spawns();
    let removed = rig.ask("exclusions.remove", json!({ "id": id })).unwrap();
    assert_eq!(removed, json!({}), "exclusions.remove answers Empty");
    assert_eq!(rig.ask("exclusions.list", json!({})).unwrap(), json!([]));

    // The project is back on the shelf at once, its copy uncovered and still `unscanned`, and
    // what the add purged still reads *not computed*.
    let shelf = rig.shelf(None);
    assert_eq!(shelf.len(), 1, "the project did not return: {shelf:?}");
    let row = &shelf[0];
    assert_eq!(row["id"], json!(rig.project));
    assert_eq!(row["isExcluded"], json!(false), "{row}");
    assert_eq!(row["presence"], json!("unscanned"), "{row}");
    assert_eq!(row["branch"], Value::Null, "{row}");
    assert_eq!(row["lastCommitSubject"], Value::Null, "{row}");
    assert_eq!(row["completionLit"], Value::Null, "{row}");
    assert_eq!(row["completionApplicable"], Value::Null, "{row}");
    assert_eq!(rig.shelf(Some("is:excluded")), Vec::<Value>::new());
    assert_eq!(rig.stored(), (false, "unscanned".to_owned(), None, None));

    // No page open, no re-check, no live session, no scan: the loop ticks on through the next
    // local midnight. The day close rolls over, and its pass reads only Lifeline's population,
    // which this unacknowledged project is not in — so the boundary passes short of any pass.
    let removal = rig.spawns() - at_remove;
    let open_before = rig.lifeline_open_day();
    for _ in 0..16 {
        rig.clock.advance(DAY / 24);
        rig.tick();
    }
    let open_after = rig.lifeline_open_day();
    assert_ne!(open_before, open_after, "the day close never rolled over");
    let day = rig.spawns() - at_remove - removal;
    eprintln!("spawns: removal {removal}, across the day boundary {day}");
    assert_eq!(
        removal,
        0,
        "the removal read: {:?}",
        &rig.git.calls()[at_remove..]
    );
    assert_eq!(
        day,
        0,
        "a read started on its own: {:?}",
        &rig.git.calls()[at_remove..]
    );
    assert_eq!(rig.launcher.launches(), 0, "the removal started a scan");

    // The page opens: `projects.get` queues J2, and that is the first spawn since the removal.
    let before_page = rig.spawns();
    let _page = rig
        .ask("projects.get", json!({ "id": rig.project }))
        .unwrap();
    assert!(
        rig.wait_for_spawn(before_page),
        "opening the page read nothing"
    );
    let page_calls = rig.git.calls()[before_page..].to_vec();
    eprintln!("spawns: page open {}", page_calls.len());
    assert!(
        page_calls.iter().any(|c| c.op == "worktree_status"),
        "the page open did not run J2: {page_calls:?}"
    );
    assert_eq!(rig.launcher.launches(), 0, "the page open started a scan");
}

#[test]
fn an_id_no_row_has_is_a_protocol_refusal_and_changes_nothing() {
    let mut rig = rig();
    let bytes = serde_json::to_value(Bytes(path_bytes(&rig.copy))).unwrap();
    let added = rig
        .ask(
            "exclusions.addPath",
            json!({ "pathBytes": bytes, "distro": "" }),
        )
        .unwrap();
    let id = added["exclusion"]["id"].as_i64().unwrap();
    // A built-in has no id, so no id names one: an unknown id is the only way to ask.
    assert_eq!(
        rig.ask("exclusions.remove", json!({ "id": id + 1 })),
        Err(ErrorCode::Protocol)
    );
    assert_eq!(
        rig.ask("exclusions.list", json!({})).unwrap()[0]["id"],
        json!(id)
    );
    assert!(rig.stored().0, "a refused removal uncovered the copy");
    assert_eq!(rig.shelf(None), Vec::<Value>::new());
}

/// A removal whose commit fails after the swap puts the old list back and keeps the row.
#[test]
fn a_failed_removal_commit_leaves_the_entry_in_the_gate() {
    let mut rig = rig();
    let bytes = serde_json::to_value(Bytes(path_bytes(&rig.copy))).unwrap();
    let added = rig
        .ask(
            "exclusions.addPath",
            json!({ "pathBytes": bytes, "distro": "" }),
        )
        .unwrap();
    let id = added["exclusion"]["id"].clone();
    fail_next_commit();
    assert_eq!(
        rig.ask("exclusions.remove", json!({ "id": id })),
        Err(ErrorCode::Internal),
        "the failure point did not fire"
    );
    assert_eq!(
        rig.handler.exclusions().snapshot().paths().len(),
        1,
        "the gate kept a list whose delete was rolled back"
    );
    assert!(rig.stored().0, "the rolled-back removal uncovered the copy");
    assert_eq!(
        rig.ask("exclusions.remove", json!({ "id": id })),
        Ok(json!({}))
    );
    assert_eq!(rig.handler.exclusions().snapshot().paths().len(), 0);
}
