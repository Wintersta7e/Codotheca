//! Compiled only under `testkit`: these link `codotheca_core::testing`, which the feature gates.
#![cfg(feature = "testkit")]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

//! §56's interleavings (GA1, GA19, GA23): an exclusion added through the real
//! `exclusions.addPath` command while a job reads, after a job committed, while a reader asks the
//! gate, while a walk is parked in its sink, while a content scan is part-way through another
//! project, and while a clone runs. Every rendezvous is a channel a test hook blocks on; no case
//! waits on time.

mod support;

use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use codotheca_core::assembly::handoff::{hand_off_discovered, HandoffCtx};
use codotheca_core::cancel::CancelToken;
use codotheca_core::clock::Clock as _;
use codotheca_core::exclusion::commands::{after_next_commit, dispatch};
use codotheca_core::exclusion::gate::{ExclusionGate, GateEvent, GateSite};
use codotheca_core::exclusion::list::LocationKey;
use codotheca_core::exclusion::store::location_key;
use codotheca_core::git::{GitResult, GitSlots, RepoHandle, StoreKey, SystemGit};
use codotheca_core::gitw::backend::{MutatingGit, RunOutput};
use codotheca_core::gitw::intent::Intent;
use codotheca_core::health::switches::write_switches;
use codotheca_core::index::path::native_platform;
use codotheca_core::index::Index;
use codotheca_core::install::queue::InstallRequest;
use codotheca_core::install::run::{paths_for, run_install, InstallCtx, RootFacts};
use codotheca_core::install::state::InstallStateStore;
use codotheca_core::jobs::scheduler::JobRunner;
use codotheca_core::jobs::{Job, JobDeps, JobKind, JobOrigin, Priority};
use codotheca_core::mount::{MountFacts, StoreClass};
use codotheca_core::paths::{path_bytes, path_display, path_key};
use codotheca_core::proto::EventSink;
use codotheca_core::protocol::{
    Bytes, DebtSource, HealthCheckSwitch, InstallDestination, InstallFailure, InstallRunId,
    LocationId, ProjectId, RootId, SettingsPatch,
};
use codotheca_core::scan::discover::{ProbeCtx, RepoCandidate, RepoKind};
use codotheca_core::scan::links::LinkPolicy;
use codotheca_core::scan::run::{platform_of, Discovered};
use codotheca_core::scan::walk::{walk_root, WalkCtx};
use codotheca_core::scan::{WalkEvent, WalkOptions};
use codotheca_core::testing::zone::FixedZone;
use codotheca_core::testing::{
    CloneBehaviour, FakeClock, FakeGitBackend, FakeMountResolver, FakeMutatingGit, GitReply,
    RecordingGitBackend,
};
use serde_json::{json, Value};
use support::TestRepo;

const NOW: i64 = 1_760_000_000;
/// A bound on every rendezvous, so a hook that never fires fails the test instead of hanging it.
const DEADLINE: Duration = Duration::from_secs(60);
const STORE: &str = "store-a";

/// The host's `location.kind`, whose path rules are `native_platform()`'s.
const fn host_kind() -> &'static str {
    if cfg!(windows) {
        "win"
    } else {
        "linux"
    }
}

fn exec(index: &Index, sql: &str, params: impl rusqlite::Params) -> i64 {
    index.conn().execute(sql, params).unwrap();
    index.conn().last_insert_rowid()
}

/// A project named `name` on one present copy at `copy`: `(project, location)`.
fn plain_project(index: &Index, name: &str, copy: &Path) -> (ProjectId, LocationId) {
    let project = exec(
        index,
        "INSERT INTO project (name, seed_basename, created_at, updated_at)
         VALUES (?1, ?1, 0, 0)",
        [name],
    );
    let location = exec(
        index,
        "INSERT INTO location (project_id, kind, path_bytes, path_key, path_display, store_key,
                               presence, repo_kind)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'present', 'worktree')",
        rusqlite::params![
            project,
            host_kind(),
            path_bytes(copy),
            path_key(copy, native_platform()),
            path_display(copy),
            STORE
        ],
    );
    (ProjectId(project), LocationId(location))
}

/// `exclusions.addPath` for `dir`, through the command's own arm and under the index guard, as
/// the core's handler runs it.
fn add_path(index: &Mutex<Index>, gate: &ExclusionGate, dir: &Path) -> Value {
    let bytes = serde_json::to_value(Bytes(path_bytes(dir))).unwrap();
    let mut guard = index.lock().unwrap();
    let reply = dispatch(
        guard.conn_mut(),
        gate,
        "exclusions.addPath",
        &json!({ "pathBytes": bytes, "distro": "" }),
        NOW,
    )
    .expect("an exclusions command")
    .unwrap();
    drop(guard);
    assert_eq!(reply["applied"], true, "the add was not applied: {reply}");
    reply
}

/// The stamp of the gate's one swap.
fn swap_seq(gate: &ExclusionGate) -> u64 {
    let swaps: Vec<u64> = gate
        .stamped()
        .iter()
        .filter(|e| e.event == GateEvent::Swap)
        .map(|e| e.seq)
        .collect();
    assert_eq!(swaps.len(), 1, "one add, one swap: {swaps:?}");
    swaps[0]
}

/// Every check at `site` as `(stamp, admitted)`, in stamp order.
fn checks_at(gate: &ExclusionGate, site: GateSite) -> Vec<(u64, bool)> {
    gate.stamped()
        .iter()
        .filter_map(|e| match e.event {
            GateEvent::Check {
                site: s, admitted, ..
            } if s == site => Some((e.seq, admitted)),
            _ => None,
        })
        .collect()
}

/// Every check whose target is `key`, as `(stamp, site, admitted)`, in stamp order.
fn checks_on(gate: &ExclusionGate, key: &[u8]) -> Vec<(u64, GateSite, bool)> {
    gate.stamped()
        .iter()
        .filter_map(|e| match &e.event {
            GateEvent::Check {
                site,
                admitted,
                target: Some(t),
            } if t.as_slice() == key => Some((e.seq, *site, *admitted)),
            _ => None,
        })
        .collect()
}

/// The runner's events: counts `health_delta`, and asks the runner to stop once a `kind` job
/// has settled, so a test runs exactly one job and knows when it is done without polling.
#[derive(Debug)]
struct StopAfter {
    kind: JobKind,
    runner: Mutex<Weak<JobRunner>>,
    deltas: AtomicUsize,
}

impl EventSink for StopAfter {
    fn emit(&self, topic: &str, event: &str, payload: Value) {
        codotheca_core::testing::events::validated(topic, event, &payload);
        if topic == "projects" && event == "health_delta" {
            self.deltas.fetch_add(1, Ordering::SeqCst);
        }
        if topic == "scan" && event == "job_done" && payload["job"] == self.kind.slug() {
            let runner = self.runner.lock().unwrap().upgrade();
            if let Some(runner) = runner {
                runner.request_stop();
            }
        }
    }
}

/// A runner over `index` and `deps` holding `job` alone, which stops once that job settles.
fn one_job_runner(
    index: &Arc<Mutex<Index>>,
    deps: JobDeps,
    job: Job,
) -> (Arc<JobRunner>, Arc<StopAfter>) {
    let sink = Arc::new(StopAfter {
        kind: job.kind,
        runner: Mutex::new(Weak::new()),
        deltas: AtomicUsize::new(0),
    });
    let runner = JobRunner::new(Arc::clone(index), deps, sink.clone());
    *sink.runner.lock().unwrap() = Arc::downgrade(&runner);
    assert!(runner.enqueue(job));
    (runner, sink)
}

// ---------------------------------------------------------------------------
// (a)–(c): one copy, a J1 refstate over a recording fake.
// ---------------------------------------------------------------------------

struct JobRig {
    _dir: tempfile::TempDir,
    copy: PathBuf,
    index: Arc<Mutex<Index>>,
    gate: Arc<ExclusionGate>,
    git: Arc<RecordingGitBackend<FakeGitBackend>>,
    project: ProjectId,
    location: LocationId,
}

impl JobRig {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let copy = dir.path().join("zone").join("widget");
        std::fs::create_dir_all(&copy).unwrap();
        let index = Index::open_at(&dir.path().join("index"), NOW).unwrap();
        let (project, location) = plain_project(&index, "widget", &copy);
        let fake = FakeGitBackend::new();
        fake.always_ref_state(GitReply::Ok(ref_state()));
        fake.always_divergence(GitReply::Ok(None));
        fake.always_archive_reach(GitReply::Ok(false));
        Self {
            _dir: dir,
            copy,
            index: Arc::new(Mutex::new(index)),
            gate: Arc::new(ExclusionGate::default()),
            git: Arc::new(RecordingGitBackend::new(fake)),
            project,
            location,
        }
    }

    fn j1(&self) -> Job {
        Job {
            kind: JobKind::J1Refstate,
            project_id: self.project,
            location_id: self.location,
            store_key: STORE.to_owned(),
            store_kind: StoreClass::Local,
            priority: Priority::Interactive,
            not_before: 0,
            origin: JobOrigin::Walk,
        }
    }

    fn runner(&self) -> Arc<JobRunner> {
        let deps = JobDeps {
            exclusions: Arc::clone(&self.gate),
            git: self.git.clone(),
            clock: Arc::new(FakeClock::new(NOW)),
            cancel: CancelToken::new(),
            zone: Arc::new(FixedZone(0)),
        };
        one_job_runner(&self.index, deps, self.j1()).0
    }

    fn key(&self) -> LocationKey {
        location_key(self.index.lock().unwrap().conn(), self.location).unwrap()
    }

    /// The copy's `(head_oid, branch, presence, excluded)`.
    fn copy_row(&self) -> (Option<String>, Option<String>, String, bool) {
        self.index
            .lock()
            .unwrap()
            .conn()
            .query_row(
                "SELECT head_oid, branch, presence, excluded FROM location WHERE id = ?1",
                [self.location.0],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap()
    }

    fn job_rows(&self) -> i64 {
        self.index
            .lock()
            .unwrap()
            .conn()
            .query_row(
                "SELECT count(*) FROM project_job_state WHERE project_id = ?1",
                [self.project.0],
                |r| r.get(0),
            )
            .unwrap()
    }
}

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

/// (a) A job admitted under the old list and parked inside its git read while the add commits:
/// when it resumes, its writer and its settle write nothing and it chains nothing.
fn case_a_a_job_parked_mid_read_lands_nothing_after_the_add() {
    let rig = JobRig::new();
    let (parked_tx, parked_rx) = mpsc::channel();
    let (resume_tx, resume_rx) = mpsc::channel::<()>();
    rig.git.before_next("ref_state", move || {
        parked_tx.send(()).unwrap();
        resume_rx.recv().unwrap();
    });
    let runner = rig.runner();
    runner.start(1);
    parked_rx
        .recv_timeout(DEADLINE)
        .expect("(a) the job never reached its read");
    let reply = add_path(&rig.index, &rig.gate, &rig.copy);
    resume_tx.send(()).unwrap();
    runner.join();

    let swap = swap_seq(&rig.gate);
    let admitted_before: Vec<GateSite> = rig
        .gate
        .stamped()
        .iter()
        .filter_map(|e| match e.event {
            GateEvent::Check {
                site,
                admitted: true,
                ..
            } if e.seq < swap => Some(site),
            _ => None,
        })
        .collect();
    let writes = checks_at(&rig.gate, GateSite::JobWrite);
    let (head, branch, presence, excluded) = rig.copy_row();
    eprintln!(
        "(a) add reply {reply}; admitted before the swap {admitted_before:?}; job-write checks \
         {writes:?} after swap #{swap}; head {head:?}, branch {branch:?}, presence {presence}, \
         {} job row(s), {} queued, {} ref_state read(s)",
        rig.job_rows(),
        runner.queued().len(),
        rig.git
            .calls()
            .iter()
            .filter(|c| c.op == "ref_state")
            .count()
    );
    assert!(admitted_before.contains(&GateSite::Dispatch));
    assert!(admitted_before.contains(&GateSite::OwnershipProbe));
    assert!(!writes.is_empty(), "(a) no writer asked the gate");
    assert!(
        writes
            .iter()
            .all(|&(seq, admitted)| seq > swap && !admitted),
        "(a) a write check admitted, or ran before the swap: {writes:?}"
    );
    assert!(excluded, "(a) the add did not cover the copy");
    assert_eq!(head, None, "(a) J1's head landed after the add");
    assert_eq!(branch, None, "(a) J1's branch landed after the add");
    assert_eq!(rig.job_rows(), 0, "(a) the settle wrote a job row");
    assert!(
        runner.queued().is_empty(),
        "(a) chained {:?}",
        runner.queued()
    );
}

/// (b) A job that committed before the add: what it wrote is gone after the add.
fn case_b_a_job_committed_before_the_add_is_purged_by_it() {
    let rig = JobRig::new();
    let runner = rig.runner();
    runner.start(1);
    runner.join();
    let before = rig.copy_row();
    let rows_before = rig.job_rows();
    assert_eq!(before.1.as_deref(), Some("main"), "(b) J1 never committed");
    assert!(rows_before > 0, "(b) J1's settle wrote no row");

    let _ = add_path(&rig.index, &rig.gate, &rig.copy);
    let (head, branch, presence, excluded) = rig.copy_row();
    eprintln!(
        "(b) before the add: branch {:?}, presence {}, {rows_before} job row(s); after: head \
         {head:?}, branch {branch:?}, presence {presence}, excluded {excluded}, {} job row(s)",
        before.1,
        before.2,
        rig.job_rows()
    );
    assert!(excluded);
    assert_eq!(branch, None, "(b) the branch J1 read survived the add");
    assert_eq!(
        presence, "unscanned",
        "(b) the copy still reads as observed"
    );
    assert_eq!(rig.job_rows(), 0, "(b) J1's job row survived the add");
}

/// (c) Between the add's commit and its return — the index guard still held — a reader on
/// another thread asks the gate about the copy: every check stamped after the swap refuses it,
/// including the walk's held list taken before the add began.
fn case_c_no_check_after_the_swap_admits_the_covered_copy() {
    let rig = JobRig::new();
    let key = rig.key();
    let (go_tx, go_rx) = mpsc::channel::<()>();
    let (ready_tx, ready_rx) = mpsc::channel();
    let (done_tx, done_rx) = mpsc::channel();
    let reader = {
        let gate = Arc::clone(&rig.gate);
        let (key, copy) = (key.clone(), rig.copy.clone());
        std::thread::spawn(move || {
            let mut held = gate.held();
            let ask = |list: &mut codotheca_core::exclusion::gate::HeldList<'_>| {
                [
                    list.check_dir(&copy, native_platform()).is_ok(),
                    gate.check_read(GateSite::Handoff, &key).is_ok(),
                    gate.check_read(GateSite::Readme, &key).is_ok(),
                    gate.check_read(GateSite::Fetch, &key).is_ok(),
                ]
            };
            ready_tx.send(ask(&mut held)).unwrap();
            go_rx.recv().unwrap();
            done_tx.send(ask(&mut held)).unwrap();
        })
    };
    let before = ready_rx.recv_timeout(DEADLINE).unwrap();
    assert_eq!(before, [true; 4], "(c) the copy was covered before the add");

    let inside = Arc::new(Mutex::new(None));
    let slot = Arc::clone(&inside);
    after_next_commit(move || {
        go_tx.send(()).unwrap();
        *slot.lock().unwrap() = Some(done_rx.recv_timeout(DEADLINE).unwrap());
    });
    let _ = add_path(&rig.index, &rig.gate, &rig.copy);
    reader.join().unwrap();
    let inside = inside
        .lock()
        .unwrap()
        .expect("(c) the hook never ran between the commit and the return");

    let swap = swap_seq(&rig.gate);
    let on_copy = checks_on(&rig.gate, &key.path_key);
    let after = on_copy.iter().filter(|c| c.0 > swap).count();
    eprintln!(
        "(c) {} check(s) on the copy, {after} stamped after swap #{swap}; inside the window: \
         {inside:?}",
        on_copy.len()
    );
    assert_eq!(inside, [false; 4], "(c) a check inside the window admitted");
    assert_eq!(after, 4, "(c) the window's checks were not all recorded");
    for (seq, site, admitted) in on_copy {
        assert_eq!(
            admitted,
            seq < swap,
            "(c) {site:?} at #{seq} decided against the wrong list (swap #{swap})"
        );
    }
}

// ---------------------------------------------------------------------------
// (e): GA19 — project B part-way through its content scan, an add covering project A.
// ---------------------------------------------------------------------------

/// Files B's tree holds beside `src/a.rs`: enough that J7 needs two chunks.
const FILLERS: usize = 600;
/// `todo_marker` alone feeds `overgrowth`.
const TODO_ONLY: [DebtSource; 2] = [DebtSource::MissingTests, DebtSource::UnpushedCommits];

struct ScanRig {
    repo: TestRepo,
    _dir: tempfile::TempDir,
    index: Arc<Mutex<Index>>,
    gate: Arc<ExclusionGate>,
    git: Arc<RecordingGitBackend<SystemGit>>,
    clock: Arc<FakeClock>,
    project: ProjectId,
    location: LocationId,
    /// Project A's copy: a plain directory the add covers, never read.
    other: PathBuf,
}

impl ScanRig {
    /// B: a real repository wider than one chunk, five TODOs in its first file, indexed through
    /// the walk's hand-off, enrolled, authored and granted, its head recorded by J1. A: a second
    /// project on a copy beside it.
    fn new() -> Self {
        let repo = TestRepo::init();
        let mut markers = String::new();
        for i in 0..5 {
            let _ = writeln!(markers, "// TODO: marker number {i}");
        }
        repo.write("src/a.rs", markers.as_bytes());
        for i in 0..FILLERS {
            repo.write(
                &format!("src/f{i:03}.rs"),
                format!("// file {i}\n").as_bytes(),
            );
        }
        repo.commit("first");
        let dir = tempfile::tempdir().unwrap();
        let other = dir.path().join("elsewhere").join("alpha");
        std::fs::create_dir_all(&other).unwrap();
        let index = Arc::new(Mutex::new(
            Index::open_at(&dir.path().join("index"), NOW).unwrap(),
        ));
        let clock = Arc::new(FakeClock::new(NOW));
        let git = Arc::new(RecordingGitBackend::new(SystemGit::new(
            Arc::new(repo.exec()),
            Arc::new(GitSlots::new(4)),
            clock.clone(),
        )));
        let mut rig = Self {
            repo,
            _dir: dir,
            index,
            gate: Arc::new(ExclusionGate::default()),
            git,
            clock,
            project: ProjectId(0),
            location: LocationId(0),
            other,
        };
        (rig.project, rig.location) = rig.hand_off();
        let _ = plain_project(&rig.index.lock().unwrap(), "alpha", &rig.other);
        rig.index
            .lock()
            .unwrap()
            .with_tx(|tx| {
                tx.execute(
                    "UPDATE project SET authored_by_user = 1, is_reference = 0,
                                        acknowledged_at = ?2
                      WHERE id = ?1",
                    rusqlite::params![rig.project.0, NOW - 100],
                )?;
                let off: Vec<HealthCheckSwitch> = TODO_ONLY
                    .iter()
                    .map(|&check| HealthCheckSwitch {
                        check,
                        enabled: false,
                    })
                    .collect();
                write_switches(tx, &off)?;
                Ok(())
            })
            .unwrap();
        rig.grant();
        let announce = std::cell::RefCell::new(Vec::new());
        codotheca_core::jobs::run_one(
            &rig.index,
            &rig.deps(),
            &rig.job(JobKind::J1Refstate),
            &announce,
        )
        .unwrap();
        rig
    }

    fn hand_off(&self) -> (ProjectId, LocationId) {
        let path = self.repo.path();
        let handle = RepoHandle::resolve(path, StoreKey::new(STORE), StoreClass::Local).unwrap();
        let discovered = Discovered {
            candidate: RepoCandidate {
                path: path.to_path_buf(),
                kind: RepoKind::WorkTree,
                git_dir: handle.git_dir.clone(),
                common_dir: handle.common_dir,
            },
            root_id: 1,
            kind: host_kind().to_owned(),
            distro: String::new(),
            path_bytes: path_bytes(path),
            path_key: path_key(path, platform_of(host_kind())),
            path_display: path_display(path),
            store_key: STORE.to_owned(),
            volume_key: Some("vol-a".to_owned()),
        };
        let cancel = CancelToken::new();
        let ctx = HandoffCtx {
            git: self.git.as_ref(),
            cancel: &cancel,
            exclusions: &self.gate,
            store_class: StoreClass::Local,
            generation: 1,
            now: self.clock.now_unix(),
        };
        let indexed = hand_off_discovered(&self.index, &ctx, &discovered).unwrap();
        (indexed.project, indexed.location)
    }

    /// `content_scan_enabled` through the settings command's own writer.
    fn grant(&self) {
        let patch = SettingsPatch {
            effects_tier: None,
            reduced_motion_override: None,
            autostart: None,
            resident_shortcut: None,
            roast_enabled: None,
            log_level: None,
            install_root_id: None,
            content_scan_enabled: Some(true),
            health_checks: None,
            focus_target_minutes: None,
            rhythm_target: None,
            motivation_shown: None,
        };
        let guard = self.index.lock().unwrap();
        codotheca_core::surfaces::settings::write(guard.conn(), &patch, NOW).unwrap();
        drop(guard);
    }

    fn deps(&self) -> JobDeps {
        JobDeps {
            exclusions: Arc::clone(&self.gate),
            git: self.git.clone(),
            clock: self.clock.clone(),
            cancel: CancelToken::new(),
            zone: Arc::new(FixedZone(0)),
        }
    }

    fn job(&self, kind: JobKind) -> Job {
        Job {
            kind,
            project_id: self.project,
            location_id: self.location,
            store_key: STORE.to_owned(),
            store_kind: StoreClass::Local,
            priority: Priority::Interactive,
            not_before: 0,
            origin: JobOrigin::Interactive,
        }
    }

    /// One J7 chunk through the real runner — execute and settle — and nothing after it.
    /// Answers the `health_delta` events it announced.
    fn chunk(&self) -> usize {
        let (runner, sink) = one_job_runner(&self.index, self.deps(), self.job(JobKind::J7Markers));
        runner.start(1);
        runner.join();
        sink.deltas.load(Ordering::SeqCst)
    }

    fn count(&self, sql: &str) -> i64 {
        let guard = self.index.lock().unwrap();
        let n = guard
            .conn()
            .query_row(sql, [self.project.0], |r| r.get(0))
            .unwrap();
        drop(guard);
        n
    }

    fn cursor(&self) -> Option<String> {
        let guard = self.index.lock().unwrap();
        let row = codotheca_core::jobs::state::load(guard.conn(), self.project)
            .unwrap()
            .into_iter()
            .find(|row| row.job == JobKind::J7Markers);
        drop(guard);
        row.and_then(|row| row.cursor)
    }

    fn complete(&self) -> bool {
        self.count(
            "SELECT count(*) FROM project_content_scan
              WHERE project_id = ?1 AND complete_head_oid = head_oid",
        ) == 1
    }

    fn open_todos(&self) -> i64 {
        self.count(
            "SELECT count(*) FROM debt_item
              WHERE project_id = ?1 AND source = 'todo_marker' AND state = 'open'",
        )
    }
}

/// (e) GA19's criterion: B mid-scan, an add covering A, B's J7 to completion — zero `debt_item`
/// closed, zero `debt_day`, zero `health_delta` for B.
fn case_e_another_projects_add_closes_nothing_in_a_scan_part_way_through() {
    let rig = ScanRig::new();
    let mut announced = rig.chunk();
    assert_eq!(
        rig.cursor().as_deref(),
        Some("512"),
        "(e) B is not mid-scan"
    );
    assert_eq!(rig.open_todos(), 5, "(e) the first chunk opened no items");

    let reply = add_path(&rig.index, &rig.gate, &rig.other);
    let cursor_after_add = rig.cursor();
    let pending_after_add: (Option<i64>, Option<i64>) = rig
        .index
        .lock()
        .unwrap()
        .conn()
        .query_row(
            "SELECT blobs_pending, blobs_total FROM project_content_scan WHERE project_id = ?1",
            [rig.project.0],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();

    let mut chunks = 0;
    while !rig.complete() {
        assert!(chunks < 4, "(e) B's scan never completed");
        announced += rig.chunk();
        chunks += 1;
    }
    let open = rig.open_todos();
    let days =
        rig.count("SELECT count(*) FROM xp_events WHERE project_id = ?1 AND kind = 'debt_day'");
    let deltas = rig.count("SELECT count(*) FROM health_delta WHERE project_id = ?1");
    eprintln!(
        "(e) add reply {reply}; after it B's cursor {cursor_after_add:?}, (pending, total) \
         {pending_after_add:?}; {chunks} chunk(s) to completion: {} closed, {days} debt_day, \
         {deltas} health_delta row(s), {announced} event(s)",
        5 - open
    );
    assert_eq!(open, 5, "(e) an item of B closed over the purged cache");
    assert_eq!(days, 0, "(e) a debt_day was paid for B");
    assert_eq!(deltas, 0, "(e) a health_delta row was written for B");
    assert_eq!(announced, 0, "(e) a health_delta was announced for B");
    assert_eq!(cursor_after_add, None, "(e) the add left B's cursor behind");
    assert_eq!(pending_after_add.0, pending_after_add.1, "(e) B's pending");
}

#[test]
fn ac_p4_56_14_an_add_during_a_job_or_another_projects_scan_lands_nothing() {
    case_a_a_job_parked_mid_read_lands_nothing_after_the_add();
    case_b_a_job_committed_before_the_add_is_purged_by_it();
    case_c_no_check_after_the_swap_admits_the_covered_copy();
    case_e_another_projects_add_closes_nothing_in_a_scan_part_way_through();
}

// ---------------------------------------------------------------------------
// (d): AC-P4-56-15 — an add while the walk is parked in its sink.
// ---------------------------------------------------------------------------

fn repo_at(base: &Path, rel: &str) -> PathBuf {
    let p = base.join(rel);
    std::fs::create_dir_all(p.join(".git/objects")).unwrap();
    std::fs::create_dir_all(p.join(".git/refs")).unwrap();
    std::fs::write(p.join(".git/HEAD"), b"ref: refs/heads/main\n").unwrap();
    p
}

fn links_for(root: &Path) -> Arc<LinkPolicy> {
    let mounts = FakeMountResolver::new();
    mounts.map(
        root,
        MountFacts {
            store_key: STORE.to_owned(),
            volume_key: Some("vol-a".to_owned()),
            class: StoreClass::Local,
        },
    );
    Arc::new(LinkPolicy::new(
        false,
        vec![path_key(root, native_platform())],
        std::collections::BTreeSet::from([STORE.to_owned()]),
        Arc::new(mounts),
    ))
}

#[test]
fn ac_p4_56_15_an_add_while_the_walk_is_parked_stops_descent_without_a_restart() {
    let base = tempfile::tempdir().unwrap();
    let root = base.path().join("tree");
    let zone = root.join("zone");
    for rel in ["zone/a", "zone/b/c", "zone/d/e"] {
        repo_at(&root, rel);
    }
    let index = Mutex::new(Index::open_at(&base.path().join("index"), NOW).unwrap());
    let gate = ExclusionGate::default();
    let (parked_tx, parked_rx) = mpsc::channel();
    let (resume_tx, resume_rx) = mpsc::channel::<()>();

    let (found, stats) = std::thread::scope(|s| {
        let walker = s.spawn(|| {
            let opts = WalkOptions {
                threads: 1,
                ..WalkOptions::default()
            };
            let git = FakeGitBackend::new();
            let cancel = CancelToken::new();
            let probe = ProbeCtx::new(&git, StoreKey::new(STORE), StoreClass::Local, &cancel);
            let ctx = WalkCtx {
                opts: &opts,
                exclusions: &gate,
                platform: native_platform(),
                probe: &probe,
                links: links_for(&root),
            };
            let found = Mutex::new(Vec::new());
            let rendezvous = Mutex::new(Some((parked_tx, resume_rx)));
            let stats = walk_root(&root, &ctx, &|event| {
                if let WalkEvent::Repo(c) = event {
                    found.lock().unwrap().push(c.path);
                    // The first repository parks the walk inside its sink until the add returns.
                    let first = rendezvous.lock().unwrap().take();
                    if let Some((parked, resume)) = first {
                        parked.send(()).unwrap();
                        resume.recv().unwrap();
                    }
                }
            });
            (found.into_inner().unwrap(), stats)
        });
        parked_rx
            .recv_timeout(DEADLINE)
            .expect("the walk found no repository");
        let _ = add_path(&index, &gate, &zone);
        resume_tx.send(()).unwrap();
        walker.join().unwrap()
    });

    let swap = swap_seq(&gate);
    let dirs = checks_at(&gate, GateSite::WalkDir);
    let refused_after = dirs.iter().filter(|&&(seq, ok)| seq > swap && !ok).count();
    let admitted_after = dirs.iter().filter(|&&(seq, ok)| seq > swap && ok).count();
    let mut targets: Vec<Vec<u8>> = gate
        .stamped()
        .into_iter()
        .filter_map(|e| match e.event {
            GateEvent::Check {
                site: GateSite::WalkDir,
                target: Some(t),
                ..
            } => Some(t),
            _ => None,
        })
        .collect();
    let tested = targets.len();
    targets.sort();
    targets.dedup();
    eprintln!(
        "(d) {} repositories found, {} dirs walked, cancelled {}; {tested} directory test(s), \
         {} distinct, {refused_after} refused and {admitted_after} admitted after swap #{swap}",
        found.len(),
        stats.walked_dirs,
        stats.cancelled,
        targets.len()
    );
    assert_eq!(
        found.len(),
        1,
        "one repository before the add, none after: {found:?}"
    );
    assert!(!stats.cancelled, "the add cancelled the walk");
    assert_eq!(
        tested,
        targets.len(),
        "a directory was tested twice: the walk restarted"
    );
    assert!(
        refused_after >= 2,
        "the other two branches are refused at their next test"
    );
    assert_eq!(
        admitted_after, 0,
        "a directory under the entry was entered after the add"
    );
}

// ---------------------------------------------------------------------------
// (f): an add covering an install's destination while its clone runs.
// ---------------------------------------------------------------------------

/// The fake clone, which runs `add` at its first progress line: part-way through the clone.
struct AddMidClone {
    inner: FakeMutatingGit,
    add: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

impl std::fmt::Debug for AddMidClone {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AddMidClone").finish_non_exhaustive()
    }
}

impl MutatingGit for AddMidClone {
    fn run(
        &self,
        intent: &Intent,
        cancel: &CancelToken,
        on_stderr: &mut dyn FnMut(&str),
    ) -> GitResult<RunOutput> {
        let mut add = self
            .add
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        self.inner.run(intent, cancel, &mut |line| {
            if let Some(add) = add.take() {
                add();
            }
            on_stderr(line);
        })
    }
}

#[derive(Debug, Default)]
struct Quiet;

impl EventSink for Quiet {
    fn emit(&self, topic: &str, event: &str, payload: Value) {
        codotheca_core::testing::events::validated(topic, event, &payload);
    }
}

#[test]
fn an_exclusion_added_mid_clone_ends_the_install_git_failed_with_no_location() {
    let root_dir = tempfile::tempdir().unwrap();
    let root = root_dir.path().join("root");
    std::fs::create_dir_all(&root).unwrap();
    let index_dir = tempfile::tempdir().unwrap();
    let index = Arc::new(Mutex::new(
        Index::open_at(&index_dir.path().join("index"), NOW).unwrap(),
    ));
    let _ = exec(
        &index.lock().unwrap(),
        "INSERT INTO project (id, name, seed_basename, created_at, updated_at)
         VALUES (1, 'alpha', 'alpha', 0, 0)",
        [],
    );
    let gate = Arc::new(ExclusionGate::default());
    let paths = paths_for(&root, "alpha").unwrap();
    let add = {
        let (index, gate, dest) = (
            Arc::clone(&index),
            Arc::clone(&gate),
            paths.destination.clone(),
        );
        Box::new(move || {
            let _ = add_path(&index, &gate, &dest);
        })
    };
    let git = AddMidClone {
        inner: FakeMutatingGit::new(CloneBehaviour::Succeed),
        add: Mutex::new(Some(add)),
    };
    let probe = RecordingGitBackend::new(FakeGitBackend::new());
    let mounts = FakeMountResolver::new();
    mounts.map(
        root.clone(),
        MountFacts {
            store_key: STORE.to_owned(),
            volume_key: Some("vol-a".to_owned()),
            class: StoreClass::Local,
        },
    );
    let cancel = CancelToken::new();
    let ctx = InstallCtx {
        git: &git,
        probe: &probe,
        index: &index,
        jobs: &codotheca_core::jobs::NullJobSink,
        mounts: &mounts,
        exclusions: &gate,
        stages: &InstallStateStore::new(),
        events: &Quiet,
        cancel: &cancel,
        now: NOW,
    };
    let request = InstallRequest {
        project: ProjectId(1),
        root: RootId(1),
        destination: InstallDestination {
            root_id: RootId(1),
            seed_basename: "alpha".to_owned(),
            display: "<root>/alpha".to_owned(),
        },
    };
    let facts = RootFacts {
        root_id: 1,
        path: root,
        kind: host_kind().to_owned(),
        distro: String::new(),
    };
    let outcome = run_install(
        &ctx,
        InstallRunId(1),
        &request,
        &facts,
        &paths,
        "https://forge.example/owner/alpha",
    );

    let swap = swap_seq(&gate);
    let handoff = checks_on(&gate, &path_key(&paths.destination, native_platform()));
    let locations: i64 = index
        .lock()
        .unwrap()
        .conn()
        .query_row("SELECT count(*) FROM location", [], |r| r.get(0))
        .unwrap();
    eprintln!(
        "(f) outcome {outcome:?}; checks on the destination {handoff:?} after swap #{swap}; {locations} \
         location row(s); {} probe read(s); destination on disk: {}",
        probe.calls().len(),
        paths.destination.exists()
    );
    assert_eq!(outcome, Err(InstallFailure::GitFailed));
    assert_eq!(locations, 0, "(f) the covered clone was indexed");
    assert!(
        handoff.iter().all(|&(seq, _, ok)| seq > swap && !ok) && !handoff.is_empty(),
        "(f) the hand-off did not refuse the covered destination: {handoff:?}"
    );
    assert!(probe.calls().is_empty(), "(f) the covered clone was read");
}
