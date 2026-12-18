# Second Look — design rationale and local results

## The problem

The Dec 17 Pump.fun 6H Paper Sprint replays six hours of pump.fun
bonding-curve flow against a 10 SOL paper bankroll: at most 5 open
positions, each buy capped at 1% of the curve's real SOL reserve, roughly
1.25% curve fees per side plus a fixed transaction fee per order, and
2-slot order latency. Ranking is by net PnL on an unseen 6-hour window,
with guardrails requiring round trips of at least 0.01 SOL on at least 20
distinct coins and drawdown of at most 50%.

The fee structure is the strategy. A round trip costs roughly 2.5% in
curve fees before slippage and the fixed transaction fee, and the 1%
reserve cap keeps tickets small, so the fixed fee is not negligible
either. Any entry whose expected move does not clear that toll with room
to spare is a donation. Most launches go nowhere; the edge, if any, is in
refusing almost all of them.

## The Dec 16 lesson

The previous day's edition of this sprint was run with a much looser
filter: it traded 114 coins and finished its dev window at a net
-0.103 SOL. That is the overtrading failure mode in one line — plausible
launches are abundant, each one individually defensible, and collectively
they bleed the fee toll. Second Look is built as the deliberate opposite:
fewer, higher-conviction entries, sized by signal strength, with
minimum-size pacing probes used only to keep the 20-coin guardrail
reachable.

## Entry design

Candidates are judged only on their opening tape, within 4 slots of
creation, while the bonding curve still has convexity:

- **Independent confirmation.** 2–3 distinct non-creator buyers. One
  outside buyer is noise; four or more in the opening slots smells like a
  bundled cluster that will exit together.
- **Real money, not one wallet.** At least 0.3 SOL of net inflow and of
  non-creator buy volume, with no single outside wallet above 70% of
  outside buys, and outside sells under 15% of outside buys.
- **Creator alignment.** The creator bought 0.02–1.5 SOL — some skin in
  the game, but not the whole float — and has not sold. A creator sell
  before entry disqualifies the coin; a creator sell while holding exits
  immediately.
- **Confirmed, not vertical.** Price up 3–60% from creation and still at
  least 93% of its opening high. Below 3% there is no confirmation; above
  60% the move is likely spent and we would be exit liquidity.
- **Reserve band.** Real reserve between 2 and 30 SOL. Below 2 SOL the
  1% cap strangles ticket size so fees dominate any plausible move; above
  30 SOL the curve is already deep, convexity is gone, and the opening
  move is spent.

Same-batch candidates are ranked by a simple conviction score —
independent buyers and real inflow count most, a confirmed-but-not-
vertical move counts a little, buyer concentration counts against — and
at most two new positions open per batch, so one frantic slot cannot fill
the whole book with correlated launches. Each mint gets at most one entry
attempt.

## Sizing and risk

Tickets run 0.06–0.12 SOL scaled by conviction, always respecting the 1%
reserve cap, with total committed exposure capped at 1.2 SOL and at most
5 main positions. Ticket size shrinks as equity slips below the starting
bankroll (full size at or above 9.8 SOL, 65% below that, 40% below
9.5 SOL): a cold tape gets smaller bets, not the same bets louder. New
entries halt entirely if equity falls 20% below its peak, well inside the
50% drawdown guardrail.

## Exits

Positions are valued at constant-product liquidation proceeds net of
curve fees, not marginal price — what we would actually receive, not what
the last print says. Exit rules, in effect:

- creator sell: exit immediately, the thesis is over;
- stop-loss at -8% of cost on liquidation value;
- take-profit at +30%;
- trailing stop: once up 12%, exit on a 10% give-back from the peak
  liquidation ratio;
- time exit after 35 slots — launch momentum resolves fast or not at all;
- flow-fade exit: sharply negative net flow over the last 30 slots while
  underwater.

A 400-slot cooldown follows each closed coin.

## Guardrail pacing probes

Selectivity fights the 20-distinct-coin guardrail: in a quiet tape the
filter may legitimately fire fewer than 20 times. Rather than loosening
the filter — the Dec 16 mistake — the bot paces minimum-size probes
(0.015 SOL, just over the 0.01 SOL round-trip floor) against a target of
24 coins spread over the window. Probes buy the most liquid recently
traded curve never traded before (real reserve at least 8 SOL, so the
round trip costs little beyond the fixed fees and the 1% cap easily
clears the probe size) and sell on landing. They are a guardrail
mechanism, not a signal, and are sized to cost as little as possible.

## Determinism

No clock, no environment, no randomness, no network. Iteration runs only
over insertion-ordered maps fed by the batch stream, with mint-string
tie-breaks where a ranking needs one, so two executions on the same
window match.

## Local dev results

On the published local dev window, the shipped bot finished at
**+0.0046 SOL net PnL** (precisely +0.004593823 SOL) across **53 coins**
traded, with the guardrails met (at least 20 distinct round-trip coins,
drawdown inside the 50% cap).

That is a small positive number, and it should be read honestly: it says
the selective filter roughly clears its fee toll on the dev window, not
that it has a large edge. The contrast that matters is against the
Dec 16 edition's -0.103 SOL over 114 coins — selectivity turned a clear
bleed into roughly break-even-plus. Parameters were chosen for robustness
on an unseen window (round-number thresholds, conviction sizing, hard
risk halt) rather than tuned to squeeze the dev window, because a bot
overfit to one six-hour tape is exactly what the unseen final window
punishes. No claim is made about final-window performance; the prize
requires net PnL above zero there, and that is genuinely uncertain.
