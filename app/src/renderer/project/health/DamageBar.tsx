/**
 * §53.5 — where the open damage sits, by layer: the hero's own `litCounts`, drawn flat under the
 * reading's head.
 *
 * **No total, anywhere** — no sum in a text node, a `title` or an accessible name. The bar counts
 * `shown_only` items and the head's `scoredOpen` does not, so a drawn total would contradict the
 * head. Each segment's share is its layer's count and the legend names each count; nothing adds
 * them up.
 *
 * **Unknown is never drawn as zero.** An empty bar is drawn only as the `NO DAMAGE` block, and only
 * when `nothingOpen` holds and no item is `unverified`. Every other empty case draws nothing at
 * all, and the head's basis line says what was not seen.
 *
 * Static (§53.6): a closed item's segment simply disappears on the next re-fetch.
 */
import type { ReactElement } from 'react';

import type { DebtItem, DecayLayer, HealthBasis } from '../../../generated/protocol';
import { DECAY_LAYER_ORDER } from '../../decay/layers';
import { litCounts } from '../../decay/lit';
import { nothingOpen } from './checkForms';
import { SHOWN_ONLY_NOTE } from './DebtList';
import { LAYER_LABELS } from './labels';

// ‹COPY› interim — the user's words replace this before v1.0.0
export const DAMAGE_TITLE = '‹COPY: draft WHERE THE DAMAGE IS›';

// ‹COPY› interim — the user's words replace this before v1.0.0. §30.4's word ban binds them.
export const NO_DAMAGE = '‹COPY: draft NO DAMAGE; the §30.4 word ban binds›';

/** One legend entry's layer word and its count; `LAYER_LABELS` owns the word. */
export function damageLegend(layer: DecayLayer, n: number): string {
  // ‹COPY› interim — the user's words replace this before v1.0.0
  return `‹COPY: layer word and count; draft ${LAYER_LABELS[layer]} ×${String(n)}›`;
}

/** The clause naming how many of a layer's open items are shown and not counted. */
export function shownOnlyClause(k: number): string {
  // ‹COPY› interim — the user's words replace this before v1.0.0
  return `‹COPY: draft · ${String(k)} ${SHOWN_ONLY_NOTE}›`;
}

export interface DamageBarProps {
  readonly debt: readonly DebtItem[];
  readonly scoredOpen: number | null;
  readonly basis: HealthBasis | null;
}

/** Open `shown_only` items per layer, for the legend's clause. */
function shownOnlyCounts(debt: readonly DebtItem[]): ReadonlyMap<DecayLayer, number> {
  const counts = new Map<DecayLayer, number>();
  for (const entry of debt) {
    if (entry.state !== 'open' || entry.scoring !== 'shown_only') continue;
    counts.set(entry.layer, (counts.get(entry.layer) ?? 0) + 1);
  }
  return counts;
}

export function DamageBar({ debt, scoredOpen, basis }: DamageBarProps): ReactElement | null {
  const lit = litCounts(debt);
  if (lit.size === 0) {
    const anyUnverified = debt.some((entry) => entry.state === 'unverified');
    if (anyUnverified || !nothingOpen(scoredOpen, basis)) return null;
    return (
      <div className="cp-damage" data-testid="cp-damage">
        <p className="cp-damage-title">{DAMAGE_TITLE}</p>
        <p className="cp-damage-absent">{NO_DAMAGE}</p>
      </div>
    );
  }

  const shownOnly = shownOnlyCounts(debt);
  const layers = DECAY_LAYER_ORDER.flatMap((layer) => {
    const count = lit.get(layer);
    return count === undefined ? [] : [{ layer, count, shown: shownOnly.get(layer) ?? 0 }];
  });
  return (
    <div className="cp-damage" data-testid="cp-damage">
      <p className="cp-damage-title">{DAMAGE_TITLE}</p>
      <div className="cp-damage-bar">
        {layers.map(({ layer, count }) => (
          <span
            key={layer}
            className="cp-damage-seg"
            data-layer={layer}
            aria-hidden="true"
            style={{ flexGrow: count }}
          />
        ))}
      </div>
      <ul className="cp-damage-legend">
        {layers.map(({ layer, count, shown }) => (
          <li key={layer} className="cp-damage-legend-entry" data-layer={layer}>
            <span className="cp-damage-legend-count">{damageLegend(layer, count)}</span>
            {shown === 0 ? null : (
              <span className="cp-damage-legend-shown">{shownOnlyClause(shown)}</span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
