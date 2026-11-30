//! `ExclusionGate` (GA1, GA23): the core's one exclusion list, asked before any read of a
//! repository and again before any write of a fact read from one.
//!
//! The gate is a pointer swap, never a lock held across work. Its mutex guards an
//! `Arc<ExclusionList>` and is held only to clone or replace that pointer; a check reads a
//! snapshot and decides with no lock held. `exclusions.add`/`.remove` swap inside the index
//! guard and before their commit, swapping the old list back if the commit fails, so a check
//! made under the index guard sees either the list before the change began or the list after it
//! committed.

use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

use rusqlite::{Connection, Transaction};

use super::list::{ExclusionList, LocationKey};
use crate::index::path::PathPlatform;
use crate::protocol::{LocationId, ProjectId};

/// Where a check is made: one variant per row of §56.5's audit table.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum GateSite {
    /// The walk, before it descends into a directory.
    WalkDir,
    /// The hand-off, before it reads a discovered repository.
    Handoff,
    /// Presence, before it classifies a stored copy.
    Presence,
    /// The stored-location ownership probe.
    OwnershipProbe,
    /// The job scheduler, before it dispatches a job on a copy.
    Dispatch,
    /// A job's writer, inside its transaction.
    JobWrite,
    /// The visible-project enqueue.
    VisibleEnqueue,
    /// `projects.recheck`.
    Recheck,
    /// A requeue of a project's jobs.
    Requeue,
    /// The filesystem watch set's target selection.
    WatchSet,
    /// Remote sync's per-project enqueue.
    RemoteSync,
    /// The walk inside a WSL distro.
    Wsl,
    /// First run's reads of a chosen root.
    FirstRun,
    /// A README read for the project page.
    Readme,
    /// A relocation's read of the new path.
    Relocate,
    /// An uninstall's read of the copy it removes.
    Uninstall,
    /// The trust check's git read.
    Trust,
    /// A fetch's read of the repository.
    Fetch,
    /// A live session's `check-ignore` (GA33).
    Session,
}

impl GateSite {
    /// Every site, in §56.5's order.
    pub const ALL: [Self; 19] = [
        Self::WalkDir,
        Self::Handoff,
        Self::Presence,
        Self::OwnershipProbe,
        Self::Dispatch,
        Self::JobWrite,
        Self::VisibleEnqueue,
        Self::Recheck,
        Self::Requeue,
        Self::WatchSet,
        Self::RemoteSync,
        Self::Wsl,
        Self::FirstRun,
        Self::Readme,
        Self::Relocate,
        Self::Uninstall,
        Self::Trust,
        Self::Fetch,
        Self::Session,
    ];
}

/// A check's refusal: the target is covered, so the read does not start and the write does not
/// happen.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Covered {
    /// The site that asked.
    pub site: GateSite,
}

/// The core's one exclusion list, swappable while readers hold snapshots of it.
#[derive(Debug)]
pub struct ExclusionGate {
    current: Mutex<Arc<ExclusionList>>,
    /// Moves on every swap, after the pointer is replaced, so a reader that caches a snapshot
    /// re-reads it only when this changed: one relaxed load per directory on the walk.
    epoch: AtomicU64,
    /// Every check and swap, in the order recorded, each stamped from `sequence`.
    #[cfg(feature = "testkit")]
    record: Mutex<Vec<Stamped>>,
    /// The next stamp. A check takes its stamp before it reads the list it decides with, and a
    /// swap after its list and epoch are in place, so a check stamped after a swap decided with
    /// that swap's list or a newer one.
    #[cfg(feature = "testkit")]
    sequence: AtomicU64,
}

/// One entry of the testkit record: what happened at the gate, in the order its stamp gives.
#[cfg(feature = "testkit")]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Stamped {
    /// The gate's sequence number at the moment this entry decided or swapped; unique per gate.
    pub seq: u64,
    /// What the entry records.
    pub event: GateEvent,
}

/// What a [`Stamped`] entry records.
#[cfg(feature = "testkit")]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GateEvent {
    /// A check at `site`, which admitted its target or refused it.
    Check {
        /// The site that asked.
        site: GateSite,
        /// Whether the read or write may go ahead.
        admitted: bool,
        /// The folded key of the path asked about: a copy's `path_key`, or the walk's directory.
        /// `None` for a reader that took the whole list rather than asking about one path.
        target: Option<Vec<u8>>,
    },
    /// A new list was put in force.
    Swap,
}

impl Default for ExclusionGate {
    /// A gate holding the built-ins alone.
    fn default() -> Self {
        Self::new(ExclusionList::default())
    }
}

impl ExclusionGate {
    /// A gate holding `list`.
    #[must_use]
    pub fn new(list: ExclusionList) -> Self {
        Self {
            current: Mutex::new(Arc::new(list)),
            epoch: AtomicU64::new(0),
            #[cfg(feature = "testkit")]
            record: Mutex::new(Vec::new()),
            #[cfg(feature = "testkit")]
            sequence: AtomicU64::new(0),
        }
    }

    /// The list in force now. A holder keeps the list it took for as long as it holds it.
    #[must_use]
    pub fn snapshot(&self) -> Arc<ExclusionList> {
        Arc::clone(&self.current.lock().unwrap_or_else(PoisonError::into_inner))
    }

    /// How many swaps have happened; moves after each swap's pointer is in place.
    #[must_use]
    pub fn epoch(&self) -> u64 {
        self.epoch.load(Ordering::Acquire)
    }

    /// The list in force, for a reader that applies the whole list itself rather than asking
    /// about one target: the in-distro walk (row 11), which cannot reach this gate. Recorded as an
    /// admitted check at `site`.
    #[must_use]
    pub fn snapshot_at(&self, site: GateSite) -> Arc<ExclusionList> {
        #[cfg(feature = "testkit")]
        {
            let seq = self.stamp();
            let list = self.snapshot();
            self.note(seq, site, None, false);
            list
        }
        #[cfg(not(feature = "testkit"))]
        {
            let _ = site;
            self.snapshot()
        }
    }

    /// Put `next` in force and answer the list it replaced, which a failed commit swaps back.
    #[must_use]
    pub fn swap(&self, next: Arc<ExclusionList>) -> Arc<ExclusionList> {
        let old = std::mem::replace(
            &mut *self.current.lock().unwrap_or_else(PoisonError::into_inner),
            next,
        );
        self.epoch.fetch_add(1, Ordering::AcqRel);
        #[cfg(feature = "testkit")]
        {
            let seq = self.stamp();
            self.push(Stamped {
                seq,
                event: GateEvent::Swap,
            });
        }
        old
    }

    /// Asked before the first filesystem touch or git spawn on `target`.
    ///
    /// # Errors
    /// `Covered` when the list in force covers `target`; the read must not start.
    pub fn check_read(&self, site: GateSite, target: &LocationKey) -> Result<(), Covered> {
        self.decide(site, target, |list| list.covers_location(target))
    }

    /// Asked before reading `target`, a repository nested inside a copy already admitted: only
    /// the user's entries cover it, never a built-in name (GA38).
    ///
    /// # Errors
    /// `Covered` when a user entry in force covers `target`; the read must not start.
    pub fn check_nested_read(&self, site: GateSite, target: &LocationKey) -> Result<(), Covered> {
        self.decide(site, target, |list| list.user_covers_location(target))
    }

    /// Asked inside the writer's transaction, before its first write of a fact read from
    /// `target`. The transaction is the witness that the writer holds the index guard, under
    /// which no add or remove is part-way through.
    ///
    /// # Errors
    /// `Covered` when the list in force covers `target`; the transaction writes nothing.
    pub fn check_write(
        &self,
        site: GateSite,
        _tx: &Transaction<'_>,
        target: &LocationKey,
    ) -> Result<(), Covered> {
        self.decide(site, target, |list| list.covers_location(target))
    }

    /// A list held across many checks, which follows this gate's swaps: the walk's, which asks
    /// once per directory and must not take the gate's lock to do it.
    #[must_use]
    pub fn held(&self) -> HeldList<'_> {
        // The epoch first: a swap landing between the two reads leaves a newer list under an
        // older epoch, which the next check re-reads, never an older list under a newer one.
        let epoch = self.epoch();
        HeldList {
            gate: self,
            epoch,
            list: self.snapshot(),
        }
    }

    fn decide(
        &self,
        site: GateSite,
        target: &LocationKey,
        covers: impl FnOnce(&ExclusionList) -> bool,
    ) -> Result<(), Covered> {
        #[cfg(feature = "testkit")]
        let seq = self.stamp();
        let covered = covers(&self.snapshot());
        #[cfg(feature = "testkit")]
        self.note(seq, site, Some(target.path_key.clone()), covered);
        #[cfg(not(feature = "testkit"))]
        let _ = target;
        verdict(site, covered)
    }

    /// The next sequence number. Acquire-release, so a check stamped after a swap's stamp sees
    /// the swap's epoch and list.
    #[cfg(feature = "testkit")]
    fn stamp(&self) -> u64 {
        self.sequence.fetch_add(1, Ordering::AcqRel)
    }

    #[cfg(feature = "testkit")]
    fn note(&self, seq: u64, site: GateSite, target: Option<Vec<u8>>, covered: bool) {
        self.push(Stamped {
            seq,
            event: GateEvent::Check {
                site,
                admitted: !covered,
                target,
            },
        });
    }

    #[cfg(feature = "testkit")]
    fn push(&self, entry: Stamped) {
        self.record
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(entry);
    }

    /// Every check made so far as `(site, admitted)`, in the order recorded, which §56.5's audit
    /// reads.
    #[cfg(feature = "testkit")]
    #[must_use]
    pub fn checks(&self) -> Vec<(GateSite, bool)> {
        self.record
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .iter()
            .filter_map(|entry| match entry.event {
                GateEvent::Check { site, admitted, .. } => Some((site, admitted)),
                GateEvent::Swap => None,
            })
            .collect()
    }

    /// Every check and swap so far, ordered by stamp: the order in which each check read the
    /// list it decided with relative to each swap, whatever thread made it.
    #[cfg(feature = "testkit")]
    #[must_use]
    pub fn stamped(&self) -> Vec<Stamped> {
        let mut entries = self
            .record
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone();
        entries.sort_by_key(|entry| entry.seq);
        entries
    }
}

/// The read check for a stored copy, asked by a reader that holds a connection and an id: the
/// dispatcher (row 5), the page-open enqueue (row 7), the watch set (row 9) and `projects.recheck`.
///
/// # Errors
/// `Covered` when the list in force covers the copy — and when its row cannot be read, because a
/// reader that cannot tell must not read (fails closed, as §46.9's dispatcher does).
pub fn check_location_read(
    conn: &Connection,
    gate: &ExclusionGate,
    site: GateSite,
    location: LocationId,
) -> Result<(), Covered> {
    let key = super::store::location_key(conn, location).map_err(|_| Covered { site })?;
    gate.check_read(site, &key)
}

/// The read check for a whole project, asked where the reader is the project rather than a copy:
/// requeue (row 8) and the remote sync's enqueue (row 10). Every non-removed copy is asked.
///
/// # Errors
/// `Covered` when the project has at least one non-removed copy and the list in force covers
/// every one of them, or when its copies cannot be read (fails closed).
pub fn check_project_read(
    conn: &Connection,
    gate: &ExclusionGate,
    site: GateSite,
    project: ProjectId,
) -> Result<(), Covered> {
    let refused = Covered { site };
    let ids: Vec<i64> = conn
        .prepare("SELECT id FROM location WHERE project_id = ?1 AND removed_at IS NULL")
        .and_then(|mut st| {
            st.query_map([project.0], |r| r.get(0))?
                .collect::<Result<_, _>>()
        })
        .map_err(|_| refused)?;
    if ids.is_empty() {
        return Ok(());
    }
    // Every copy is asked, never short-circuited, so the audit's record holds one check per copy.
    let mut admitted = false;
    for id in ids {
        admitted |= check_location_read(conn, gate, site, LocationId(id)).is_ok();
    }
    if admitted {
        Ok(())
    } else {
        Err(refused)
    }
}

/// A check's answer: refused at `site` when `covered`.
const fn verdict(site: GateSite, covered: bool) -> Result<(), Covered> {
    if covered {
        Err(Covered { site })
    } else {
        Ok(())
    }
}

/// One reader's copy of the gate's list, re-read only when the gate's epoch has moved: one
/// atomic load per check while nothing changes, and the new list at the first check after a swap.
#[derive(Debug)]
pub struct HeldList<'g> {
    gate: &'g ExclusionGate,
    epoch: u64,
    list: Arc<ExclusionList>,
}

impl HeldList<'_> {
    /// The list in force as of this call.
    pub fn current(&mut self) -> &ExclusionList {
        let now = self.gate.epoch();
        if now != self.epoch {
            self.list = self.gate.snapshot();
            self.epoch = now;
        }
        &self.list
    }

    /// The walk's check (§56.5 row 1), asked of a directory below the root before it is entered:
    /// its own name, and the path entries of the walk's side, keyed by `platform`. The walk never
    /// enters a refused directory, so no ancestor of `dir` needs asking again.
    ///
    /// # Errors
    /// `Covered` at [`GateSite::WalkDir`] when the list in force covers `dir`; it is not entered.
    pub fn check_dir(&mut self, dir: &Path, platform: PathPlatform) -> Result<(), Covered> {
        #[cfg(feature = "testkit")]
        let seq = self.gate.stamp();
        let list = self.current();
        let covered = list.names().skips(dir) || list.covers_path(dir, "", platform);
        #[cfg(feature = "testkit")]
        self.gate.note(
            seq,
            GateSite::WalkDir,
            Some(crate::paths::path_key(dir, platform)),
            covered,
        );
        verdict(GateSite::WalkDir, covered)
    }
}
