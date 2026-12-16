import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectDetail, ProjectId } from '../../generated/protocol';
import { bumpLibraryEpoch } from '../app/libraryEpoch';
import { ProjectPageDepsContext, type ProjectPageDeps } from './deps';
import { ProjectPageView } from './ProjectPage';
import { detailFixture, NOW, rowFixture } from './testFixtures';

afterEach(cleanup);

const ID = 7 as unknown as ProjectId;

/** Answers `projects.get` from `pages` in turn, holding the last; every other read is empty. */
function depsReading(pages: readonly ProjectDetail[]): {
  deps: ProjectPageDeps;
  gets: () => number;
} {
  let served = 0;
  const request = vi.fn((name: string) => {
    if (name === 'projects.get') {
      const page = pages[Math.min(served, pages.length - 1)];
      served += 1;
      return Promise.resolve(page);
    }
    if (name === 'art.url') return Promise.resolve('codotheca://art/aa/hero');
    return Promise.resolve({});
  });
  return {
    deps: {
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
    },
    gets: () => served,
  };
}

const live = detailFixture({ row: rowFixture({ id: ID, conditionSignal: 'live' }) });
/** The same project after an add covered its only copy: the purge left its band NULL (GA20). */
const excluded = detailFixture({
  row: rowFixture({
    id: ID,
    isExcluded: true,
    conditionSignal: null,
    completionLit: null,
    completionApplicable: null,
  }),
  conditionMaterial: null,
});

describe('AC-P4-56-16 an open page under a new exclusion', () => {
  it('re-reads projects.get after an apply without remounting, and its NULL band reaches the page', async () => {
    const { deps, gets } = depsReading([live, excluded]);
    render(
      <ProjectPageDepsContext.Provider value={deps}>
        <ProjectPageView projectId={ID} onBack={vi.fn()} onOpenProject={vi.fn()} />
      </ProjectPageDepsContext.Provider>,
    );
    const page = await screen.findByTestId('cp-page');
    const panel = await screen.findByTestId('cp-condition');
    await waitFor(() => {
      expect(panel.querySelector('[data-needle="signal"]')).not.toBeNull();
    });
    expect(gets()).toBe(1);

    act(() => {
      bumpLibraryEpoch();
    });

    await waitFor(() => {
      expect(gets()).toBe(2);
    });
    // GA20: the NULL band draws no CONDITION panel at all.
    await waitFor(() => {
      expect(screen.queryByTestId('cp-condition')).toBeNull();
    });
    // The page was not torn down: its root is the one it drew before the apply.
    expect(screen.getByTestId('cp-page')).toBe(page);
  });
});
