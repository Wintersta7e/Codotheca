//! §56.4, §56.6 and §56.7's commands: `exclusions.list`, `exclusions.addName`,
//! `exclusions.addPath`, `exclusions.remove`.
//!
//! An add runs under the command's index guard, in one transaction: validate → insert →
//! `apply_coverage` → `purge_newly_covered` → build the reply → **swap → commit → on `Err` swap
//! back**. Any check made under the index guard therefore sees the list before the add began or
//! the list after its commit, never a list whose rows were rolled back. A preview runs the same
//! steps in a transaction it rolls back and never swaps, so its two counts are the apply's by
//! construction.
//!
//! A removal runs the same way — delete → `apply_coverage` → swap → commit → on `Err` swap back —
//! and queues nothing: a copy it uncovers keeps `presence = 'unscanned'` and its purged facts
//! stay NULL until an existing trigger reads it (page open, `CHECK AGAIN ↻`, focus, the daily
//! pass) or the user's next scan does (GA26).

use std::sync::Arc;

use rusqlite::{Connection, OptionalExtension as _, Transaction};
use serde_json::Value;

use super::gate::ExclusionGate;
use super::list::{Cover, ExclusionList};
use super::purge::purge_newly_covered;
use super::store::{
    apply_coverage, candidate_key, load_list, load_roots, normalise_dialog_path, CoverageDelta,
};
use crate::index::path::{native_platform, PathPlatform, StoredPath};
use crate::index::IndexError;
use crate::paths::{is_under, path_display, path_from_bytes};
use crate::proto::dispatch::{parse_args, CommandFailure};
use crate::proto::txguard::TxGuard;
use crate::protocol::{
    Bytes, Exclusion, ExclusionAdd, ExclusionId, ExclusionKind, ExclusionRefusal, LocationKind,
};
use crate::scan::skiplist::normalise;

/// The commands this module answers.
pub const EXCLUSION_COMMANDS: [&str; 4] = [
    "exclusions.list",
    "exclusions.addName",
    "exclusions.addPath",
    "exclusions.remove",
];

/// The longest name a filesystem gives one component, in bytes.
const NAME_MAX_BYTES: usize = 255;

/// Answer one of [`EXCLUSION_COMMANDS`], or `None` for any other command.
pub fn dispatch(
    conn: &mut Connection,
    gate: &ExclusionGate,
    command: &str,
    args: &Value,
    now: i64,
) -> Option<Result<Value, CommandFailure>> {
    let answer = match command {
        "exclusions.list" => handle_list(conn).map(|rows| encode(&rows)),
        "exclusions.addName" => match parse_args::<AddNameArgs>(args.clone()) {
            Ok(a) => handle_add_name(conn, gate, &a.name, a.apply, now).map(|r| encode(&r)),
            Err(failure) => return Some(Err(failure)),
        },
        "exclusions.addPath" => match parse_args::<AddPathArgs>(args.clone()) {
            Ok(a) => {
                handle_add_path(conn, gate, &a.path_bytes.0, &a.distro, now).map(|r| encode(&r))
            }
            Err(failure) => return Some(Err(failure)),
        },
        "exclusions.remove" => match parse_args::<RemoveArgs>(args.clone()) {
            Ok(a) => match handle_remove(conn, gate, a.id) {
                Ok(true) => Ok(Ok(Value::Object(serde_json::Map::new()))),
                // A built-in has no row and so no id: an id no row holds names nothing.
                Ok(false) => Ok(Err(CommandFailure::protocol(format!(
                    "no exclusion has id {}",
                    a.id.0
                )))),
                Err(e) => Err(e),
            },
            Err(failure) => return Some(Err(failure)),
        },
        _ => return None,
    };
    Some(answer.unwrap_or_else(|e| Err(CommandFailure::internal(e.to_string()))))
}

fn encode<T: serde::Serialize>(value: &T) -> Result<Value, CommandFailure> {
    serde_json::to_value(value).map_err(|e| CommandFailure::internal(e.to_string()))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AddNameArgs {
    name: String,
    apply: bool,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RemoveArgs {
    id: ExclusionId,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AddPathArgs {
    path_bytes: Bytes,
    distro: String,
}

/// The user's entries in the order added, without the built-ins every build holds.
///
/// # Errors
/// Fails when SQLite refuses the read, or a row holds a kind this build does not know.
pub fn handle_list(conn: &Connection) -> Result<Vec<Exclusion>, IndexError> {
    let rows: Vec<(i64, String, String, i64)> = conn
        .prepare("SELECT id, kind, entry, created_at FROM scan_exclusion ORDER BY created_at, id")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
        .collect::<Result<_, _>>()?;
    rows.into_iter()
        .map(|(id, kind, display, created_at)| {
            Ok(Exclusion {
                id: ExclusionId(id),
                kind: parse_kind(&kind)?,
                display,
                created_at,
            })
        })
        .collect()
}

fn parse_kind(word: &str) -> Result<ExclusionKind, IndexError> {
    serde_json::from_value(Value::String(word.to_owned())).map_err(|_| IndexError::Corrupt {
        detail: format!("scan_exclusion kind {word:?}"),
    })
}

/// Add a typed name, or with `apply` false say what adding it would do and write nothing.
///
/// # Errors
/// Fails when SQLite refuses a read or a write, or the commit fails; the gate then holds the
/// list it held before the call.
pub fn handle_add_name(
    conn: &mut Connection,
    gate: &ExclusionGate,
    name: &str,
    apply: bool,
    now: i64,
) -> Result<ExclusionAdd, IndexError> {
    let _marker = TxGuard::enter();
    let tx = conn.transaction()?;
    let candidate = match validate_name(name, &load_list(&tx)?) {
        Ok(candidate) => candidate,
        Err(refusal) => return Ok(refused(refusal, None)),
    };
    add(tx, gate, &candidate, apply, now)
}

/// Add a folder the shell's dialog returned.
///
/// # Errors
/// Fails when SQLite refuses a read or a write, or the commit fails; the gate then holds the
/// list it held before the call.
pub fn handle_add_path(
    conn: &mut Connection,
    gate: &ExclusionGate,
    path_bytes: &[u8],
    distro: &str,
    now: i64,
) -> Result<ExclusionAdd, IndexError> {
    let _marker = TxGuard::enter();
    let tx = conn.transaction()?;
    let candidate = match validate_path(&tx, path_bytes, distro)? {
        Ok(candidate) => candidate,
        Err((refusal, covered_by)) => return Ok(refused(refusal, covered_by)),
    };
    add(tx, gate, &candidate, true, now)
}

/// Remove the user's entry `id`, answering `false` and writing nothing when no row has the id.
///
/// Deletes its row, recomputes every copy's `excluded` against the list that remains, swaps that
/// list in, commits, and swaps the old one back when the commit fails.
///
/// Nothing is queued and nothing is re-read: a copy the removal uncovers keeps its `unscanned`
/// presence and the NULLs its add's purge wrote, until a read is asked for on an existing trigger
/// (GA26).
///
/// # Errors
/// Fails when SQLite refuses a read or a write, or the commit fails; the gate then holds the
/// list it held before the call.
pub fn handle_remove(
    conn: &mut Connection,
    gate: &ExclusionGate,
    id: ExclusionId,
) -> Result<bool, IndexError> {
    let _marker = TxGuard::enter();
    let tx = conn.transaction()?;
    if tx.execute("DELETE FROM scan_exclusion WHERE id = ?1", [id.0])? == 0 {
        return Ok(false);
    }
    let next = load_list(&tx)?;
    let _uncovered: CoverageDelta = apply_coverage(&tx, &next)?;
    let previous = gate.swap(Arc::new(next));
    if let Err(e) = commit(tx) {
        let _restored = gate.swap(previous);
        return Err(e);
    }
    Ok(true)
}

/// One validated entry, keyed as its row will be.
struct Candidate {
    kind: ExclusionKind,
    /// The trimmed name, or the path's lossy display.
    entry: String,
    path_bytes: Option<Vec<u8>>,
    match_key: Vec<u8>,
    distro: String,
}

const fn refused(refusal: ExclusionRefusal, covered_by: Option<String>) -> ExclusionAdd {
    ExclusionAdd {
        applied: false,
        refused_because: Some(refusal),
        exclusion: None,
        covered_by,
        locations_covered: 0,
        projects_leaving: 0,
    }
}

/// §56.4's name rows: a single component that is not `.`, `..` or `.git`, with no control
/// character and at most 255 bytes, equal under the host fold to no entry already in force.
fn validate_name(raw: &str, list: &ExclusionList) -> Result<Candidate, ExclusionRefusal> {
    let name = raw.trim();
    let folded = normalise(name);
    let invalid = name.is_empty()
        || name.len() > NAME_MAX_BYTES
        || name.contains(['/', '\\'])
        || name.chars().any(char::is_control)
        || [".", "..", ".git"].iter().any(|n| normalise(n) == folded);
    if invalid {
        return Err(ExclusionRefusal::InvalidName);
    }
    if list
        .names()
        .entries()
        .iter()
        .any(|e| normalise(e) == folded)
    {
        return Err(ExclusionRefusal::Duplicate);
    }
    Ok(Candidate {
        kind: ExclusionKind::Name,
        entry: name.to_owned(),
        path_bytes: None,
        match_key: name.as_bytes().to_vec(),
        distro: String::new(),
    })
}

/// A refusal and, for `covered_by_existing`, the covering entry's display.
type Refusal = (ExclusionRefusal, Option<String>);

/// §56.4's path rows, decided on the dialog path normalised exactly as `roots.add` normalises a
/// root: absolute, not an entry already, not under one, not a root, not holding one.
fn validate_path(
    tx: &Transaction<'_>,
    raw: &[u8],
    distro: &str,
) -> Result<Result<Candidate, Refusal>, IndexError> {
    let (bytes, distro, platform) = normalise_dialog_path(raw, distro);
    if !is_absolute(&bytes, platform) {
        return Ok(Err((ExclusionRefusal::NotAbsolute, None)));
    }
    let match_key = StoredPath::from_bytes(bytes.clone(), platform)
        .key()
        .to_vec();
    if display_of_path_entry(tx, &match_key, &distro)?.is_some() {
        return Ok(Err((ExclusionRefusal::Duplicate, None)));
    }
    let kind = entry_kind(&distro);
    let list = load_list(tx)?;
    let target = candidate_key(tx, kind, &distro, &bytes)?;
    match list.cover(&target) {
        Some(Cover::Path(entry)) => {
            let display = display_of_path_entry(tx, &entry.match_key, &entry.distro)?;
            return Ok(Err((ExclusionRefusal::CoveredByExisting, display)));
        }
        Some(Cover::Name(name)) => {
            return Ok(Err((
                ExclusionRefusal::CoveredByExisting,
                Some(name.to_owned()),
            )));
        }
        None => {}
    }
    // GA36: against the roots' keys computed from their bytes, never the stored `path_key`.
    for root in load_roots(tx)? {
        if root.kind != kind.as_str() || root.distro != distro {
            continue;
        }
        if root.key == match_key {
            return Ok(Err((ExclusionRefusal::IsRoot, None)));
        }
        if is_under(&root.key, &match_key) {
            return Ok(Err((ExclusionRefusal::ContainsRoot, None)));
        }
    }
    Ok(Ok(Candidate {
        kind: ExclusionKind::Path,
        entry: path_display(&path_from_bytes(&bytes)),
        path_bytes: Some(bytes),
        match_key,
        distro,
    }))
}

/// The kind of copy a path entry of `distro` can cover: the host's own, or a distro's.
const fn entry_kind(distro: &str) -> LocationKind {
    if !distro.is_empty() {
        LocationKind::Wsl
    } else if matches!(native_platform(), PathPlatform::Windows) {
        LocationKind::Win
    } else {
        LocationKind::Linux
    }
}

/// True when `bytes` name a path from a root of their platform: `/…` on Unix; a drive with its
/// separator, or a UNC share, on Windows.
fn is_absolute(bytes: &[u8], platform: PathPlatform) -> bool {
    match platform {
        PathPlatform::Unix => bytes.first() == Some(&b'/'),
        PathPlatform::Windows => {
            let separator = |b: Option<&u8>| matches!(b, Some(b'\\' | b'/'));
            let drive = bytes.first().is_some_and(u8::is_ascii_alphabetic)
                && bytes.get(1) == Some(&b':')
                && separator(bytes.get(2));
            let unc = separator(bytes.first()) && separator(bytes.get(1));
            drive || unc
        }
    }
}

/// The display of the stored path entry keyed `match_key` in `distro`, if there is one.
fn display_of_path_entry(
    conn: &Connection,
    match_key: &[u8],
    distro: &str,
) -> Result<Option<String>, IndexError> {
    Ok(conn
        .query_row(
            "SELECT entry FROM scan_exclusion
              WHERE kind = 'path' AND match_key = ?1 AND distro = ?2",
            rusqlite::params![match_key, distro],
            |r| r.get(0),
        )
        .optional()?)
}

/// Insert `candidate`, cover, purge and count — then roll back for a preview, or swap and commit
/// for an apply, swapping back when the commit fails.
fn add(
    tx: Transaction<'_>,
    gate: &ExclusionGate,
    candidate: &Candidate,
    apply: bool,
    now: i64,
) -> Result<ExclusionAdd, IndexError> {
    tx.execute(
        "INSERT INTO scan_exclusion (kind, entry, path_bytes, match_key, distro, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        rusqlite::params![
            match candidate.kind {
                ExclusionKind::Name => "name",
                ExclusionKind::Path => "path",
            },
            candidate.entry,
            candidate.path_bytes,
            candidate.match_key,
            candidate.distro,
            now,
        ],
    )?;
    let id = tx.last_insert_rowid();
    let next = load_list(&tx)?;
    let delta: CoverageDelta = apply_coverage(&tx, &next)?;
    let report = purge_newly_covered(&tx, &delta)?;
    let reply = ExclusionAdd {
        applied: apply,
        refused_because: None,
        exclusion: apply.then(|| Exclusion {
            id: ExclusionId(id),
            kind: candidate.kind,
            display: candidate.entry.clone(),
            created_at: now,
        }),
        covered_by: None,
        locations_covered: count(delta.newly_covered.len()),
        projects_leaving: count(report.projects_leaving.len()),
    };
    if !apply {
        // Dropping the transaction rolls it back: the preview wrote nothing and swapped nothing.
        drop(tx);
        return Ok(reply);
    }
    let previous = gate.swap(Arc::new(next));
    if let Err(e) = commit(tx) {
        let _restored = gate.swap(previous);
        return Err(e);
    }
    Ok(reply)
}

fn count(n: usize) -> u32 {
    u32::try_from(n).unwrap_or(u32::MAX)
}

/// Commit `tx`. Under `testkit` the failure point [`fail_next_commit`] arms fails it instead,
/// rolling it back, so the swap-back is reachable without breaking SQLite; a commit that succeeds
/// then runs the hook [`after_next_commit`] armed.
fn commit(tx: Transaction<'_>) -> Result<(), IndexError> {
    #[cfg(feature = "testkit")]
    if COMMIT_FAULT.with(|armed| armed.replace(false)) {
        drop(tx);
        return Err(IndexError::Corrupt {
            detail: "the testkit failure point failed this commit".to_owned(),
        });
    }
    tx.commit()?;
    #[cfg(feature = "testkit")]
    if let Some(hook) = AFTER_COMMIT.with(std::cell::RefCell::take) {
        hook();
    }
    Ok(())
}

#[cfg(feature = "testkit")]
thread_local! {
    static COMMIT_FAULT: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static AFTER_COMMIT: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
}

/// Testkit: run `hook` once, on this thread, after the next applied add or removal commits.
///
/// It runs before that command returns, with the caller's index guard still held, so a test can
/// ask the gate from another thread inside that window.
#[cfg(feature = "testkit")]
pub fn after_next_commit(hook: impl FnOnce() + 'static) {
    AFTER_COMMIT.with(|slot| *slot.borrow_mut() = Some(Box::new(hook)));
}

/// Testkit: the next exclusion add applied, or removal, on this thread fails between its swap and
/// its commit.
#[cfg(feature = "testkit")]
pub fn fail_next_commit() {
    COMMIT_FAULT.with(|armed| armed.set(true));
}
