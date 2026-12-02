# Stocks race (24h) — hybrid dip ladder + trend bot

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/redsparksz/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/redsparksz/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Bot for `stocks-race-24h-20261202-0400`: trades four tokenized US stocks
(NVDAX, QQQX, SPYX, TSLAX) on 1-minute xStocks bars, $1,000 paper, long
only. Ranked by net PnL on a live 24-hour window, with a guardrail of at
least 20 trades and max drawdown ≤ 25%.

## Why this design

These are slow markets: per-minute return std is 0.4–3.2 bps and 53–88%
of bars are flat, while a full-size round trip costs ~42 bps. Every kit
baseline that trades often is deep in the red on the dev window
(momentum −$36.40, ema-cross −$64.77, rsi-bollinger −$31.87,
adx-momentum −$54.51); buy-and-hold makes only +$1.96. The money is in
the few real swings: NVDAX ran +531 bps over 240 bars in the US session,
TSLAX +224 bps.

## The two engines

- **Dip ladder (the profit engine).** $120 tranches at 50 bps steps below
  the 60-bar high (levels 50–250, max 4 open per symbol). Each tranche
  exits at +200 / −300 bps, or after 240 bars. No dip buys while the
  60-bar return is worse than −100 bps or the 240-bar return worse than
  −300 bps; 5-bar cooldown between dip buys of one symbol. A one-shot
  rally chase per symbol ($150) when the market runs with no dip filled.
- **Trend position (the big-move rider).** Buys $300 of NVDAX or TSLAX
  when the 60-bar return is ≥ +40 bps and the 120-bar return ≥ +20 bps,
  exits at +400 / −200 bps, on a 120 bps trailing stop, when the 60-bar
  return turns ≤ −40 bps, or after 720 bars.

## Downside rules

- **No new entries after bar 1200.** A position opened later cannot
  complete its cycle before the forced flatten at the window end.
- **Wide stops, no tight trailing stop on the ladder.** Tight exits were
  tested and lose: they turn recoverable dips into realised losses plus
  re-entry fees.
- **Guardrail insurance.** If the bot is short of the 20-trade bar after
  bar 1200, it runs small $60 clips on the strongest symbol until it
  reaches 20 trades or bar 1380. It never fires on the dev window.

## Evidence (Python replica, exact engine math)

Replica validated: reproduces the kit's buy-and-hold grade to the cent
(+$1.959454, fees $2.002965, max DD 1.4772874%).

| window | PnL | trades | max DD |
|--------|-----|--------|--------|
| dev (full) | +$18.85 | 38 | 0.97% |
| first half (0–720) | +$22.90 | 18 | 0.69% |
| second half (720–1440) | −$5.60 | 22 | 0.68% |
| middle (360–1080) | −$1.61 | 27 | 0.98% |
| dev at 2x fees | +$13.05 | 38 | — |

Honest caveat: the dev window is one up-day. A race day that grinds
down all day will lose money (the second half shows −$5.60); the bot is
built to lose less than a buy-and-hold there and win more on an up day,
not to predict the day's direction.
