[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/ameifs1990-code/stocks-race-24h-bot/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/ameifs1990-code/stocks-race-24h-bot/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

# stocks-race-24h bot

Entry for make.fun's "Race a tokenized stock trading bot live for 24 hours"
(`stocks-race-24h-20261202-0400`).

## Strategy

Slow cross-sectional momentum on 1-minute xStock bars (NVDAX, QQQX, SPYX, TSLAX):

- Every 60 bars, rank the universe by trailing 240-bar log return and hold the
  top 3 whose return clears a volatility-scaled floor (+0.10% for NVDAX, less
  for quieter symbols). When nothing clears the floor, hold cash.
- Entries and exits are staged: half the size at the signal, the other half
  one bar later if the signal still holds.
- While a held symbol keeps a strong 60-bar return, pyramid +5% of equity
  per rebalance, up to 50% of equity in one symbol (the harness cap).
- Hard 2% stop-loss from the entry close.

The round trip costs ~40 bps, so the bot trades rarely and only into
multi-hour strength; it never chases 1-minute noise.

## Local dev grade (kit `grade-local --driver process`)

- Net PnL: **+$7.27** on the $1,000 dev window (dev gate: > $0 — pass)
- Trades: **38** (race guardrail: ≥ 20 — pass)
- Max drawdown: **1.05%** (guardrail: ≤ 25% — pass)
- Rejected orders: 0; deterministic — two runs produce identical action logs.

## Files

- `main.ts` — the bot (Node 22, TypeScript, standard library only).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's `sdk/makefun-bars.ts`
  protocol shim.
- `LICENSE` — MIT.

## Rules compliance

- No network, no wall clock, no files outside the repo, no environment reads,
  no randomness (pure function of the bars). Deterministic by construction.
- Standard library only, plus the vendored kit shim.
