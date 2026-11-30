/**
 * §53.5 — the damage bar draws `litCounts` by layer with no total, and draws its empty state only
 * where the head's own *nothing open* gate holds.
 */
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import type { DebtItem, HealthBasis } from '../../../generated/protocol';
import { DECAY_LAYER_ORDER } from '../../decay/layers';
import { litCounts } from '../../decay/lit';
import { DAY, NOW } from '../testFixtures';
import { nothingOpen, openLine } from './checkForms';
import { DamageBar, NO_DAMAGE } from './DamageBar';
import { SHOWN_ONLY_NOTE } from './DebtList';

afterEach(cleanup);

function item(over: Partial<DebtItem>): DebtItem {
  return {
    source: 'todo_marker',
    fingerprint: '',
    state: 'open',
    scoring: 'scored',
    layer: 'dust',
    pathDisplay: null,
    line: null,
    column: null,
    salientText: null,
    firstSeenAt: NOW - 30 * DAY,
    lastSeenAt: NOW - 60,
    basis: 'head',
    advisory: null,
    ...over,
  };
}

function basisOf(ran: number, unknown: number): HealthBasis {
  return {
    ran,
    eligible: ran + unknown,
    unknown,
    off: 0,
    notApplicable: 0,
    observedAt: NOW - 10,
  };
}

/** Every text node, `title` and `aria-label` under `root`, as one list of strings. */
function everyReading(root: Element): string[] {
  const out: string[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    out.push(node.textContent ?? '');
  }
  for (const element of [root, ...root.querySelectorAll('*')]) {
    for (const name of ['title', 'aria-label']) {
      const value = element.getAttribute(name);
      if (value !== null) out.push(value);
    }
  }
  return out;
}

describe('§53.5 the damage bar is litCounts', () => {
  // dust 1; rust 2 (one shown only); overgrowth 4 (one shown only); two unverified items, one in
  // a layer nothing else lights. Open items sum to 7, which no layer count and no scoredOpen is.
  const DEBT: readonly DebtItem[] = [
    item({ layer: 'dust' }),
    item({ layer: 'dust', state: 'unverified' }),
    item({ layer: 'cracks', state: 'unverified' }),
    item({ layer: 'rust' }),
    item({ layer: 'rust', scoring: 'shown_only' }),
    item({ layer: 'overgrowth' }),
    item({ layer: 'overgrowth' }),
    item({ layer: 'overgrowth' }),
    item({ layer: 'overgrowth', scoring: 'shown_only' }),
  ];
  const SCORED = 5;
  const SUM = 7;

  it('ac_p4_53_8 draws one segment per lit layer in layer order, sized by its count, and no total', () => {
    const { container } = render(
      <DamageBar debt={DEBT} scoredOpen={SCORED} basis={basisOf(4, 0)} />,
    );
    const lit = litCounts(DEBT);
    const expected = DECAY_LAYER_ORDER.flatMap((layer) => {
      const count = lit.get(layer);
      return count === undefined ? [] : [[layer, count] as const];
    });
    expect(expected).toEqual([
      ['dust', 1],
      ['rust', 2],
      ['overgrowth', 4],
    ]);
    const counts = expected.map(([, count]) => count);
    expect(counts).not.toContain(SUM);
    expect(SCORED).not.toBe(SUM);

    const segments = [...container.querySelectorAll<HTMLElement>('.cp-damage-seg')];
    expect(
      segments.map((seg) => [seg.getAttribute('data-layer'), Number(seg.style.flexGrow)]),
    ).toEqual(expected);
    for (const seg of segments) expect(seg.getAttribute('aria-hidden')).toBe('true');

    const legend = [...container.querySelectorAll<HTMLElement>('.cp-damage-legend-entry')];
    expect(legend.map((entry) => entry.getAttribute('data-layer'))).toEqual(
      expected.map(([layer]) => layer),
    );
    const noted = legend
      .filter((entry) => entry.textContent.includes(SHOWN_ONLY_NOTE))
      .map((entry) => entry.getAttribute('data-layer'));
    expect(noted).toEqual(['rust', 'overgrowth']);
    for (const [i, [, count]] of expected.entries()) {
      expect(legend[i]?.textContent ?? '').toMatch(
        new RegExp(`(^|\\D)${String(count)}(\\D|$)`, 'u'),
      );
    }

    const readings = everyReading(container);
    // eslint-disable-next-line no-console
    console.log(`AC-P4-53-8 read ${String(readings.length)} string(s) for the sum ${String(SUM)}`);
    expect(readings.length).toBeGreaterThan(0);
    const total = new RegExp(`(^|\\D)${String(SUM)}(\\D|$)`, 'u');
    expect(readings.filter((text) => total.test(text))).toEqual([]);
  });
});

describe('§53.5 NO DAMAGE only under the shared gate', () => {
  interface Row {
    readonly name: string;
    readonly scoredOpen: number | null;
    readonly basis: HealthBasis | null;
    readonly debt: readonly DebtItem[];
    /** What this row must draw: the empty block, the bar, or nothing at all. */
    readonly draws: 'block' | 'bar' | 'nothing';
  }
  const ROWS: readonly Row[] = [
    {
      name: 'every check ran and nothing is open',
      scoredOpen: 0,
      basis: basisOf(3, 0),
      debt: [],
      draws: 'block',
    },
    { name: 'no check ran', scoredOpen: 0, basis: basisOf(0, 0), debt: [], draws: 'nothing' },
    { name: 'a check is unknown', scoredOpen: 0, basis: basisOf(2, 1), debt: [], draws: 'nothing' },
    {
      name: 'a lone unverified item',
      scoredOpen: 0,
      basis: basisOf(3, 0),
      debt: [item({ state: 'unverified' })],
      draws: 'nothing',
    },
    { name: 'no basis', scoredOpen: 0, basis: null, debt: [], draws: 'nothing' },
    { name: 'no open count', scoredOpen: null, basis: basisOf(3, 0), debt: [], draws: 'nothing' },
    {
      name: 'one scored item open',
      scoredOpen: 1,
      basis: basisOf(3, 0),
      debt: [item({})],
      draws: 'bar',
    },
    {
      name: 'only a shown-only item open',
      scoredOpen: 0,
      basis: basisOf(3, 0),
      debt: [item({ scoring: 'shown_only' })],
      draws: 'bar',
    },
  ];

  it('ac_p4_53_9 draws the block exactly when nothing is lit, nothing is unverified and nothingOpen holds', () => {
    // eslint-disable-next-line no-console
    console.log(`AC-P4-53-9 rows: ${String(ROWS.length)}`);
    for (const row of ROWS) {
      cleanup();
      const { container } = render(
        <DamageBar debt={row.debt} scoredOpen={row.scoredOpen} basis={row.basis} />,
      );
      const gate = nothingOpen(row.scoredOpen, row.basis);
      const predicate =
        litCounts(row.debt).size === 0 &&
        !row.debt.some((entry) => entry.state === 'unverified') &&
        gate;
      expect(predicate, row.name).toBe(row.draws === 'block');
      expect(openLine(row.scoredOpen, row.basis) === 'nothing open', row.name).toBe(gate);

      const block = container.querySelectorAll('.cp-damage-absent');
      const segments = container.querySelectorAll('.cp-damage-seg');
      expect(block.length, row.name).toBe(row.draws === 'block' ? 1 : 0);
      expect(segments.length > 0, row.name).toBe(row.draws === 'bar');
      if (row.draws === 'block') expect(block[0]?.textContent, row.name).toBe(NO_DAMAGE);
      if (row.draws === 'nothing') expect(container.childElementCount, row.name).toBe(0);
    }
  });
});
