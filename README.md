# Second Look — Pump.fun 6H Paper Sprint Bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/xiaoxiao87ns/makefun-pump17/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/xiaoxiao87ns/makefun-pump17/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Bounty: [Pump.fun 6H Paper Sprint (Dec 17): Free Entry, Top 10 Paid](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

## Strategy

A deterministic, selective launch filter for the pump.fun replay
(`pumpfun-replay/v2`: 10 SOL paper bankroll, at most 5 open positions, each
buy capped at 1% of the curve's real SOL reserve, ~1.25% curve fees per
side plus a fixed transaction fee, 2-slot latency, ranked by net PnL on an
unseen 6-hour window, with guardrails of round trips of at least 0.01 SOL
on at least 20 distinct coins and at most 50% drawdown).

The core lesson from the Dec 16 edition of this sprint — 114 coins traded
for a net -0.103 SOL on its dev window — is that buying almost every
plausible launch pays the round-trip fee toll far too often. Second Look
trades far less, and only with independent confirmation:

- **Opening-tape filter:** a candidate must appear within 4 slots of its
  creation with 2–3 distinct non-creator buyers (one is noise; four or
  more that early smells like a bundled cluster), at least 0.3 SOL of net
  inflow and non-creator buying, no single outside wallet above 70% of
  outside buys, and sell pressure under 15% of outside buys.
- **Creator check:** the creator must have bought a modest amount
  (0.02–1.5 SOL) and must not have sold. A creator sell at any point while
  holding ends the thesis immediately.
- **Price and reserve band:** price confirmed up 3–60% from creation (not
  already vertical), still within 93% of its opening high, and real
  reserve between 2 and 30 SOL — deep enough that the 1% cap allows a
  ticket whose upside can clear fees, shallow enough that the opening
  move is not already spent.
- **Ranking and sizing:** same-batch candidates rank by a conviction score
  (independent buyers and real inflow weighted most); at most two new
  positions open per batch so one frantic slot cannot fill the book with
  correlated launches. Tickets run 0.06–0.12 SOL by conviction, shrink as
  equity slips below the starting bankroll, and total exposure is capped
  at 1.2 SOL.
- **Exits:** valued at constant-product liquidation proceeds net of curve
  fees, not marginal price — 8% stop-loss, 30% take-profit, a trailing
  stop armed at +12%, a 35-slot time exit, a flow-fade exit when recent
  net flow turns sharply negative underwater, and immediate exit on a
  creator sell.
- **Guardrail pacing probes:** minimum-size (0.015 SOL) probes on the most
  liquid untouched curves, sold on landing, keep the 20-coin round-trip
  guardrail reachable without forcing real entries in a quiet tape.
- **Risk halt:** new entries stop if equity falls 20% below its peak,
  well inside the 50% drawdown guardrail.

The bot is fully deterministic: no clock, no environment reads, no
randomness, no network. Iteration runs only over insertion-ordered maps
fed by the batch stream, with mint-string tie-breaks where a ranking
needs one.

## Run

Requires Node 22.18 or later (TypeScript runs as-is):

```
node main.ts
```

It speaks the `pumpfun-replay/v2` line protocol on stdin/stdout via the
vendored shim in `vendor/makefun-bot.ts`.

## Development

Design rationale and honest local dev-window numbers are documented in
[docs/strategy.md](docs/strategy.md). The shipped parameters were chosen
for robustness on an unseen window, not for overfitting the dev window.
