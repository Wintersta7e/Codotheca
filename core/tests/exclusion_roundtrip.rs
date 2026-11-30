#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]
//! §56.9 through the real binary: the user's exclusion list rides the sidecar, a rebuild restores
//! it before its own scan and the core's one gate is read from the restored list, so that scan
//! indexes nothing either entry covers; and `diag.bundle` carries the list — a path entry as
//! its volume shape and depth only, a name entry only behind the reveal.

use std::io::Write as _;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use codotheca_core::index::path::{native_platform, PathPlatform, StoredPath};
use codotheca_core::index::Index;
use codotheca_core::proto::frame::{read_frame, write_frame};
use codotheca_core::surfaces::anonymise::{anonymise_parent, UNKNOWN_VOLUME};
use codotheca_core::surfaces::diag;
use serde_json::{json, Value};

const NOW: i64 = 1_760_000_000;
/// A walk over three tiny repositories on a busy machine.
const SCAN_DEADLINE: Duration = Duration::from_secs(240);
/// The name entry: a repository directory of this name is never read.
const EXCLUDED_NAME: &str = "secret-work";

/// A real, empty repository at `dir`: the hand-off runs real git.
fn git_init(dir: &Path) {
    std::fs::create_dir_all(dir).unwrap();
    let out = Command::new("git")
        .arg("init")
        .arg("-q")
        .arg(dir)
        .output()
        .expect("git runs");
    assert!(
        out.status.success(),
        "git init: {}",
        String::from_utf8_lossy(&out.stderr)
    );
}

struct Core {
    child: Child,
    next_id: u64,
}

impl Core {
    fn rebuild(dir: &Path) -> Self {
        let child = Command::new(env!("CARGO_BIN_EXE_codotheca-core"))
            .arg(format!("--data-dir={}", dir.display()))
            .arg("--epoch=7")
            .arg(format!("--parent-pid={}", std::process::id()))
            .arg("--rebuild")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("core spawns");
        let mut core = Self { child, next_id: 1 };
        let hello = core.recv();
        assert_eq!(hello["t"], "hello", "{hello}");
        core.request("app.hello_ack", &json!({}));
        core
    }

    fn recv(&mut self) -> Value {
        let mut buf = Vec::new();
        read_frame(self.child.stdout.as_mut().unwrap(), &mut buf).expect("read");
        serde_json::from_slice(&buf).expect("json")
    }

    /// The `ok` of request `command`, past any event frame.
    fn request(&mut self, command: &str, args: &Value) -> Value {
        self.next_id += 1;
        let id = self.next_id;
        let body = serde_json::to_vec(
            &json!({"t": "request", "id": id, "command": command, "args": args}),
        )
        .unwrap();
        let stdin = self.child.stdin.as_mut().unwrap();
        write_frame(stdin, &body).unwrap();
        stdin.flush().unwrap();
        loop {
            let frame = self.recv();
            if frame["t"] != "event" && frame["id"] == id {
                assert_eq!(frame["t"], "response", "{command}: {frame}");
                return frame["ok"].clone();
            }
        }
    }

    fn shut_down(mut self) {
        self.request("app.shutdown", &json!({}));
        let out = self.child.wait_with_output().expect("exits");
        assert!(
            out.status.success(),
            "{:?}: {}",
            out.status,
            String::from_utf8_lossy(&out.stderr)
        );
    }
}

/// An index holding the scan root and the two exclusions, its sidecar exported, then corrupted —
/// so only the rebuild can bring the list back. Answers the path entry's display.
fn plant(dir: &Path, root: &Path, private: &Path) -> String {
    let index = Index::open_at(dir, NOW).unwrap();
    let conn = index.conn();
    let kind = match native_platform() {
        PathPlatform::Windows => "win",
        PathPlatform::Unix => "linux",
    };
    let root_path = StoredPath::from_os(root.as_os_str(), native_platform());
    let (root_bytes, root_key, root_display) = root_path.as_params();
    conn.execute(
        "INSERT INTO scan_root (kind, path_bytes, path_key, path_display, added_by, added_at)
         VALUES (?1, ?2, ?3, ?4, 'user', 1)",
        rusqlite::params![kind, root_bytes, root_key, root_display],
    )
    .unwrap();
    let entry_path = StoredPath::from_os(private.as_os_str(), native_platform());
    let (bytes, key, display) = entry_path.as_params();
    conn.execute(
        "INSERT INTO scan_exclusion (kind, entry, path_bytes, match_key, distro, created_at)
         VALUES ('path', ?1, ?2, ?3, '', 2)",
        rusqlite::params![display, bytes, key],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO scan_exclusion (kind, entry, path_bytes, match_key, distro, created_at)
         VALUES ('name', ?1, NULL, ?2, '', 3)",
        rusqlite::params![EXCLUDED_NAME, EXCLUDED_NAME.as_bytes()],
    )
    .unwrap();
    let entry_display = display.to_owned();
    index.export_sidecar(NOW).unwrap();
    drop(index);
    std::fs::write(Index::db_path(dir), b"this is not a database").unwrap();
    entry_display
}

/// The scan the rebuild started, run to its end.
fn rebuild_scan_to_completion(core: &mut Core) -> Value {
    let until = Instant::now() + SCAN_DEADLINE;
    loop {
        let status = core.request("scan.status", &json!({}));
        assert_ne!(status["runId"], Value::Null, "no scan started: {status}");
        if status["running"] == json!(false) && !status["endedAt"].is_null() {
            return status;
        }
        assert!(
            Instant::now() < until,
            "the scan did not finish within {SCAN_DEADLINE:?}: {status}"
        );
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[test]
fn ac_p4_56_22_a_rebuild_restores_the_list_before_its_scan_and_the_bundle_carries_it() {
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let private = root.path().join("private");
    git_init(&root.path().join("open"));
    git_init(&root.path().join(EXCLUDED_NAME));
    git_init(&private.join("inner"));
    let path_display = plant(data.path(), root.path(), &private);

    let mut core = Core::rebuild(data.path());
    let scanned = rebuild_scan_to_completion(&mut core);
    eprintln!("the rebuild's scan: {scanned}");
    core.shut_down();

    let index = Index::open_at(data.path(), NOW + 1).unwrap();
    let conn = index.conn();
    let listed: i64 = conn
        .query_row("SELECT count(*) FROM scan_exclusion", [], |r| r.get(0))
        .unwrap();
    assert_eq!(listed, 2, "the rebuild did not restore the list");
    let locations: Vec<String> = conn
        .prepare("SELECT path_display FROM location ORDER BY id")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    eprintln!("locations after the rebuild's scan: {}", locations.len());
    for location in &locations {
        eprintln!("  {location}");
    }
    assert_eq!(
        locations.len(),
        1,
        "the rebuild's scan indexed a covered copy: {locations:?}"
    );
    assert!(locations[0].ends_with("open"), "{locations:?}");

    // The default bundle: the path entry without its basename, the name entry only counted.
    let anonymised = diag::build(conn, false, NOW + 2).unwrap();
    let hidden = &anonymised["exclusions"];
    eprintln!("default exclusions: {hidden}");
    assert_eq!(
        hidden["paths"][0]["path"],
        json!(anonymise_parent(&path_display, UNKNOWN_VOLUME)),
        "{hidden}"
    );
    assert_eq!(hidden["paths"].as_array().map(Vec::len), Some(1));
    assert_eq!(hidden["nameCount"], json!(1));
    assert!(hidden.get("names").is_none(), "{hidden}");
    let text = hidden.to_string();
    assert!(!text.contains(EXCLUDED_NAME), "{text}");
    let parent = root.path().file_name().unwrap().to_str().unwrap();
    assert!(!text.contains(parent), "{text}");
    assert!(!text.contains("private"), "{text}");

    // The reveal: both entries as the user wrote them.
    let revealed = diag::build(conn, true, NOW + 2).unwrap();
    let shown = &revealed["exclusions"];
    eprintln!("revealed exclusions: {shown}");
    assert_eq!(shown["paths"][0]["path"], json!(path_display));
    assert_eq!(shown["names"][0]["name"], json!(EXCLUDED_NAME));
    assert_eq!(shown["nameCount"], json!(1));
}
