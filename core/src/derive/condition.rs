//! §5.4 — the condition ladder.
//!
//! **This vocabulary is normative and the design's is not**: `warm`, `cooling` and `blueprint`
//! are stored nowhere, queried nowhere and shipped nowhere, and criterion 58 bans the strings.

/// One day, in seconds. Named because every ladder edge is stated in days.
pub const DAY: i64 = 86_400;

/// §5.4's bands.
///
/// **R31: declared in `protocol/schema/protocol.json` and generated into `crate::protocol`.**
/// Re-exported so this module's path names it. The value is stored in
/// `project.condition_signal`, whose CHECK lists the same seven words; a hand-written copy would
/// compile and then drift from the column and the wire at once.
pub use crate::protocol::ConditionSignal;

use crate::protocol::ConditionProjection;

impl ConditionSignal {
    // [p3] `ConditionSignal::ALL` is **generated** now, from the schema's own variant list, and
    // the hand-written copy that stood here was the last count a human maintained for a type the
    // schema already declares. Every call site is unchanged: the generated list carries the same
    // seven, in the same declaration order.

    /// The stored form, matching `condition_signal`'s CHECK character for character.
    #[must_use]
    pub const fn slug(self) -> &'static str {
        match self {
            Self::Live => "live",
            Self::Idle => "idle",
            Self::Dormant => "dormant",
            Self::Neglected => "neglected",
            Self::Abandoned => "abandoned",
            Self::Offline => "offline",
            Self::Empty => "empty",
        }
    }

    /// `slug`'s inverse. `None` for anything the CHECK would reject — including the design's
    /// three band words, which is criterion 58 held mechanically.
    #[must_use]
    pub fn from_slug(s: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|c| c.slug() == s)
    }
}

/// What the ladder is computed from.
#[derive(Debug, Clone, Copy)]
pub struct Inputs {
    /// `last_interaction_at` for the signal band; `last_commit_at` for the material band.
    pub clock_at: Option<i64>,
    /// Now, epoch seconds.
    pub now: i64,
    /// `None` = J4 has not run. `Some(false)` is a measured zero-commit repository.
    pub has_commits: Option<bool>,
    /// Every copy is on a store that is not mounted.
    pub all_locations_offline: bool,
    /// §1.2: the band is NULL until a scan job has produced one.
    pub any_job_succeeded: bool,
}

/// Compute one band, or `None` for "not computed".
///
/// Overrides are applied before the ladder, and `empty` outranks `offline`: a zero-commit
/// repository was never alive, so there is no band to freeze. `is_reference` and `is_archived`
/// are **not** band values (§5.4a) and are applied at render time.
#[must_use]
pub fn signal(inputs: &Inputs) -> Option<ConditionSignal> {
    if !inputs.any_job_succeeded {
        return None;
    }
    if inputs.has_commits == Some(false) {
        return Some(ConditionSignal::Empty);
    }
    if inputs.all_locations_offline {
        return Some(ConditionSignal::Offline);
    }
    let at = inputs.clock_at?;
    Some(ladder((inputs.now - at).max(0) / DAY))
}

/// §5.4's ladder: the band a clock reads after `days` whole untouched days.
///
/// This is the ladder's only statement in the crate — the stored band and §53.2's projection
/// both read it, so the two can never disagree on an edge. A negative age reads `Live`, never
/// `Abandoned`: a clock in the future is a skewed clock, not a dead project.
#[must_use]
pub fn ladder(days: i64) -> ConditionSignal {
    match days.max(0) {
        0..=7 => ConditionSignal::Live,
        8..=30 => ConditionSignal::Idle,
        31..=90 => ConditionSignal::Dormant,
        91..=365 => ConditionSignal::Neglected,
        _ => ConditionSignal::Abandoned,
    }
}

/// §53.2 (GA12): how far ahead the condition track's ghost looks, in days. Travels on the wire
/// as `ConditionProjection.horizonDays`, so the renderer never states it.
pub const PROJECTION_HORIZON_DAYS: u32 = 90;

/// Everything §53.2's projection reads, all of it from one `projects.get`.
// Five bools, and `struct_excessive_bools` wants a state machine. It is wrong here: each is one
// of §53.2's independent NULL conditions read off the row or the session table, and they
// co-occur freely — an archived project can also be a Reference one.
#[allow(clippy::struct_excessive_bools)]
#[derive(Debug, Clone, Copy)]
pub struct ProjectionInputs {
    /// The stored band, as the same row read serves it on `row.conditionSignal`.
    pub stored: Option<ConditionSignal>,
    /// The interaction clock from that same row read — the one the stored band was cut from.
    pub last_interaction_at: Option<i64>,
    /// The instant this `projects.get` answers at, epoch seconds.
    pub read_now: i64,
    /// A Reference project is not owed upkeep, so it has no future rung (§5.4a).
    pub is_reference: bool,
    /// An archived project is settled, so nothing is projected for it.
    pub is_archived: bool,
    /// §30.8's evaluator rules the project done — settled, as archived is.
    pub lifecycle_done: bool,
    /// A session is open on the project, which holds the interaction clock at now.
    pub session_open: bool,
    /// Every non-removed copy is excluded (GA3); a partially excluded project is not this.
    pub fully_excluded: bool,
}

/// §53.2: the rung the stored band would read after `PROJECTION_HORIZON_DAYS` more untouched
/// days, or `None` under any of its six NULL conditions.
///
/// Reads `ladder`, so the projection and the stored band can never disagree on an edge, and
/// since `read_now` is never before the instant the band was derived the answer is never warmer
/// than it. Never `Offline` or `Empty`: those are not ladder rungs and project nothing.
#[must_use]
pub fn projection(inputs: &ProjectionInputs) -> Option<ConditionProjection> {
    let on_ladder = !matches!(
        inputs.stored,
        None | Some(ConditionSignal::Offline | ConditionSignal::Empty)
    );
    if !on_ladder
        || inputs.is_reference
        || inputs.is_archived
        || inputs.lifecycle_done
        || inputs.session_open
        || inputs.fully_excluded
    {
        return None;
    }
    let at = inputs.last_interaction_at?;
    let ahead = inputs
        .read_now
        .saturating_add(i64::from(PROJECTION_HORIZON_DAYS).saturating_mul(DAY));
    Some(ConditionProjection {
        horizon_days: PROJECTION_HORIZON_DAYS,
        signal: ladder(ahead.saturating_sub(at).max(0) / DAY),
    })
}

#[cfg(test)]
#[allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]
mod tests {
    use super::*;

    const NOW: i64 = 1_800_000_000;

    fn at(days_ago: i64) -> Inputs {
        Inputs {
            clock_at: Some(NOW - days_ago * DAY),
            now: NOW,
            has_commits: Some(true),
            all_locations_offline: false,
            any_job_succeeded: true,
        }
    }

    #[test]
    fn the_ladder_edges_are_seven_thirty_ninety_and_three_sixty_five() {
        assert_eq!(signal(&at(0)), Some(ConditionSignal::Live));
        assert_eq!(signal(&at(7)), Some(ConditionSignal::Live));
        assert_eq!(signal(&at(8)), Some(ConditionSignal::Idle));
        assert_eq!(signal(&at(30)), Some(ConditionSignal::Idle));
        assert_eq!(signal(&at(31)), Some(ConditionSignal::Dormant));
        assert_eq!(signal(&at(90)), Some(ConditionSignal::Dormant));
        assert_eq!(signal(&at(91)), Some(ConditionSignal::Neglected));
        assert_eq!(signal(&at(365)), Some(ConditionSignal::Neglected));
        assert_eq!(signal(&at(366)), Some(ConditionSignal::Abandoned));
    }

    #[test]
    fn a_negative_age_reads_live_and_never_falls_through_to_abandoned() {
        assert_eq!(ladder(-5), ConditionSignal::Live);
    }

    #[test]
    fn the_designs_hundred_and_twenty_day_edge_is_not_one_of_ours() {
        // Criterion 58: the design's `cooling` boundary at 120 days appears in no edge here.
        assert_eq!(signal(&at(119)), signal(&at(121)));
    }

    #[test]
    fn a_never_indexed_project_has_no_band_at_all() {
        // §1.2 / §5.4a: NULL until a scan job has produced one. Not `empty`, not `offline`.
        let mut i = at(3);
        i.any_job_succeeded = false;
        assert_eq!(signal(&i), None);

        let mut j = at(3);
        j.clock_at = None;
        assert_eq!(signal(&j), None);
    }

    #[test]
    fn empty_outranks_offline_and_never_inherits_an_interaction_band() {
        // §5.4a: no commit, no band to freeze. A zero-commit repository was never alive.
        let mut i = at(3);
        i.has_commits = Some(false);
        i.all_locations_offline = true;
        assert_eq!(signal(&i), Some(ConditionSignal::Empty));
    }

    #[test]
    fn offline_freezes_the_band() {
        let mut i = at(3);
        i.all_locations_offline = true;
        assert_eq!(signal(&i), Some(ConditionSignal::Offline));
    }

    #[test]
    fn unknown_commit_state_is_not_empty() {
        // has_commits: None means J4 has not run. Rendering that as `empty` asserts a
        // measured zero-commit repository, which is a different fact.
        let mut i = at(3);
        i.has_commits = None;
        assert_eq!(signal(&i), Some(ConditionSignal::Live));
    }

    #[test]
    fn the_designs_band_words_are_not_in_this_enum() {
        // Criterion 58's string ban: `warm`, `cooling` and `blueprint` appear nowhere.
        for s in ["warm", "cooling", "blueprint"] {
            assert_eq!(ConditionSignal::from_slug(s), None);
        }
        assert_eq!(
            ConditionSignal::from_slug("dormant"),
            Some(ConditionSignal::Dormant)
        );
    }

    /// §53.2's inputs for a project whose clock is `days_ago` old at `NOW`, with the stored band
    /// derived at `NOW` and none of the six NULL conditions holding.
    fn projected(days_ago: i64) -> ProjectionInputs {
        ProjectionInputs {
            stored: signal(&at(days_ago)),
            last_interaction_at: Some(NOW - days_ago * DAY),
            read_now: NOW,
            is_reference: false,
            is_archived: false,
            lifecycle_done: false,
            session_open: false,
            fully_excluded: false,
        }
    }

    /// The ladder position of a band: `ALL` declares the five rungs first, coldest last.
    fn rung(band: ConditionSignal) -> usize {
        ConditionSignal::ALL
            .iter()
            .position(|b| *b == band)
            .unwrap()
    }

    #[test]
    fn ac_p4_53_1_projection_is_the_ladder_at_days_plus_horizon() {
        for days in [0, 7, 8, 30, 31, 90, 91, 275, 276, 365, 366] {
            let p = projection(&projected(days)).unwrap();
            assert_eq!(p.horizon_days, 90, "days {days}");
            assert_eq!(p.signal, ladder(days + 90), "days {days}");
            let expected = match days {
                0 => ConditionSignal::Dormant,
                1..=275 => ConditionSignal::Neglected,
                _ => ConditionSignal::Abandoned,
            };
            assert_eq!(p.signal, expected, "days {days}");
        }
    }

    #[test]
    fn ac_p4_53_3_never_warmer_than_now() {
        let mut cases = 0_u32;
        for gap in (0..=400_i64).step_by(7) {
            let derived_at = NOW - gap * DAY;
            for age in 0..=800_i64 {
                let clock = derived_at - age * DAY;
                let stored = signal(&Inputs {
                    clock_at: Some(clock),
                    now: derived_at,
                    has_commits: Some(true),
                    all_locations_offline: false,
                    any_job_succeeded: true,
                })
                .unwrap();
                let p = projection(&ProjectionInputs {
                    stored: Some(stored),
                    last_interaction_at: Some(clock),
                    ..projected(age)
                })
                .unwrap();
                assert!(
                    rung(p.signal) >= rung(stored),
                    "age {age} gap {gap}: {:?} is warmer than {stored:?}",
                    p.signal
                );
                assert!(
                    !matches!(p.signal, ConditionSignal::Offline | ConditionSignal::Empty),
                    "age {age} gap {gap}: {:?} is off the ladder",
                    p.signal
                );
                cases += 1;
            }
        }
        eprintln!("never warmer than now: {cases} cases");
        assert!(cases > 0);
    }

    #[test]
    fn a_null_stored_band_projects_nothing() {
        let i = ProjectionInputs {
            stored: None,
            ..projected(100)
        };
        assert!(projection(&i).is_none());
    }

    #[test]
    fn an_offline_band_projects_nothing() {
        let i = ProjectionInputs {
            stored: Some(ConditionSignal::Offline),
            ..projected(100)
        };
        assert!(projection(&i).is_none());
    }

    #[test]
    fn an_empty_band_projects_nothing() {
        let i = ProjectionInputs {
            stored: Some(ConditionSignal::Empty),
            ..projected(100)
        };
        assert!(projection(&i).is_none());
    }

    #[test]
    fn a_null_clock_projects_nothing() {
        let i = ProjectionInputs {
            last_interaction_at: None,
            ..projected(100)
        };
        assert!(projection(&i).is_none());
    }

    #[test]
    fn a_reference_project_projects_nothing() {
        let i = ProjectionInputs {
            is_reference: true,
            ..projected(100)
        };
        assert!(projection(&i).is_none());
    }

    #[test]
    fn an_archived_project_projects_nothing() {
        let i = ProjectionInputs {
            is_archived: true,
            ..projected(100)
        };
        assert!(projection(&i).is_none());
    }

    #[test]
    fn a_done_project_projects_nothing() {
        let i = ProjectionInputs {
            lifecycle_done: true,
            ..projected(100)
        };
        assert!(projection(&i).is_none());
    }

    #[test]
    fn an_open_session_projects_nothing() {
        let i = ProjectionInputs {
            session_open: true,
            ..projected(100)
        };
        assert!(projection(&i).is_none());
    }

    #[test]
    fn a_fully_excluded_project_projects_nothing() {
        assert!(
            projection(&projected(100)).is_some(),
            "the base case projects"
        );
        let i = ProjectionInputs {
            fully_excluded: true,
            ..projected(100)
        };
        assert!(projection(&i).is_none());
    }

    /// The slug is stored in `project.condition_signal` and carried on the wire.
    /// `core/tests/derive_persist.rs` inserts every one of them against the real column.
    #[test]
    fn every_band_round_trips_and_matches_its_wire_form() {
        for band in ConditionSignal::ALL {
            assert_eq!(ConditionSignal::from_slug(band.slug()), Some(band));
            assert_eq!(
                serde_json::to_string(&band).unwrap(),
                format!("\"{}\"", band.slug()),
                "the stored slug and the wire form are one value"
            );
        }
    }

    /// A clock in the future is not a negative age. Clock skew across a network share is
    /// ordinary, and a negative division would land in `Abandoned`.
    #[test]
    fn a_clock_from_the_future_is_live_not_abandoned() {
        let mut i = at(0);
        i.clock_at = Some(NOW + 100 * DAY);
        assert_eq!(signal(&i), Some(ConditionSignal::Live));
    }
}
