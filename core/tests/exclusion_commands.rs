//! §56.4 and §56.6's commands: the refusals, preview equals apply, the swap-back on a failed
//! commit, the path keys on both platforms, and the two `roots.*` writes that move coverage
//! (GA36, GA38).

#![cfg(feature = "testkit")]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use std::sync::Arc;

use codotheca_core::exclusion::commands::{dispatch, fail_next_commit};
use codotheca_core::exclusion::gate::ExclusionGate;
use codotheca_core::exclusion::list::{ExclusionList, PathEntry};
#[cfg(unix)]
use codotheca_core::exclusion::purge::{PurgeClass, PURGE_CLASSES};
use codotheca_core::firstrun::{classify, roots, sources, FirstRunEnv};
use codotheca_core::index::path::{native_platform, PathPlatform, StoredPath};
#[cfg(unix)]
use codotheca_core::index::sidecar::Entry;
use codotheca_core::index::Index;
use codotheca_core::protocol::{Bytes, RootProvenance, RootRefusal};
use rusqlite::{params, Connection};
use serde_json::{json, Value};

const NOW: i64 = 1_760_000_000;

#[derive(Debug)]
struct NoDistros;

impl classify::DistroProbe for NoDistros {
    fn distros(&self) -> Vec<codotheca_core::wsl::distros::DistroInfo> {
        Vec::new()
    }
}

/// An index, a first-run env, and the one gate both share.
struct Rig {
    _data: tempfile::TempDir,
    home: tempfile::TempDir,
    index: Index,
    gate: Arc<ExclusionGate>,
    env: FirstRunEnv,
}

fn rig() -> Rig {
    let data = tempfile::tempdir().unwrap();
    let home = tempfile::tempdir().unwrap();
    let index = Index::open_at(data.path(), NOW).unwrap();
    let gate: Arc<ExclusionGate> = Arc::default();
    let env = FirstRunEnv {
        sources: sources::SourceEnv {
            home: home.path().to_path_buf(),
            app_data: None,
            xdg_config: None,
        },
        classifier: Arc::new(classify::FixedClassifier::new(vec![])),
        distros: Arc::new(NoDistros),
        platform: native_platform(),
        exclusions: Arc::clone(&gate),
        cache: roots::SuggestionCache::new(),
    };
    Rig {
        _data: data,
        home,
        index,
        gate,
        env,
    }
}

impl Rig {
    fn exclusions(&mut self, command: &str, args: &Value) -> Value {
        dispatch(self.index.conn_mut(), &self.gate, command, args, NOW)
            .expect("an exclusions command")
            .unwrap_or_else(|f| panic!("{command} failed: {f:?}"))
    }

    fn add_name(&mut self, name: &str, apply: bool) -> Value {
        self.exclusions(
            "exclusions.addName",
            &json!({ "name": name, "apply": apply }),
        )
    }

    fn add_path(&mut self, raw: &[u8]) -> Value {
        let bytes = serde_json::to_value(Bytes(raw.to_vec())).unwrap();
        self.exclusions(
            "exclusions.addPath",
            &json!({ "pathBytes": bytes, "distro": "" }),
        )
    }

    fn add_root(&mut self, raw: &[u8]) -> Value {
        let bytes = serde_json::to_value(Bytes(raw.to_vec())).unwrap();
        let args = json!({ "pathBytes": bytes, "confirmLarge": true, "distro": "" });
        codotheca_core::firstrun::dispatch(
            self.index.conn_mut(),
            &self.env,
            "roots.add",
            &args,
            NOW,
        )
        .expect("a first-run command")
        .unwrap()
    }

    fn conn(&self) -> &Connection {
        self.index.conn()
    }
}

/// A fixture project with one copy at `raw`; the production writer is
/// `identity::store::upsert_location`.
fn seed_copy(conn: &Connection, raw: &[u8], kind: &str) -> (i64, i64) {
    conn.execute(
        "INSERT INTO project (name, seed_basename, created_at, updated_at, last_commit_subject)
         VALUES ('p', 'p', 1, 1, 'read from the copy')",
        [],
    )
    .unwrap();
    let project = conn.last_insert_rowid();
    let platform = if kind == "win" {
        PathPlatform::Windows
    } else {
        PathPlatform::Unix
    };
    conn.execute(
        "INSERT INTO location
           (project_id, kind, distro, path_bytes, path_key, path_display, store_key, presence,
            repo_kind, branch)
         VALUES (?1, ?2, '', ?3, ?4, ?5, 's', 'present', 'worktree', 'main')",
        params![
            project,
            kind,
            raw,
            StoredPath::from_bytes(raw.to_vec(), platform).key(),
            String::from_utf8_lossy(raw)
        ],
    )
    .unwrap();
    (project, conn.last_insert_rowid())
}

fn excluded(conn: &Connection, location: i64) -> bool {
    conn.query_row(
        "SELECT excluded FROM location WHERE id = ?1",
        [location],
        |r| r.get(0),
    )
    .unwrap()
}

#[cfg(unix)]
fn refusal(reply: &Value) -> &str {
    reply["refusedBecause"].as_str().unwrap_or("none")
}

/// AC-P4-56-20: each `ExclusionRefusal` from its §56.4 input; a path outside every root is
/// accepted covering nothing; `roots.add` under a path entry answers `excluded`.
#[cfg(unix)]
#[test]
fn ac_p4_56_20_each_refusal_answers_from_its_input() {
    let mut rig = rig();
    assert!(rig.add_root(b"/r")["root"].is_object());

    let long = "n".repeat(256);
    for bad in [
        "a/b",
        "a\\b",
        ".",
        "..",
        ".git",
        "  ",
        "x\u{1}y",
        long.as_str(),
    ] {
        assert_eq!(refusal(&rig.add_name(bad, true)), "invalid_name", "{bad:?}");
    }
    assert_eq!(refusal(&rig.add_name("node_modules", false)), "duplicate");
    assert_eq!(rig.add_name(" secret ", true)["applied"], true);
    assert_eq!(refusal(&rig.add_name("secret", true)), "duplicate");

    let outside = rig.add_path(b"/elsewhere");
    eprintln!("outside every root: {outside}");
    assert_eq!(outside["applied"], true);
    assert_eq!(outside["locationsCovered"], 0);
    assert_eq!(outside["exclusion"]["display"], "/elsewhere");
    assert_eq!(refusal(&rig.add_path(b"/elsewhere")), "duplicate");

    let under = rig.add_path(b"/elsewhere/sub");
    assert_eq!(refusal(&under), "covered_by_existing");
    assert_eq!(under["coveredBy"], "/elsewhere");
    let named = rig.add_path(b"/r/secret/x");
    assert_eq!(refusal(&named), "covered_by_existing");
    assert_eq!(named["coveredBy"], "secret");
    let built_in = rig.add_path(b"/r/node_modules/x");
    assert_eq!(built_in["coveredBy"], "node_modules");

    assert_eq!(refusal(&rig.add_path(b"/r")), "is_root");
    assert_eq!(refusal(&rig.add_path(b"/")), "contains_root");
    assert_eq!(refusal(&rig.add_path(b"rel/x")), "not_absolute");

    let root = rig.add_root(b"/elsewhere/new");
    assert!(root["root"].is_null());
    assert_eq!(refusal(&root), "excluded");

    let listed = rig.exclusions("exclusions.list", &json!({}));
    let displays: Vec<&str> = listed
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["display"].as_str().unwrap())
        .collect();
    assert_eq!(displays, ["secret", "/elsewhere"]);
    assert_eq!(rig.gate.snapshot().user_names(), ["secret"]);
}

/// The row count of every table a purge class deletes from, and of the list itself.
#[cfg(unix)]
fn purged_counts(conn: &Connection) -> Vec<(&'static str, i64)> {
    let mut out: Vec<(&'static str, i64)> = PURGE_CLASSES
        .iter()
        .filter(|(_, c)| {
            matches!(
                c,
                PurgeClass::Location | PurgeClass::Project | PurgeClass::LibraryCache
            )
        })
        .filter_map(|(e, _)| match e {
            Entry::Table(t) => Some(*t),
            Entry::Column(..) => None,
        })
        .chain(["scan_exclusion", "location", "project"])
        .map(|t| {
            let n = conn
                .query_row(&format!("SELECT count(*) FROM {t}"), [], |r| r.get(0))
                .unwrap();
            (t, n)
        })
        .collect();
    let marks: i64 = conn
        .query_row(
            "SELECT count(*) FROM location WHERE excluded = 1 OR branch IS NULL",
            [],
            |r| r.get(0),
        )
        .unwrap();
    let subjects: i64 = conn
        .query_row(
            "SELECT count(*) FROM project WHERE last_commit_subject IS NOT NULL",
            [],
            |r| r.get(0),
        )
        .unwrap();
    out.push(("location excluded or purged", marks));
    out.push(("project subjects", subjects));
    out
}

/// AC-P4-56-21: a preview writes nothing, and its two counts equal the apply's that follows.
#[cfg(unix)]
#[test]
fn ac_p4_56_21_a_preview_writes_nothing_and_counts_what_the_apply_does() {
    let mut rig = rig();
    rig.add_root(b"/r");
    seed_copy(rig.conn(), b"/r/a/secret/one", "linux");
    let (_, kept) = seed_copy(rig.conn(), b"/r/a/open/two", "linux");

    let before = purged_counts(rig.conn());
    let epoch = rig.gate.epoch();
    let preview = rig.add_name("secret", false);
    assert_eq!(purged_counts(rig.conn()), before, "the preview wrote");
    assert_eq!(rig.gate.epoch(), epoch, "the preview swapped the gate");
    assert_eq!(preview["applied"], false);
    assert!(preview["exclusion"].is_null());

    let applied = rig.add_name("secret", true);
    eprintln!("preview {preview} / apply {applied}");
    assert_eq!(applied["applied"], true);
    assert_eq!(preview["locationsCovered"], applied["locationsCovered"]);
    assert_eq!(preview["projectsLeaving"], applied["projectsLeaving"]);
    assert_eq!(applied["locationsCovered"], 1);
    assert_eq!(applied["projectsLeaving"], 1);
    assert_ne!(purged_counts(rig.conn()), before, "the apply wrote nothing");
    assert!(!excluded(rig.conn(), kept));
}

/// A commit that fails after the swap puts the old list back in the gate and leaves no row.
#[test]
fn a_failed_commit_leaves_the_old_list_in_the_gate() {
    let mut rig = rig();
    fail_next_commit();
    let failed = dispatch(
        rig.index.conn_mut(),
        &rig.gate,
        "exclusions.addName",
        &json!({ "name": "secret", "apply": true }),
        NOW,
    )
    .expect("an exclusions command");
    assert!(failed.is_err(), "the failure point did not fire");
    assert!(
        rig.gate.snapshot().user_names().is_empty(),
        "the gate kept a list whose rows were rolled back"
    );
    let rows: i64 = rig
        .conn()
        .query_row("SELECT count(*) FROM scan_exclusion", [], |r| r.get(0))
        .unwrap();
    assert_eq!(rows, 0);
    assert_eq!(rig.add_name("secret", true)["applied"], true);
    assert_eq!(rig.gate.snapshot().user_names(), ["secret"]);
}

/// AC-P4-56-19, Unix: a non-UTF-8 path entry stores its bytes, round-trips through the
/// `scan_exclusions` section, and covers its location on both sides of the trip.
#[cfg(unix)]
#[test]
fn ac_p4_56_19_a_non_utf8_path_entry_round_trips_and_covers_its_location() {
    use codotheca_core::exclusion::store::{
        apply_coverage, export_section, insert_restored, load_list, RestoredExclusion,
    };
    let raw: &[u8] = b"/r/caf\xe9";
    let mut rig = rig();
    rig.add_root(b"/r");
    let (_, copy) = seed_copy(rig.conn(), b"/r/caf\xe9/p", "linux");
    let added = rig.add_path(raw);
    assert_eq!(added["locationsCovered"], 1, "{added}");
    assert!(excluded(rig.conn(), copy));
    let stored: Vec<u8> = rig
        .conn()
        .query_row("SELECT path_bytes FROM scan_exclusion", [], |r| r.get(0))
        .unwrap();
    assert_eq!(stored, raw);

    let section = export_section(rig.conn()).unwrap();
    let mut other = Index::open_at(rig.home.path(), NOW).unwrap();
    let (_, restored_copy) = seed_copy(other.conn(), b"/r/caf\xe9/p", "linux");
    let tx = other.conn_mut().transaction().unwrap();
    for row in section {
        let record: RestoredExclusion = serde_json::from_value(row.data).unwrap();
        assert!(insert_restored(&tx, &record).unwrap());
    }
    let delta = apply_coverage(&tx, &load_list(&tx).unwrap()).unwrap();
    tx.commit().unwrap();
    assert_eq!(delta.newly_covered.len(), 1);
    assert!(excluded(other.conn(), restored_copy));
}

/// AC-P4-56-19, Windows-native: a verbatim dialog path covers a copy stored from the plain form.
#[cfg(windows)]
#[test]
fn ac_p4_56_19_a_verbatim_dialog_path_covers_a_copy_stored_plain() {
    let mut rig = rig();
    rig.add_root(br"C:\r");
    let (_, copy) = seed_copy(rig.conn(), br"C:\r\x\p", "win");
    let added = rig.add_path(br"\\?\C:\r\x");
    assert_eq!(added["locationsCovered"], 1, "{added}");
    assert!(excluded(rig.conn(), copy));
}

/// §56.6: a new root can put a stored copy below a name entry, so `roots.add` covers it in its
/// own transaction.
#[cfg(unix)]
#[test]
fn a_root_added_under_an_existing_name_entry_covers_the_copy_below_it() {
    let mut rig = rig();
    let (_, copy) = seed_copy(rig.conn(), b"/q/secret/p", "linux");
    assert_eq!(rig.add_name("secret", true)["locationsCovered"], 0);
    assert!(!excluded(rig.conn(), copy));
    assert!(rig.add_root(b"/q")["root"].is_object());
    assert!(
        excluded(rig.conn(), copy),
        "the root's add left coverage stale"
    );
}

/// GA36: a WSL root added on a Windows host is keyed as its copies are, keeping case.
#[test]
fn a_wsl_root_added_on_a_windows_host_keeps_the_case_of_its_key() {
    let rig = rig();
    let list = ExclusionList::default();
    let params = roots::AddParams {
        path_bytes: b"/home/U/Dev",
        confirm_large: true,
        home: rig.home.path(),
        exclusions: &list,
        cache: &rig.env.cache,
        platform: PathPlatform::Windows,
        distro: "d",
        provenance: RootProvenance::Distro,
        now: NOW,
        ceiling_for_tests: 10,
    };
    let added = roots::add_root(rig.index.conn(), &params).unwrap();
    assert!(added.root.is_some());
    let key: Vec<u8> = rig
        .conn()
        .query_row("SELECT path_key FROM scan_root", [], |r| r.get(0))
        .unwrap();
    assert_eq!(key, b"/home/U/Dev");
}

/// GA38: the first-run estimate does not count inside a user path entry, as the walk will not.
#[test]
fn the_root_estimate_does_not_count_inside_a_user_path_entry() {
    let rig = rig();
    let root = tempfile::tempdir().unwrap();
    for i in 0..10 {
        std::fs::create_dir_all(root.path().join("big").join(format!("d{i}"))).unwrap();
    }
    std::fs::create_dir_all(root.path().join("src")).unwrap();
    let big = codotheca_core::paths::path_key(&root.path().join("big"), native_platform());
    let list = ExclusionList::new(
        &[],
        vec![PathEntry {
            distro: String::new(),
            platform: native_platform(),
            match_key: big,
        }],
    );
    let bytes = codotheca_core::paths::path_bytes(root.path());
    let params = roots::AddParams {
        path_bytes: &bytes,
        confirm_large: false,
        home: rig.home.path(),
        exclusions: &list,
        cache: &rig.env.cache,
        platform: native_platform(),
        distro: "",
        provenance: RootProvenance::Dialog,
        now: NOW,
        ceiling_for_tests: 6,
    };
    let added = roots::add_root(rig.index.conn(), &params).unwrap();
    assert_eq!(
        added.refused_because, None,
        "estimated {:?}",
        added.estimated_dirs
    );
    assert_ne!(added.refused_because, Some(RootRefusal::TooManyDirectories));
}
