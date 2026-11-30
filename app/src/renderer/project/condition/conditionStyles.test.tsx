/**
 * §53.6 and §53.9 — the condition panel, its track and the damage bar under the real stylesheets,
 * through the real page: nothing moves at any tier, and every colour is a token on the ink floor.
 *
 * jsdom does not expand the `animation` and `transition` shorthands (a rule writing
 * `transition: opacity 0.2s` reads `transitionDuration` as `0s`), so both shorthands are read and
 * parsed alongside their longhands — the longhand alone would pass against any rule at all.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type {
  DebtItem,
  HealthReading,
  ProjectDetail,
  ProjectId,
  Settings,
} from '../../../generated/protocol';
import motionCss from '../../styles/motion.css?raw';
import projectPageCss from '../../styles/projectPage.css?raw';
import tokensCss from '../../styles/tokens.css?raw';
import { ProjectPageDepsContext, type ProjectPageDeps } from '../deps';
import { ProjectPageView } from '../ProjectPage';
import { DAY, detailFixture, NOW, rowFixture } from '../testFixtures';
import { required } from '../../../shared/required';

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute('data-effects-tier');
});

const sheet = document.createElement('style');
beforeAll(() => {
  // Vitest stubs CSS to an empty module unless it is processed; an empty read makes every
  // assertion below vacuous.
  expect(projectPageCss.length, 'projectPage.css?raw imported empty').toBeGreaterThan(0);
  expect(motionCss.length, 'motion.css?raw imported empty').toBeGreaterThan(0);
  expect(tokensCss.length, 'tokens.css?raw imported empty').toBeGreaterThan(0);
  sheet.textContent = `${tokensCss}\n${projectPageCss}\n${motionCss}`;
  document.head.append(sheet);
});
afterAll(() => {
  sheet.remove();
});

const TIERS = ['full', 'reduced', 'off'] as const;

/** The selector prefixes of the rules §53 added. */
const SECTION_PREFIXES = [
  '.cp-ring',
  '.cp-track',
  '.cp-damage',
  '.cp-condition-word',
  '.cp-condition-legend',
];

const SETTINGS: Settings = {
  effectsTier: 'auto',
  reducedMotionOverride: false,
  autostart: false,
  residentShortcut: null,
  roastEnabled: true,
  logLevel: 'info',
  installRootId: null,
  contentScanEnabled: false,
  healthChecks: [],
  focusTargetMinutes: 45,
  rhythmTarget: null,
  motivationShown: true,
};

function debt(source: DebtItem['source'], layer: DebtItem['layer']): DebtItem {
  return {
    source,
    fingerprint: `${source}-${layer}`,
    state: 'open',
    scoring: 'scored',
    layer,
    pathDisplay: null,
    line: null,
    column: null,
    salientText: null,
    firstSeenAt: NOW - 30 * DAY,
    lastSeenAt: NOW - 60,
    basis: 'head',
    advisory: null,
  };
}

function reading(scored: number): HealthReading {
  return {
    state: 'live',
    scoredOpen: scored,
    basis: { ran: 2, eligible: 2, unknown: 0, off: 0, notApplicable: 0, observedAt: NOW - 30 },
    checks: [
      { id: 'missing_readme', outcome: scored > 0 ? 'failed' : 'ok', unknownReason: null },
      { id: 'missing_license', outcome: scored > 0 ? 'failed' : 'ok', unknownReason: null },
    ],
  };
}

/**
 * Both clocks on the ladder and apart (so the divergence draws), a colder projection (so the
 * ghost draws), and — unless `noDamage` — a `live` reading with debt in two layers.
 */
function pageDetail(noDamage = false): ProjectDetail {
  return detailFixture({
    row: rowFixture({
      conditionSignal: 'idle',
      lastInteractionAt: NOW - 10 * DAY,
      lastCommitAt: NOW - 120 * DAY,
    }),
    conditionMaterial: 'neglected',
    conditionProjection: { horizonDays: 90, signal: 'dormant' },
    health: reading(noDamage ? 0 : 2),
    debt: noDamage ? [] : [debt('missing_readme', 'dust'), debt('missing_license', 'cobwebs')],
  });
}

function mount(detail: ProjectDetail): void {
  const deps: ProjectPageDeps = {
    request: ((name: string) => {
      if (name === 'projects.get') return Promise.resolve(detail);
      if (name === 'settings.get') return Promise.resolve(SETTINGS);
      if (name === 'art.url') return Promise.resolve('codotheca://art/aa/hero');
      return Promise.resolve({});
    }) as unknown as ProjectPageDeps['request'],
    relocate: () => Promise.resolve({ kind: 'cancelled' }),
    uninstall: () => Promise.resolve({ kind: 'refused' as const, verdict: null }),
    installStart: () =>
      Promise.resolve({ kind: 'started' as const, start: { runId: 1, refusedBecause: null } }),
    installCancel: () => Promise.resolve({ kind: 'cancelled' as const }),
    pickRoot: () => Promise.resolve({ kind: 'cancelled' as const }),
    openRemoteLink: () => Promise.resolve({ kind: 'not_linkable' }),
    subscribe: () => () => undefined,
    now: () => NOW,
  };
  render(
    <ProjectPageDepsContext.Provider value={deps}>
      <ProjectPageView
        projectId={7 as unknown as ProjectId}
        onBack={vi.fn()}
        onOpenProject={vi.fn()}
      />
    </ProjectPageDepsContext.Provider>,
  );
}

/** OVERVIEW and HEALTH are exclusive subtrees: the bar is reached by opening its tab. */
async function openHealth(): Promise<HTMLElement> {
  fireEvent.click(await screen.findByRole('tab', { name: 'HEALTH' }));
  return screen.findByTestId('cp-damage');
}

/** Exactly one match, so a missing element fails rather than letting a read pass on nothing. */
function one(root: ParentNode, selector: string): HTMLElement {
  const found = root.querySelectorAll<HTMLElement>(selector);
  expect(found, selector).toHaveLength(1);
  return required(found[0], selector);
}

/** Every duration in a `transition` or `animation` value, in milliseconds. */
function durationsMs(value: string): number[] {
  return [...value.matchAll(/(\d*\.?\d+)(ms|s)\b/gu)].map((match) => {
    const amount = Number.parseFloat(match[1] ?? '0');
    return match[2] === 's' ? amount * 1000 : amount;
  });
}

/** The keyframe name off the `animation` shorthand, or `none`. */
function animationOf(css: CSSStyleDeclaration): string {
  const shorthand = css.animation.trim();
  return shorthand === '' ? 'none' : (shorthand.split(/\s+/u)[0] ?? 'none');
}

function expectStill(element: HTMLElement, label: string): void {
  const css = getComputedStyle(element);
  expect(animationOf(css), `${label} animation`).toBe('none');
  expect(css.animationName === '' ? 'none' : css.animationName, `${label} animation-name`).toBe(
    'none',
  );
  for (const ms of durationsMs(css.transition)) expect(ms, `${label} transition`).toBe(0);
  for (const ms of durationsMs(css.transitionDuration)) {
    expect(ms, `${label} transition-duration`).toBe(0);
  }
}

describe('§53.6 the condition panel and the damage bar hold still', () => {
  it('ac_p4_53_11 the lit sector, the track marks and a damage segment resolve no animation and no transition at every tier', async () => {
    mount(pageDetail());
    const panel = await screen.findByTestId('cp-condition');
    const sector = one(panel, '.cp-ring[data-ring="signal"] .cp-ring-sector[data-lit="true"]');
    const marks = [...panel.querySelectorAll<HTMLElement>('.cp-track-mark')];
    expect(
      marks.map((mark) => mark.dataset['mark']),
      'NOW and the ghost',
    ).toEqual(['now', 'ghost']);
    for (const tier of TIERS) {
      document.documentElement.setAttribute('data-effects-tier', tier);
      expectStill(sector, `${tier} .cp-ring-sector`);
      for (const mark of marks)
        expectStill(mark, `${tier} .cp-track-mark[${String(mark.dataset['mark'])}]`);
    }

    const bar = await openHealth();
    const segments = [...bar.querySelectorAll<HTMLElement>('.cp-damage-seg')];
    expect(segments.length, 'one segment per lit layer').toBe(2);
    for (const tier of TIERS) {
      document.documentElement.setAttribute('data-effects-tier', tier);
      for (const seg of segments) expectStill(seg, `${tier} .cp-damage-seg`);
    }
  });
});

/** The `--name` of every custom property `tokens.css` declares. */
function declaredTokens(): ReadonlySet<string> {
  return new Set([...tokensCss.matchAll(/(--[\w-]+)\s*:/gu)].map((match) => match[1] ?? ''));
}

interface Declaration {
  readonly selector: string;
  readonly property: string;
  readonly value: string;
}

/** The declarations of every top-level rule one of whose selectors starts with a §53 prefix. */
function sectionDeclarations(): Declaration[] {
  const text = projectPageCss.replace(/\/\*[\s\S]*?\*\//gu, '');
  const found: Declaration[] = [];
  for (const match of text.matchAll(/([^{}@]+)\{([^{}]*)\}/gu)) {
    const selectors = (match[1] ?? '').split(',').map((part) => part.trim());
    const ours = selectors.find((part) => SECTION_PREFIXES.some((p) => part.startsWith(p)));
    if (ours === undefined) continue;
    for (const line of (match[2] ?? '').split(';')) {
      const colon = line.indexOf(':');
      if (colon === -1) continue;
      found.push({
        selector: ours,
        property: line.slice(0, colon).trim(),
        value: line.slice(colon + 1).trim(),
      });
    }
  }
  return found;
}

/** A property that can paint a colour. `mask` reads alpha alone and paints none. */
const COLOUR_BEARING =
  /^(color|background(-color|-image)?|border(-(top|right|bottom|left))?(-color)?|outline(-color)?|box-shadow|text-shadow|fill|stroke|caret-color|text-decoration(-color)?)$/u;

/** The `--text-N` steps at or above the decision floor (`--text-3`). */
const INK_FLOOR = new Set(['--text-1', '--text-2', '--text-3']);

/** The one custom property a resolved `color` names, or the value itself when it names none. */
function inkOf(element: HTMLElement): string {
  const color = getComputedStyle(element).color;
  const named = /^var\((--[\w-]+)\)$/u.exec(color.trim());
  return named?.[1] ?? color;
}

describe('§53.9 the panel and the bar are drawn in tokens, on the ink floor', () => {
  it('ac_p4_53_12 every colour of the section rules is a token or a conditionDot property, and every word resolves to text-3 or lighter', async () => {
    const tokens = declaredTokens();
    expect(tokens.size, 'tokens.css declared no custom property').toBeGreaterThan(0);
    const colours = sectionDeclarations().filter((d) => COLOUR_BEARING.test(d.property));
    console.warn(
      `[conditionStyles] colour-bearing declarations scanned: ${String(colours.length)}`,
    );
    expect(colours.length, 'the §53 rules carried no colour declaration').toBeGreaterThan(0);
    for (const { selector, property, value } of colours) {
      const where = `${selector} { ${property}: ${value} }`;
      // A literal colour: a hex, a colour function or a named colour other than the two
      // keywords that paint none of their own.
      expect(value, where).not.toMatch(
        /#[0-9a-f]{3,8}\b|\b(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/iu,
      );
      const words = value
        .replace(/var\([^()]*(\([^()]*\))*[^()]*\)/gu, ' ')
        .replace(/\b[a-z-]+\(/giu, ' ')
        .split(/[\s,()/]+/u)
        .filter((word) => /^[a-z]+$/iu.test(word));
      const named = words.filter(
        (word) =>
          !/^(transparent|currentcolor|none|solid|dashed|dotted|from|to|inset|deg)$/iu.test(word),
      );
      expect(named, `${where} names a colour`).toEqual([]);
      for (const [, name] of value.matchAll(/var\((--[\w-]+)/gu)) {
        const ok = (name ?? '').startsWith('--cdt-') || tokens.has(name ?? '');
        expect(ok, `${where}: ${String(name)} is neither a token nor a conditionDot property`).toBe(
          true,
        );
      }
    }

    mount(pageDetail());
    const panel = await screen.findByTestId('cp-condition');
    const words: [string, HTMLElement][] = [
      ['centre word', one(panel, '.cp-condition-word')],
      ['divergence', one(panel, '.cp-condition-divergence')],
      ...[...panel.querySelectorAll<HTMLElement>('.cp-condition-legend-row')].map(
        (row): [string, HTMLElement] => [`legend row ${String(row.dataset['ring'])}`, row],
      ),
      ...[...panel.querySelectorAll<HTMLElement>('.cp-track-word')].map(
        (rung): [string, HTMLElement] => [`rung ${rung.textContent}`, rung],
      ),
      ['NOW', one(panel, '.cp-track-mark[data-mark="now"]')],
      ['horizon label', one(panel, '.cp-track-mark[data-mark="ghost"]')],
    ];
    expect(words.filter(([label]) => label.startsWith('legend row')).length).toBe(2);
    expect(words.filter(([label]) => label.startsWith('rung')).length).toBe(5);
    // Each ink is resolved while its element is mounted: opening HEALTH unmounts OVERVIEW.
    const inks = words.map(([label, element]): [string, string] => [label, inkOf(element)]);

    const bar = await openHealth();
    const legends = [...bar.querySelectorAll<HTMLElement>('.cp-damage-legend-entry')];
    expect(legends.length, 'one legend entry per lit layer').toBe(2);
    inks.push(['damage legend', inkOf(one(bar, '.cp-damage-legend'))]);
    for (const entry of legends) {
      inks.push([`damage legend ${String(entry.dataset['layer'])}`, inkOf(entry)]);
    }
    cleanup();

    // `NO DAMAGE` draws only when nothing is open and nothing went unseen, so it needs a page of
    // its own: a page with debt draws the bar and never the block.
    mount(pageDetail(true));
    const absent = await openHealth();
    inks.push(['NO DAMAGE', inkOf(one(absent, '.cp-damage-absent'))]);

    for (const [label, ink] of inks) {
      expect(INK_FLOOR.has(ink), `${label} resolves ${ink}`).toBe(true);
    }
    console.warn(`[conditionStyles] words read on the mounted pages: ${String(inks.length)}`);
  });
});
