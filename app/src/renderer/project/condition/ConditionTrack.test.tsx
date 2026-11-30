import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { ConditionProjection, ConditionSignal } from '../../../generated/protocol';
import { formatAge } from '../../derive/observation';
import { ConditionPanel } from './ConditionPanel';
import { ConditionTrack } from './ConditionTrack';
import { CONDITION_COPY } from './copy';
import { LADDER_POSITION, RUNGS } from './dial';

afterEach(cleanup);

const HORIZON = 90;
const NOW = 1_800_000_000;
const DAY = 86_400;

function track(
  signal: ConditionSignal | null,
  projected: ConditionSignal | null,
  over: { isReference?: boolean; isArchived?: boolean } = {},
): HTMLElement {
  const projection: ConditionProjection | null =
    projected === null ? null : { horizonDays: HORIZON, signal: projected };
  const { container } = render(
    <ConditionTrack
      signal={signal}
      isReference={over.isReference ?? false}
      isArchived={over.isArchived ?? false}
      projection={projection}
    />,
  );
  return container;
}

function marks(container: HTMLElement, mark: 'now' | 'ghost'): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>(`.cp-track-mark[data-mark="${mark}"]`)];
}

function rungOf(element: HTMLElement | undefined): string | null {
  return element?.closest('.cp-track-rung')?.getAttribute('data-rung') ?? null;
}

/** Every non-empty text node under `container`, in document order. */
function texts(container: HTMLElement): string[] {
  const found: string[] = [];
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = node.textContent ?? '';
    if (text.trim() !== '') found.push(text);
  }
  return found;
}

describe('the condition track', () => {
  it('ac_p4_53_7 draws each row of the track table and never a sentence', () => {
    // No track: off the ladder, or under an override — no rung and no NOW.
    for (const [signal, over] of [
      ['offline', {}],
      ['empty', {}],
      ['live', { isReference: true }],
      ['live', { isArchived: true }],
      [null, {}],
    ] as const) {
      const container = track(signal, 'abandoned', over);
      expect(container.querySelector('[data-testid="cp-track"]')).toBeNull();
      expect(container.querySelector('.cp-track-rung')).toBeNull();
      expect(container.querySelector('.cp-track-mark')).toBeNull();
      cleanup();
    }

    const ladder = RUNGS;
    expect(ladder).toEqual(['live', 'idle', 'dormant', 'neglected', 'abandoned']);
    const shown: string[] = [];
    let rows = 0;
    for (const signal of ladder) {
      for (const projected of [null, ...ladder]) {
        const container = track(signal, projected);
        // Five rungs in the ladder's order, each labelled with its slug.
        const rungs = [...container.querySelectorAll<HTMLElement>('.cp-track-rung')];
        expect(rungs.map((r) => r.dataset['rung'])).toEqual([...ladder]);
        expect(rungs.map((r) => r.querySelector('.cp-track-word')?.textContent)).toEqual([
          ...ladder,
        ]);
        // NOW sits inside the stored rung, once.
        const now = marks(container, 'now');
        expect(now.length).toBe(1);
        expect(rungOf(now[0])).toBe(signal);
        expect(now[0]?.textContent).toBe(CONDITION_COPY.now);
        // The ghost only when the projection is strictly colder, on the projection's rung.
        const colder =
          projected !== null && (LADDER_POSITION[projected] ?? 0) > (LADDER_POSITION[signal] ?? 0);
        const ghost = marks(container, 'ghost');
        expect(ghost.length, `${signal} → ${String(projected)}`).toBe(colder ? 1 : 0);
        if (colder) {
          expect(rungOf(ghost[0])).toBe(projected);
          expect(ghost[0]?.textContent).toBe(CONDITION_COPY.horizon(HORIZON));
          expect(ghost[0]?.getAttribute('aria-label')).toBe(
            CONDITION_COPY.ghostName(HORIZON, projected),
          );
        }
        // No sentence element: the text is the title, the five words, NOW and at most one label.
        const expected = [
          CONDITION_COPY.trackTitle,
          ...ladder.flatMap((rung) => [
            rung,
            ...(rung === signal ? [CONDITION_COPY.now] : []),
            ...(colder && rung === projected ? [CONDITION_COPY.horizon(HORIZON)] : []),
          ]),
        ];
        expect(texts(container)).toEqual(expected);
        shown.push(container.innerHTML);
        rows += 1;
        cleanup();
      }
    }
    expect(rows).toBe(30);

    // `abandoned` is the coldest rung: no projection draws a ghost under it.
    for (const projected of ladder) {
      expect(marks(track('abandoned', projected), 'ghost').length).toBe(0);
      cleanup();
    }

    expect(CONDITION_COPY.trackTitle).not.toMatch(/decay/i);
    for (const html of shown) expect(html).not.toMatch(/warm|cooling/i);

    // In the panel, §52.5's currency rule: the ghost says what it was computed against — the
    // interaction clock's age, in the legend row beside it — wherever the track is drawn.
    const ages = 3 * DAY;
    let drawn = 0;
    for (const signal of [...RUNGS, 'offline', 'empty'] as const) {
      for (const over of [{}, { isReference: true }, { isArchived: true }]) {
        const { container } = render(
          <ConditionPanel
            signal={signal}
            material={null}
            isReference={'isReference' in over}
            isArchived={'isArchived' in over}
            lastInteractionAt={NOW - ages}
            lastCommitAt={null}
            now={NOW}
            projection={{ horizonDays: HORIZON, signal: 'abandoned' }}
          />,
        );
        const strip = container.querySelector('[data-testid="cp-track"]');
        const onLadder = LADDER_POSITION[signal] !== null && Object.keys(over).length === 0;
        expect(strip !== null, `${signal} ${JSON.stringify(over)}`).toBe(onLadder);
        if (strip !== null) {
          const row = container.querySelector('.cp-condition-legend-row[data-ring="signal"]');
          expect(row?.textContent).toBe(`${CONDITION_COPY.signal} · ${formatAge(ages)}`);
          drawn += 1;
        }
        cleanup();
      }
    }
    expect(drawn).toBe(5);
  });

  it('ac_p4_53_3 draws no ghost for a projection warmer than NOW or equal to it', () => {
    // Equal, and warmer — the latter only when the row was refreshed after the detail was read.
    let cases = 0;
    for (const signal of RUNGS) {
      for (const projected of RUNGS) {
        if ((LADDER_POSITION[projected] ?? 0) > (LADDER_POSITION[signal] ?? 0)) continue;
        const container = track(signal, projected);
        expect(marks(container, 'now').length).toBe(1);
        expect(marks(container, 'ghost').length, `${signal} → ${projected}`).toBe(0);
        cases += 1;
        cleanup();
      }
    }
    // Five equal pairs and ten warmer ones.
    expect(cases).toBe(15);
  });
});
