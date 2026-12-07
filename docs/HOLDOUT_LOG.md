# Holdout log

Every run that reads results from the reserved holdout (2025-07-01..2026-12-01) is recorded here. The first row is the one-time final evaluation; later rows are labelled re-runs.

| Opened at (UTC) | Run | Rules hash | Source fingerprint | Command |
|---|---|---|---|---|
| 2026-12-07T09:46:04.447Z | FINAL EVALUATION (first opening) | 24a9a9cb34f988e8… | 00c28db1fc780e6d… | `ALLOW_HOLDOUT=1 FROZEN_RULES_SHA256=… node dist/backtest/long-history.js holdout` |
| 2026-12-07T10:13:24.949Z | re-run #1 after opening — after fixing D1 (paper restart) and D2 (short-history crash) and the shared-planner refactor; checks that holdout results are unchanged | 24a9a9cb34f988e8… | bdf4dbffb4b0a499… | `ALLOW_HOLDOUT=1 FROZEN_RULES_SHA256=… node dist/backtest/long-history.js holdout` |
