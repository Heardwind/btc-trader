# Backtest Evaluation Report

**Generated**: 2026-12-03 16:42:43

## Decision: REJECT

**Quality Score: 45 / 100**
**Legacy Verdict: Abandon**

## Blocking Reasons

- excessive_drawdown
- short_test_period

## Dimension Scores

| Dimension | Score | Max |
|-----------|------:|----:|
| Sample Size | 16 | 20 |
| Expectancy | 6 | 20 |
| Risk Management | 0 | 20 |
| Robustness | 3 | 20 |
| Execution Realism | 20 | 20 |

## Key Metrics

- **Profit Factor**: 1.05
- **Expectancy**: 0.135% per trade

## Red Flags

- 🔴 **excessive_drawdown**: Max drawdown 58.84% meets or exceeds the 50% hard ceiling — catastrophic risk.
- 🟡 **short_test_period**: Only 3 years tested — may miss regime changes (minimum 5 recommended).

## Input Parameters

- **total_trades**: 137
- **win_rate**: 45.26
- **avg_win_pct**: 6.2526
- **avg_loss_pct**: 4.9231
- **max_drawdown_pct**: 58.84
- **years_tested**: 3
- **num_parameters**: 5
- **slippage_tested**: True
- **max_acceptable_drawdown_pct**: 50
