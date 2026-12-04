# STRATEGY.md — BaseDip

## The bot

BaseDip buys the base, then holds the rally. It trades ETH and RAY only,
never SOL, makes exactly two buys on the practice window, and never sells:
the replay's own end-of-window sale closes the positions.

## Why this shape

The practice window (288 fifteen-minute candles, 2026-12-01 to 2026-12-04)
has one clear structure: the three assets chop in a narrow range for about
two and a half days and then run together in the last half day
(ETH +9.5%, SOL +7.1%, RAY +9.9% close to close). I tested the obvious
active systems against the kit's own replay engine before settling on this
one — 15-minute mean reversion, momentum rotation, Donchian swings,
breakout entries with trailing stops, take-profit on overbought readings,
and late-window profit-taking, about a hundred parameter variants in all.
Every one of them scored below simply holding, for the same reason: the
chop is noise, the 0.3% fee per trade eats any edge in it, and the rally
is steady, so every exit rule sells too early and rebuys higher. The
house momentum baseline, for reference, scores 0.805e12 on the practice
window with 212 trades. Doing less wins here.

## Entry rule (per asset)

Buy when both hold, evaluated on closes already seen:

1. **Flat base** — the 64-close (16-hour) return is within ±1.5%.
   Before 65 closes exist the return is unknown, which counts as flat.
2. **At the base low** — the current close is within 0.75% of the lowest
   of the last 64 closes. The band is deliberately wider than a near-exact
   touch: on the practice window the 0.5% band made RAY wait for a retest
   that only arrived 11 steps later at a higher price, while 0.75% buys
   the low when it first appears.

Or as a backstop: at step 160 (about 40 hours in) the asset is bought
whatever the base looks like, so the bot never sits in cash all window.
Each asset is bought at most once.

## Weights

- **ETH 65%** of total holdings — the anchor. On the practice window it
  has the best risk-adjusted profile: nearly the highest gain with the
  shallowest drawdown (buy-and-hold ETH alone: final 1.0886 BTC, worst
  drawdown 1.81%).
- **RAY 35%** — the kicker. It gains the most in the rally but draws down
  the deepest on its own (final 1.0921 BTC, drawdown 4.73%), so it gets
  the smaller weight.
- **SOL 0%** — never bought: lowest gain and a deep drawdown on the
  practice window.

A buy's size is capped by the BTC actually on hand, so a buy the replay
would reject for insufficient BTC is never sent.

## Exits

None. No take-profit, no stop-loss, no trailing stop. Every exit rule
tested scored below holding through the rally. The positions are closed
by the replay's end-of-window sale.

## Bookkeeping

All money is BigInt integer math, the replay's own rules: pBTC balances,
quantities in 10^-12 units, prices in pBTC, 0.3% fee, fills at the next
candle's open. The bot tracks its BTC balance and positions exactly, keeps
at most one order outstanding, and only sizes a buy from a balance it
knows is exact — so no order it sends can be rejected. It is fully
deterministic: no randomness, no clock, no network, no file reads; the
same lines in give the same decisions out.

## Measured practice-window result

Run through the kit's own replay engine on the practice dataset
(`dataset/`, 288 steps, 2026-12-01T00:15Z–2026-12-04T00:00Z):

- **Score: 1,081,339,128,623 pBTC** (final 1.1012 BTC × (1 − 0.0180))
- Final BTC: 1.1012, worst drawdown: 1.80%, filled trades: 2
  (buy ETH 65% at step 64, buy RAY 35% at step 91)
- For comparison: buy-and-hold ETH alone scores 1,068,867,639,025;
  the live dev leaderboard's rank 3 sits at 1,083,676,671,912. This entry
  lands just under that line on practice — the best of ~110 variants
  tested, and the design is deliberately un-fitted: two entries, no exits,
  no parameter knife-edge (neighbouring weights 60/40–75/25 all score
  within 0.2% of it).

## Risks for the final window

The final window (2026-12-11–2026-12-14) is different data. If it trends
from the start instead of basing, the backstop buys at step 160 at
whatever price then rules — the dip entry may fire late or at a higher
price than an immediate buy. If it falls all window, the bot holds the
dip buys down; the 65/35 split and the absence of exits mean the
drawdown is whatever the assets do. The design bets, explicitly, that a
flat base followed by a run — the practice window's shape — is the more
likely shape, and that in a falling window doing little loses least.
