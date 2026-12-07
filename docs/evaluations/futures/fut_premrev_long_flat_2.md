# Backtest Evaluation Report

**Generated**: 2026-12-03 16:42:43

## Decision: REJECT

**Quality Score: 49 / 100**
**Legacy Verdict: Abandon**

## Blocking Reasons

- excessive_drawdown
- short_test_period

## Dimension Scores

| Dimension | Score | Max |
|-----------|------:|----:|
| Sample Size | 13 | 20 |
| Expectancy | 13 | 20 |
| Risk Management | 0 | 20 |
| Robustness | 3 | 20 |
| Execution Realism | 20 | 20 |

## Key Metrics

- **Profit Factor**: 1.38
- **Expectancy**: 0.979% per trade

## Red Flags

- 🔴 **excessive_drawdown**: Max drawdown 55.69% meets or exceeds the 50% hard ceiling — catastrophic risk.
- 🟡 **short_test_period**: Only 3 years tested — may miss regime changes (minimum 5 recommended).

## Input Parameters

- **total_trades**: 84
- **win_rate**: 47.62
- **avg_win_pct**: 7.5242
- **avg_loss_pct**: 4.9722
- **max_drawdown_pct**: 55.69
- **years_tested**: 3
- **num_parameters**: 5
- **slippage_tested**: True
- **max_acceptable_drawdown_pct**: 50
