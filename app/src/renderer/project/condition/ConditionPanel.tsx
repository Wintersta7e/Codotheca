/**
 * §33.7's `CONDITION` panel, rebuilt by §53.3: a 176px dial of two rings, each with its needle;
 * in its centre the 6px dot, the visible band word and the divergence line; under it a legend of
 * one row per drawn ring, its label and its clock's age. Beside the dial, §53.4's condition track
 * (`ConditionTrack`).
 *
 * | Ring and needle | Value | Fill |
 * |---|---|---|
 * | outer | `condition_signal` — the interaction clock | §5.4a's row for that value |
 * | inner | `condition_material` — the commit clock | §5.4a's row for that value |
 *
 * **Each ring lights only its own rung's 72° sector** — none for an off-ladder value, and none
 * under the `is_reference` or `is_archived` override, because an override is not a rung.
 *
 * **Both fills come from `conditionDot`**, §5.4a's one owner in code, which already answers all
 * seven variants plus the `is_reference` and `is_archived` overrides. §33 restates no fill, no
 * ring and no day edge, and the design's band vocabulary (`warm`, `cooling`) stays forbidden —
 * criterion 58, unchanged.
 *
 * **`condition_material IS NULL` draws no inner ring, no inner needle and no divergence line**,
 * never a needle at zero. That is the unknown-as-zero invariant at the one site phase 3 makes
 * expressible.
 *
 * It mounts in `OVERVIEW`, not in `HEALTH`: §30.7 mounts that tab only when the reading is
 * `frozen` or `live`, and these two clocks are phase-1 derived facts that every project has
 * whether or not a health reading exists. Putting a computed fact behind an unrelated predicate
 * would hide it.
 */
import type { CSSProperties, ReactElement } from 'react';
import type { ConditionProjection, ConditionSignal } from '../../../generated/protocol';
import { conditionDotName } from '../../a11y/names';
import { DOT_SIZE_PX, conditionDot, type ConditionDot } from '../../derive/condition';
import { formatAge } from '../../derive/observation';
import { CONDITION_COPY } from './copy';
import { ConditionTrack } from './ConditionTrack';
import { LADDER_POSITION, RUNGS, divergence, needleAngle, sectorFromDeg } from './dial';

export interface ConditionPanelProps {
  /**
   * The interaction clock. `null` — never indexed — draws no panel at all; §11.1's badge
   * carries the state.
   */
  readonly signal: ConditionSignal | null;
  /** The commit clock. `null` is **never computed** and draws no inner needle. */
  readonly material: ConditionSignal | null;
  readonly isReference: boolean;
  readonly isArchived: boolean;
  /** The interaction clock's timestamp (seconds); `null` puts the band word in its legend row. */
  readonly lastInteractionAt: number | null;
  /** The commit clock's timestamp (seconds); `null` puts the band word in its legend row. */
  readonly lastCommitAt: number | null;
  /** The read instant, in seconds, the legend's ages are measured from. */
  readonly now: number;
  /** `ProjectDetail.conditionProjection`: the track's ghost, or `null` for none (§53.4). */
  readonly projection: ConditionProjection | null;
}

function needleStyle(signal: ConditionSignal, dot: ConditionDot): CSSProperties {
  return {
    transform: `rotate(${String(needleAngle(signal))}deg)`,
    // A `var()` is not a colour to jsdom's parser and an assignment to `backgroundColor` is
    // dropped, so the fill goes on as a custom property the stylesheet reads. The value is
    // `conditionDot`'s and is never restated here.
    '--cdt-needle-fill': dot.fill ?? 'transparent',
    '--cdt-needle-ring': dot.ring ?? 'none',
  } as CSSProperties;
}

interface RingProps {
  readonly which: 'signal' | 'material';
  readonly value: ConditionSignal;
  readonly dot: ConditionDot | null;
  /** `is_reference` or `is_archived`: the dot is the override's, so no rung is lit. */
  readonly overridden: boolean;
}

/**
 * One ring of five sectors. At most one is lit — the value's own rung, in `conditionDot`'s fill.
 * An off-ladder ring carries `conditionDot`'s ring (§5.4a's bright or dashed treatment) instead.
 */
function Ring({ which, value, dot, overridden }: RingProps): ReactElement {
  const ring = dot?.ring ?? null;
  return (
    <span
      className="cp-ring"
      data-ring={which}
      style={ring === null ? undefined : ({ '--cdt-ring-border': ring } as CSSProperties)}
    >
      {RUNGS.map((rung) => {
        const fill = overridden || rung !== value ? null : (dot?.fill ?? null);
        return (
          <span
            key={rung}
            className="cp-ring-sector"
            data-position={String(LADDER_POSITION[rung])}
            data-lit={fill === null ? undefined : 'true'}
            style={
              {
                '--cdt-sector-from': `${String(sectorFromDeg(rung))}deg`,
                ...(fill === null ? {} : { '--cdt-sector-fill': fill }),
              } as CSSProperties
            }
          />
        );
      })}
    </span>
  );
}

interface LegendRowProps {
  readonly which: 'signal' | 'material';
  readonly value: ConditionSignal;
  readonly clock: number | null;
  readonly now: number;
}

/**
 * `label · age`. A NULL clock carries the ring's band word in place of the age — **never `0d`**,
 * which would claim a clock read at this instant.
 */
function LegendRow({ which, value, clock, now }: LegendRowProps): ReactElement {
  const reading = clock === null ? value : formatAge(now - clock);
  return (
    <li className="cp-condition-legend-row" data-ring={which}>
      {`${CONDITION_COPY[which]} · ${reading}`}
    </li>
  );
}

export function ConditionPanel(props: ConditionPanelProps): ReactElement | null {
  const { signal } = props;
  // §53.3: no band, no panel — decided before anything is computed, because `conditionDot`
  // rings a Reference project even with no band and would otherwise draw an empty dial.
  if (signal === null) return null;
  const overrides = { isReference: props.isReference, isArchived: props.isArchived };
  const outer = conditionDot({ signal, ...overrides });
  const inner =
    props.material === null ? null : conditionDot({ signal: props.material, ...overrides });
  const reading = divergence(signal, props.material);
  const overridden = props.isReference || props.isArchived;
  const size = DOT_SIZE_PX.conditionLine;

  return (
    <section className="cp-condition" data-testid="cp-condition" aria-label="Condition">
      <h3 className="cp-condition-title">CONDITION</h3>
      <div className="cp-condition-body">
        <div className="cp-condition-rose">
          <span className="cp-condition-dial" aria-hidden="true">
            <Ring which="signal" value={signal} dot={outer} overridden={overridden} />
            {props.material === null ? null : (
              <Ring which="material" value={props.material} dot={inner} overridden={overridden} />
            )}
            {outer === null ? null : (
              <span className="cp-needle" data-needle="signal" style={needleStyle(signal, outer)} />
            )}
            {props.material === null || inner === null ? null : (
              <span
                className="cp-needle"
                data-needle="material"
                style={needleStyle(props.material, inner)}
              />
            )}
          </span>
          <p className="cp-condition-line">
            <span
              className="cp-condition-dot"
              data-dot-surface="conditionLine"
              aria-hidden="true"
              style={
                {
                  width: `${String(size)}px`,
                  height: `${String(size)}px`,
                  '--cdt-dot-fill': outer?.fill ?? 'transparent',
                  '--cdt-dot-ring': outer?.ring ?? 'none',
                } as CSSProperties
              }
            />
            {/* §53.3: the slug is shown, uppercased by the stylesheet alone, and hidden from
            assistive technology so the word is exposed once. */}
            <span className="cp-condition-word" aria-hidden="true">
              {signal}
            </span>
            {/* §11.7: the mark is decoration; the name is the accessible half, and it is
            `conditionDotName`'s — a second spelling here would be a second vocabulary. */}
            <span className="cdt-visually-hidden">{conditionDotName(signal)}</span>
            {reading === null ? null : (
              <span className="cp-condition-divergence" data-testid="cp-condition-divergence">
                {reading}
              </span>
            )}
          </p>
        </div>
        {/* §53.4: beside the dial. It draws only for a ladder band, which always carries a clock,
        so the legend's SIGNAL row ages what the ghost was computed against. */}
        <ConditionTrack
          signal={signal}
          isReference={props.isReference}
          isArchived={props.isArchived}
          projection={props.projection}
        />
      </div>
      <ul className="cp-condition-legend">
        <LegendRow which="signal" value={signal} clock={props.lastInteractionAt} now={props.now} />
        {props.material === null ? null : (
          <LegendRow
            which="material"
            value={props.material}
            clock={props.lastCommitAt}
            now={props.now}
          />
        )}
      </ul>
    </section>
  );
}
