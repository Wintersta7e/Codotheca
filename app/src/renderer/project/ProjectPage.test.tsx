import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectDetail, ProjectId, UninstallVerdict } from '../../generated/protocol';
import { ProjectPageDepsContext, type ProjectPageDeps } from './deps';
import { primaryLocation, ProjectPageView, shownLocation } from './ProjectPage';
import { detailFixture, locationFixture, NOW, rowFixture } from './testFixtures';
import { blockerSentence, UNINSTALL_LABEL } from './uninstall/uninstallCopy';
import { required } from '../../shared/required';

afterEach(cleanup);

function depsFor(detail: ProjectDetail): ProjectPageDeps {
  return {
    request: ((name: string) => {
      if (name === 'projects.get') return Promise.resolve(detail);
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
}

function mount(detail: ProjectDetail, onBack = vi.fn()): { onBack: typeof onBack } {
  render(
    <ProjectPageDepsContext.Provider value={depsFor(detail)}>
      <ProjectPageView
        projectId={7 as unknown as ProjectId}
        onBack={onBack}
        onOpenProject={vi.fn()}
      />
    </ProjectPageDepsContext.Provider>,
  );
  return { onBack };
}

/** `resolveKey` matches on `code`, so a bare `key` would be a keystroke the product never sees. */
function press(element: Element, code: string, key = code, init: KeyboardEventInit = {}): void {
  element.dispatchEvent(new KeyboardEvent('keydown', { key, code, bubbles: true, ...init }));
}

describe('the shell', () => {
  it('draws exactly two tabs and no disabled third', async () => {
    mount(detailFixture());
    await screen.findByRole('tab', { name: 'OVERVIEW' });
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((t) => t.textContent)).toEqual(['OVERVIEW', 'ACTIVITY']);
    for (const tab of tabs) expect(tab.hasAttribute('disabled')).toBe(false);
  });

  it('shows the resolved path_display and never an operational path', async () => {
    mount(detailFixture());
    const path = await screen.findByTestId('cp-bar-path');
    expect(path.textContent).toBe('~/work/aurora');
  });

  it('moves between tabs on the arrow keys and back on Escape', async () => {
    const { onBack } = mount(detailFixture());
    const root = await screen.findByTestId('cp-page');
    press(root, 'ArrowRight');
    await waitFor(() => {
      expect(screen.getByRole('tab', { name: 'ACTIVITY' }).getAttribute('aria-selected')).toBe(
        'true',
      );
    });
    press(root, 'ArrowLeft');
    await waitFor(() => {
      expect(screen.getByRole('tab', { name: 'OVERVIEW' }).getAttribute('aria-selected')).toBe(
        'true',
      );
    });
    press(root, 'Escape');
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('leaves the arrow keys to the caret while a field has focus', async () => {
    mount(detailFixture());
    const root = await screen.findByTestId('cp-page');
    const field = document.createElement('textarea');
    root.appendChild(field);
    field.focus();
    press(field, 'ArrowRight');
    expect(screen.getByRole('tab', { name: 'OVERVIEW' }).getAttribute('aria-selected')).toBe(
      'true',
    );
  });

  it('binds no shelf key — no Space, no Enter, no P', async () => {
    const { onBack } = mount(detailFixture());
    const root = await screen.findByTestId('cp-page');
    for (const code of ['Space', 'Enter', 'KeyP', 'ArrowUp', 'ArrowDown']) {
      press(root, code);
    }
    expect(onBack).not.toHaveBeenCalled();
    expect(screen.getByRole('tab', { name: 'OVERVIEW' }).getAttribute('aria-selected')).toBe(
      'true',
    );
  });

  it('leaves the quick switch to whoever owns the palette', async () => {
    const { onBack } = mount(detailFixture());
    const root = await screen.findByTestId('cp-page');
    press(root, 'Space', ' ', { altKey: true });
    expect(onBack).not.toHaveBeenCalled();
    expect(screen.getByRole('tab', { name: 'OVERVIEW' }).getAttribute('aria-selected')).toBe(
      'true',
    );
  });

  it('pairs each tab with the panel it controls', async () => {
    mount(detailFixture());
    const panel = await screen.findByTestId('cp-tabpanel');
    const selected = screen.getByRole('tab', { name: 'OVERVIEW' });
    expect(selected.getAttribute('aria-controls')).toBe(panel.id);
    expect(panel.getAttribute('aria-labelledby')).toBe(selected.id);
  });

  it('says the project could not be read rather than drawing an empty page', async () => {
    const failing: ProjectPageDeps = {
      request: () => Promise.reject(new Error('nope')),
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
      <ProjectPageDepsContext.Provider value={failing}>
        <ProjectPageView
          projectId={7 as unknown as ProjectId}
          onBack={vi.fn()}
          onOpenProject={vi.fn()}
        />
      </ProjectPageDepsContext.Provider>,
    );
    expect(await screen.findByRole('button', { name: 'TRY AGAIN' })).toBeTruthy();
    expect(screen.queryByTestId('cp-tabpanel')).toBeNull();
  });
});

/**
 * §8.3 filters `is:pinned` client-side, so the renderer flips the bit in its own projection the
 * moment the control is pressed and `projects/flags_changed` reconciles. A pin that waited for the
 * round trip would leave the query and the mark disagreeing about the same project.
 */
describe('pinning from the hero', () => {
  function mountWith(request: ReturnType<typeof vi.fn>): void {
    const deps: ProjectPageDeps = {
      request: request as unknown as ProjectPageDeps['request'],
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

  const answering = (
    detail: ProjectDetail,
    setFlags: () => Promise<unknown>,
  ): ReturnType<typeof vi.fn> =>
    vi.fn((name: string) => {
      if (name === 'projects.get') return Promise.resolve(detail);
      if (name === 'projects.setFlags') return setFlags();
      if (name === 'art.url') return Promise.resolve('codotheca://art/aa/hero');
      return Promise.resolve({});
    });

  it('flips the mark without waiting for the answer', async () => {
    const detail = detailFixture({ row: rowFixture({ isPinned: false }) });
    // A command that never resolves: whatever the mark does next, it did not wait for this.
    const request = answering(detail, () => new Promise<never>(() => undefined));
    mountWith(request);
    fireEvent.click(await screen.findByRole('button', { name: 'Pin aurora' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Unpin aurora' })).toBeTruthy();
    });
  });

  it('touches only the pinned flag — archived and hidden are other controls', async () => {
    const detail = detailFixture({ row: rowFixture({ isPinned: false }) });
    const request = answering(detail, () => Promise.resolve({}));
    mountWith(request);
    fireEvent.click(await screen.findByRole('button', { name: 'Pin aurora' }));
    await waitFor(() => {
      expect(request.mock.calls.some((c) => c[0] === 'projects.setFlags')).toBe(true);
    });
    const call = request.mock.calls.find((c) => c[0] === 'projects.setFlags');
    expect(call?.[1]).toEqual({ id: 7, isPinned: true, isArchived: null, isHidden: null });
  });

  it('goes back to the core’s answer when the write is refused', async () => {
    const detail = detailFixture({ row: rowFixture({ isPinned: false }) });
    const request = answering(detail, () => Promise.reject(new Error('refused')));
    mountWith(request);
    fireEvent.click(await screen.findByRole('button', { name: 'Pin aurora' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Pin aurora' })).toBeTruthy();
    });
  });

  it('unpins a pinned project rather than pinning it again', async () => {
    const detail = detailFixture({ row: rowFixture({ isPinned: true }) });
    const request = answering(detail, () => Promise.resolve({}));
    mountWith(request);
    fireEvent.click(await screen.findByRole('button', { name: 'Unpin aurora' }));
    await waitFor(() => {
      expect(request.mock.calls.some((c) => c[0] === 'projects.setFlags')).toBe(true);
    });
    const call = request.mock.calls.find((c) => c[0] === 'projects.setFlags');
    expect(call?.[1]).toEqual({ id: 7, isPinned: false, isArchived: null, isHidden: null });
  });
});

// The page has no scroller of its own: it scrolls the document, which `e2e/page-scroll.spec.ts`
// measures in a real layout. Opening a second project keeps this view mounted with a new id, so
// the scroll the last project was left at is where the next one would start.
describe('opening at the top', () => {
  afterEach(() => {
    document.documentElement.scrollTop = 0;
  });

  const page = (id: number, deps: ProjectPageDeps): ReactElement => (
    <ProjectPageDepsContext.Provider value={deps}>
      <ProjectPageView
        projectId={id as unknown as ProjectId}
        onBack={vi.fn()}
        onOpenProject={vi.fn()}
      />
    </ProjectPageDepsContext.Provider>
  );

  it('opens a page at its top when the document was left scrolled', async () => {
    document.documentElement.scrollTop = 115;
    render(page(7, depsFor(detailFixture())));
    await screen.findByTestId('cp-tabpanel');
    expect(document.documentElement.scrollTop).toBe(0);
  });

  it('opens the next project at its top, whatever the last one was scrolled to', async () => {
    const deps = depsFor(detailFixture());
    const { rerender } = render(page(7, deps));
    await screen.findByTestId('cp-tabpanel');
    document.documentElement.scrollTop = 482;
    rerender(page(8, deps));
    await screen.findByTestId('cp-tabpanel');
    expect(document.documentElement.scrollTop).toBe(0);
  });

  it('leaves the scroll alone while the same project stays open', async () => {
    const deps = depsFor(detailFixture());
    const { rerender } = render(page(7, deps));
    await screen.findByTestId('cp-tabpanel');
    document.documentElement.scrollTop = 300;
    rerender(page(7, deps));
    expect(document.documentElement.scrollTop).toBe(300);
  });

  // jsdom never scrolls on focus, so the option is what can be asserted here; in a real layout a
  // plain `focus()` on a root taller than the window scrolls the document down to it.
  it('takes focus on mount without scrolling the document', async () => {
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');
    try {
      render(page(7, depsFor(detailFixture())));
      const root = await screen.findByTestId('cp-page');
      expect(document.activeElement).toBe(root);
      const onRoot = focus.mock.calls.filter((_, i) => focus.mock.contexts[i] === root);
      expect(onRoot).toEqual([[{ preventScroll: true }]]);
    } finally {
      focus.mockRestore();
    }
  });
});

describe('the mounted body', () => {
  it('draws the rail beside the hero and the Overview panels beside them', async () => {
    mount(detailFixture());
    await screen.findByTestId('cp-rail');
    expect(screen.getByTestId('cp-loc-header')).toBeTruthy();
    expect(screen.getByTestId('cp-readme-header')).toBeTruthy();
    expect(screen.getByTestId('cp-note-label')).toBeTruthy();
  });

  it('mounts one tab at a time — the ACTIVITY chart does not exist while OVERVIEW is shown', async () => {
    mount(detailFixture());
    await screen.findByTestId('cp-loc-header');
    expect(screen.queryByTestId('cp-act-note')).toBeNull();
    press(await screen.findByTestId('cp-page'), 'ArrowRight');
    await waitFor(() => {
      expect(screen.getByTestId('cp-act-note')).toBeTruthy();
    });
    expect(screen.queryByTestId('cp-loc-header')).toBeNull();
    expect(screen.queryByTestId('cp-note-label')).toBeNull();
  });

  it('adopts a copy from the Locations panel, and the page follows that one', async () => {
    const detail = detailFixture({
      locations: [locationFixture({ isPrimary: true }), locationFixture({ isPrimary: false })],
    });
    mount(detail);
    const adopts = await screen.findAllByTestId('cp-loc-adopt');
    expect(adopts).toHaveLength(2);
    fireEvent.click(required(adopts[1], 'second ADOPT button'));
    const second = String(detail.locations[1]?.location.id);
    await waitFor(() => {
      expect(screen.getByTestId('cp-tabpanel').dataset['shownLocation']).toBe(second);
    });
    expect(screen.getAllByTestId('cp-loc-adopt')[1]?.getAttribute('aria-pressed')).toBe('true');
  });

  /**
   * R45's text-entry guard lives in the key table and this is the surface that proves it: `Esc`
   * typed into the note reverts the edit and stays in the field rather than leaving the page.
   */
  it('leaves Escape to the note field rather than backing out of the page', async () => {
    const { onBack } = mount(detailFixture());
    fireEvent.click(await screen.findByTestId('cp-note-empty'));
    const field = screen.getByTestId('cp-note-field');
    fireEvent.change(field, { target: { value: 'discarded' } });
    // `fireEvent`, not the raw dispatch `press` uses: the assertion is about what React does
    // with the event, so it has to go through React's own delegation and be act-wrapped.
    fireEvent.keyDown(field, { key: 'Escape', code: 'Escape' });
    expect(onBack).not.toHaveBeenCalled();
    expect(screen.getByTestId('cp-note-empty')).toBeTruthy();
  });
});

describe('the shown location', () => {
  it('defaults to the primary', () => {
    const detail = detailFixture();
    expect(shownLocation(detail, null)?.location.id).toBe(primaryLocation(detail)?.location.id);
  });

  it('falls back to the primary when the held id is no longer in the set', () => {
    const detail = detailFixture();
    const gone = 999 as unknown as ProjectDetail['locations'][number]['location']['id'];
    expect(shownLocation(detail, gone)?.isPrimary).toBe(true);
  });

  it('is null when the project has no locations at all', () => {
    const detail = detailFixture({ locations: [] });
    expect(shownLocation(detail, null)).toBeNull();
    expect(primaryLocation(detail)).toBeNull();
  });

  it('takes the first row as primary when no row is flagged', () => {
    const detail = detailFixture({
      locations: [locationFixture({ isPrimary: false }), locationFixture({ isPrimary: false })],
    });
    expect(primaryLocation(detail)).toBe(detail.locations[0]);
  });
});

/**
 * [p2] §24.8's removal, mounted. The unit tests prove the hook's timing and the control's DOM;
 * this proves the page joins them — the defect that shipped once was two complete, tested
 * features that no surface mounted.
 */
describe('the removal the page offers', () => {
  function mountWith(
    verdict: UninstallVerdict,
    uninstall: ReturnType<typeof vi.fn>,
  ): { request: ReturnType<typeof vi.fn> } {
    const detail = detailFixture();
    const request = vi.fn((name: string) => {
      if (name === 'projects.get') return Promise.resolve(detail);
      if (name === 'art.url') return Promise.resolve('codotheca://art/aa/hero');
      if (name === 'locations.uninstallPreflight') return Promise.resolve(verdict);
      return Promise.resolve({});
    });
    const deps: ProjectPageDeps = {
      ...depsFor(detail),
      request: request as unknown as ProjectPageDeps['request'],
      uninstall: uninstall as unknown as ProjectPageDeps['uninstall'],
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
    return { request };
  }

  const safe = (): UninstallVerdict =>
    ({
      disposition: 'safe',
      blockers: [],
      remoteVerifiedAt: null,
      trashAvailable: true,
      computedAt: NOW,
      nested: [],
      precious: null,
      trashRefusal: null,
    }) as unknown as UninstallVerdict;

  const blocked = (): UninstallVerdict =>
    ({
      disposition: 'blocked',
      blockers: ['unpushed_commits'],
      remoteVerifiedAt: null,
      trashAvailable: true,
      computedAt: NOW,
      nested: [],
      precious: null,
      trashRefusal: null,
    }) as unknown as UninstallVerdict;

  it('mounts the affordance and runs no pre-flight until it is pressed', async () => {
    const { request } = mountWith(safe(), vi.fn());
    await screen.findByTestId('cp-uninstall-open');
    const asked = request.mock.calls.map((call) => String((call as unknown[])[0]));
    expect(asked).not.toContain('locations.uninstallPreflight');
  });

  it('reaches the enabled removal only through a verdict the core gave it', async () => {
    const uninstall = vi.fn(() => Promise.resolve({ kind: 'uninstalled', location: {} }));
    mountWith(safe(), uninstall);

    fireEvent.click(await screen.findByTestId('cp-uninstall-open'));
    const go = await screen.findByTestId('cp-rail').then(() => screen.findByText(UNINSTALL_LABEL));
    fireEvent.click(go);

    await waitFor(() => {
      expect(uninstall).toHaveBeenCalledTimes(1);
    });
  });

  it('names the blockers and offers nothing that reaches the removal', async () => {
    const uninstall = vi.fn(() => Promise.resolve({ kind: 'uninstalled', location: {} }));
    mountWith(blocked(), uninstall);

    fireEvent.click(await screen.findByTestId('cp-uninstall-open'));
    await screen.findByText(blockerSentence('unpushed_commits'));

    // The enabled control is absent, not merely disabled: an element a stray keyboard path
    // could still activate is a path past a non-safe disposition.
    expect(screen.queryByText(UNINSTALL_LABEL)).toBeNull();
    for (const button of screen.getAllByRole('button')) fireEvent.click(button);
    expect(uninstall).not.toHaveBeenCalled();
  });

  it('keeps a press made before the commit that drew the affordance has finished', async () => {
    // The press lands in the microtask after the commit that rendered the affordance, before
    // that commit's passive effects ran — where a loaded runner's `findBy` resumed the test.
    let pressed = false;
    const observer = new MutationObserver(() => {
      const open = document.querySelector<HTMLElement>('[data-testid="cp-uninstall-open"]');
      if (open === null || pressed) return;
      pressed = true;
      open.click();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    try {
      mountWith(blocked(), vi.fn());
      await screen.findByText(blockerSentence('unpushed_commits'));
    } finally {
      observer.disconnect();
    }
    expect(pressed).toBe(true);
  });
});

/**
 * **[p3] Criterion 58's dot count, moved from two to three (§33.7).**
 *
 * The page's dots number three: the hero's band-1 dot, the identity line's, and the condition
 * line's. §5.4a's deferral of the 6px condition-line dot expires here. **Its day edges, fills,
 * rings and the `warm`/`cooling` ban are unchanged** — and this file states none of them, because
 * a second copy of §5.4a's table is the defect criterion 58 exists to catch.
 */
describe('[p3] the open page draws three condition dots', () => {
  it('ac_p4_53_6 counts the heros band-1 dot, the identity lines and the condition lines', async () => {
    mount(
      detailFixture({
        row: rowFixture({ conditionSignal: 'idle' }),
        conditionMaterial: 'dormant',
      }),
    );
    await screen.findByTestId('cp-condition');

    const hero = document.querySelectorAll('.cdt-dot');
    const identity = document.querySelectorAll('.cp-dot');
    const condition = document.querySelectorAll('.cp-condition-dot');
    const total = hero.length + identity.length + condition.length;
    expect(
      total,
      `hero ${String(hero.length)} + identity ${String(identity.length)} + condition ${String(condition.length)}`,
    ).toBe(3);
    // Each is a different surface of §5.4a's size table, and the sizes differ.
    expect((condition[0] as HTMLElement | undefined)?.style.width).toBe('6px');
  });

  it('draws the condition panel in OVERVIEW and not behind the HEALTH predicate', async () => {
    // §30.7 mounts HEALTH only when the reading is `frozen` or `live`; the two clocks are
    // phase-1 derived facts every project has. The default fixture's reading is `absent`.
    mount(detailFixture({ row: rowFixture({ conditionSignal: 'idle' }) }));
    const panel = await screen.findByTestId('cp-condition');
    expect(panel.closest('[data-tab]')?.getAttribute('data-tab')).toBe('overview');
  });
});

it("ac_p4_53_4 the ghost label is the wire's horizon", async () => {
  // §53.4: the label reads `projection.horizonDays`. 45 is not the core's horizon, so a label
  // written from a literal would show 90 here.
  mount(
    detailFixture({
      row: rowFixture({ conditionSignal: 'dormant' }),
      conditionProjection: { horizonDays: 45, signal: 'neglected' },
    }),
  );
  const strip = await screen.findByTestId('cp-track');
  const ghost = strip.querySelectorAll<HTMLElement>('.cp-track-mark[data-mark="ghost"]');
  expect(ghost.length).toBe(1);
  expect(ghost[0]?.closest('.cp-track-rung')?.getAttribute('data-rung')).toBe('neglected');
  expect(ghost[0]?.textContent).toContain('45');
  expect(ghost[0]?.getAttribute('aria-label')).toContain('45');
  const names = [...strip.querySelectorAll('[aria-label]')].map((e) =>
    e.getAttribute('aria-label'),
  );
  expect(names.length).toBe(1);
  expect(strip.textContent).not.toContain('90');
  for (const name of names) expect(name).not.toContain('90');
});

it("ac_p4_53_5 a fully excluded project's page draws no CONDITION panel", async () => {
  // GA20: excluding every copy leaves the project with no band, and no band draws no panel.
  mount(detailFixture({ row: rowFixture({ conditionSignal: null, isExcluded: true }) }));
  const panel = await screen.findByTestId('cp-tabpanel');
  expect(panel.dataset['tab']).toBe('overview');
  expect(screen.queryByTestId('cp-condition')).toBeNull();
});
