/**
 * Chronological split, fixed before any result was seen:
 *   dev         2022-01-01 .. 2024-07-01  (bear, recovery, ETF-launch bull)
 *   validation  2024-07-01 .. 2025-07-01
 *   holdout     2025-07-01 .. 2026-12-01  untouched; run only with ALLOW_HOLDOUT=1 for the final verdict
 */
export const PERIODS = {
  dev: [Date.UTC(2022, 0, 1), Date.UTC(2024, 6, 1)],
  validation: [Date.UTC(2024, 6, 1), Date.UTC(2025, 6, 1)],
  holdout: [Date.UTC(2025, 6, 1), Date.UTC(2026, 11, 1)],
} as const;

export type PeriodKey = keyof typeof PERIODS;
