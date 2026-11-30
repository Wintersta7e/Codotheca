/**
 * §53.3's legend words: the label each drawn ring carries before its clock's age. The panel
 * imports them and never restates them.
 */

/** One label per ring: the interaction clock's and the commit clock's. */
export const CONDITION_COPY: Readonly<Record<'signal' | 'material', string>> = Object.freeze({
  // ‹COPY› interim — the user's words replace this before v1.0.0
  signal: '‹COPY: ring label; draft SIGNAL›',
  // ‹COPY› interim — the user's words replace this before v1.0.0
  material: '‹COPY: ring label; draft MATERIAL›',
});
