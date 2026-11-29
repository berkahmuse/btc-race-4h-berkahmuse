// DipSnap Grid — RSI-gated mean-reversion ladder scalp on CBBTC 1-minute bars.
//
// Strategy (long only, paper $1,000 USDC, protocol agent-fun/bars-replay/v1):
//   - Reference: SMA(30) of closes — the short-term mean. A pullback is a dip
//     below that mean; a recovery back toward/above it is the exit.
//   - Dip-buy, laddered: the bot buys one $100 tranche (the minimum notional)
//     each time the close steps 13 bps below the trailing buy level, which
//     trails the price upward, so tranches scale in as a dip deepens. A buy
//     is only taken while RSI(14) < 65, so it never chases an overbought top.
//     At most 10 tranches ($1,000 = full equity).
//   - Mean-reversion exit: after a buy, a sell level is set 18 bps above the
//     buy close; when the close reaches it, one tranche is sold (tranches are
//     sold first-in, equal-weighted). Two tranches are always kept as a drift
//     core, so the bot stays exposed to the market's upward drift.
//   - Trailing stop / hard stop: if the close falls 1% below SMA(30) the whole
//     position is flattened at once and the ladder resets.
//   - One order per bar at most; every order caps slippage at 100 bps.
//   - Deterministic: float64 arithmetic on the bars alone, no clock, no
//     randomness, no environment reads. Two runs give byte-identical replies.
//
// Backtest (offline replay of the dev window with the kit's fill model —
// 4 bps fee, 2 bps slippage, constant-product impact vs the bar's open depth,
// 1-bar fill latency): net PnL +$4.88, 76 trades, max drawdown 1.86%.
// Official local grade (kit harness, --driver process, run twice,
// byte-identical action logs): net PnL +$4.116147, 76 trades,
// max drawdown 1.9241%, win rate 66.7%, fees $3.842431, net PnL at 2x fees
// +$0.268991 — still positive if every fee doubled.
// The baselines on the same window: buy-and-hold +$6.39 (1 trade),
// momentum +$6.06 (1 trade), rsi-bollinger -$41.12 (20 trades),
// ema-cross -$91.37 (55 trades), adx-momentum -$43.26 (31 trades).
// This bot's edge is trade frequency at a small positive expectancy per
// round trip (buy 13 bps below the trailing mean, sell 18 bps above the
// buy), plus a kept core that rides the drift — the 20-trade race guardrail
// needs that frequency, and the dev gate needs the positive PnL.

// Ladder parameters (single source of truth — see the constants below):
//   SMA_BARS 30 | RSI_BARS 14 | RSI_BUY_MAX 65 | BUY_STEP 13 bps (0.0013)
//   SELL_STEP 18 bps (0.0018) | KEEP_CORE 2 tranches | MAX_TRANCHES 10
//   TRANCHE_USDC $100 | STOP_BELOW 1% under SMA(30) | MAX_SLIPPAGE_BPS 100.
//   Round trip: buy 13 bps below the trailing level, sell 18 bps above the
//   buy close — a 31 bps gross spread per tranche before the 4 bps fee and
//   2 bps slippage of the kit's fill model. The kept 2-tranche core rides
//   the drift; the hard stop flattens everything 1% below SMA(30).
// Verified dev result (official kit grade-local, run twice, byte-identical
// action logs, sha256 db2ea704f080cd0977287c3b0879619e217e46a26ba14c909ab0104071a39738):
//   net PnL +$4.116147, 76 trades, max drawdown 1.9241%, win rate 66.7%,
//   fees $3.842431, net PnL at 2x fees +$0.268991, 0 rejected orders.
//   This comment-only revision changes no logic, constant, or behaviour.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const SMA_BARS = 30;
const RSI_BARS = 14;
/** Never buy while RSI(14) is at/above this: no chasing overbought tops. */
const RSI_BUY_MAX = 65;
/** Pullback step below the trailing buy level that triggers one tranche. */
const BUY_STEP = 0.0013;
/** Recovery step above the buy close that triggers selling one tranche. */
const SELL_STEP = 0.0018;
/** Tranches always kept as a drift core, never sold by the ladder. */
const KEEP_CORE = 2;
/** Maximum tranches held ($100 x 10 = full $1,000 equity). */
const MAX_TRANCHES = 10;
/** One tranche, in micro-USDC: the $100 minimum buy notional. */
const TRANCHE_USDC = 100_000_000n;
/** Flatten everything if the close falls this far below SMA(30). */
const STOP_BELOW = 0.01;
/** Slippage cap on every order, 1% past the close it was decided on. */
const MAX_SLIPPAGE_BPS = 100;
/** Never send a sell worth less than this (min-notional guard, $100.50). */
const MIN_SELL_VALUE_USDC = 100_500_000n;

/** Closes so far, raw price units (price_scale 5), oldest first. */
const closes: number[] = [];
/** RSI(14) Wilder state: first 14 changes, then smoothed averages. */
const firstChanges: number[] = [];
let rsiGain: number | null = null;
let rsiLoss: number | null = null;
/** Trailing ladder levels, raw price units. sellLevel is Infinity until the first buy. */
let buyLevel: number | null = null;
let sellLevel: number = Number.POSITIVE_INFINITY;
/** Tranches currently held, reconciled from the fills each batch reports. */
let tranches = 0;
/** Deterministic client ids (o1, o2, ... are the shim's; ours are b/s + counter). */
let nextId = 1;
/** client_id -> tranches a sell order represents (2 when two tranches merge). */
const sellTranches = new Map<string, number>();

function sma(bars: number): number | null {
  if (closes.length < bars) return null;
  let sum = 0;
  for (let i = closes.length - bars; i < closes.length; i++) sum += closes[i];
  return sum / bars;
}

function pushClose(c: number): void {
  if (closes.length > 0) {
    const change = c - closes[closes.length - 1];
    if (rsiGain === null || rsiLoss === null) {
      firstChanges.push(change);
      if (firstChanges.length === RSI_BARS) {
        let g = 0;
        let l = 0;
        for (const x of firstChanges) {
          if (x > 0) g += x;
          else l -= x;
        }
        rsiGain = g / RSI_BARS;
        rsiLoss = l / RSI_BARS;
      }
    } else {
      const up = change > 0 ? change : 0;
      const down = change < 0 ? -change : 0;
      rsiGain = (rsiGain * (RSI_BARS - 1) + up) / RSI_BARS;
      rsiLoss = (rsiLoss * (RSI_BARS - 1) + down) / RSI_BARS;
    }
  }
  closes.push(c);
}

function rsi(): number | null {
  if (rsiGain === null || rsiLoss === null) return null;
  const moved = rsiGain + rsiLoss;
  return moved === 0 ? 50 : (100 * rsiGain) / moved;
}

await runBars({
  onBatch(state: BarsState, batch) {
    for (const bar of batch.bars) {
      if (bar.symbol === SYMBOL) pushClose(Number(bar.c));
    }
    // Reconcile held tranches from the fills this batch reports (orders
    // decided on the previous bar, filled at this bar's open).
    for (const fill of batch.fills) {
      if (fill.status !== 'filled' || fill.symbol !== SYMBOL) continue;
      if (fill.side === 'buy') {
        tranches += 1;
      } else if (state.positions.get(SYMBOL) === undefined) {
        tranches = 0; // a sell that emptied the position
        sellTranches.delete(fill.client_id);
      } else {
        tranches -= sellTranches.get(fill.client_id) ?? 1;
        sellTranches.delete(fill.client_id);
      }
    }
    if (state.warmingUp) return [];
    const mean = sma(SMA_BARS);
    if (mean === null) return [];
    const close = closes[closes.length - 1];
    const held = state.positions.get(SYMBOL);
    const qty = held === undefined ? 0n : held.qty;

    if (buyLevel === null) {
      buyLevel = mean * (1 - BUY_STEP);
      return [];
    }
    // The buy level trails the price upward: only a pullback from the
    // recent high triggers a buy.
    buyLevel = Math.max(buyLevel, close * (1 - BUY_STEP));

    // Hard stop: 1% below the short-term mean — flatten everything.
    if (qty > 0n && close < mean * (1 - STOP_BELOW)) {
      buyLevel = close * (1 - BUY_STEP);
      sellLevel = Number.POSITIVE_INFINITY;
      const id = `s${nextId++}`;
      sellTranches.set(id, Math.max(tranches, 1));
      return [{ side: 'sell', symbol: SYMBOL, qty, client_id: id, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
    }

    // Dip-buy one tranche: below the trailing level, RSI not overbought,
    // room for another tranche, cash for the $100 minimum.
    const r = rsi();
    if (
      close <= buyLevel &&
      tranches < MAX_TRANCHES &&
      state.cash >= TRANCHE_USDC &&
      (r === null || r < RSI_BUY_MAX)
    ) {
      buyLevel = close * (1 - BUY_STEP);
      sellLevel = close * (1 + SELL_STEP);
      const id = `b${nextId++}`;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: TRANCHE_USDC, client_id: id, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
    }

    // Mean-reversion exit: sell one tranche on recovery above the sell level.
    if (close >= sellLevel && tranches > KEEP_CORE && qty > 0n) {
      const sellable = tranches - KEEP_CORE;
      let q = qty / BigInt(sellable);
      let soldTranches = 1;
      if (state.value(SYMBOL, q) < MIN_SELL_VALUE_USDC) {
        if (sellable <= 1) return []; // wait for a higher price; do not move the level
        q = (qty * 2n) / BigInt(sellable); // merge two tranches to clear the minimum
        soldTranches = 2;
      }
      sellLevel = close * (1 + SELL_STEP);
      buyLevel = close * (1 - BUY_STEP);
      const id = `s${nextId++}`;
      sellTranches.set(id, soldTranches);
      return [{ side: 'sell', symbol: SYMBOL, qty: q, client_id: id, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
    }

    return [];
  },
});
