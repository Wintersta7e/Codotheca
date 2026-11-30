/**
 * §33.7's two-clock dial: where each needle points, and what the divergence between them reads.
 *
 * **Two needles side by side is not a merged ledger and not a stacked bar.** The divergence is
 * the whole point, because *finished* and *neglected* differ precisely in whether the two clocks
 * agree — the interaction clock (`condition_signal`) and the commit clock
 * (`condition_material`).
 *
 * **§33 restates no fill, no ring and no day edge.** `conditionDot` in `derive/condition.ts` is
 * §5.4a's one owner in code and already answers all seven variants plus the `is_reference` and
 * `is_archived` overrides; a second copy of that table is the defect criterion 58 exists to
 * catch.
 */
import type { ConditionSignal } from '../../../generated/protocol';

/**
 * §5.4's ladder: `live` `idle` `dormant` `neglected` `abandoned`, in that order, warmest first.
 *
 * `offline` and `empty` are **off the ladder** — `null`, not a sixth and seventh position. An
 * offline copy is a reading nobody could take and an empty repository has no history to measure,
 * and neither is a colder rung of the same scale.
 */
export const LADDER_POSITION: Readonly<Record<ConditionSignal, number | null>> = Object.freeze({
  live: 0,
  idle: 1,
  dormant: 2,
  neglected: 3,
  abandoned: 4,
  offline: null,
  empty: null,
});

/**
 * The five rungs in `LADDER_POSITION`'s order, warmest first — the dial's sectors and the track's
 * rungs both walk this, so neither can draw the ladder in an order of its own.
 */
export const RUNGS: readonly ConditionSignal[] = Object.freeze(
  (Object.keys(LADDER_POSITION) as ConditionSignal[])
    .filter((signal) => LADDER_POSITION[signal] !== null)
    .sort((a, b) => (LADDER_POSITION[a] ?? 0) - (LADDER_POSITION[b] ?? 0)),
);

/**
 * The prototype's dial is a **full circle**, so the five rungs take the centres of five equal
 * sectors: `index × 72 + 36`.
 */
export const ROSE_SECTOR_DEG = 72;

/**
 * Degrees clockwise from the top. **An off-ladder value takes `0°`**, which is a sector
 * *boundary* and therefore no rung's centre — so no off-ladder needle ever coincides with a
 * rung, which is what stops the dial claiming a reading it does not have. §5.4a's own treatment
 * carries the rest: `offline`'s bright ring, `empty`'s dashed one.
 */
export function needleAngle(signal: ConditionSignal): number {
  const start = sectorFromDeg(signal);
  if (start === null) return 0;
  return start + ROSE_SECTOR_DEG / 2;
}

/**
 * Where a rung's 72° sector **starts**, in degrees clockwise from the top: `position × 72`.
 * `null` off the ladder, because `offline` and `empty` own no sector and light none (§53.3).
 *
 * `needleAngle` is this plus half a sector, so the needle and the lit sector cannot disagree
 * about which rung a value is on.
 */
export function sectorFromDeg(signal: ConditionSignal): number | null {
  const position = LADDER_POSITION[signal];
  return position === null ? null : position * ROSE_SECTOR_DEG;
}

export type Divergence = 'IN STEP' | 'LIT BUT DUSTY' | 'CLEAN BUT DARK';

/**
 * A three-way comparison of the two values' **positions on §5.4's ladder**.
 *
 * `null` when the material clock was never computed — §33.7 draws no inner needle and no
 * divergence line for that, never a needle at zero — and `null` when either value is off the
 * ladder, because there is no distance between a rung and something that is not on the scale.
 *
 * **The prototype's percentage-distance test is superseded.** It read
 * `Math.abs(glowPct - matPct) < 12 ? 'IN STEP' : …`; a 12-point window over a percentage is a
 * sixth threshold nothing else in the product carries, and it would report two adjacent rungs as
 * the same reading.
 */
export function divergence(
  signal: ConditionSignal,
  material: ConditionSignal | null,
): Divergence | null {
  if (material === null) return null;
  const lit = LADDER_POSITION[signal];
  const clean = LADDER_POSITION[material];
  if (lit === null || clean === null) return null;
  if (lit === clean) return 'IN STEP';
  // A lower position is warmer. Touched recently but not committed to reads LIT BUT DUSTY;
  // committed to but never opened reads CLEAN BUT DARK.
  return lit < clean ? 'LIT BUT DUSTY' : 'CLEAN BUT DARK';
}
