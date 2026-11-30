import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { ConditionProjection, ConditionSignal } from '../../../generated/protocol';
import { conditionDot, DOT_SIZE_PX } from '../../derive/condition';
import { formatAge } from '../../derive/observation';
import { ConditionPanel } from './ConditionPanel';
import { CONDITION_COPY } from './copy';
import { LADDER_POSITION, needleAngle } from './dial';

afterEach(cleanup);

const ALL: readonly ConditionSignal[] = [
  'live',
  'idle',
  'dormant',
  'neglected',
  'abandoned',
  'offline',
  'empty',
];

/** The read instant, in seconds; each clock defaults to a few days before it. */
const NOW = 1_800_000_000;
const DAY = 86_400;

function draw(
  signal: ConditionSignal | null,
  material: ConditionSignal | null,
  over: {
    isReference?: boolean;
    isArchived?: boolean;
    lastInteractionAt?: number | null;
    lastCommitAt?: number | null;
    projection?: ConditionProjection | null;
  } = {},
): HTMLElement {
  const { container } = render(
    <ConditionPanel
      signal={signal}
      material={material}
      isReference={over.isReference ?? false}
      isArchived={over.isArchived ?? false}
      lastInteractionAt={
        over.lastInteractionAt === undefined ? NOW - 3 * DAY : over.lastInteractionAt
      }
      lastCommitAt={over.lastCommitAt === undefined ? NOW - 40 * DAY : over.lastCommitAt}
      now={NOW}
      projection={over.projection ?? null}
    />,
  );
  return container;
}

function needle(container: HTMLElement, which: 'signal' | 'material'): HTMLElement | null {
  return container.querySelector<HTMLElement>(`.cp-needle[data-needle="${which}"]`);
}

/**
 * **`AC-P3-33-11`** — the two clocks, side by side.
 *
 * The fills are read back off `conditionDot` rather than compared to hexes written here. **A
 * second copy of §5.4a's table is the defect criterion 58 exists to catch**, so this file states
 * no colour of its own.
 */
describe('the CONDITION panel', () => {
  it('ac_p3_33_11 draws both needles from §5.4as one owner, at their ladder angles', () => {
    const container = draw('live', 'neglected');
    const outer = needle(container, 'signal');
    const inner = needle(container, 'material');
    expect(outer).not.toBeNull();
    expect(inner).not.toBeNull();
    expect(outer?.style.transform).toBe(`rotate(${String(needleAngle('live'))}deg)`);
    expect(inner?.style.transform).toBe(`rotate(${String(needleAngle('neglected'))}deg)`);
  });

  it('emits no fill or ring §5.4as table does not contain, over every variant', () => {
    let checked = 0;
    for (const signal of ALL) {
      const container = draw(signal, signal);
      const expected = conditionDot({ signal, isReference: false, isArchived: false });
      const outer = needle(container, 'signal');
      expect(outer?.style.getPropertyValue('--cdt-needle-fill')).toBe(
        expected?.fill ?? 'transparent',
      );
      expect(outer?.style.getPropertyValue('--cdt-needle-ring')).toBe(expected?.ring ?? 'none');
      checked += 1;
      cleanup();
    }
    expect(checked).toBe(ALL.length);
  });

  it('honours the two overrides §5.4a evaluates before the band', () => {
    const reference = draw('live', 'live', { isReference: true });
    const expected = conditionDot({ signal: 'live', isReference: true, isArchived: false });
    expect(needle(reference, 'signal')?.style.getPropertyValue('--cdt-needle-ring')).toBe(
      expected?.ring ?? 'none',
    );
  });

  it('draws NO inner needle and NO divergence line when the material clock is NULL', () => {
    // Assert the emptiness of the node, not the absence of a digit: a needle at angle 0 with no
    // fill would pass a digits-only check.
    const container = draw('live', null);
    expect(needle(container, 'signal')).not.toBeNull();
    expect(needle(container, 'material')).toBeNull();
    expect(container.querySelectorAll('.cp-needle').length).toBe(1);
    expect(container.querySelector('[data-testid="cp-condition-divergence"]')).toBeNull();
  });

  it('draws the needles and no divergence line when either value is off the ladder', () => {
    for (const pair of [
      ['offline', 'live'],
      ['live', 'empty'],
      ['empty', 'offline'],
    ] as const) {
      const container = draw(pair[0], pair[1]);
      expect(container.querySelectorAll('.cp-needle').length).toBe(2);
      expect(container.querySelector('[data-testid="cp-condition-divergence"]')).toBeNull();
      cleanup();
    }
  });

  it('reads the three divergences and nothing else', () => {
    const read = (s: ConditionSignal, m: ConditionSignal): string | undefined =>
      draw(s, m).querySelector('[data-testid="cp-condition-divergence"]')?.textContent ?? undefined;
    expect(read('idle', 'idle')).toBe('IN STEP');
    cleanup();
    expect(read('live', 'abandoned')).toBe('LIT BUT DUSTY');
    cleanup();
    expect(read('abandoned', 'live')).toBe('CLEAN BUT DARK');
  });

  it('draws the condition line at §5.4as deferred 6px, and it is a surface of its own', () => {
    const container = draw('idle', 'idle');
    const dot = container.querySelector<HTMLElement>('.cp-condition-dot');
    expect(dot).not.toBeNull();
    expect(dot?.getAttribute('data-dot-surface')).toBe('conditionLine');
    expect(dot?.style.width).toBe(`${String(DOT_SIZE_PX.conditionLine)}px`);
    expect(dot?.style.height).toBe(`${String(DOT_SIZE_PX.conditionLine)}px`);
    expect(DOT_SIZE_PX.conditionLine).toBe(6);
    // The identity line's dot is a different row of the same table and keeps its own size.
    expect(DOT_SIZE_PX.projectPage).toBe(9);
  });

  it('names the mark through the one accessible-name owner and carries no band vocabulary', () => {
    const container = draw('dormant', 'dormant');
    expect(container.querySelector('.cdt-visually-hidden')?.textContent).toBe('Condition: dormant');
    // Criterion 58, unchanged: the design's band vocabulary is forbidden everywhere.
    const html = container.innerHTML.toLowerCase();
    expect(html).not.toContain('warm');
    expect(html).not.toContain('cooling');
  });

  it('ac_p4_53_6 lights each ring its own rung, and none off the ladder or under an override', () => {
    const lit = (container: HTMLElement, which: 'signal' | 'material'): HTMLElement[] => [
      ...container.querySelectorAll<HTMLElement>(
        `.cp-ring[data-ring="${which}"] .cp-ring-sector[data-lit="true"]`,
      ),
    ];
    const ring = (container: HTMLElement, which: 'signal' | 'material'): Element | null =>
      container.querySelector(`.cp-ring[data-ring="${which}"]`);
    const divergenceLine = '[data-testid="cp-condition-divergence"]';

    // Material never computed: the inner ring is absent, not unlit, and nothing diverges.
    const alone = draw('dormant', null);
    expect(ring(alone, 'signal')).not.toBeNull();
    expect(ring(alone, 'material')).toBeNull();
    expect(alone.querySelector(divergenceLine)).toBeNull();
    cleanup();

    // Both on the ladder: one lit sector per ring, at the value's rung, in conditionDot's fill.
    const ladder = ALL.filter((s) => LADDER_POSITION[s] !== null);
    let pairs = 0;
    for (const signal of ladder) {
      for (const material of ladder) {
        const container = draw(signal, material);
        for (const [which, value] of [
          ['signal', signal],
          ['material', material],
        ] as const) {
          expect(ring(container, which)?.querySelectorAll('.cp-ring-sector').length).toBe(5);
          const sectors = lit(container, which);
          expect(sectors.length).toBe(1);
          expect(sectors[0]?.getAttribute('data-position')).toBe(String(LADDER_POSITION[value]));
          const expected = conditionDot({ signal: value, isReference: false, isArchived: false });
          expect(sectors[0]?.style.getPropertyValue('--cdt-sector-fill')).toBe(expected?.fill);
        }
        pairs += 1;
        cleanup();
      }
    }
    expect(pairs).toBe(25);

    // Off the ladder on either ring: that ring lights nothing, carries §5.4a's ring, no divergence.
    for (const [signal, material] of [
      ['offline', 'live'],
      ['live', 'empty'],
      ['empty', 'offline'],
    ] as const) {
      const container = draw(signal, material);
      for (const [which, value] of [
        ['signal', signal],
        ['material', material],
      ] as const) {
        const onLadder = LADDER_POSITION[value] !== null;
        expect(lit(container, which).length).toBe(onLadder ? 1 : 0);
        if (!onLadder) {
          const expected = conditionDot({ signal: value, isReference: false, isArchived: false });
          const el = ring(container, which) as HTMLElement | null;
          expect(el?.style.getPropertyValue('--cdt-ring-border')).toBe(expected?.ring);
        }
      }
      expect(container.querySelector(divergenceLine)).toBeNull();
      cleanup();
    }

    // An override is not a rung: neither ring lights a sector.
    for (const over of [{ isReference: true }, { isArchived: true }]) {
      const container = draw('live', 'idle', over);
      expect(ring(container, 'material')).not.toBeNull();
      expect(lit(container, 'signal').length).toBe(0);
      expect(lit(container, 'material').length).toBe(0);
      cleanup();
    }
  });

  it('ac_p4_53_6 shows the band word in the centre and each drawn clock in the legend by age', () => {
    const rows = (container: HTMLElement): HTMLElement[] => [
      ...container.querySelectorAll<HTMLElement>('.cp-condition-legend-row'),
    ];
    // Every text node carrying the word, outside an aria-hidden subtree: what a reader announces.
    const announced = (container: HTMLElement, word: string): Element[] => {
      const found: Element[] = [];
      const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        const parent = node.parentElement;
        if (parent === null || !(node.textContent ?? '').includes(word)) continue;
        if (parent.closest('[aria-hidden="true"]') === null) found.push(parent);
      }
      return found;
    };

    const ladder = ALL.filter((s) => s !== 'offline' && s !== 'empty');
    expect(ladder.length).toBe(5);
    for (const signal of ladder) {
      const container = draw(signal, signal);
      const word = container.querySelector<HTMLElement>('.cp-condition-word');
      expect(word?.textContent).toBe(signal);
      expect(word?.getAttribute('aria-hidden')).toBe('true');
      const hidden = container.querySelector('.cdt-visually-hidden');
      expect(hidden?.textContent).toBe(`Condition: ${signal}`);
      // In the dial. The track beside it labels every rung with its slug, which it must announce.
      const rose = container.querySelector<HTMLElement>('.cp-condition-rose');
      expect(rose).not.toBeNull();
      expect(announced(rose ?? container, signal)).toEqual([hidden]);
      cleanup();
    }

    // Material never computed: one legend row, the interaction clock's.
    const alone = rows(draw('idle', null));
    expect(alone.length).toBe(1);
    expect(alone[0]?.getAttribute('data-ring')).toBe('signal');
    cleanup();

    // Both clocks: two rows, SIGNAL then MATERIAL, each aged from the read instant.
    const both = rows(
      draw('idle', 'neglected', { lastInteractionAt: NOW - 3 * DAY, lastCommitAt: NOW - 40 * DAY }),
    );
    expect(both.map((row) => row.textContent)).toEqual([
      `${CONDITION_COPY.signal} · ${formatAge(3 * DAY)}`,
      `${CONDITION_COPY.material} · ${formatAge(40 * DAY)}`,
    ]);
    cleanup();

    // A NULL clock: that row carries its ring's band word, never a zero age.
    for (const [over, which, word] of [
      [{ lastInteractionAt: null }, 'signal', 'idle'],
      [{ lastCommitAt: null }, 'material', 'neglected'],
    ] as const) {
      const container = draw('idle', 'neglected', over);
      const row = container.querySelector(`.cp-condition-legend-row[data-ring="${which}"]`);
      expect(row?.textContent).toBe(`${CONDITION_COPY[which]} · ${word}`);
      expect(row?.textContent).not.toMatch(/\b0\s*d\b/);
      cleanup();
    }
  });

  it('ac_p4_53_5 draws no panel for a NULL band, with and without isReference', () => {
    // §53.3: no band, no panel; the NOT INDEXED badge carries the state. `conditionDot` rings a
    // Reference project even with no band, so the early return must not lean on it.
    for (const isReference of [false, true]) {
      const container = draw(null, null, { isReference });
      expect(container.querySelector('[data-testid="cp-condition"]')).toBeNull();
      expect(container.querySelector('.cp-condition-rose')).toBeNull();
      expect(container.innerHTML).toBe('');
      cleanup();
    }
  });
});
