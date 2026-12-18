// Second Look — Pump.fun 6H Paper Sprint (Dec 17) bot.
//
// Deterministic paper-trading bot for pumpfun-replay/v2 (10 SOL paper,
// max 5 open positions, each buy capped at 1% of the curve's real SOL
// reserve, ~1.25% curve fees per side plus 0.000105 SOL tx fee per order,
// 2-slot latency, ranked by net PnL on an unseen 6-hour window).
//
// Design stance, learned from the Dec 16 edition of this sprint (114
// coins traded, net -0.103 SOL on its dev window): buying almost every
// plausible launch pays the ~2.5% round-trip fee toll far too often.
// This edition is deliberately more selective — fewer, higher-conviction
// entries, sized by signal strength — and uses minimum-size pacing
// probes only to keep the 20-coin round-trip guardrail reachable.
//
// Entry thesis: in the first slots after creation the bonding curve
// still has convexity, but only launches with independent confirmation
// are worth the fee toll. A candidate must show, within 4 slots of its
// CreateEvent:
//   - 2-3 distinct non-creator buyers (one buyer is noise; four or more
//     in the opening slots smells like a bundled cluster),
//   - real money behind them (net inflow and non-creator buys both
//     meaningful, no single wallet dominating),
//   - a creator who bought a modest amount and has not sold,
//   - little sell pressure, price confirmed up but not already vertical,
//     and still near its high,
//   - enough real reserve that the 1%-of-reserve cap allows a ticket
//     whose upside can clear fees, without the curve being so large the
//     opening move is already spent.
// Candidates in the same batch are ranked by a simple conviction score
// and at most two new positions open per batch, so one frantic slot
// cannot fill the whole book with correlated launches.
//
// Exits value the position at constant-product liquidation proceeds net
// of curve fees, not marginal price: stop-loss, take-profit, trailing
// stop, creator-sell exit, flow-fade exit, and a time exit. Ticket size
// shrinks as equity falls below the starting bankroll, and new entries
// halt well inside the 50% drawdown guardrail.
//
// Deterministic: no clock, no environment, no randomness, no network;
// iteration only over insertion-ordered maps fed by the batch stream,
// with mint-string tie-breaks where a ranking needs one.

import { runBot, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1e9;

// --- entry filters (opening tape only) ---
const MAX_AGE = 4; // slots since CreateEvent
const MIN_BUYERS = 2; // distinct non-creator buyers
const MAX_BUYERS = 3; // more this early smells bundled
const MIN_BUYS = 2;
const MIN_NET_SOL = 0.3; // net inflow over the opening tape
const MIN_OTHERS_SOL = 0.3; // non-creator buy volume
const MAX_SELL_RATIO = 0.15; // others' sells / others' buys
const MIN_DEV_BUY_SOL = 0.02; // creator has some skin in the game
const MAX_DEV_BUY_SOL = 1.5; // ...but is not the whole float
const MAX_BUYER_SHARE = 0.7; // no single outside wallet dominates
const MIN_PRICE_UP = 0.03; // momentum confirmed
const MAX_PRICE_UP = 0.6; // not already vertical
const NEAR_HIGH = 0.93; // still near the opening high
const MIN_REAL_SOL = 2; // 1% cap then allows >= 0.02 SOL tickets: below
// this reserve the cap strangles size so fees dominate any plausible move
const MAX_REAL_SOL = 30; // beyond this the opening move is spent: the
// curve is already deep, convexity is gone, and we would be exit liquidity

// --- sizing ---
const BASE_TICKET_SOL = 0.06;
const MAX_TICKET_SOL = 0.12;
const MIN_BUY_SOL = 0.011; // above the 0.01 round-trip guardrail floor
const MAX_EXPOSURE_SOL = 1.2;
const MAX_MAIN = 5;
const MAX_NEW_PER_BATCH = 2;
const BUY_SLIPPAGE_BPS = 2000;

// --- exits (ratios of liquidation value to cost) ---
const STOP_LOSS = 0.08;
const TAKE_PROFIT = 0.3;
const TRAIL_ARM = 0.12;
const TRAIL = 0.1;
const MAX_HOLD = 35; // slots; launch momentum resolves fast or not at all
const FADE_WINDOW = 30;
const FADE_NET_SOL = -0.5;
const COOLDOWN = 400;
const MAX_ENTRIES_PER_MINT = 1;

// --- guardrail pacing probes ---
const WINDOW_SLOTS = 54_000; // ~6h at ~0.4 s/slot
const TARGET_COINS = 24; // guardrail is 20; aim a little past it
const PROBE_SOL = 0.015; // minimum-size, just over the 0.01 floor
const PROBE_MIN_REAL_SOL = 8; // liquid curves only, so the exit is cheap

// --- risk halt ---
const HALT_DRAWDOWN = 0.2; // stop new entries 20% below peak equity

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: Pubkey;
  price: number;
}

interface Held {
  entrySlot: number;
  peakRatio: number;
  committed: number; // SOL sent in buys (filled or pending)
  probe: boolean;
  devSold: boolean;
}

interface Candidate {
  mint: Pubkey;
  score: number;
  ticket: number;
}

const tapes = new Map<Pubkey, Tick[]>();
const createdSlot = new Map<Pubkey, number>();
const creatorOf = new Map<Pubkey, Pubkey>();
const createPrice = new Map<Pubkey, number>();
const held = new Map<Pubkey, Held>();
const entriesUsed = new Map<Pubkey, number>();
const coolUntil = new Map<Pubkey, number>();
const tradedCoins = new Set<Pubkey>(); // filled buys >= 0.01 SOL
let startSlot = -1;
let peakEquity = 10;
let halted = false;

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

/** Liquidation proceeds in SOL for `tokens` on a curve, net of ~1.25% fees. */
function liquidationSol(vQuote: bigint, vToken: bigint, tokens: bigint): number {
  if (tokens === 0n || vToken === 0n) return 0;
  const gross = (Number(vQuote) / SOL) * (Number(tokens) / (Number(vToken) + Number(tokens)));
  return gross * 0.9875;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (startSlot < 0) startSlot = slot;
    const orders: OrderInput[] = [];
    const txSol = Number(state.txFeeLamports()) / SOL;
    let freeSol = Number(state.freeCashLamports()) / SOL;

    // Fold this batch's trades into per-coin tapes.
    const touched = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        createdSlot.set(e.mint, e.slot);
        creatorOf.set(e.mint, e.creator);
        createPrice.set(e.mint, priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)));
      } else if (e.event === 'TradeEvent') {
        let tape = tapes.get(e.mint);
        if (tape === undefined) {
          tape = [];
          tapes.set(e.mint, tape);
        }
        tape.push({
          slot: e.slot,
          isBuy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / SOL,
          user: e.user,
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        });
        touched.add(e.mint);
        if (!e.is_buy && creatorOf.get(e.mint) === e.user) {
          const m = held.get(e.mint);
          if (m) m.devSold = true;
        }
      }
    }
    // Prune stale tapes so memory stays bounded over 6 hours.
    if (slot % 500 === 0) {
      for (const [mint, tape] of tapes) {
        while (tape.length > 0 && tape[0].slot < slot - 400) tape.shift();
        if (tape.length === 0 && !held.has(mint)) {
          tapes.delete(mint);
          createdSlot.delete(mint);
          creatorOf.delete(mint);
          createPrice.delete(mint);
        }
      }
    }

    // Record filled buys for the guardrail count; drop meta for closed coins.
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled' && BigInt(f.quote_lamports) >= 10_000_000n) {
        tradedCoins.add(f.mint);
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && ![...state.pending.values()].some((p) => p.order.mint === mint)) {
        held.delete(mint);
        coolUntil.set(mint, slot + COOLDOWN);
      }
    }

    const pendingMints = new Set<Pubkey>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // Equity estimate for the drawdown halt and ticket scaling.
    let equity = Number(state.cash) / SOL;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve) equity += liquidationSol(curve.virtual_quote_reserves, curve.virtual_token_reserves, pos.token_amount);
    }
    if (equity > peakEquity) peakEquity = equity;
    if (!halted && equity < peakEquity * (1 - HALT_DRAWDOWN)) halted = true;
    // Shrink tickets as equity slips below the starting bankroll: a cold
    // tape gets smaller bets, not the same bets louder.
    const ticketScale = equity >= 9.8 ? 1 : equity >= 9.5 ? 0.65 : 0.4;

    // --- exits first: they free slots and cash for entries below ---
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      const meta = held.get(mint);
      if (curve === undefined || curve.complete || meta === undefined) continue;
      if (pendingMints.has(mint)) continue;
      const cost = Number(pos.cost_lamports) / SOL;
      if (cost <= 0) continue;
      const value = liquidationSol(curve.virtual_quote_reserves, curve.virtual_token_reserves, pos.token_amount);
      const ratio = value / cost;
      if (ratio > meta.peakRatio) meta.peakRatio = ratio;

      let exit = false;
      if (meta.probe || meta.devSold) exit = true; // probes sell at once; creator selling ends the thesis
      else if (ratio <= 1 - STOP_LOSS) exit = true;
      else if (ratio >= 1 + TAKE_PROFIT) exit = true;
      else if (meta.peakRatio >= 1 + TRAIL_ARM && ratio <= meta.peakRatio * (1 - TRAIL)) exit = true;
      else if (slot - meta.entrySlot >= MAX_HOLD) exit = true;
      else {
        const tape = tapes.get(mint) ?? [];
        let net = 0;
        for (const t of tape) if (t.slot > slot - FADE_WINDOW) net += t.isBuy ? t.sol : -t.sol;
        if (net < FADE_NET_SOL && ratio < 1) exit = true;
      }
      if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        pendingMints.add(mint);
      }
    }

    let buysThisBatch = 0;
    const slotsFree = () =>
      state.hello.caps.max_open_positions -
      state.committedPositionCount() -
      buysThisBatch;
    const exposure = () => [...held.values()].reduce((s, h) => s + h.committed, 0);

    const sendBuy = (mint: Pubkey, wantSol: number, probe: boolean): boolean => {
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const amount = Math.min(wantSol, capSol);
      if (amount < MIN_BUY_SOL) return false;
      if (freeSol < amount + txSol) return false;
      if (orders.length >= state.hello.caps.max_orders_per_batch) return false;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amount * SOL)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      freeSol -= amount + txSol;
      buysThisBatch += 1;
      held.set(mint, { entrySlot: slot, peakRatio: 1, committed: amount, probe, devSold: false });
      pendingMints.add(mint);
      return true;
    };

    // --- selective opening-tape entries, ranked within the batch ---
    if (!halted && exposure() < MAX_EXPOSURE_SOL) {
      const candidates: Candidate[] = [];
      for (const mint of touched) {
        if (held.has(mint) || pendingMints.has(mint)) continue;
        if ((entriesUsed.get(mint) ?? 0) >= MAX_ENTRIES_PER_MINT) continue;
        if (slot < (coolUntil.get(mint) ?? 0)) continue;
        const born = createdSlot.get(mint);
        if (born === undefined || slot - born > MAX_AGE) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;

        const tape = tapes.get(mint) ?? [];
        const creator = creatorOf.get(mint);
        let net = 0;
        let buys = 0;
        let high = 0;
        let devBuy = 0;
        let devSold = false;
        let soldByOthers = 0;
        let boughtByOthers = 0;
        const buyerSol = new Map<Pubkey, number>();
        for (const t of tape) {
          net += t.isBuy ? t.sol : -t.sol;
          if (t.price > high) high = t.price;
          if (t.user === creator) {
            if (t.isBuy) devBuy += t.sol;
            else devSold = true;
          } else if (t.isBuy) {
            buys += 1;
            boughtByOthers += t.sol;
            buyerSol.set(t.user, (buyerSol.get(t.user) ?? 0) + t.sol);
          } else {
            soldByOthers += t.sol;
          }
        }
        if (devSold || devBuy < MIN_DEV_BUY_SOL || devBuy > MAX_DEV_BUY_SOL) continue;
        if (buys < MIN_BUYS || buyerSol.size < MIN_BUYERS || buyerSol.size > MAX_BUYERS) continue;
        if (net < MIN_NET_SOL || boughtByOthers < MIN_OTHERS_SOL) continue;
        if (soldByOthers / boughtByOthers > MAX_SELL_RATIO) continue;
        const topShare = Math.max(...buyerSol.values()) / boughtByOthers;
        if (topShare > MAX_BUYER_SHARE) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const startPrice = createPrice.get(mint) ?? tape[0]?.price ?? 0;
        if (startPrice <= 0 || price <= 0) continue;
        const up = price / startPrice - 1;
        if (up < MIN_PRICE_UP || up > MAX_PRICE_UP) continue;
        if (high > 0 && price < high * NEAR_HIGH) continue;

        // Conviction score: independent buyers and real inflow count
        // most; a confirmed-but-not-vertical move counts a little.
        const score =
          buyerSol.size * 1.0 +
          Math.min(boughtByOthers, 3) * 0.5 +
          Math.min(net, 3) * 0.3 +
          Math.min(up, 0.4) * 0.5 -
          topShare * 0.5;
        const ticket = Math.min(
          MAX_TICKET_SOL,
          (BASE_TICKET_SOL + Math.max(0, score - 2.5) * 0.02) * ticketScale,
        );
        candidates.push({ mint, score, ticket });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let opened = 0;
      const mainOpen = [...held.values()].filter((h) => !h.probe).length;
      for (const c of candidates) {
        if (opened >= MAX_NEW_PER_BATCH) break;
        if (mainOpen + opened >= MAX_MAIN || slotsFree() <= 0) break;
        if (exposure() >= MAX_EXPOSURE_SOL) break;
        if (sendBuy(c.mint, c.ticket, false)) {
          entriesUsed.set(c.mint, (entriesUsed.get(c.mint) ?? 0) + 1);
          opened += 1;
        }
      }
    }

    // --- guardrail pacing probes (minimum size, sold on landing) ---
    const elapsed = slot - startSlot;
    const paceTarget = Math.min(TARGET_COINS, Math.floor((elapsed / WINDOW_SLOTS) * TARGET_COINS) + 2);
    const probeOpen = [...held.values()].some((h) => h.probe);
    if (!probeOpen && tradedCoins.size < paceTarget && slotsFree() > 0) {
      // Prefer the most liquid recently traded curve we have never
      // traded: deep reserve means the round trip costs little beyond
      // the fixed fees, and the 1% cap easily clears the probe size.
      let best: Pubkey | null = null;
      let bestReal = 0;
      for (const mint of touched) {
        if (held.has(mint) || pendingMints.has(mint) || tradedCoins.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < PROBE_MIN_REAL_SOL) continue;
        if (realSol > bestReal || (realSol === bestReal && best !== null && mint < best)) {
          bestReal = realSol;
          best = mint;
        }
      }
      if (best !== null) sendBuy(best, PROBE_SOL, true);
    }

    return orders;
  },
});
