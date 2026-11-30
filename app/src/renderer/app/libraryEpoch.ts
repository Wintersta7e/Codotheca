/**
 * §56.8's re-read after a coverage change (GA3, GA39). Adding or removing an exclusion, or a
 * root, changes which projects are fully excluded, and no `projects` event says so:
 * `flags_changed` carries the three flags and not `isExcluded`. The epoch is the delivery path —
 * `useLibrary` re-reads `projects.list` and every mounted project page re-reads `projects.get`
 * when it moves.
 *
 * It lives in this renderer only. Another window learns of the change at its own next re-read.
 */
import { useSyncExternalStore } from 'react';

let epoch = 0;
const listeners = new Set<() => void>();

/** A coverage change has been applied: every library reader re-reads. */
export function bumpLibraryEpoch(): void {
  epoch += 1;
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function current(): number {
  return epoch;
}

/** The epoch, re-rendering the caller each time it moves. */
export function useLibraryEpoch(): number {
  return useSyncExternalStore(subscribe, current, current);
}
