/**
 * The renderer's whole outside world, injected once.
 *
 * `project/deps.ts` already established this shape for one surface. `AppDeps` is the superset,
 * and it **extends** `ProjectPageDeps` rather than restating it: the project page's context is
 * then provided from the same object, so there is one construction of the door and not two
 * that can disagree about which clock or which fan-out they hold.
 *
 * Every screen below stays renderable with no Electron and no core behind it, which is what
 * makes the mount testable at all.
 */
import { createContext, useContext } from 'react';

import type {
  CommitSuggestionReply,
  CommitSuggestionRequest,
  PickRootReply,
  RevealTarget,
  ShortcutState,
} from '../../shared/channels';
import { type CoreStatus, isCoreStatus } from '../../shared/coreStatus';
import type { EffectsTier, EffectsTierSource } from '../../shared/effectsTier';
import { isRebuildReport, type RebuildReport } from '../../shared/rebuildReport';
import type { TargetVerification } from '../../generated/protocol';
import { call } from '../core/call';
import { bumpLibraryEpoch } from './libraryEpoch';
import { createEventFanout, type ProjectPageDeps } from '../project/deps';

// R12/R16: one fan-out, not two. `createEventFanout` is imported from the module that owns it —
// a copy here would mean two registrations on `onCoreEvents`, which has no disposer, so the
// second would not replace the first and one of them would silently receive nothing.
export { createEventFanout } from '../project/deps';

/**
 * The single-value case of the same problem. `onCoreStatus`, `onOpenPalette` and
 * `onShortcutState` all register for the window's lifetime and hand back no disposer, so a hook
 * that registers per mount accumulates listeners. This registers once and hands every caller a
 * disposer of its own.
 *
 * Not `createEventFanout` with a different type argument: that one additionally unwraps a batch
 * and validates each item. Different shapes, so they are not collapsed (R15).
 */
export function createValueFanout<T>(
  register: (cb: (value: T) => void) => void,
): (handler: (value: T) => void) => () => void {
  const handlers = new Set<(value: T) => void>();
  let registered = false;

  return (handler) => {
    if (!registered) {
      registered = true;
      register((value: T) => {
        for (const fn of [...handlers]) {
          try {
            fn(value);
          } catch {
            // One subscriber's failure may not silence the rest of the window.
          }
        }
      });
    }
    handlers.add(handler);
    return () => {
      handlers.delete(handler);
    };
  };
}

export interface AppDeps extends ProjectPageDeps {
  /**
   * Monotonic-enough milliseconds for the first-run beats. `now()` is this clock in seconds —
   * one reading at two scales, never two clocks a second apart.
   */
  readonly nowMs: () => number;
  // `pickRoot`, `installStart` and `installCancel` are inherited: the project page needs all
  // three, so `ProjectPageDeps` owns them and this interface is not a second declaration.
  /** GAP-16b-1: commit a *suggested* root, which carries display parts and never a path. */
  readonly commitSuggestion: (row: CommitSuggestionRequest) => Promise<CommitSuggestionReply>;
  readonly pickExecutable: (scope: unknown) => Promise<unknown>;
  /** Two named targets, never a path. */
  readonly reveal: (target: RevealTarget) => Promise<unknown>;
  readonly indexLocation: () => Promise<unknown>;
  readonly clearPaintFailure: () => Promise<unknown>;
  readonly onCoreStatus: (cb: (status: CoreStatus) => void) => () => void;
  /** The shell's status now, for a window that mounted after it was pushed; `null` if unreadable. */
  readonly coreStatusNow: () => Promise<CoreStatus | null>;
  /** §48.7.1 step 3: REBUILD. The status that follows, not this promise, says how it went. */
  readonly rebuild: () => Promise<void>;
  /** §48.7.1 step 5: the last rebuild's report as the shell read it; `null` when there is none. */
  readonly rebuildReport: () => Promise<RebuildReport | null>;
  /** §48.7.1 step 5: the user's acknowledgement, which removes the report. */
  readonly ackRebuildReport: () => Promise<void>;
  /** §8.0 priority 4: the startup sweep's stale launch targets, as the shell filtered them. */
  readonly onStaleTargets: (cb: (rows: readonly TargetVerification[]) => void) => () => void;
  /** What the shell kept from the sweep; `null` before any sweep or when unreadable. */
  readonly staleTargetsNow: () => Promise<readonly TargetVerification[] | null>;
  readonly onShortcutState: (cb: (state: ShortcutState) => void) => () => void;
  readonly onOpenPalette: (cb: () => void) => () => void;
  readonly effectsTier: EffectsTier;
  readonly effectsTierSource: EffectsTierSource;
  readonly paintFailForcedAt: number | null;
  /** §11.3a's override as the shell carried it from `boot.json`; the core's answer replaces it. */
  readonly reducedMotionOverride: boolean;
  /** §11.2a names the log on every failure window. Display only; empty means none was passed. */
  readonly logPath: string;
  /** §48.5 item 1: the version and artifact kind the shell stamped; empty means none was passed. */
  readonly buildStamp: string;
}

export const AppDepsContext = createContext<AppDeps | null>(null);

export function useAppDeps(): AppDeps {
  const deps = useContext(AppDepsContext);
  if (deps === null) {
    throw new Error('AppDepsContext is not provided');
  }
  return deps;
}

/**
 * §56.8: a root added changes which copies a path exclusion covers, so every reader of the
 * library re-reads. A failure whose outcome is unknown may have landed, so it re-reads too.
 * `roots.remove` has no renderer caller yet; the one that lands it bumps the same way.
 */
function afterRootReply<R extends PickRootReply | CommitSuggestionReply>(reply: R): R {
  const landed =
    (reply.kind === 'added' && reply.add.root !== null) ||
    (reply.kind === 'failed' && reply.error.outcome === 'unknown');
  if (landed) bumpLibraryEpoch();
  return reply;
}

export function createDefaultAppDeps(): AppDeps {
  const bridge = window.codotheca;
  const nowMs = (): number => Date.now();

  return {
    // `core/call.ts`'s one un-feature-bound wrapper, imported rather than rebuilt: a second
    // `callWith` over the same bridge is a second place for §2.2's retry decision to be made.
    request: call,
    relocate: (locationId) => bridge.relocate(locationId),
    uninstall: (locationId) => bridge.uninstall(locationId),
    installStart: (projectId, rootId) => bridge.installStart(projectId, rootId),
    installCancel: (runId) => bridge.installCancel(runId),
    openRemoteLink: (projectId, kind) => bridge.openRemoteLink(projectId, kind),
    subscribe: createEventFanout((cb) => {
      bridge.onCoreEvents(cb);
    }),
    now: () => Math.floor(nowMs() / 1000),
    nowMs,
    pickRoot: (confirmLarge) => bridge.pickRoot(confirmLarge).then(afterRootReply),
    commitSuggestion: (row) => bridge.commitSuggestion(row).then(afterRootReply),
    pickExecutable: (scope) => bridge.pickExecutable(scope),
    reveal: (target) => bridge.reveal(target),
    indexLocation: () => bridge.indexLocation(),
    clearPaintFailure: () => bridge.clearPaintFailure(),
    onCoreStatus: createValueFanout<CoreStatus>((cb) => {
      bridge.onCoreStatus(cb as (status: unknown) => void);
    }),
    coreStatusNow: async () => {
      const reply: unknown = await bridge.coreStatusNow();
      const value =
        typeof reply === 'object' && reply !== null && (reply as { ok?: unknown }).ok === true
          ? (reply as { value?: unknown }).value
          : null;
      return isCoreStatus(value) ? value : null;
    },
    rebuild: async () => {
      await bridge.rebuild();
    },
    rebuildReport: async () => {
      const report: unknown = await bridge.rebuildReport();
      return isRebuildReport(report) ? report : null;
    },
    ackRebuildReport: async () => {
      await bridge.ackRebuildReport();
    },
    onStaleTargets: createValueFanout<readonly TargetVerification[]>((cb) => {
      bridge.onStaleTargets((rows) => {
        const parsed = asTargetVerifications(rows);
        if (parsed !== null) cb(parsed);
      });
    }),
    staleTargetsNow: async () => asTargetVerifications(await bridge.staleTargetsNow()),
    onShortcutState: createValueFanout<ShortcutState>((cb) => {
      bridge.onShortcutState(cb);
    }),
    onOpenPalette: createValueFanout<undefined>((cb) => {
      bridge.onOpenPalette(() => {
        cb(undefined);
      });
    }),
    effectsTier: bridge.effectsTier,
    effectsTierSource: bridge.effectsTierSource,
    paintFailForcedAt: bridge.paintFailForcedAt,
    reducedMotionOverride: bridge.reducedMotionOverride,
    logPath: bridge.logPath,
    buildStamp: bridge.buildStamp,
  };
}

/**
 * The shell's stale rows, checked rather than trusted: a value crossing IPC is `unknown`, and a
 * row missing its display string would draw a notice naming nothing.
 */
function asTargetVerifications(value: unknown): readonly TargetVerification[] | null {
  if (!Array.isArray(value)) return null;
  const rows = value as readonly unknown[];
  const valid = rows.every((row) => {
    if (typeof row !== 'object' || row === null) return false;
    const r = row as { targetId?: unknown; verifyState?: unknown; execDisplay?: unknown };
    return (
      typeof r.targetId === 'number' &&
      typeof r.verifyState === 'string' &&
      typeof r.execDisplay === 'string'
    );
  });
  return valid ? (rows as readonly TargetVerification[]) : null;
}
