/**
 * The resident §8.3 projection: one store, fed by one topic and re-read when a scan run ends or
 * its authorship jobs settle.
 *
 * The store is `shelf/ProjectionStore` and the generation is **the store's**. A counter kept
 * beside it is how `orderKey` comes to disagree with the rows it addresses: the page is built
 * against a generation, and two of them means the shelf can address a row set that is gone.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type {
  ConditionSignal,
  Job,
  ProjectId,
  ProjectPage,
  ProjectRow,
} from '../../generated/protocol.js';
import type { RendererEvent } from '../../shared/channels.js';
import type { LibraryPresence } from '../shelf/EmptyState.js';
import { ProjectionStore } from '../shelf/projection.js';
import type { ShelfRow } from '../shelf/row.js';
import { isOnShelf } from '../shelf/visibility.js';
import { useLibraryEpoch } from './libraryEpoch.js';
import { LIBRARY_READS } from './libraryReads.js';
import type { AppDeps } from './deps.js';

export interface LibraryState {
  /**
   * `null` is *the core has not answered*. It is never `[]`, which is *no projects* and is a
   * different sentence — the one §8.3a's empty state is written about.
   */
  readonly rows: readonly ShelfRow[] | null;
  /**
   * The same three states `rows` carries, named — so the surfaces that cannot hold a `null` row
   * list still receive the distinction instead of a boolean that has already thrown it away.
   */
  readonly presence: LibraryPresence;
  readonly generation: number;
  readonly store: ProjectionStore;
  readonly reload: () => void;
}

interface Payload {
  readonly generation?: unknown;
  readonly rows?: unknown;
  readonly row?: unknown;
  readonly id?: unknown;
  readonly from?: unknown;
  readonly into?: unknown;
  readonly isPinned?: unknown;
  readonly isArchived?: unknown;
  readonly isHidden?: unknown;
  readonly conditionSignal?: unknown;
}

/**
 * One `projects` event applied to the store.
 *
 * `art_ready` is deliberately absent: §7.1a's hold-and-swap belongs to the one card whose
 * rendition changed, and re-publishing the projection here would swap every bitmap on the
 * shelf for it.
 */
export function applyProjectsEvent(store: ProjectionStore, event: RendererEvent): void {
  if (event.topic !== 'projects') return;
  const data = (event.data ?? {}) as Payload;
  switch (event.event) {
    case 'snapshot':
      store.applySnapshot(
        (data.rows ?? []) as readonly ProjectRow[],
        typeof data.generation === 'number' ? data.generation : store.generation,
      );
      return;
    case 'upserted':
      store.upsert(data.row as ProjectRow);
      return;
    case 'merged':
      store.merge(data.from as ProjectId, data.into as ProjectId);
      return;
    case 'flags_changed':
      store.setFlags(data.id as ProjectId, {
        isPinned: data.isPinned === true,
        isArchived: data.isArchived === true,
        isHidden: data.isHidden === true,
      });
      return;
    case 'condition_changed':
      store.setCondition(data.id as ProjectId, (data.conditionSignal ?? null) as ConditionSignal);
      return;
    default:
      return;
  }
}

/**
 * Whether this event is a scan run's last word.
 *
 * **The `projects` topic does not announce what a walk writes.** It carries `upserted` for a
 * project something read, `merged`, `flags_changed`, `condition_changed` and `art_ready` — never
 * the scan's own inserts, which land in SQLite and are published by nobody. A run ending is
 * therefore a moment the resident projection is known to be stale — the authorship jobs settling
 * after it are the other ([`settlesAuthorship`]) — and re-reading it is what turns a finished
 * scan into a shelf. Without it a first run indexes everything and shows
 * §8.3a's empty state until the app is restarted, which is what a packaged build did.
 *
 * `cancelled` counts: a cancelled run still wrote every project it reached before it stopped.
 */
export function endsAScanRun(event: RendererEvent): boolean {
  return event.topic === 'scan' && (event.event === 'finished' || event.event === 'cancelled');
}

/**
 * How long a settled authorship job waits before a re-read. Every settle inside the window rides
 * the same read, so a first scan costs one read per window rather than one per repository, and
 * the last settle is always followed by one.
 */
export const AUTHORSHIP_REREAD_MS = 500;

/** §4.1a's J1.5, the job that writes `project_committer` and `authored_by_user`. */
const AUTHORSHIP_JOB: Job = 'j1_5';

/**
 * Whether this event is an authorship job settling. It runs per repository and after the walk
 * has ended, so what was read when a run ended can be missing every repository whose job had not
 * settled yet — on a first scan, often all of them.
 */
export function settlesAuthorship(event: RendererEvent): boolean {
  return (
    event.topic === 'scan' &&
    event.event === 'job_done' &&
    (event.data as { job?: unknown } | null)?.job === AUTHORSHIP_JOB
  );
}

interface Snapshot {
  readonly rows: readonly ShelfRow[];
  readonly generation: number;
}

export function useLibrary(deps: AppDeps): LibraryState {
  const store = useMemo(() => new ProjectionStore(), []);
  // `null` until the store has been given something. A read that fails leaves it null, which is
  // *uncomputed* — the shelf must not say "no repositories" about a library nothing could read.
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const { request, subscribe } = deps;
  const live = useRef(true);

  // The store is mutable and its identity never changes, so its own listener is what tells
  // React a row set is new. One subscription, taken for the store's whole life here.
  useEffect(
    () =>
      store.subscribe(() => {
        setSnapshot({ rows: store.rows, generation: store.generation });
      }),
    [store],
  );

  const reload = useCallback(() => {
    const read = (query: string | null): Promise<ProjectPage> =>
      request('projects.list', { query, sort: null, window: null });
    void Promise.all(LIBRARY_READS.map(read)).then(
      (pages: readonly ProjectPage[]) => {
        if (!live.current) return;
        const byId = new Map(pages.flatMap((page) => page.rows).map((row) => [row.id, row]));
        // The bare list is first, and its generation is the one §8.2 answers the shelf with.
        store.applySnapshot([...byId.values()], pages[0]?.generation ?? 0);
      },
      () => {
        // Uncomputed, not empty — and one refused read of the eight is a partial library, which
        // is no better. See `snapshot` above.
      },
    );
  }, [request, store]);

  useEffect(() => {
    live.current = true;
    reload();
    return () => {
      live.current = false;
    };
  }, [reload]);

  // §56.8 (GA3, GA39): an exclusion or root change moves `isExcluded`, which no event carries.
  // The epoch is how it arrives; the re-read replaces the store as any reload does.
  const epoch = useLibraryEpoch();
  const seenEpoch = useRef(epoch);
  useEffect(() => {
    if (seenEpoch.current === epoch) return;
    seenEpoch.current = epoch;
    reload();
  }, [epoch, reload]);

  // A run ending is not the last write a scan makes: its authorship jobs go on settling after it,
  // and a walk chain announces no row change. Without this re-read the rows read at the run's end
  // keep every project whose job settled later unclassified — measured: a three-repository first
  // run whose headline sat at `(OF 2 CLASSIFIED)` over a store holding all three — until
  // something else re-reads it.
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const cancelPending = (): void => {
      if (pending.current !== null) clearTimeout(pending.current);
      pending.current = null;
    };
    const unsubscribe = subscribe((event) => {
      applyProjectsEvent(store, event);
      if (endsAScanRun(event)) {
        // Issued after every settle that came before it, so a pending re-read has nothing left.
        cancelPending();
        reload();
      } else if (settlesAuthorship(event) && pending.current === null) {
        pending.current = setTimeout(() => {
          pending.current = null;
          reload();
        }, AUTHORSHIP_REREAD_MS);
      }
    });
    return () => {
      unsubscribe();
      cancelPending();
    };
  }, [subscribe, store, reload]);

  return useMemo(() => {
    const rows = snapshot?.rows ?? null;
    return {
      rows,
      // The store holds hidden and excluded rows too (GA39); a library of only those is the
      // empty shelf the bare list answered, not a present one.
      presence: rows === null ? 'uncomputed' : rows.some(isOnShelf) ? 'present' : 'empty',
      generation: snapshot?.generation ?? store.generation,
      store,
      reload,
    } satisfies LibraryState;
  }, [snapshot, store, reload]);
}
