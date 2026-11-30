/**
 * §53.3's legend words and §53.4's track words: the label each drawn ring carries before its
 * clock's age, and the strip's title, its `NOW` mark and its ghost's labels. The panel and the
 * track import them and never restate them.
 */

/** The words the `CONDITION` panel draws, ring labels and track labels alike. */
export interface ConditionCopy {
  /** The interaction clock's legend label. */
  readonly signal: string;
  /** The commit clock's legend label. */
  readonly material: string;
  /** The track's title. Never names the strip after debt: staleness is not health (§33.1). */
  readonly trackTitle: string;
  /** The mark on the stored rung. */
  readonly now: string;
  /** The ghost's visible label, built from the wire's horizon — never a literal day count. */
  readonly horizon: (horizonDays: number) => string;
  /** The ghost's accessible name: the horizon and the rung, and no consequence wording. */
  readonly ghostName: (horizonDays: number, signal: string) => string;
}

export const CONDITION_COPY: ConditionCopy = Object.freeze({
  // ‹COPY› interim — the user's words replace this before v1.0.0
  signal: '‹COPY: ring label; draft SIGNAL›',
  // ‹COPY› interim — the user's words replace this before v1.0.0
  material: '‹COPY: ring label; draft MATERIAL›',
  // ‹COPY› interim — the user's words replace this before v1.0.0
  trackTitle: '‹COPY: names the strip; draft CONDITION TRACK›',
  // ‹COPY› interim — the user's words replace this before v1.0.0
  now: '‹COPY: draft NOW›',
  // ‹COPY› interim — the user's words replace this before v1.0.0
  horizon: (horizonDays: number) => `‹COPY: horizon from the wire; draft +${String(horizonDays)}d›`,
  // ‹COPY› interim — the user's words replace this before v1.0.0
  ghostName: (horizonDays: number, signal: string) =>
    `‹COPY: rung and horizon only; draft +${String(horizonDays)} days: ${signal}›`,
});
