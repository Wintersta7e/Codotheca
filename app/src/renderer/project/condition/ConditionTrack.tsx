/**
 * §53.4's condition track: the ladder's five rungs as a strip beside the dial, `NOW` on the
 * stored band's rung and, when the core projects a colder one, a ghost on that rung labelled
 * with the wire's horizon.
 *
 * | Input | Draws |
 * |---|---|
 * | signal NULL | nothing (the panel itself is absent) |
 * | `offline`, `empty`, `isReference` or `isArchived` | no track: no rung, no `NOW` |
 * | on the ladder, projection NULL | strip + `NOW` |
 * | projection strictly colder than `NOW` | strip + `NOW` + ghost |
 * | projection equal to (or warmer than) `NOW` | strip + `NOW` |
 *
 * **Static, and no sentence.** The ghost is a label, never a projection sentence (GA12); its
 * horizon is read from `projection.horizonDays`, never written here. A projection warmer than
 * `NOW` is possible only when the row was refreshed after the detail was read, and it is never
 * drawn: the ghost only ever points down the ladder.
 */
import type { ReactElement } from 'react';
import type { ConditionProjection, ConditionSignal } from '../../../generated/protocol';
import { CONDITION_COPY } from './copy';
import { LADDER_POSITION, RUNGS } from './dial';

export interface ConditionTrackProps {
  /** The stored band, `row.conditionSignal`; `NOW` marks its rung. */
  readonly signal: ConditionSignal | null;
  readonly isReference: boolean;
  readonly isArchived: boolean;
  /** `ProjectDetail.conditionProjection`: the band the core reads at its horizon, or `null`. */
  readonly projection: ConditionProjection | null;
}

export function ConditionTrack(props: ConditionTrackProps): ReactElement | null {
  const { signal, projection } = props;
  if (signal === null || props.isReference || props.isArchived) return null;
  const now = LADDER_POSITION[signal];
  // Off the ladder: an override is not a rung, and neither is a reading nobody could take.
  if (now === null) return null;
  const ghost =
    projection !== null && (LADDER_POSITION[projection.signal] ?? now) > now ? projection : null;

  return (
    <div className="cp-track" data-testid="cp-track">
      <h4 className="cp-track-title">{CONDITION_COPY.trackTitle}</h4>
      <ol className="cp-track-rungs">
        {RUNGS.map((rung) => (
          <li key={rung} className="cp-track-rung" data-rung={rung}>
            <span className="cp-track-word">{rung}</span>
            {rung === signal ? (
              <span className="cp-track-mark" data-mark="now">
                {CONDITION_COPY.now}
              </span>
            ) : null}
            {ghost !== null && rung === ghost.signal ? (
              <span
                className="cp-track-mark"
                data-mark="ghost"
                role="img"
                aria-label={CONDITION_COPY.ghostName(ghost.horizonDays, ghost.signal)}
              >
                {CONDITION_COPY.horizon(ghost.horizonDays)}
              </span>
            ) : null}
          </li>
        ))}
      </ol>
    </div>
  );
}
