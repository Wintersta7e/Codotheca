import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSchema, parseTypeExpr } from '../lib/schema.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const schema = loadSchema(join(here, '../schema/protocol.json'));
const names = schema.commands.map((c) => c.name);

// §2.4's table, transcribed. This list is the conformance corpus: a command dropped or renamed
// fails here rather than being discovered by a renderer that cannot call it.
const INFRASTRUCTURE = [
  'app.hello_ack',
  'app.shutdown',
  'roots.suggest',
  'roots.list',
  'roots.add',
  'roots.remove',
  'roots.setEnabled',
  'roots.setDescend',
  'scan.start',
  'scan.cancel',
  'scan.status',
  'problems.list',
  'settings.get',
  'settings.set',
  'view.get',
  'view.set',
  'diag.bundle',
];

test('every infrastructure command of §2.4 is declared', () => {
  for (const n of INFRASTRUCTURE) assert.ok(names.includes(n), `${n} is missing`);
});

// [p2] §20.8 adds the two identity errors. Neither overloads PERMISSION_DENIED, which is a
// filesystem error — a shared name is not a shared shape.
// [p4-gaps] §56.11 adds EXCLUDED: a read refused because the user excluded the copy.
test('the error enum is closed: §2.4 plus §1.6 PROJECT_MERGED plus §20.8 plus §56.11 and nothing else', () => {
  assert.deepEqual([...schema.errors].sort(), [
    'BUDGET_EXCEEDED',
    'CORE_RESTARTED',
    'EXCLUDED',
    'GIT_MISSING',
    'GIT_TOO_OLD',
    'INTERNAL',
    'PATH_GONE',
    'PERMISSION_DENIED',
    'PROJECT_MERGED',
    'PROTOCOL',
    'REPO_UNREADABLE',
    'SSO_REQUIRED',
    'STORE_OFFLINE',
    'TOKEN_INVALID',
    'UNTRUSTED_REPO',
  ]);
});

test('roots.add is the privileged shell-dialog path, and carries bytes not a string', () => {
  const c = schema.commands.find((x) => x.name === 'roots.add');
  assert.equal(c.privileged, true);
  assert.equal(c.args.pathBytes, 'Bytes');
  // AC-P4-50-1: every WSL distro row renders the same path, so the distro travels beside it.
  assert.equal(c.args.distro, 'String');
});

// §11.3a draws one row per root and an `N OF M ACTIVE` caption over them. §2.4's table declared
// only the four mutations, so nothing in the contract returned the set the surface enumerates.
test('roots.list returns the whole set, and reads rather than mutates', () => {
  const c = schema.commands.find((x) => x.name === 'roots.list');
  assert.deepEqual(c.args, {});
  assert.equal(c.returns, '[Root]');
  assert.notEqual(c.privileged, true);
  assert.notEqual(c.idempotent, false);
});

// §11.1 + criterion 63: an offline row renders `last seen <age>` and the branch as last observed,
// and names no drive and no volume. The time is `location.last_seen_at`; NULL is never observed,
// which draws no age slot at all rather than an epoch date.
test('a problem item carries when its location was last observed', () => {
  assert.equal(schema.types.ProblemItem.fields.lastSeenAt, 'Timestamp?');
});

// §11.1's ambiguous row reads `Same history as <name> and <name>.` The wire carried ids and no
// names, and no command maps an id to a name, so the sentence was unrenderable. The core holds
// both and returns the first two names in the same order as the ids; the id array's length is
// what the `and <n> more` tail counts, which is why both fields are needed and neither is a
// substitute for the other.
test('an ambiguous row carries the names it needs to render its sentence', () => {
  assert.equal(schema.types.ProblemItem.fields.candidateNames, '[String]');
  assert.equal(schema.types.ProblemItem.fields.candidateProjectIds, '[ProjectId]');
});

// §11.1: while a scan is in flight the problem clause is omitted, never zeroed — a scan that has
// not finished has not yet found no problems.
test('scan and problem counts are nullable so an unfinished run cannot report zero problems', () => {
  assert.equal(schema.types.ScanStatus.fields.problemCount, 'u32?');
  assert.equal(schema.types.ScanStatus.fields.ambiguousLineageCount, 'u32?');
  assert.equal(schema.types.ProblemHeader.fields.problemCount, 'u32?');
});

// §10.1a: the count is provenance hits, not repositories, and reads `—` where no source named
// the row. Never `0`.
test('a root suggestion may have no hit count at all', () => {
  assert.equal(schema.types.RootSuggestion.fields.hits, 'u32?');
});

// §8.0a / §11.3a: Completion is dropped from the sort control — a key over an uncomputed column
// orders by unknown.
// [p3] The body was `deepEqual(variants, ['last_touched', 'name', 'size'])` — a **fourth**
// hand-kept copy of the cycle, under a name that claims something narrower. §35.2 adds
// `needs_attention` and the literal would have had to be edited for a claim it was not making;
// the next key would edit it again. **The membership claim belongs to `AC-P3-35-4`**, which
// derives it from this same file, and what is left here is the sentence the test is named for.
test('the sort key set excludes completion', () => {
  const variants = schema.types.SortKey.variants;
  assert.ok(variants.length > 0, 'a run over no variant proves nothing');
  assert.ok(!variants.includes('completion'), 'nothing computes completion, so it is not offered');
  // Every variant is `snake_case`, so a new key joins the set rather than inventing a spelling.
  for (const variant of variants) assert.match(variant, /^[a-z][a-z0-9_]*$/u, variant);
});

// [p2] §24.7 lands Uninstall, so `uninstall` is no longer banned outright — it is **narrowed to
// an enumerated pair**, in the same shape Task 7 narrowed `check-destructive-tokens`. The list is
// what permits them; a third command spelling `uninstall` fails here, and every other verb in the
// original set stays banned outright. `FORGET` still appears nowhere at all.
const UNINSTALL_COMMANDS = ['locations.uninstall', 'locations.uninstallPreflight'];

test('§17: no command name carries a destructive verb, and FORGET appears nowhere', () => {
  const banned = /(forget|delete|clean|push|checkout|prune|discard|reset)/i;
  for (const n of names) assert.doesNotMatch(n, banned, `${n} names a destructive operation`);
  const uninstall = names.filter((n) => /uninstall/i.test(n)).sort();
  assert.deepEqual(
    uninstall,
    [...UNINSTALL_COMMANDS].sort(),
    'uninstall is permitted at exactly two command names and nowhere else',
  );
  assert.doesNotMatch(JSON.stringify(schema), /FORGET/);
});

const PROJECTS = [
  'projects.list',
  'projects.get',
  'projects.peek',
  'projects.setFlags',
  'projects.setNote',
  'projects.merge',
  'projects.unmergeHint',
  'projects.requeue',
  'projects.launch',
  'locations.setTrusted',
  'locations.relocate',
];

test('every project and location command of §2.4 is declared', () => {
  for (const n of PROJECTS) assert.ok(names.includes(n), `${n} is missing`);
});

test('projects.merge names symmetric inputs without promising a survivor', () => {
  const c = schema.commands.find((x) => x.name === 'projects.merge');
  assert.deepEqual(c.args, { a: 'ProjectId', b: 'ProjectId' });
});

// §2.4: v1 omitted locationId and could not express which copy of a multi-location project to
// open. §4bis.5: the renderer sends {projectId, locationId, targetId} and nothing else.
test('projects.launch carries all three ids and no path', () => {
  const c = schema.commands.find((x) => x.name === 'projects.launch');
  assert.deepEqual(c.args, {
    projectId: 'ProjectId',
    locationId: 'LocationId',
    targetId: 'TargetId',
  });
});

// §1.10 / §7.7a: nothing in phase 1 writes completion, and NULL is not 0.
test('completion crosses as nullable and is never a plain integer', () => {
  assert.equal(schema.types.ProjectRow.fields.completionLit, 'u32?');
  assert.equal(schema.types.ProjectRow.fields.completionApplicable, 'u32?');
});

// The shelf's rank demotes on a stored `ciGreen` of `fail` alone. No stored check is null, never
// `fail`, so the row's one CI fact is the check's own state and is nullable.
test('ciGreen crosses on the row as the stored check state and is nullable', () => {
  assert.equal(schema.types.ProjectRow.fields.ciGreen, 'CheckState?');
});

// §6: absence of dirty means "no changes as of T", never "clean". A bool alone cannot say that.
test('worktree state crosses with its observation time, and is nullable', () => {
  assert.equal(schema.types.WorktreeObservation.fields.observedAt, 'Timestamp?');
  assert.equal(schema.types.WorktreeObservation.fields.isDirty, 'bool?');
  assert.equal(schema.types.ProjectRow.fields.isDirty, 'bool?');
  assert.equal(schema.types.ProjectRow.fields.worktreeObservedAt, 'Timestamp?');
});

// §1.2: condition_signal is NULL until a scan job has produced one, and that state is neither
// `empty` nor `offline`.
test('conditionSignal is nullable and carries exactly §5.4 vocabulary', () => {
  assert.equal(schema.types.ProjectRow.fields.conditionSignal, 'ConditionSignal?');
  assert.deepEqual(schema.types.ConditionSignal.variants, [
    'live',
    'idle',
    'dormant',
    'neglected',
    'abandoned',
    'offline',
    'empty',
  ]);
});

// §1.3 [v2.2]: fetch_head_at is the sole source of the BEHIND chip's age; NULL means no fetch has
// ever been recorded, rendered `no fetch recorded`, never as `0` and never as an age.
test('fetchHeadAt is nullable and separate from the observation clocks', () => {
  assert.equal(schema.types.ProjectRow.fields.fetchHeadAt, 'Timestamp?');
  assert.equal(schema.types.ProjectRow.fields.refstateObservedAt, 'Timestamp?');
});

// §8.2 [v2.2]: agg carries every figure §8.1's header draws — v2.1 shipped three of six — and
// `label` is gone, because section labels are user-facing prose owned by the shell.
test('era sections carry the six aggregates, the cut year and no label', () => {
  assert.deepEqual(Object.keys(schema.types.EraAggregate.fields).sort(), [
    'indexedCount',
    'interrupted',
    'trackedBytes',
    'unchecked',
    'uncommitted',
    'unpushed',
  ]);
  assert.ok(!('label' in schema.types.EraSection.fields));
  assert.equal(schema.types.EraSection.fields.cutAgainstYear, 'u32');
  assert.equal(schema.types.EraSection.fields.year, 'u32?');
});

// §8.5.5: 26 zero-height bars is the canonical picture of not-computed. A lane needs a state.
test('activity lanes carry a state so an uncomputed lane cannot render as zero', () => {
  assert.equal(schema.types.Activity.fields.commitDays, 'LaneState');
  assert.equal(schema.types.Activity.fields.sessions, 'LaneState');
  assert.equal(schema.types.ActivityWeek.fields.commitDays, 'u32?');
});

// §1.7 / §8.5.5: J4 produces commit-days; nothing stores a commit count.
//
// The rule is about counting, not about the word: `Peek.commits` and `ProjectDetail.recentCommits`
// are lists of commits the UI shows, which reward nothing. So a `commits` field is admissible
// only when it is a list — a scalar one could only be a tally. Checking the type rather than the
// name also catches a count this test's name list would miss, such as `commitTotal: u32`.
//
// [p3] **A source POSITION is not a tally, and the regex cannot tell them apart.** §28.9's
// `DebtItem.line` is the 1-based line an occurrence sits on — one marker, one line, and nothing
// sums it. The carve-out is spelled `Type.field` rather than by bare name so that a `line` on any
// other type still has to be a list, and it is exhaustive: a `DebtItem.lineCount` would still be
// refused here. Widening the regex instead would retire the gate on the word it exists to watch.
test('no field counts commits or lines', () => {
  const banned = new Set(['commitCount', 'commitCounts', 'linesOfCode', 'lineCount', 'loc']);
  const counting = /^(commit|line)s?(total|tally|sum|num|count)?$/i;
  const positions = new Set(['DebtItem.line']);
  for (const [name, decl] of Object.entries(schema.types)) {
    if (decl.kind !== 'struct') continue;
    for (const [f, expr] of Object.entries(decl.fields)) {
      assert.ok(!banned.has(f), `${name}.${f}`);
      // §1.4's identity weight is the one admissible commit count; it does not exist yet.
      if (counting.test(f) && name !== 'IdentityRow' && !positions.has(`${name}.${f}`)) {
        assert.ok(parseTypeExpr(expr).array, `${name}.${f} is a scalar count of commits or lines`);
      }
    }
  }
});

// §8.4: two README fallbacks, because they are two different states. One string merges them.
test('README absence is two states, not one empty string', () => {
  assert.deepEqual(schema.types.ReadmeStateKind.variants, ['not_indexed', 'absent', 'present']);
});

// §8.5.3: the excerpt is dated by the observation that produced it — `peek_cache.computed_at`.
// NULL is not computed, and renders no age slot at all rather than a `0`.
test('a README excerpt carries when it was read', () => {
  assert.equal(schema.types.ReadmeState.fields.readAt, 'Timestamp?');
});

// §2.5: the renderer never constructs, compares, or returns a path.
test('locations.relocate is the only inbound location path, and it is privileged', () => {
  const c = schema.commands.find((x) => x.name === 'locations.relocate');
  assert.equal(c.privileged, true);
  assert.equal(c.args.pathBytes, 'Bytes');
  const trusted = schema.commands.find((x) => x.name === 'locations.setTrusted');
  assert.deepEqual(trusted.args, { locationId: 'LocationId' });
});

// §8.5.2: phase 1 compares the stored head OID of two rows. A commit count between two working
// copies needs a merge-base walk in a repository that may be offline.
test('two copies are compared by identity, never by direction', () => {
  assert.deepEqual(schema.types.HeadComparison.variants, [
    'same_commit',
    'different_commit',
    'not_compared',
  ]);
  assert.ok(!('divergedBy' in schema.types.LocationDetail.fields));
});

const REST = [
  'targets.list',
  'targets.setDefault',
  'targets.upsert',
  'targets.verify',
  'art.url',
  'art.rerender',
  'identity.list',
  'identity.confirm',
  'stats.reveal',
  'collections.list',
  'collections.upsert',
  'collections.remove',
  'session.stop',
  'session.focus',
  // [p4-gaps] §54.8's re-check, beside `projects.requeue` above and not it: it revives nothing.
  'projects.recheck',
];

test('every remaining command of §2.4, and §9 focus, is declared', () => {
  for (const n of REST) assert.ok(names.includes(n), `${n} is missing`);
});

// §2.4's table is 40 commands; §9's session.focus and §11.3a's roots.list are the 41st and 42nd
// and the only two beyond it. The literal and the transcribed lists above move together — a count
// that disagrees with them moves the failure rather than fixing it.
// [p2] §20.8's eight `accounts.*` commands are the 43rd to the 50th. Each phase-2 plan raises
// this by its OWN delta, read from the value in the file — never to a running total, which a
// lane cannot know after the merges ahead of it.
// [p2] §25.8's `remote.webUrl` is the 51st, and it is the only name §25 spends from `remote.*`.
// [p2] §25.8's `projects.readme` is the 52nd, `projects.setReadmeRemote` the 53rd and
// `projects.readmeAssets` the 54th.
// [p2] 54 off the branch base, plus §24.9's three `install.*` and §21.13's one `sync.status` =
// **58**. Two lanes each added to this number from the same base, so neither branch's figure is
// the merged one — 57 and 55 are both right about their own tree and wrong about this one.
// `locations.uninstall*` is p2-24b's and is not here.
// [p3] §33.8's `health.weathering` is the first name spent from the `health.*` prefix, and it is
// **this lane's own +1 read off its branch base** — never a running total, which a lane cannot
// know after the merges ahead of it. A textual conflict here at the wave merge is the assertion
// working, and the resolution is the sum of the deltas rather than either branch's figure.
test('the whole §2.4 table is present, plus §9 focus, roots.list, §20.8, §25.8, §24.9, §21.13 and nothing extra', () => {
  // [p3] Two commands landed in one wave: §33.8's `health.weathering` and §31.6's
  // `projects.setCheckNa`. Each lane called its own "the 61st"; after the merge neither is.
  // [p4] §40.10 raises it by two off this lane's base: `badges.list` and `badges.markLanded`.
  // [p4] §43.15 raises it by two more off its own base: `motivation.get` and
  // `motivation.acknowledge`.
  // [p4-gaps] §54.8 raises it by one off this lane's base: `projects.recheck`.
  // [p4-gaps] §56.11 raises it by four: the `exclusions.*` commands.
  assert.equal(names.length, 72, `expected 72 commands, found ${names.length}`);
  assert.equal(new Set(names).size, names.length);
});

// §2.4 [v2.2] + criterion 7: setDefault carries the targetId it re-heads plus all three of
// §4bis.2a's scope triple. v2.2 enumerated two and made tier 1 unwritable.
test('targets.setDefault carries the full scope triple', () => {
  const c = schema.commands.find((x) => x.name === 'targets.setDefault');
  assert.deepEqual(c.args, {
    targetId: 'TargetId',
    projectId: 'ProjectId?',
    locationId: 'LocationId?',
    language: 'String?',
  });
});

// §4bis.2a: list returns the resolved row WITH the tier that resolved it — the menu labels one
// row DEFAULT and another SET, and the renderer cannot derive that distinction. Tier 5, `ask`,
// is the null resolution and is not an enum member.
test('a resolved target carries its tier, and the ask tier is a null resolution', () => {
  assert.equal(schema.types.ResolvedTarget.fields.tier, 'TargetTier');
  assert.equal(schema.types.TargetList.fields.resolved, 'ResolvedTarget?');
  assert.deepEqual(schema.types.TargetTier.variants, ['project', 'location', 'language', 'global']);
});

// §2.4: upsert takes a shell-dialog executable. §4bis.5: arguments come from the stored row as an
// argv array, never through a shell — so no executable travels back out to the renderer.
test('targets.upsert is privileged and carries exec bytes; TargetRow returns no executable', () => {
  const c = schema.commands.find((x) => x.name === 'targets.upsert');
  assert.equal(c.privileged, true);
  assert.equal(c.args.execBytes, 'Bytes');
  assert.ok(!('execBytes' in schema.types.TargetRow.fields));
  assert.equal(schema.types.TargetRow.fields.execDisplay, 'String');
});

// §7.4 + criterion 56: the absolute target offset, never an increment, one project per call.
test('art.rerender is an absolute offset for one project', () => {
  const c = schema.commands.find((x) => x.name === 'art.rerender');
  assert.deepEqual(c.args, { projectId: 'ProjectId', offset: 'u32' });
  assert.equal(schema.types.ArtRerender.fields.offset, 'u32');
  assert.equal(schema.types.ArtRerender.fields.rejected, 'bool');
});

// §7.6: a two-segment address, so a fetch of codotheca://art/<hash> fails.
test('art.url names both the hash and the rendition', () => {
  const c = schema.commands.find((x) => x.name === 'art.url');
  assert.deepEqual(c.args, { hash: 'SceneHash', rendition: 'Rendition' });
  // R47: four, and the two blueprint names carry a hyphen so each stays **one** path segment.
  // One variant cannot address two render passes — a cached raster of the card pass would be
  // served for the hero pass at exactly the moment the project changes state.
  assert.deepEqual(schema.types.Rendition.variants, [
    'card',
    'hero',
    'card-blueprint',
    'hero-blueprint',
  ]);
  for (const v of schema.types.Rendition.variants) {
    assert.doesNotMatch(v, /[/.]/, `${v} must be one path segment`);
  }
});

// §1.4: apply:false returns the delta and writes nothing — the effect is stated before the write.
test('identity.confirm can preview without writing', () => {
  const c = schema.commands.find((x) => x.name === 'identity.confirm');
  assert.deepEqual(c.args, { emails: '[String]', apply: 'bool' });
  assert.equal(schema.types.IdentityConfirm.fields.movedToReference, 'u32');
  assert.equal(schema.types.IdentityConfirm.fields.commitDaysRemoved, 'i64');
  assert.equal(schema.types.IdentityConfirm.fields.applied, 'bool');
});

// §10.4: every reveal figure carries its coverage, and says so when incomplete.
test('every reveal figure carries a basis and a nullable value', () => {
  assert.equal(schema.types.RevealFigure.fields.value, 'f64?');
  assert.equal(schema.types.RevealFigure.fields.basis, 'RevealBasis');
  assert.deepEqual(Object.keys(schema.types.RevealBasis.fields).sort(), [
    'historyComplete',
    'projectsCovered',
    'projectsTotal',
  ]);
  for (const f of ['spanDays', 'projectCount', 'languageCount', 'bestYear', 'playtimeSeconds']) {
    assert.equal(schema.types.Reveal.fields[f], 'RevealFigure', f);
  }
});

// §8.8: five named refusals, each with its own control text. A bare error would lose which.
test('collections.upsert reports which refusal fired', () => {
  assert.deepEqual(schema.types.CollectionRefusal.variants, [
    'empty_name',
    'name_taken',
    'too_long',
    'contains_collection_term',
    'limit_reached',
  ]);
  assert.equal(schema.types.CollectionUpsert.fields.refusedBecause, 'CollectionRefusal?');
});

// §2.4's topic table, transcribed. [p2] §20.8 adds `accounts`, which declares no `snapshot`:
// three events and nothing to build a frame from.
// [p2] §24.9 adds `install`: a fifth topic rather than events on `projects`, so the shelf is not
// woken at stage cadence when no install is running — the separation `scan` already has.
const TOPICS = {
  scan: ['run_started', 'repo_found', 'job_done', 'progress', 'problem', 'finished', 'cancelled'],
  install: ['started', 'stage', 'finished', 'failed', 'snapshot'],
  // [p2] §25.8 adds `readme_remote_changed` to the **existing** topic, on the `flags_changed`
  // precedent, so an optimistic flip in the renderer and the wire cannot disagree. No new topic.
  projects: [
    'upserted',
    'merged',
    'flags_changed',
    'condition_changed',
    'art_ready',
    'snapshot',
    'readme_remote_changed',
    // [p3] §34.4 adds `health_delta` to the **existing** topic: the surge needs a push while the
    // page is open, and the page already subscribes here. No new topic, no command.
    'health_delta',
  ],
  session: ['started', 'segment_closed', 'ended'],
  core: ['error', 'degraded', 'snapshot'],
  accounts: ['connect_progress', 'connected', 'disconnected'],
  // [p2] §21.13 adds `sync`, with a `snapshot` because §8.0's notice slot and the progress line
  // both have to render correctly for a window that opened after the events fired.
  // [p3] §32.12 adds `advisory_alert` to the **existing** topic: the payload the shell turns into
  // the one OS notification phase 3 may fire. No new topic, and no new command.
  sync: [
    'started',
    'settled',
    'listing_progress',
    'budget',
    'notice',
    'snapshot',
    'advisory_alert',
  ],
  // [p4] §43.15 adds `motivation`: the band's one pushed event, and a `snapshot` an overflow
  // resyncs to, which is `motivation.get`'s own answer.
  motivation: ['changed', 'snapshot'],
};

test('every topic and event of §2.4 is declared, with a payload type', () => {
  assert.deepEqual(Object.keys(schema.topics).sort(), Object.keys(TOPICS).sort());
  for (const [t, events] of Object.entries(TOPICS)) {
    assert.deepEqual(Object.keys(schema.topics[t]).sort(), [...events].sort(), t);
    for (const e of events) assert.equal(typeof schema.topics[t][e], 'string', `${t}/${e}`);
  }
});

// [p2] §21.13: the six events are the whole of what §21 puts on the wire, and `snapshot` carries
// exactly what `sync.status` returns, so a subscriber that missed every delta still renders the
// truth.
// [p3] §32.12 adds the seventh, `advisory_alert`. It is **not** a delta a snapshot could carry:
// `sync.status` reports task rows, and an alert is a transition observed once. A subscriber that
// missed it has missed the notification, which is why the shell subscribes before the core runs.
test('the sync topic declares exactly seven events and its snapshot is sync.status answer', () => {
  assert.equal(Object.keys(schema.topics.sync).length, 7);
  assert.equal(schema.topics.sync.snapshot, 'SyncStatus');
  const status = schema.commands.find((c) => c.name === 'sync.status');
  assert.equal(status.returns, 'SyncStatus');
  assert.deepEqual(status.args, {});
  assert.notEqual(status.idempotent, false, 'every sync task is a GET');
  assert.notEqual(status.privileged, true);
});

// [p2] §21.13: `SyncStatus.tasks` is the settled shape, so a queued row that has never run has a
// null outcome rather than an invented one, and `notBefore` is absent for a terminal row.
test('a sync status task is a settled row carrying its state and a nullable outcome', () => {
  assert.equal(schema.types.SyncStatus.fields.tasks, '[SyncTaskSettled]');
  const settled = schema.types.SyncTaskSettled.fields;
  assert.equal(settled.state, 'SyncTaskState');
  assert.equal(settled.outcome, 'SyncOutcomeKind?', 'a queued row has no outcome to render');
  assert.equal(settled.notBefore, 'Timestamp?');
});

// [p2] R62: §22.6 requires a suppression be reported with the project that blocked it **named**,
// and a count cannot name one. AC-P2-22-7 fails a suppression that produces no report.
test('a listing summary names the projects that suppressed, not only how many', () => {
  const summary = schema.types.SyncListingSummary.fields;
  assert.equal(summary.suppressedBy, '[ProjectId]');
  assert.equal(summary.suppressed, 'i64', 'the count stays beside the list');
  assert.equal(summary.skippedUnknownPermission, 'i64');
});

// §2.4: projects.merged did not exist in v1, so the renderer had no way to collapse two visible
// tiles into one — which happens live during the first scan.
test('projects/merged names both sides', () => {
  assert.deepEqual(schema.types.ProjectMerged.fields, { from: 'ProjectId', into: 'ProjectId' });
});

// §2.3: on overflow the queue is atomically replaced by one snapshot {epoch, throughSeq, data};
// only deltas with seq > throughSeq may follow it.
test('both snapshot events carry epoch and throughSeq', () => {
  for (const t of ['ProjectsSnapshot', 'CoreSnapshot']) {
    assert.equal(schema.types[t].fields.epoch, 'u32', t);
    assert.equal(schema.types[t].fields.throughSeq, 'i64', t);
  }
});

// §1.2: condition_signal is NULL until a scan job has produced one.
test('a condition change can carry the uncomputed state', () => {
  assert.equal(schema.types.ProjectConditionChanged.fields.conditionSignal, 'ConditionSignal?');
});

// §4.1: the job vocabulary, including J1.5, which §4.1a schedules before J2 and J3.
// [p3] §29.1 adds `j7`, the content scan. The assertion is the verbatim list rather than its
// length: this is the wire contract, and a count cannot say which slug moved.
test('job_done names one of the nine jobs', () => {
  assert.deepEqual(schema.types.Job.variants, [
    'j0',
    'j1',
    'j1_5',
    'j2',
    'j3',
    'j4',
    'j5',
    'j6',
    'j7',
  ]);
});

// §2.4: paths and executables enter only from a native file dialog owned by the shell, and each
// such call is a privileged capability-issuance endpoint requiring explicit user confirmation.
// Three commands qualify. Widening this set is a security decision, not a schema edit.
// [p2] §24.8 extends what `privileged` means from *carries Bytes* to *carries Bytes or mutates
// the filesystem*, and the two mutating install commands join on the second clause while
// carrying no Bytes at all. Widening this set is still a security decision, not a schema edit:
// the list is what states it, and `mutatesFilesystem` is a declared flag rather than an
// inference from a name prefix, so a command's safety class cannot depend on its spelling.
test('the privileged set is closed, and every member says which clause admits it', () => {
  const priv = schema.commands
    .filter((c) => c.privileged === true)
    .map((c) => c.name)
    .sort();
  assert.deepEqual(priv, [
    // [p4-gaps] §56.11: a folder the shell's own dialog returned, carried as Bytes.
    'exclusions.addPath',
    'install.cancel',
    'install.start',
    'locations.relocate',
    // [p2] §24.8: the sixth, and the only one that removes a user's working copy. It carries no
    // Bytes either — the renderer sends a LocationId and originates no path.
    'locations.uninstall',
    'roots.add',
    'targets.upsert',
  ]);
  for (const c of schema.commands.filter((x) => x.privileged === true)) {
    const bytes = Object.values(c.args).some((e) => parseTypeExpr(e).base === 'Bytes');
    assert.ok(bytes || c.mutatesFilesystem === true, c.name);
  }
});

// §2.2: non-idempotent operations are never auto-replayed — projects.launch, session mutations
// and flag changes are surfaced to the user instead. Replaying a launch opens the editor twice.
// [p2] §20.8 adds five: a replayed connect after a core restart genuinely starts a second flow,
// and a replayed disconnect deletes a keychain entry the user has since re-created.
// [p2] §25.8 adds the ninth: a consent is a decision the user made once, and replaying one
// through a core restart would re-grant it without them.
// [p2] §24.9 adds two: a replayed `install.start` after a core restart begins a second clone
// into a destination the first one is still writing, and a replayed `install.cancel` kills a
// process group that a later run may by then own.
// [p2] §24.8 adds the twelfth: a replayed `locations.uninstall` after a core restart would remove
// a working copy the user has since reinstated.
test('the non-idempotent set is closed', () => {
  const ni = schema.commands
    .filter((c) => c.idempotent === false)
    .map((c) => c.name)
    .sort();
  assert.deepEqual(ni, [
    'accounts.connect',
    'accounts.connectPat',
    'accounts.disconnect',
    'accounts.setOrgEnabled',
    'accounts.upgradeScope',
    // [p4-gaps] §56.11: an exclusion change is never auto-replayed, as a flag change is not.
    'exclusions.addName',
    'exclusions.addPath',
    'exclusions.remove',
    'install.cancel',
    'install.start',
    'locations.uninstall',
    // §11.1: a replayed `problems.trust` would answer a row the first call already answered.
    'problems.trust',
    'projects.launch',
    // [p3] §31.6 adds the thirteenth: a replayed `projects.setCheckNa` after a core restart
    // would re-apply an N/A decision the user has since cleared, and `na = null` is a distinct
    // third value rather than the absence of a write.
    'projects.setCheckNa',
    'projects.setFlags',
    'projects.setReadmeRemote',
    'session.stop',
  ]);
});

// §7.4: a retried, replayed or double-delivered art.rerender writes the same integer and lands
// on the same card. It is idempotent by construction and must never join the set above.
test('art.rerender is idempotent by construction', () => {
  const c = schema.commands.find((x) => x.name === 'art.rerender');
  assert.notEqual(c.idempotent, false);
});

// §10.5a: the NEW predicate lives once, in `isNewArrival`. ProjectRow carries its per-project
// inputs; without this field the run-wide one is missing and the chip cannot ship.
test('the core snapshot names when first run ended', () => {
  assert.equal(schema.types.CoreSnapshot.fields.firstRunCompletedAt, 'Timestamp?');
});

// §20.8's command surface. The eight names are transcribed rather than derived: a command
// silently renamed in the schema must fail here, which a `startsWith('accounts.')` filter
// could not do.
const ACCOUNTS = [
  'accounts.list',
  'accounts.orgs',
  'accounts.connect',
  'accounts.cancelConnect',
  'accounts.connectPat',
  'accounts.upgradeScope',
  'accounts.disconnect',
  'accounts.setOrgEnabled',
];

test('§20.8 declares the eight accounts commands', () => {
  for (const n of ACCOUNTS) assert.ok(names.includes(n), `${n} is missing`);
});

// §2.2's auto-replay rule: a replay of any of these five genuinely changes state. The two reads
// and `cancelConnect` are replayable, so marking them would cost a user-visible `unknown`
// outcome for nothing.
test('exactly five accounts commands refuse auto-replay', () => {
  const refusing = schema.commands
    .filter((c) => c.name.startsWith('accounts.') && c.idempotent === false)
    .map((c) => c.name)
    .sort();
  assert.deepEqual(refusing, [
    'accounts.connect',
    'accounts.connectPat',
    'accounts.disconnect',
    'accounts.setOrgEnabled',
    'accounts.upgradeScope',
  ]);
});

// `$privileged` means "may carry Bytes from a native dialog". No account command carries a path
// or an executable, and `validateSchema`'s second arm throws on a privileged command that takes
// no Bytes — so marking one would be a shape error rather than extra safety.
test('no accounts command is privileged', () => {
  const accounts = schema.commands.filter((x) => x.name.startsWith('accounts.'));
  // A loop over nothing proves nothing: without this the test reads green on a schema that
  // declares no accounts command at all.
  assert.equal(accounts.length, ACCOUNTS.length, 'the privilege check scanned the wrong set');
  for (const c of accounts) {
    assert.notEqual(c.privileged, true, `${c.name} must not be privileged`);
  }
});

// §20.4: under the public tier the org list is *unknown*, and a non-nullable array cannot say
// that — `[]` claims there are none. R41's shape and R41's answer.
test('accounts.orgs is nullable, because an unenumerable org list is unknown', () => {
  const c = schema.commands.find((x) => x.name === 'accounts.orgs');
  assert.equal(c.returns, '[AccountOrg]?');
});

// [p2] §25.8's command surface, transcribed for the same reason §20.8's is: `remote.*` is §25's
// under A11 and phase 2 spends **exactly one** name from it. A second `remote.*` command
// appearing here is a namespace growing without a ruling, and a prefix filter could not say so.
const REMOTE_COMMANDS = ['remote.webUrl'];

test('§25.8 spends exactly one name from the remote.* prefix', () => {
  const declared = names.filter((n) => n.startsWith('remote.')).sort();
  assert.deepEqual(declared, REMOTE_COMMANDS);
});

// §25.2: the answer is a URL, and NULL is the honest answer for a key this build cannot address.
// A non-nullable `String` would force the core to invent one.
test('remote.webUrl answers a nullable string and carries no Bytes', () => {
  const c = schema.commands.find((x) => x.name === 'remote.webUrl');
  assert.deepEqual(c.args, { projectId: 'ProjectId', kind: 'RemoteLinkKind' });
  assert.equal(c.returns, 'String?');
  assert.notEqual(c.privileged, true);
  assert.deepEqual(schema.types.RemoteLinkKind.variants, [
    'repository',
    'issues',
    'pulls',
    'actions',
    'releases',
  ]);
});

// [p2] §25.8's README commands. The prefix is `projects.` and not a new top-level `readme.`:
// D9 proposed `readme.assets`, and §25.8 renamed it because a one-command top-level prefix
// invites a second, forge-agnostic namespace nobody owns while these three are project-scoped.
const README_COMMANDS = ['projects.readme', 'projects.readmeAssets', 'projects.setReadmeRemote'];

test('§25.8 declares its README commands under the projects prefix and nowhere else', () => {
  const declared = names.filter((n) => /^(?:projects\.(?:readme|setReadme)|readme\.)/u.test(n));
  assert.deepEqual([...declared].sort(), [...README_COMMANDS].sort());
});

// §25.5: NULL is *never granted* and a timestamp is *granted at T*, mirroring `location.trusted_at`
// — a per-thing consent whose absence must never read as a denial the user made. `allowedAt` is
// therefore nullable on the event, and the command is non-idempotent because §2.2 never auto-
// replays a consent change.
test('projects.setReadmeRemote is a consent change, and is never auto-replayed', () => {
  const c = schema.commands.find((x) => x.name === 'projects.setReadmeRemote');
  assert.deepEqual(c.args, { projectId: 'ProjectId', allow: 'bool' });
  assert.equal(c.returns, 'Empty');
  assert.equal(c.idempotent, false);
  assert.notEqual(c.privileged, true);
  assert.equal(schema.topics.projects.readme_remote_changed, 'ReadmeRemoteChanged');
  assert.deepEqual(schema.types.ReadmeRemoteChanged.fields, {
    id: 'ProjectId',
    allowedAt: 'Timestamp?',
  });
});

// §25.5: the panel needs the document, not the paragraph. `J6_BYTE_CAP` is the cap and the
// command reads that existing constant rather than declaring a second one, so `truncated` is
// the only thing the wire adds — the panel says the document was cut rather than implying it
// ended. `state` reuses `ReadmeStateKind`: the command takes a `locationId`, so a location
// exists by construction and `not_indexed` is never borrowed for a project no pass is coming for.
test('projects.readme returns the whole document, with the state enum §8.4 already declares', () => {
  const c = schema.commands.find((x) => x.name === 'projects.readme');
  assert.deepEqual(c.args, { projectId: 'ProjectId', locationId: 'LocationId' });
  assert.equal(c.returns, 'ReadmeSource');
  assert.notEqual(c.privileged, true);
  assert.equal(schema.types.ReadmeSource.kind, 'struct');
  assert.deepEqual(schema.types.ReadmeSource.fields, {
    state: 'ReadmeStateKind',
    path: 'String?',
    text: 'String?',
    readAt: 'Timestamp?',
    truncated: 'bool',
  });
  assert.deepEqual(schema.types.ReadmeStateKind.variants, ['not_indexed', 'absent', 'present']);
});

// §25.5: one command answers both branches, because the renderer parsed one list of img[src]
// values and does not know which is which. Classification is the core's, so the rule has one
// owner — the two arrays are a hint and the core re-classifies anyway.
test('projects.readmeAssets takes both reference lists and answers one row each', () => {
  const c = schema.commands.find((x) => x.name === 'projects.readmeAssets');
  assert.deepEqual(c.args, {
    projectId: 'ProjectId',
    locationId: 'LocationId',
    local: '[String]',
    remote: '[String]',
  });
  assert.equal(c.returns, '[ReadmeAsset]');
  assert.notEqual(c.privileged, true);
  assert.deepEqual(schema.types.ReadmeAsset.fields, {
    ref: 'String',
    state: 'ReadmeAssetState',
    dataUri: 'String?',
    fetchedAt: 'Timestamp?',
  });
});

// `blocked` is the consent state and is never rendered as a failure, which is why it is a
// variant of its own rather than an absence: an asset nobody was allowed to fetch and an asset
// that could not be fetched are two different sentences.
test('ReadmeAssetState names five outcomes, and blocked is one of them', () => {
  assert.deepEqual(schema.types.ReadmeAssetState.variants, [
    'ok',
    'blocked',
    'too_large',
    'unreachable',
    'not_an_image',
  ]);
});

/** Every type name reachable from `root`, following struct fields transitively. */
function reachableTypes(root) {
  const seen = new Set();
  const queue = [root];
  while (queue.length > 0) {
    const name = queue.pop();
    if (seen.has(name)) continue;
    seen.add(name);
    const decl = schema.types[name];
    if (decl?.kind !== 'struct') continue;
    for (const expr of Object.values(decl.fields)) queue.push(parseTypeExpr(expr).base);
  }
  return seen;
}

// `Account`'s own fields are all primitives, ids and enums, so the test below cannot prove the
// walk recurses: a `reachableTypes` that queued nothing would walk `Account` and read green.
// `struct` is the only kind that has fields at all — `enum` carries string variants and `id` a
// scalar repr — so following struct fields is the whole graph, and this proves it is followed.
test('reachableTypes follows struct fields to the bottom', () => {
  const walked = reachableTypes('Problems');
  for (const name of ['Problems', 'ProblemGroup', 'ProblemItem']) {
    assert.ok(walked.has(name), `the walk stopped before ${name}`);
  }
});

// §20.8: "Account carries no token field, at any nesting depth." Structural, not a convention —
// the database stores `token_ref` and the wire carries neither it nor a secret. Walking the
// graph rather than one field list is what makes a later nested struct fail this.
test('Account carries no token field at any nesting depth', () => {
  const banned = /token|secret|credential/iu;
  const walked = reachableTypes('Account');
  let checked = 0;
  for (const name of walked) {
    const decl = schema.types[name];
    if (decl?.kind !== 'struct') continue;
    for (const field of Object.keys(decl.fields)) {
      checked += 1;
      assert.ok(!banned.test(field), `${name}.${field} puts a credential on the wire`);
    }
  }
  // Counting names would count `"String"`; counting fields counts what was actually tested.
  assert.ok(
    checked >= Object.keys(schema.types.Account.fields).length,
    `the walk tested ${checked} field(s), fewer than Account declares`,
  );
});

// [p2] §24.9's command surface, transcribed for the same reason §20.8's and §25.8's are.
// `install.*` is §24's namespace (A11); `github.*` is left unused so the provider seam is not
// pre-named after one forge. `locations.uninstall*` is p2-24b's and is declared by neither.
const INSTALL_COMMANDS = ['install.cancel', 'install.preview', 'install.start'];

test('§24.9 declares its three install commands and spends no other name on the prefix', () => {
  assert.deepEqual(names.filter((n) => n.startsWith('install.')).sort(), INSTALL_COMMANDS);
});

// §24.3a: the destination is a `RootId` and the subpath is the project's stored `seed_basename`,
// so `install.start` carries no `Bytes` at all. §24.8 is why it is privileged anyway — every
// command that mutates disk is, which is the arm Task 8 added to the validator.
test('the two mutating install commands carry no Bytes and are privileged regardless', () => {
  for (const name of ['install.start', 'install.cancel']) {
    const c = schema.commands.find((x) => x.name === name);
    assert.equal(c.privileged, true, name);
    assert.equal(c.mutatesFilesystem, true, name);
    assert.equal(c.idempotent, false, name);
    for (const [arg, expr] of Object.entries(c.args)) {
      assert.notEqual(parseTypeExpr(expr).base, 'Bytes', `${name}.${arg}`);
    }
  }
  assert.deepEqual(schema.commands.find((x) => x.name === 'install.start').args, {
    projectId: 'ProjectId',
    rootId: 'RootId',
  });
  assert.deepEqual(schema.commands.find((x) => x.name === 'install.cancel').args, {
    runId: 'InstallRunId',
  });
});

test('install.preview reads, so the page may ask before the user has committed to anything', () => {
  const c = schema.commands.find((x) => x.name === 'install.preview');
  assert.deepEqual(c.args, { projectId: 'ProjectId', rootId: 'RootId' });
  assert.equal(c.returns, 'InstallPreview');
  assert.notEqual(c.privileged, true);
  assert.notEqual(c.mutatesFilesystem, true);
  assert.notEqual(c.idempotent, false);
});

// §24.3d: a collision refuses and never auto-suffixes, and the refusal comes back as a value on
// the reply rather than as an error frame — the same shape `collections.upsert` already uses.
// Folding it into the display string is how a refusal stops being a reply, so the composed
// destination is its own type beside it rather than a sentence.
test('an install refusal is a reply, and the composed destination is its own field', () => {
  assert.equal(schema.types.InstallPreview.fields.destination, 'InstallDestination?');
  assert.equal(schema.types.InstallPreview.fields.refusedBecause, 'InstallRefusal?');
  assert.equal(schema.types.InstallStart.fields.runId, 'InstallRunId?');
  assert.equal(schema.types.InstallStart.fields.refusedBecause, 'InstallRefusal?');
  assert.deepEqual(
    schema.errors.filter((e) => /INSTALL/u.test(e)),
    [],
  );
});

// §24.3a: the renderer names a `RootId` and never composes the path. `display` is §1.10's lossy
// form and is never opened, launched or compared; `rootId` and `seedBasename` are what the core
// re-derives the real path from.
test('InstallDestination carries the display form beside the identity it was composed from', () => {
  assert.deepEqual(schema.types.InstallDestination.fields, {
    rootId: 'RootId',
    seedBasename: 'String',
    display: 'String',
  });
});

test('§24.9 declares its three install enums with exactly their variants', () => {
  assert.deepEqual(schema.types.InstallStageKind.variants, [
    'plans',
    'enumerating',
    'receiving',
    'assembling',
    'cladding',
    'settled',
  ]);
  assert.deepEqual(schema.types.InstallRefusal.variants, [
    'destination_exists',
    'already_installed',
    'unsafe_name',
    'root_unavailable',
    'no_clone_url',
    'no_install_root_chosen',
    'private_needs_upgrade',
  ]);
  assert.deepEqual(schema.types.InstallFailure.variants, [
    'network',
    'auth',
    'disk_full',
    'cancelled',
    'git_failed',
    'rename_failed',
    'filter_neutralisation_failed',
  ]);
});

// A10: `done` and `total` are per-phase and both nullable, and there is no aggregate field **by
// construction** — so no surface can render the retreating percentage §10.2 bans. A field set
// asserted exhaustively is what keeps a later author from adding one.
test('an install stage carries per-phase counts and nothing to compute a percentage from', () => {
  assert.deepEqual(Object.keys(schema.types.InstallStage.fields).sort(), [
    'bytes',
    'done',
    'runId',
    'stage',
    'total',
  ]);
  assert.equal(schema.types.InstallStage.fields.stage, 'InstallStageKind');
  for (const field of ['done', 'total', 'bytes']) {
    assert.equal(schema.types.InstallStage.fields[field], 'i64?', field);
  }
});

// R54: the topic carries a snapshot, like `scan` and `projects` and unlike `accounts` — a
// renderer that opens mid-clone has to be able to build a frame from something.
test('the install topic carries §24.9’s four events plus the snapshot', () => {
  assert.deepEqual(Object.keys(schema.topics.install).sort(), [
    'failed',
    'finished',
    'snapshot',
    'stage',
    'started',
  ]);
  assert.equal(schema.topics.install.started, 'InstallStarted');
  assert.equal(schema.topics.install.stage, 'InstallStage');
  assert.equal(schema.topics.install.finished, 'InstallFinished');
  assert.equal(schema.topics.install.failed, 'InstallFailed');
  assert.equal(schema.topics.install.snapshot, 'InstallState');
});

/**
 * R54's snapshot exists so that a tile mounting **after** the events fired shows the stage its
 * own run reached. `InstallStage` carries no `projectId` — its field set is pinned above so that
 * no aggregate can be added to it — so `runs` alone cannot say which run belongs to which
 * project, which is precisely the case the snapshot is for. The mapping rides on `started`, and
 * the join is `runId`.
 */
test('the install snapshot maps a run to its project without widening InstallStage', () => {
  assert.deepEqual(schema.types.InstallState.fields, {
    runs: '[InstallStage]',
    started: '[InstallStarted]',
  });
  assert.equal(schema.types.InstallStarted.fields.runId, 'InstallRunId');
  assert.equal(schema.types.InstallStarted.fields.projectId, 'ProjectId');
  assert.equal(schema.types.InstallStarted.fields.destinationDisplay, 'String');
  // The mapping lives there and nowhere else: a `projectId` on the stage would be one value
  // stated twice, and it would reopen the field set A10 closed.
  assert.equal(schema.types.InstallStage.fields.projectId, undefined);
});

test('the accounts topic carries exactly three events and no snapshot', () => {
  assert.deepEqual(Object.keys(schema.topics.accounts).sort(), [
    'connect_progress',
    'connected',
    'disconnected',
  ]);
  assert.equal(schema.topics.accounts.connect_progress, 'ConnectProgress');
  assert.equal(schema.topics.accounts.connected, 'Account');
  assert.equal(schema.topics.accounts.disconnected, 'AccountDisconnected');
});

// ---------------------------------------------------------------------------
// [p2] §24.7/§24.8 — Uninstall's two commands and three types.
// ---------------------------------------------------------------------------

test('§24.8: uninstall is two commands with opposite trust classes', () => {
  const preflight = schema.commands.find((c) => c.name === 'locations.uninstallPreflight');
  const uninstall = schema.commands.find((c) => c.name === 'locations.uninstall');
  assert.ok(preflight, 'locations.uninstallPreflight must exist');
  assert.ok(uninstall, 'locations.uninstall must exist');

  // The preflight writes nothing and originates no path, so marking it privileged would be a
  // security claim it does not need — and the validator would reject it anyway.
  assert.notEqual(preflight.privileged, true);
  assert.notEqual(preflight.idempotent, false);
  assert.equal(preflight.returns, 'UninstallVerdict');

  assert.equal(uninstall.privileged, true);
  assert.equal(uninstall.idempotent, false);
  assert.equal(uninstall.mutatesFilesystem, true);
  assert.equal(uninstall.returns, 'LocationDetail');
  // It carries a LocationId and nothing else: no path crosses the wire in either direction.
  assert.deepEqual(Object.keys(uninstall.args), ['locationId']);
});

/**
 * [p4] §45.12 adds eight blockers to phase 2's fourteen. Asserted by NAME rather than by length:
 * the class partition is derived from this list in both languages, and a length written here is
 * the fourth copy of one count (§45.9). The unknown class is named in the enum's own comment,
 * which states no count.
 */
test("§24.8, §45.12: the blocker vocabulary carries §45's eight, and the disposition is three", () => {
  const variants = schema.types.UninstallBlocker.variants;
  for (const added of [
    'no_remote',
    'unpushed_tag',
    'interrupted_operation',
    'borrowed_by_another_repository',
    'refs_unreadable',
    'hidden_from_status',
    'lfs_unverified',
    'nesting_too_deep',
  ]) {
    assert.ok(variants.includes(added), `UninstallBlocker is missing §45.12's ${added}`);
  }
  assert.equal(new Set(variants).size, variants.length, 'a blocker is declared twice');
  assert.doesNotMatch(
    schema.types.UninstallBlocker.$comment,
    /\b(ten|four|fourteen|twenty)\b/iu,
    'the comment names the unknown class and states no count',
  );
  assert.deepEqual(schema.types.UninstallDisposition.variants, ['safe', 'blocked', 'unknown']);
  // `unknown` is a disposition of its own, not a flag on `blocked`: collapsing the two would
  // render an absence as a fact.
  assert.ok(schema.types.UninstallDisposition.variants.includes('unknown'));
});

test('§24.8: the verdict carries every blocker and no token', () => {
  const fields = Object.keys(schema.types.UninstallVerdict.fields);
  assert.deepEqual(fields, [
    'disposition',
    'blockers',
    'remoteVerifiedAt',
    'trashAvailable',
    'computedAt',
    'nested',
    'precious',
    'trashRefusal',
  ]);
  // [p4] §45.12's two and §46.7's one, by shape: a null `precious` is *not enumerated*, and the
  // trash reason is nullable because `trashAvailable` is true exactly when it is null.
  assert.equal(schema.types.UninstallVerdict.fields.nested, '[NestedRepository]');
  assert.equal(schema.types.UninstallVerdict.fields.precious, 'PreciousSummary?');
  assert.equal(schema.types.UninstallVerdict.fields.trashRefusal, 'TrashRefusalKind?');
  assert.deepEqual(schema.types.NestedKind.variants, ['submodule', 'module_gitdir', 'independent']);
  assert.deepEqual(schema.types.TrashRefusalKind.variants, [
    'unsupported',
    'network_drive',
    'oversized_folder',
    'disabled_on_volume',
    'capacity_unknown',
  ]);
  // The seal `locations.uninstall` compares against is in-core only. A token on the wire would
  // be a capability the renderer could hold, and §24.8 gives it none.
  for (const banned of ['seal', 'token', 'verdictSeal', 'nonce']) {
    assert.ok(!fields.includes(banned), `${banned} must not cross the boundary`);
  }
});

/**
 * [p4] §46.15's six vocabularies land before the tables whose CHECKs spell them, so the core's
 * mirror tests read them from here. The order is §46.15's, which is the DDL's.
 */
test('§46 declares the six vocabularies the removal tables store', () => {
  assert.deepEqual(schema.types.ParcelState.variants, [
    'preserving',
    'sealed',
    'abandoned',
    'purged',
  ]);
  assert.deepEqual(schema.types.ParcelCheck.variants, [
    'unchecked',
    'ok',
    'missing',
    'altered',
    'unrestorable',
    'unreachable',
  ]);
  assert.deepEqual(schema.types.RemovalKind.variants, ['uninstall', 'remove']);
  assert.deepEqual(schema.types.RemovalState.variants, [
    'journaled',
    'disposing',
    'done',
    'abandoned',
    'refused',
    'interrupted',
  ]);
  assert.deepEqual(schema.types.RemovalDisposal.variants, [
    'trashed',
    'hard_deleted',
    'gone_unconfirmed',
  ]);
  assert.deepEqual(schema.types.RemovalRecovery.variants, ['remote', 'parcel']);
});

test('§24.6a: a location can say when it was removed, and NULL is not removed', () => {
  assert.equal(schema.types.LocationDetail.fields.removedAt, 'Timestamp?');
});

/**
 * [p2-26 Task 13] The schema's totals, read against `p2-00-index.md`'s delta table.
 *
 * R58 makes the command literal a merge hazard on purpose: six plans each raise it by their own
 * delta from their own branch base, so a textual conflict on that line is the assertion working.
 * This is the closing statement — one test, reading the schema rather than a comment, so a wrong
 * merge resolution fails rather than persists.
 *
 * **The event total is where R54 bites.** §24 adds FIVE install events, the fifth being
 * `snapshot` → `InstallState`, *because a stream of four cannot deliver stage state to a tile
 * that was unmounted while they fired*. Four would read 33 here, and that is a finding against
 * §24 rather than a number to adjust.
 */
test('the four totals agree with the phase-2 delta table', () => {
  const commands = schema.commands.length;
  const topics = Object.keys(schema.topics).length;
  const events = Object.values(schema.topics).reduce((n, t) => n + Object.keys(t).length, 0);
  const types = Object.keys(schema.types).length;

  // [p3] Wave 4 raised this by TWO, from two lanes that could not see each other: §33.8's
  // `health.weathering` and §31.6's `projects.setCheckNa`, the writer `user_na` would otherwise
  // not have had. Each lane correctly stated its own +1 off the base it read; the merge sums
  // them, and the sum is counted off the merged schema rather than taken from either side.
  // [p4] §40.10 raises it by two off this lane's base: `badges.list` and `badges.markLanded`.
  // [p4] §43.15 raises it by two: `motivation.get` and `motivation.acknowledge`.
  // §11.1's `problems.trust` raises it by one: TRUST for a folder that has no location row.
  // [p4-gaps] §54.8 raises it by one: `projects.recheck`, the user-started re-read.
  // [p4-gaps] §56.11 raises it by four: the `exclusions.*` commands.
  assert.equal(
    commands,
    72,
    `commands: 42 + 8 + 1 + 0 + 0 + 5 + 4 + §33's 1 + §31's 1 + §40's 2 + §43's 2 + §11.1's 1 + §54's 1 + §56's 4 = 72, found ${commands}`,
  );
  // [p4] §43.15 raises it by one: `motivation`.
  assert.equal(
    topics,
    8,
    `topics: 4 + accounts + sync + install + motivation = 8, found ${topics}`,
  );
  // [p3] §32.12 raises this by exactly one from the branch base: `sync/advisory_alert`. §34.4
  // raises it by its own one, `projects/health_delta`, off the merged base. [p4] §43.15 raises
  // it by two: `motivation/changed` and `motivation/snapshot`, the answer an overflow resyncs to.
  assert.equal(
    events,
    38,
    `events: 19 + 3 + 6 + 0 + 0 + 5 + 1 + §32's 1 + §34's 1 + §43's 2 = 38, found ${events}`,
  );
  assert.equal(
    schema.errors.length,
    15,
    `errors: 12 + §20's two + §56.11's one = 15, found ${schema.errors.length}`,
  );

  // The derivation beside the literal, which is what makes a wrong merge resolution fail: a
  // hand-edited total that does not match the entries it counts cannot survive both.
  assert.equal(new Set(schema.commands.map((c) => c.name)).size, commands);

  /**
   * **Types is the one row that came in over, and it is recorded rather than adjusted away.**
   * The table predicts 46 new types for 158; the tree holds **48 for 160**, and nothing was
   * removed — measured against the phase-1 schema tip `cc13f49`. §20 landed its 11 and §21 its
   * 10 exactly; §24 landed 15 against a predicted 14, and §22 and §25 together landed 12 against
   * a predicted 11. A sum of six independent estimates ran two short, which is a prediction
   * being wrong and not a subsystem being missing — every predicted type is present.
   *
   * The literal stays exact so a type *removed* still fails here.
   */
  /**
   * [p3] §28 is the first phase-3 section to move this row: **+8**, and not +9.
   * `DebtSource`, `DebtItemState`, `DebtScoring`, `DebtSweepOutcome`, `ObservationBasis`,
   * `DecayLayer`, `DebtItem`, `DebtSweepState`. `DebtCounts` is **deleted** (R117) — `unverified`
   * rides §30's `HealthSummary`, and `AdvisoryDetail` is §32's (R118), so §28 declares only the
   * nullable field that carries it. `ProjectDetail.debt` and `.debtSweeps` are fields and move
   * no total.
   */
  /**
   * [p3] §30 moves the **type row alone** — no command, no topic, no event (`AC-P3-30-15`) — by
   * **+9**: `HealthState`, `CheckOutcome`, `ProjectLifecycle`, `UnknownReason`, `HealthBasis`,
   * `HealthCheck`, `HealthReading`, `HealthSummary`, `HealthCheckSwitch`. The five field
   * additions move no total.
   */
  /**
   * [p3] §32 moves it by **+5**: `Ecosystem`, `DependencyReadState`, `DependencyVerdict`,
   * `AdvisoryDetail` (R118) and `AdvisoryAlert`. `DebtItem.advisory`,
   * `ProjectDetail.dependencyVerdict` and `.dependencyObservedAt` are fields and move no total;
   * `DependencyReading` is a Rust shape and never crosses the wire.
   */
  /**
   * **This number was re-derived at the wave-3 merge, and neither lane's was right.**
   *
   * §30 and §32 ran in parallel off one base. §30 asserted **177** (160 + §28's 8 + its own 9)
   * and §32 asserted **173** (168 + its own 5) — each correct for its own tree and wrong for the
   * merge, which is §27.8's recorded defect arriving exactly where it was predicted. The merged
   * total is **160 + 8 + 9 + 5 = 182**, counted off the merged schema rather than added up from
   * either branch.
   */
  /**
   * [p3] §33 moves it by **+5** under R115: `Rect`, `Point`, `Polyline`, `WeatherLayer` and
   * `Weathering`. §33.8 declared the geometry as `[[i32]]`/`[[[i32]]]`, which the grammar cannot
   * express, so the three named structs are the ruled form and the section's delta is +5 rather
   * than the +3 it wrote. `DecayLayer` is p3-28's (R113) and `ProjectDetail.conditionMaterial`
   * is a field (R138) — neither moves this row.
   *
   * §31 moves it by **+4**: `CompletionCheck`, `CheckState`,
   * `CompletionCheckRow` and `CompletionDetail`. `ProjectDetail.completion` is a field and moves
   * no total, and `ProjectRow` gains nothing — the frame, the notch and the list score all read
   * `completionLit` / `completionApplicable`, which phase 1 already put there.
   * `UnknownReason` is §30's and `ObservationBasis` is §28's; §31 references both and declares
   * neither (R31).
   *
   * **Wave 4 merged two lanes that each stated a correct +N off its own base — §33's 187 and
   * §31's 186 — and the merged total is neither.** Both were right; only the sum is. Counted off
   * the merged schema, never added up from a branch: 160 + 8 + 9 + 5 + 5 + 4 = **191**.
   *
   * §34.4 moves it by **+3** off that merged base: `ProjectHealthDelta`, `HealthLayerDelta` and
   * `HealthDetectedIn`. `DecayLayer` is §28's declaration and §34 references it (R113, R31).
   *
   * [p4] Lane 0 moves the base first (R147): §45.12's **+4** — `NestedRepository`, `NestedKind`,
   * `PreciousSummary`, `PreciousEntry` — and §46.7's **+1**, `TrashRefusalKind`. The figure is
   * the generator's (`protocol/generated.lock`), never a sum carried from another branch.
   *
   * [p4] §48.13 moves it by **−2**: `LedgerCounts` and `CorruptIndexLedger`, which no command,
   * event or other type referenced and which never described the startup-failure file — that
   * file keeps its hand-written shape on both sides.
   *
   * [p4] §46.15 moves it by **+6**: the six vocabularies the removal tables' CHECKs spell
   * (`ParcelState`, `ParcelCheck`, `RemovalKind`, `RemovalState`, `RemovalDisposal`,
   * `RemovalRecovery`). §46's other types land with the writers that put them on the wire.
   *
   * [p4] §38.3a moves it by **+1**: `XpTerm`, one variant per addend of the XP function.
   *
   * [p4] §38.5 moves it by **+3**: `LevelState`, `LevelReading`, the one level reading, and
   * `LevelFigures`, its figures, absent as one under `notComputed`.
   *
   * [p4] §39.13 moves it by **+9**: `RingsState`, its three rings, `RhythmState` and the four
   * vocabularies. Read off the regenerated schema, never added up from a branch.
   *
   * [p4] §40.10 moves it by **+5**: `BadgeKind`, `BadgeEvidenceProject`, `BadgeEvidence`,
   * `BadgeAward` and `BadgesListed`. The two badge commands land with their handler, later.
   *
   * [p4] §43.15 moves it by **+6**: `MotivationState`, `MotivationLine`, `MotivationLineForm`,
   * `MotivationReason`, `MotivationAck` and `XpTermTotal`. `XpTerm` is §38's and is not
   * declared twice.
   *
   * §11.1's `problems.trust` moves it by **+1**: `ScanProblemId`, the id `ProblemItem.problemId`
   * carries to it.
   *
   * The reveal's LANGUAGES fix moves it by **+1**: `RevealLanguage`, so the panel's names and
   * its count come from one read.
   *
   * [p4-gaps] §54.8 moves it by **+1**: `RecheckResult`, `projects.recheck`'s answer.
   *
   * [p4-gaps] §56.11 moves it by **+2** here: `ExclusionId` and `ExclusionKind`, the stored
   * list's id and its two kinds. Its other three types land with the commands that answer them,
   * and do: `Exclusion`, `ExclusionRefusal` and `ExclusionAdd` move it by **+3** more.
   *
   * [p4-gaps] §53.7 moves it by **+1**: `ConditionProjection`, the condition track's ghost.
   * `ProjectDetail.conditionProjection` is a field and moves no total.
   */
  assert.equal(
    types,
    236,
    `types: 160 + §28's 8 + §30's 9 + §32's 5 + §33's 5 + §31's 4 + §34's 3 + §45's 4 + §46.7's 1 − §48.13's 2 + §46.15's 6 + §38.3a's 1 + §38.5's 3 + §39's 9 + §40's 5 + §43's 6 + §11.1's 1 + RevealLanguage 1 + §54's 1 + §56's 5 + §53's 1; found ${types}`,
  );
});

/**
 * [p4-gaps] §53.2's one type, asserted by SHAPE: it reuses the generated `ConditionSignal` (R31),
 * and the page reads it from one optional `ProjectDetail` field.
 */
test('§53 declares ConditionProjection', () => {
  assert.deepEqual(schema.types.ConditionProjection.fields, {
    horizonDays: 'u32',
    signal: 'ConditionSignal',
  });
  assert.equal(schema.types.ProjectDetail.fields.conditionProjection, 'ConditionProjection?');
});

/**
 * [p4] §39.13's nine types, asserted by SHAPE: a total moves for any reason, these fail only when
 * the rings' own delta is wrong. Every multi-word variant is camelCase, so no enum in the schema
 * mixes two casings and no renderer compares one band against two spellings.
 */
test('§39 declares RingsState and its eight parts', () => {
  assert.deepEqual(schema.types.RingsState.fields, {
    today: 'String',
    weekStart: 'String',
    waived: 'bool',
    focus: 'FocusRing?',
    ship: 'ShipRing?',
    tend: 'TendRing?',
    rhythm: 'RhythmState',
  });
  assert.deepEqual(schema.types.FocusRing.fields, {
    creditedSeconds: 'i64',
    targetSeconds: 'i64',
    status: 'RingStatus',
  });
  assert.deepEqual(schema.types.ShipRing.fields, {
    status: 'RingStatus',
    pushedOn: 'String?',
    observable: 'u32',
    unobservable: 'u32',
  });
  assert.deepEqual(schema.types.TendRing.fields, {
    status: 'RingStatus',
    excluded: '[DebtSource]',
    unobservableProjects: 'u32',
  });
  assert.deepEqual(schema.types.RhythmState.fields, {
    days: '[RhythmDay]',
    activeDays: 'u32',
    target: 'u32?',
    targetBasis: 'RhythmTargetBasis?',
    runWeeks: 'u32?',
    bestWeeks: 'u32?',
    gitCoverage: 'RhythmCoverage',
  });
  assert.deepEqual(schema.types.RingStatus.variants, [
    'notComputed',
    'notApplicable',
    'open',
    'closed',
    'nothingToTend',
  ]);
  assert.deepEqual(schema.types.RhythmDay.variants, [
    'active',
    'inactive',
    'pending',
    'future',
    'waived',
    'notComputed',
  ]);
  assert.deepEqual(schema.types.RhythmTargetBasis.variants, ['derived', 'fallback', 'chosen']);
  assert.deepEqual(schema.types.RhythmCoverage.variants, ['complete', 'partial']);
  for (const name of ['RingStatus', 'RhythmDay']) {
    for (const variant of schema.types[name].variants) {
      assert.ok(!variant.includes('_'), `${name}.${variant} must be camelCase`);
    }
  }
  // §39.13's four settings fields: the stored targets read back non-null for Focus (45 when
  // unset) and null for the rhythm until one exists; a patch names either or neither.
  assert.equal(schema.types.Settings.fields.focusTargetMinutes, 'u32');
  assert.equal(schema.types.Settings.fields.rhythmTarget, 'u32?');
  assert.equal(schema.types.SettingsPatch.fields.focusTargetMinutes, 'u32?');
  assert.equal(schema.types.SettingsPatch.fields.rhythmTarget, 'u32?');
});

/**
 * [p4] §43.15: the band has one read and one pushed topic, and no second door to the same
 * figures. Asserted against the schema, never restated: a field added to `MotivationState` or a
 * per-figure command fails here.
 */
test('AC-P4-43-1 the motivation surface is one read, one topic and no xp.level or rings.get', () => {
  const byName = new Map(schema.commands.map((c) => [c.name, c]));
  const get = byName.get('motivation.get');
  assert.ok(get, 'motivation.get is not declared');
  assert.deepEqual(get.args, {});
  assert.equal(get.returns, 'MotivationState');
  assert.ok(!get.privileged, 'motivation.get is not privileged');

  const ack = byName.get('motivation.acknowledge');
  assert.ok(ack, 'motivation.acknowledge is not declared');
  assert.deepEqual(ack.args, { event: 'MotivationAck', level: 'u32?' });
  assert.equal(ack.returns, 'MotivationState');
  assert.equal(ack.idempotent, true);
  assert.ok(!ack.privileged, 'motivation.acknowledge is not privileged');

  assert.deepEqual(schema.topics.motivation, {
    changed: 'MotivationState',
    snapshot: 'MotivationState',
  });

  assert.ok(schema.types.MotivationState, 'MotivationState is not declared');
  assert.deepEqual(Object.keys(schema.types.MotivationState.fields).sort(), [
    'level',
    'pendingLine',
    'rings',
    'shown',
    'terms',
    'xpBar',
  ]);
  assert.deepEqual(schema.types.MotivationState.fields, {
    shown: 'bool',
    level: 'LevelReading?',
    rings: 'RingsState?',
    xpBar: 'f64?',
    pendingLine: 'MotivationLine?',
    terms: '[XpTermTotal]?',
  });
  assert.deepEqual(schema.types.MotivationLine.fields, {
    form: 'MotivationLineForm',
    level: 'u32?',
    reason: 'MotivationReason?',
    award: 'BadgeAward?',
  });
  assert.deepEqual(schema.types.MotivationLineForm.variants, [
    'arrival',
    'rise',
    'return',
    'badge',
  ]);
  assert.deepEqual(schema.types.MotivationReason.fields, {
    transitions: 'u32',
    term: 'XpTerm?',
    projectName: 'String?',
    on: 'String?',
  });
  // §43.15's `MotivationEvent`: that name is the generator's, for the topic's event enum.
  assert.deepEqual(schema.types.MotivationAck.variants, [
    'bandShown',
    'revealLevelShown',
    'levelLineClicked',
    'firstRunEnded',
    'badgeLineClicked',
  ]);
  // §38's XP-term enumeration is referenced, never declared a second time.
  assert.deepEqual(schema.types.XpTermTotal.fields, { term: 'XpTerm', xp: 'i64' });
  assert.equal(schema.types.XpTermTotal.fields.xp, 'i64');

  assert.equal(schema.types.Settings.fields.motivationShown, 'bool');
  assert.equal(schema.types.SettingsPatch.fields.motivationShown, 'bool?');

  assert.ok(!byName.has('xp.level'), 'a second read of the level exists');
  assert.ok(!byName.has('rings.get'), 'a second read of the rings exists');
});

/**
 * [p3] §31.6's four types and the one command, asserted by SHAPE rather than by the totals above.
 * A total moves for any reason; these fail only when this plan's own delta is wrong.
 */
test('§31 declares the ten completion checks, their four states and one writer', () => {
  assert.deepEqual(schema.types.CompletionCheck.variants, [
    'remote',
    'readme',
    'license',
    'description',
    'tests',
    'ci',
    'ciGreen',
    'pushed',
    'deps',
    'release',
  ]);
  assert.deepEqual(schema.types.CheckState.variants, ['pass', 'fail', 'unknown', 'na']);

  // §31.1a: the basis is a property of the KEY and is stated in the spec's table, so no row
  // carries one (A9). A `basis` field here would be a stored constant — one value in two places.
  assert.ok(!('basis' in schema.types.CompletionCheckRow.fields));
  assert.deepEqual(schema.types.CompletionCheckRow.fields, {
    key: 'CompletionCheck',
    state: 'CheckState',
    userNa: 'bool?',
    unknownReason: 'UnknownReason?',
    // R128/F9: every epoch-time field in this schema spells `Timestamp`. The wire bytes are
    // identical to an `i64` and the type name is not.
    observedAt: 'Timestamp',
  });
  assert.deepEqual(schema.types.CompletionDetail.fields, {
    lit: 'u32',
    evaluable: 'u32',
    unknown: 'u32',
    checks: '[CompletionCheckRow]',
  });

  // §31.6: nullable, because `NotComputed` is a real state and a zero would be the invariant's
  // own counterexample.
  assert.equal(schema.types.ProjectDetail.fields.completion, 'CompletionDetail?');
  // `ProjectRow` gains no field: the two phase-1 columns already carry what every shelf surface
  // reads, and a third would be the same fact in two places.
  assert.ok(!('completion' in schema.types.ProjectRow.fields));

  const cmd = schema.commands.find((c) => c.name === 'projects.setCheckNa');
  assert.ok(cmd, 'projects.setCheckNa is declared');
  assert.deepEqual(cmd.args, { id: 'ProjectId', check: 'CompletionCheck', na: 'bool?' });
  assert.equal(cmd.returns, 'Empty');
  // §2.2: a flag change is never auto-replayed.
  assert.equal(cmd.idempotent, false);
  assert.notEqual(cmd.privileged, true);

  // §31.1/A17: health's set is A4's nine-source registry and completion's is these ten keys.
  // The two vocabularies are never joined, so their state spellings stay distinct on purpose.
  const shared = schema.types.CheckState.variants.filter((v) =>
    schema.types.CheckOutcome.variants.includes(v),
  );
  assert.deepEqual(shared, ['unknown'], 'only `unknown` is spelled the same, and it is not a join');
});

/**
 * [p3] §32.12's payload, and the rule that makes it safe to fire.
 *
 * **No field may express an absence.** The five nullable fields are `Some` only when exactly one
 * project and one advisory fired; every reason a project was excluded is an absence, and §11.3a's
 * footer states that no notification mentions one. A sixth field naming a count of the excluded
 * would breach the ceiling by addition rather than by wording, which is why the field list is
 * asserted exactly rather than as a superset.
 */
test("§32.12: the alert's seven fields, five of them nullable and none an absence", () => {
  const alert = schema.types.AdvisoryAlert;
  assert.equal(alert.kind, 'struct');
  assert.deepEqual(Object.keys(alert.fields), [
    'projectId',
    'projectCount',
    'advisoryId',
    'cveId',
    'packageName',
    'ecosystem',
    'advisoryCount',
  ]);
  for (const f of ['projectId', 'advisoryId', 'cveId', 'packageName', 'ecosystem']) {
    assert.ok(alert.fields[f].endsWith('?'), `${f} must be nullable: ${alert.fields[f]}`);
  }
  assert.equal(alert.fields.projectCount, 'i64');
  assert.equal(alert.fields.advisoryCount, 'i64');
  assert.equal(schema.topics.sync.advisory_alert, 'AdvisoryAlert');
});

/**
 * [p3] §32.4's fourth task kind, and the count that stops being maintained by hand.
 *
 * R128/F13 and §36.2 rule 9: *a count a human maintains is a defect with a delay*. The
 * `$comment`'s rule half is what a reader needs; its tally is what goes stale the next time a
 * task arrives. The tally is **removed, not incremented** — and this assertion is what stops the
 * next author reinstating one, which is R22 repeating inside a comment.
 */
test('§32.4: SyncTaskKind has four variants and its comment counts nothing', () => {
  const kind = schema.types.SyncTaskKind;
  assert.deepEqual(kind.variants, [
    'account_repos',
    'project_remote',
    'rename_probe',
    'advisories',
  ]);
  assert.equal(kind.variants.length, 4);
  assert.ok(
    !/\b(one|two|three|four|five|six|seven|eight|nine|ten|\d+)\s+tasks?\b/i.test(kind.$comment),
    `SyncTaskKind's $comment states a count: ${kind.$comment}`,
  );
});

/**
 * [p3] R118: **one nullable struct, not six nullable fields NULL for eight of the nine sources.**
 * `severity` carries no CHECK and no enum — it is a third party's vocabulary stored verbatim, and
 * a closed mirror of one is R26 by construction (`core/src/provider/mod.rs:192-194` ruled the
 * same for `CiRunPayload.conclusion`). `cveIds` is a **list**: one GHSA carries several CVE ids
 * or none, so a singular nullable column could not hold it.
 */
test('§32: the advisory detail rides DebtItem as one nullable struct, and severity is free text', () => {
  assert.equal(schema.types.DebtItem.fields.advisory, 'AdvisoryDetail?');
  const detail = schema.types.AdvisoryDetail;
  assert.equal(detail.kind, 'struct');
  assert.deepEqual(Object.keys(detail.fields), [
    'ecosystem',
    'packageName',
    'advisoryId',
    'cveIds',
    'severity',
    'fixedVersion',
  ]);
  assert.equal(detail.fields.cveIds, '[String]');
  assert.equal(detail.fields.severity, 'String?');
  assert.ok(!schema.types.Severity, 'severity is the source vocabulary and declares no enum');
  assert.deepEqual(schema.types.Ecosystem.variants, ['npm', 'rust', 'pip']);
  assert.deepEqual(schema.types.DependencyReadState.variants, ['parsed', 'notRead']);
  assert.deepEqual(schema.types.DependencyVerdict.variants, ['clean', 'vulnerable', 'unknown']);
});

/**
 * [p3] R119, plus deviation 1: **an age that renders needs a field.** §32.9 rules the verdict
 * renders the older of its two clocks, and `AC-P3-32-9` and `AC-P3-32-20` both assert that age
 * renders. The verdict alone cannot carry it.
 */
test('§32.8: the project detail carries the verdict and the clock it was computed at', () => {
  assert.equal(schema.types.ProjectDetail.fields.dependencyVerdict, 'DependencyVerdict?');
  assert.equal(schema.types.ProjectDetail.fields.dependencyObservedAt, 'Timestamp?');
  assert.equal(schema.types.ProjectDetail.fields.health, 'HealthReading');
});

/**
 * [p3] §28.9's six vocabularies, declared once in the schema and generated into both languages
 * (R31). **`DecayLayer` is declared here although §33 owns every rule over it** — R113: a type
 * cannot be referenced by an earlier wave than the one that declares it, and `DebtItem.layer` is
 * the first field that needs it.
 *
 * **The order is asserted, not the set.** `dust · cobwebs · rust · cracks · overgrowth` is the
 * total order A3's tie-break needs, so a reordering is a behaviour change that a set assertion
 * would pass straight through.
 */
test('§28.9: the debt vocabularies are declared, and DecayLayer carries A3s total order', () => {
  assert.deepEqual(schema.types.DecayLayer.variants, [
    'dust',
    'cobwebs',
    'rust',
    'cracks',
    'overgrowth',
  ]);

  // Nine sources, closed (A4). The DDL CHECK in `0013_debt.sql` mirrors this list character for
  // character, and `AC-P3-28-10` reads it rather than a literal.
  assert.deepEqual(schema.types.DebtSource.variants, [
    'todo_marker',
    'missing_readme',
    'missing_license',
    'missing_tests',
    'no_release',
    'unpushed_commits',
    'ci_red',
    'dependency_advisory',
    'abandoned_with_debt',
  ]);

  // *Closed* is an event, never a state.
  assert.deepEqual(schema.types.DebtItemState.variants, ['open', 'unverified']);
  assert.deepEqual(schema.types.DebtScoring.variants, ['scored', 'shown_only']);
  assert.deepEqual(schema.types.DebtSweepOutcome.variants, [
    'complete',
    'partial',
    'failed',
    'unobservable',
    'skipped_reference',
    'skipped_suppressed',
  ]);
  // Five, and `index` is declared although no phase-3 source produces it (§28.5).
  assert.deepEqual(schema.types.ObservationBasis.variants, [
    'head',
    'index',
    'worktree',
    'refs',
    'remote',
  ]);
});

/**
 * [p3] §28.9's two structs, and R128/F9's spelling: `Timestamp` is a scalar
 * (`protocol/lib/schema.mjs:13`), so spelling these three `Timestamp` rather than `i64` costs no
 * type and says what the value is.
 */
test('§28.9: DebtItem and DebtSweepState carry Timestamp, not i64', () => {
  const item = schema.types.DebtItem.fields;
  assert.equal(item.firstSeenAt, 'Timestamp');
  assert.equal(item.lastSeenAt, 'Timestamp');
  assert.equal(item.layer, 'DecayLayer');
  assert.equal(item.state, 'DebtItemState');
  assert.equal(item.scoring, 'DebtScoring');
  assert.equal(item.basis, 'ObservationBasis?');

  const sweep = schema.types.DebtSweepState.fields;
  assert.equal(sweep.observedAt, 'Timestamp');
  // Nullable for the same reason its column is: `AC-P3-28-11` requires *not computed* and *zero*
  // to differ **on the wire**, not only in the store.
  assert.equal(sweep.itemCount, 'u32?');
});

/**
 * [p3] R120 — **one flat list, never five arrays.** Five arrays are five places for a layer to be
 * absent-versus-empty, the distinction §33.8 already rules on for `WeatherLayer`. The grouping is
 * a pure function of a field every item already carries, and it lives in the renderer.
 */
test('§28.9: ProjectDetail carries one flat debt list and its sweeps', () => {
  assert.equal(schema.types.ProjectDetail.fields.debt, '[DebtItem]');
  assert.equal(schema.types.ProjectDetail.fields.debtSweeps, '[DebtSweepState]');
});

/**
 * [p3] §30.11's nine types. **R116 corrects A14.3's shape, which §30 transcribed verbatim**:
 * `HealthSummary` is nullable exactly where `HealthReading` is, field for field, and
 * `ProjectRow.healthSummary` is **not** wrapped in a null — `state` is then the single
 * discriminator on both surfaces and `suppressed` stops being indistinguishable from `absent` on
 * the shelf.
 *
 * `observedAt` is `Timestamp` and never `i64` (R128/F9): every `At` field in this schema is a
 * `Timestamp`, and `i64` carries sequences and durations only.
 */
test('§30.11: HealthSummary matches HealthReading field for field', () => {
  const reading = schema.types.HealthReading.fields;
  const summary = schema.types.HealthSummary.fields;

  // Non-nullable on both: the state is what says *there is no reading*, once.
  assert.equal(reading.state, 'HealthState');
  assert.equal(summary.state, 'HealthState');

  // NULL with no default, per §30.1's writer rule: a `u32` that must represent *unknown* has no
  // value to offer but `0`, which is the invariant's own counterexample.
  assert.equal(reading.scoredOpen, 'u32?');
  assert.equal(summary.scoredOpen, 'u32?');
  assert.equal(summary.unverified, 'u32?');
  assert.equal(summary.unknownChecks, 'u32?');
  assert.equal(summary.observedAt, 'Timestamp?');

  // R116.2 — non-nullable on the row, so §35.3's two-part test is deleted rather than codified.
  assert.equal(schema.types.ProjectRow.fields.healthSummary, 'HealthSummary');
  assert.equal(schema.types.ProjectRow.fields.lifecycle, 'ProjectLifecycle');
  assert.equal(schema.types.ProjectDetail.fields.health, 'HealthReading');
});

/**
 * [p3] **A12b.** `scoredOpen` counts items and `unknownChecks` counts checks. Each field carries
 * its unit in its name and neither is derived from the other; a struct holding one *value* over
 * two units is what A12b forbids, and a basis carrying an item count is how that arrives.
 */
test('§30.11: HealthBasis counts checks only, and carries no item count', () => {
  const basis = schema.types.HealthBasis.fields;
  assert.deepEqual(Object.keys(basis), [
    'ran',
    'eligible',
    'unknown',
    'off',
    'notApplicable',
    'observedAt',
  ]);
  for (const name of Object.keys(basis)) {
    const lower = name.toLowerCase();
    for (const banned of ['open', 'item', 'unverified']) {
      assert.ok(
        !lower.includes(banned),
        `HealthBasis.${name} names ${banned}: a basis counts checks, never items`,
      );
    }
  }
  assert.equal(basis.observedAt, 'Timestamp');
});

/**
 * [p3] §30.1's precedence, §30.3's five outcomes, §30.8's tri-state and §30.3's six reasons.
 * **The order of `HealthState` is the precedence** — `absent` > `suppressed` > `frozen` > `live` —
 * so a reordering is a behaviour change a set assertion would pass straight through.
 */
test('§30: the four health vocabularies are declared, in their ruling order', () => {
  assert.deepEqual(schema.types.HealthState.variants, ['absent', 'suppressed', 'frozen', 'live']);
  assert.deepEqual(schema.types.CheckOutcome.variants, [
    'ok',
    'failed',
    'unknown',
    'off',
    'notApplicable',
  ]);
  assert.deepEqual(schema.types.ProjectLifecycle.variants, ['active', 'done', 'archived']);
  // R131/F7 strikes *"An account exists and"* from `notSynced`; the variant set is unchanged.
  assert.deepEqual(schema.types.UnknownReason.variants, [
    'needsAccount',
    'notSynced',
    'notRead',
    'notObserved',
    'notRunYet',
    'unreachable',
  ]);

  // A check is a debt source (A17), never one of §31's ten completion checks.
  assert.equal(schema.types.HealthCheck.fields.id, 'DebtSource');
  assert.equal(schema.types.HealthCheck.fields.outcome, 'CheckOutcome');
  assert.equal(schema.types.HealthCheck.fields.unknownReason, 'UnknownReason?');

  assert.equal(schema.types.HealthReading.fields.basis, 'HealthBasis?');
  assert.equal(schema.types.HealthReading.fields.checks, '[HealthCheck]');

  // §30.9's switches, global and one per source.
  assert.equal(schema.types.HealthCheckSwitch.fields.check, 'DebtSource');
  assert.equal(schema.types.HealthCheckSwitch.fields.enabled, 'bool');
  assert.equal(schema.types.Settings.fields.healthChecks, '[HealthCheckSwitch]');
  assert.equal(schema.types.SettingsPatch.fields.healthChecks, '[HealthCheckSwitch]?');
});

/**
 * [p3] §30 adds **no command, no event and no topic** (`AC-P3-30-15`). Adding one would move four
 * totals in three places — `protocol/test/surface.test.mjs`, `core/src/assembly/route.rs` and the
 * lock — and §30 adds none.
 *
 * **The event figure was 34 and is 35, and the correction is the point.** §30 asserted the
 * absolute that was true of its own branch; §32 landed `sync/advisory_alert` in the same wave, so
 * the merge made it false — the third time in one merge that a lane's absolute was right for its
 * tree and wrong for the union. The assertion stays absolute here **only** because this test's
 * subject *is* the totals; everywhere else, state a delta.
 */
test('§30: the health reading moves the type row alone', () => {
  // [p3] Wave 4 raised the command row by TWO — §33's `health.weathering` and §31's
  // `projects.setCheckNa` — and neither is §30's. This assertion is §30's claim that IT moved
  // none, so it is raised to the merged figure rather than relaxed. The figure is absolute only
  // because this test's subject IS the totals.
  // [p4] §40.10's two `badges.*` commands are not §30's either, nor §43.15's two
  // `motivation.*` commands, its topic or its two events, nor §11.1's `problems.trust`.
  // [p4-gaps] Nor §54.8's `projects.recheck`, nor §56.11's four `exclusions.*` commands.
  assert.equal(schema.commands.length, 72);
  assert.equal(Object.keys(schema.topics).length, 8);
  // [p3] §34.4's `projects/health_delta` raised the event row by ONE, and it is not §30's.
  assert.equal(
    Object.values(schema.topics).reduce((n, t) => n + Object.keys(t).length, 0),
    38,
  );
  assert.equal(schema.errors.length, 15);
});

/**
 * [p3] §33.8's wire, under **R115**.
 *
 * The section declared `rects: [[i32]]` and `paths: [[[i32]]]`. `parseTypeExpr` accepts only
 * `Name` · `Name?` · `[Name]` · `[Name]?`, and `validateSchema` runs on load — so the nested
 * form throws `"[[i32]]" is not a type expression` **before `npm run gen` emits anything**, and
 * the whole lane is red on the first regeneration rather than at `tsc`. The three named structs
 * are what the grammar's own docstring prescribes.
 *
 * **Every field expression is pushed through the real parser**, not matched against a pattern
 * written here: a second copy of the grammar would agree with itself and with nothing else.
 */
test('§33.8: the five weathering types parse under the real grammar', () => {
  const declared = ['Rect', 'Point', 'Polyline', 'WeatherLayer', 'Weathering'];
  let fields = 0;
  for (const name of declared) {
    const decl = schema.types[name];
    assert.ok(decl, `${name} is not declared`);
    assert.equal(decl.kind, 'struct');
    for (const [field, expr] of Object.entries(decl.fields)) {
      // Throws on anything the grammar cannot express, which is the whole of R115.
      parseTypeExpr(expr);
      fields += 1;
    }
  }
  assert.ok(fields > 0, 'scanned no field at all');
  console.error(
    `§33.8: ${String(fields)} field expressions parsed across ${String(declared.length)} types`,
  );

  assert.deepEqual(schema.types.Rect.fields, { x: 'i32', y: 'i32', w: 'i32', h: 'i32' });
  assert.deepEqual(schema.types.Point.fields, { x: 'i32', y: 'i32' });
  assert.deepEqual(schema.types.Polyline.fields, { points: '[Point]' });
  assert.deepEqual(schema.types.WeatherLayer.fields, {
    layer: 'DecayLayer',
    rects: '[Rect]',
    points: '[Point]',
    paths: '[Polyline]',
  });
  assert.deepEqual(schema.types.Weathering.fields, {
    projectId: 'ProjectId',
    sceneHash: 'SceneHash?',
    spaceW: 'u32',
    spaceH: 'u32',
    layers: '[WeatherLayer]',
  });

  // R113: `DecayLayer` is p3-28's declaration, referenced here and re-declared nowhere.
  assert.deepEqual(schema.types.DecayLayer.variants, [
    'dust',
    'cobwebs',
    'rust',
    'cracks',
    'overgrowth',
  ]);
});

/**
 * [p3] §33.8's one command, and the first name spent from the `health.*` prefix §30 opened and
 * occupied none of (§30.11).
 *
 * Read-only and idempotent: it derives geometry from a stored document and writes nothing. Not
 * `$privileged` — it carries no `Bytes` and mutates no filesystem, so the renderer may call it
 * directly, which is the whole point of putting the anchor resolution in the core.
 */
test('§33.8: health.weathering is read-only, idempotent and unprivileged', () => {
  const cmd = schema.commands.find((c) => c.name === 'health.weathering');
  assert.ok(cmd, 'health.weathering is not declared');
  assert.deepEqual(cmd.args, { projectId: 'ProjectId' });
  assert.equal(cmd.returns, 'Weathering');
  assert.notEqual(cmd.privileged, true);
  assert.notEqual(cmd.mutatesFilesystem, true);
  assert.notEqual(cmd.idempotent, false);
  assert.equal(
    names.filter((n) => n.startsWith('health.')).length,
    1,
    'health.* holds exactly the one name §33 spends',
  );
});

/**
 * [p3] **`AC-P3-34-16`.** §34.4 adds one event and three types, and **no command, no topic and
 * no error**. The surge needs a push while the page is open, so the event rides the existing
 * `projects` subscription; the payload carries no origin, because §33's anchor set already reaches
 * the page and a coordinate on the event would be the same value travelling twice.
 *
 * Each mirror is read from the other side rather than restated: the provenance enum against the
 * `detected_in` CHECK in `0003`, the command total against `core/src/assembly/route.rs`'s own
 * literal, and the four totals against the regenerated lock.
 */
test('ac_p3_34_16 the health delta is one event and three types on the existing topic', () => {
  assert.equal(schema.topics.projects.health_delta, 'ProjectHealthDelta');

  const delta = schema.types.ProjectHealthDelta;
  assert.equal(delta?.kind, 'struct');
  assert.deepEqual(delta.fields, {
    id: 'ProjectId',
    ts: 'Timestamp',
    detectedIn: 'HealthDetectedIn',
    layers: '[HealthLayerDelta]',
  });

  const layer = schema.types.HealthLayerDelta;
  assert.equal(layer?.kind, 'struct');
  // `DecayLayer` is §28's declaration and §33's meaning; §34 references it and spells no layer.
  assert.equal(layer.fields.layer, 'DecayLayer');
  assert.equal(schema.types.DecayLayer.kind, 'enum');
  // `f64`: the scalar table declares no `f32`, and the column's own affinity is REAL.
  assert.equal(layer.fields.fromValue, 'f64?');
  assert.equal(layer.fields.toValue, 'f64?');

  const ddl = readFileSync(
    join(here, '../../core/migrations/0003_identity_and_events.sql'),
    'utf8',
  );
  const check = /detected_in\s+TEXT NOT NULL CHECK \(detected_in IN \(([^)]*)\)\)/u.exec(ddl);
  assert.ok(check, 'the detected_in CHECK was not found in 0003');
  const allowed = check[1].split(',').map((v) => v.trim().replace(/^'|'$/gu, ''));
  console.error(`AC-P3-34-16 detected_in CHECK: ${allowed.join(' ')}`);
  assert.ok(allowed.length > 0);
  assert.equal(schema.types.HealthDetectedIn?.kind, 'enum');
  assert.deepEqual(schema.types.HealthDetectedIn.variants, allowed);

  const route = readFileSync(join(here, '../../core/src/assembly/route.rs'), 'utf8');
  const routed = /commands\.len\(\),\s*(\d+),/u.exec(route);
  assert.ok(routed, 'route.rs asserts no command total');
  assert.equal(schema.commands.length, Number(routed[1]), 'the command total moved');

  const lock = JSON.parse(readFileSync(join(here, '../generated.lock'), 'utf8'));
  const events = Object.values(schema.topics).reduce((n, t) => n + Object.keys(t).length, 0);
  assert.deepEqual(
    [lock.commands, lock.topics, lock.events, lock.types],
    [
      schema.commands.length,
      Object.keys(schema.topics).length,
      events,
      Object.keys(schema.types).length,
    ],
    'the lock was not regenerated from this schema',
  );
});
