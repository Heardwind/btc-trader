# Backtest Evaluation Report

**Generated**: 2026-12-03 16:42:42

## Decision: REJECT

**Quality Score: 55 / 100**
**Legacy Verdict: Abandon**

## Blocking Reasons

- excessive_drawdown
- short_test_period

## Dimension Scores

| Dimension | Score | Max |
|-----------|------:|----:|
| Sample Size | 10 | 20 |
| Expectancy | 20 | 20 |
| Risk Management | 0 | 20 |
| Robustness | 5 | 20 |
| Execution Realism | 20 | 20 |

## Key Metrics

- **Profit Factor**: 1.64
- **Expectancy**: 2.838% per trade

## Red Flags

- 🔴 **excessive_drawdown**: Max drawdown 68.62% meets or exceeds the 50% hard ceiling — catastrophic risk.
- 🟡 **short_test_period**: Only 3 years tested — may miss regime changes (minimum 5 recommended).

## Input Parameters

- **total_trades**: 57
- **win_rate**: 35.09
- **avg_win_pct**: 20.7342
- **avg_loss_pct**: 6.8369
- **max_drawdown_pct**: 68.62
- **years_tested**: 3
- **num_parameters**: 1
- **slippage_tested**: True
- **max_acceptable_drawdown_pct**: 50
