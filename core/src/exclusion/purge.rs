//! §56.6's purge (U35): what an exclusion add deletes of the text already read from the copies it
//! now covers, and what it leaves.
//!
//! Which entry falls in which scope is [`PURGE_CLASSES`], beside the sidecar registry; this file
//! carries the scopes out inside the add's own transaction. Only derivable rows go, so nothing
//! the user decided is lost, and each purged fact's absence is its own section's
//! *never computed* state.

use std::collections::BTreeSet;

use rusqlite::Transaction;

use crate::completion::store::slug;
use crate::exclusion::store::CoverageDelta;
use crate::exclusion::visibility::is_fully_excluded;
use crate::index::completion::{set_completion, Completion};
use crate::index::sidecar::Entry;
use crate::index::IndexError;
use crate::jobs::content_scan::{reset_scan_progress, ResetScope};
use crate::protocol::{CheckState, CompletionCheck, LocationId, ProjectId, UnknownReason};

pub use crate::index::sidecar::{PurgeClass, PURGE_CLASSES};

/// [p4-gaps GA22] The `project_check` keys whose evidence is read from the repository; the purge
/// sets them `unknown` / `notObserved` and keeps the user's `user_na`.
///
/// By what `completion::inputs::gather` reads for each: `remote` is the copy's configured remote
/// at its refstate (`inputs.rs` `remote_configured`); `readme`, `license`, `tests`, `pushed` and
/// `release` are §28's sweeps of the tree and refs (`singleton`); `ci` is the tree's presence
/// answer (`presence_for_project`); `deps` is the repository's lockfiles (`deps`). The two keys
/// left out — `description` (the forge's description) and the forge CI run's verdict — are forge
/// data U35 keeps.
pub const PURGED_CHECKS: [CompletionCheck; 8] = [
    CompletionCheck::Remote,
    CompletionCheck::Readme,
    CompletionCheck::License,
    CompletionCheck::Tests,
    CompletionCheck::Ci,
    CompletionCheck::Pushed,
    CompletionCheck::Deps,
    CompletionCheck::Release,
];

/// The description sources read from inside a repository; `note` is the user's and `remote` the
/// forge's, and both stay.
const READ_DESCRIPTION_SOURCES: &str = "('manifest', 'readme', 'detected')";

/// What one [`purge_newly_covered`] cleared.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PurgeReport {
    /// The newly covered copies whose read text was cleared, in id order.
    pub locations: Vec<LocationId>,
    /// The projects the add left fully excluded, in id order; each lost its project-scope rows.
    pub projects_leaving: Vec<ProjectId>,
    /// Whether the library-wide content cache was cleared: true whenever a copy was covered.
    pub cache_cleared: bool,
}

/// Purge what the copies `delta` newly covers had read, in the caller's transaction (§56.6).
///
/// Each newly covered copy loses its ref names and its gitlinks and reads `unscanned`; the
/// library cache goes and every incomplete content scan of a project still in view restarts
/// (GA19); each project the add left fully excluded loses its project-scope rows and columns, and
/// its repository-read checks read `unknown`. A partially excluded project keeps every
/// project-keyed row (U35): its facts come from an allowed copy. Call it after `apply_coverage`
/// and only with the delta that call returned; a delta with nothing newly covered purges nothing.
///
/// # Errors
/// Fails when SQLite refuses a read or a write, or a delta names a copy no row carries.
pub fn purge_newly_covered(
    tx: &Transaction<'_>,
    delta: &CoverageDelta,
) -> Result<PurgeReport, IndexError> {
    let mut report = PurgeReport::default();
    if delta.newly_covered.is_empty() {
        return Ok(report);
    }

    let mut owners = BTreeSet::new();
    for &location in &delta.newly_covered {
        let owner: i64 = tx.query_row(
            "SELECT project_id FROM location WHERE id = ?1",
            [location.0],
            |r| r.get(0),
        )?;
        owners.insert(owner);
        purge_location(tx, location)?;
        report.locations.push(location);
    }
    for owner in owners {
        let project = ProjectId(owner);
        if is_fully_excluded(tx, project)? {
            report.projects_leaving.push(project);
        }
    }

    // The cache has no owner column, and finding a blob's owner would read the excluded copy.
    tx.execute("DELETE FROM blob_finding", [])?;
    tx.execute("DELETE FROM blob_scan", [])?;
    // [p4-gaps GA19] Every other incomplete scan restarts: its next chunk would otherwise build
    // items over a cache missing every blob before its cursor.
    reset_scan_progress(tx, ResetScope::IncompleteExcept(&report.projects_leaving))?;
    report.cache_cleared = true;

    for &project in &report.projects_leaving {
        purge_project(tx, project)?;
    }
    if !report.projects_leaving.is_empty() {
        drop_unreferenced_triples(tx)?;
    }
    Ok(report)
}

/// The location scope: the copy's ref names and interrupted operation, its newest tag with the
/// basis it was read at (§55's pairing), and the gitlinks it supplied (GA24).
fn purge_location(tx: &Transaction<'_>, location: LocationId) -> Result<(), IndexError> {
    tx.execute(
        "UPDATE location
            SET branch = NULL, interrupted_op = NULL, latest_tag_name = NULL,
                latest_tag_basis = NULL, presence = 'unscanned'
          WHERE id = ?1",
        [location.0],
    )?;
    tx.execute(
        "DELETE FROM submodule_edge WHERE parent_location_id = ?1",
        [location.0],
    )?;
    Ok(())
}

/// The project scope of a project the add left fully excluded.
fn purge_project(tx: &Transaction<'_>, project: ProjectId) -> Result<(), IndexError> {
    // Every project-scope table the registry names, so a table classified later is purged too.
    for (entry, class) in PURGE_CLASSES {
        if let (Entry::Table(table), PurgeClass::Project) = (entry, class) {
            tx.execute(
                &format!("DELETE FROM {table} WHERE project_id = ?1"),
                [project.0],
            )?;
        }
    }
    // SQLite reads every right-hand side from the row as it stood, so `description` is cleared
    // on the source it had before `description_source` is.
    tx.execute(
        &format!(
            "UPDATE project
                SET last_commit_subject = NULL, condition_signal = NULL,
                    condition_material = NULL,
                    description = CASE WHEN description_source IN {READ_DESCRIPTION_SOURCES}
                                       THEN NULL ELSE description END,
                    description_source = CASE WHEN description_source IN {READ_DESCRIPTION_SOURCES}
                                              THEN NULL ELSE description_source END
              WHERE id = ?1"
        ),
        [project.0],
    )?;
    set_completion(tx, project, Completion::NotComputed)?;
    // GA24: `project_check` is the user's section; only its derived columns are written.
    for key in PURGED_CHECKS {
        tx.execute(
            "UPDATE project_check SET state = ?3, unknown_reason = ?4
              WHERE project_id = ?1 AND check_key = ?2",
            rusqlite::params![
                project.0,
                slug(&key),
                slug(&CheckState::Unknown),
                slug(&UnknownReason::NotObserved)
            ],
        )?;
    }
    Ok(())
}

/// Every advisory triple, with its matches, that no remaining dependency row references: the
/// package names and versions were read from the excluded copy's lockfiles.
fn drop_unreferenced_triples(tx: &Transaction<'_>) -> Result<(), IndexError> {
    for table in ["advisory_match", "advisory_triple"] {
        tx.execute(
            &format!(
                "DELETE FROM {table}
                  WHERE NOT EXISTS (SELECT 1 FROM project_dependency d
                                     WHERE d.ecosystem = {table}.ecosystem
                                       AND d.package_name = {table}.package_name
                                       AND d.version = {table}.version)"
            ),
            [],
        )?;
    }
    Ok(())
}
