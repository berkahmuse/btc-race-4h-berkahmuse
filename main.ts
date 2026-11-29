// DipSnap Grid — RSI-gated mean-reversion ladder scalp (rebuilt in-session).
//
// Long-only scalp on CBBTC/USDC, 1-minute bars, protocol agent-fun/bars-replay/v1.
// The harness sends one hello message (universe, capital, caps, fees, seed),
// then one batch per minute — each batch carries the bar that just closed,
// the fills of the orders sent on the previous batch, and the account — and
// this bot answers every batch with exactly one reply echoing its seq,
// carrying at most one order. Orders decided on bar k fill at bar k+1's open.
//
// Strategy (re-implemented here from the entry README's prose spec):
// - Reference: SMA(30) of closes. A trailing buy level follows the price
//   upward; each time the close steps 13 bps below it, buy one $100
//   tranche, so tranches scale in as a dip deepens — but only below the
//   mean, so the bot buys dips under SMA(30) and never chases a pullback
//   from a high above it. A buy is only taken while RSI(14) < 65, so it
//   never chases an overbought top. At most 10 tranches ($1,000 = full
//   equity). After a buy the level resets to that close, so the next rung
//   needs a further 13 bps step down.
// - Exit: each tranche carries a sell level 18 bps above its buy close
//   (the close of the bar the buy was decided on). When the close reaches
//   it, one tranche is sold — the reached one with the lowest level first,
//   so a partial recovery banks the cheapest rung. Two tranches are
//   always kept as a drift core, so the bot stays exposed to drift.
// - Stop: if the close falls 1% below SMA(30), flatten the whole position
//   at once and reset the ladder (the trailing level restarts from the
//   mean, so the next buy waits for a fresh 13 bps step below it).
// - Costs: a full-size round trip pays ~26 bps in fees, slippage and impact;
//   the 13 bps buy step + 18 bps sell step clear that per rung. One order
//   per bar at most; every order caps slippage at 100 bps.
// - Fully deterministic: no clock, no randomness, no environment reads.

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";

const SYMBOL = "CBBTC";
const SMA_BARS = 30;
const RSI_BARS = 14;
const RSI_BUY_MAX = 65;
const BUY_STEP_BPS = 13;
const SELL_STEP_BPS = 18;
const KEEP_CORE = 2;
const MAX_TRANCHES = 10;
const STOP_BELOW_BPS = 100; // 1% below SMA(30)
const MAX_SLIPPAGE_BPS = 100;

interface Tranche {
  price: number; // buy close of the tranche: the close of the bar its buy was decided on
  qty: bigint; // filled asset quantity
}

// --- indicator state (built bar by bar from closes) ---
const closes: number[] = [];
let prevClose: number | null = null;
let changeCount = 0;
let gainSum = 0;
let lossSum = 0;
let avgGain = 0;
let avgLoss = 0;
let rsiSeeded = false;

// --- ladder state ---
let buyLevel: number | null = null; // trailing level the buy steps measure from
const tranches: Tranche[] = []; // filled buys, oldest first
let pendingBuys = 0; // buys sent, fill not yet reported
let pendingBuyRef: number | null = null; // close of the bar the pending buy was decided on
const pendingSells = new Map<string, Tranche>(); // sell client_id -> tranche
let flattenPending = false; // a flatten-all sell is in flight

function rsiNow(): number | null {
  if (!rsiSeeded) return null;
  if (avgLoss === 0) return 100;
  return 100 - 100 / (1 + avgGain / avgLoss);
}

function smaNow(): number | null {
  if (closes.length < SMA_BARS) return null;
  let sum = 0;
  for (let i = closes.length - SMA_BARS; i < closes.length; i++) {
    sum += closes[i] as number;
  }
  return sum / SMA_BARS;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return [];
  const close = Number(bar.c);

  // Fold in the fills of the orders decided on the previous batch. A buy
  // fill becomes a tranche (its sell level sits 18 bps above its buy
  // close); a rejected sell puts its tranche back on the ladder; a
  // flatten fill clears it.
  for (const fill of batch.fills) {
    if (fill.symbol !== SYMBOL) continue;
    if (fill.side === "buy") {
      pendingBuys = Math.max(0, pendingBuys - 1);
      if (fill.status === "filled") {
        tranches.push({ price: pendingBuyRef ?? Number(fill.price), qty: BigInt(fill.qty) });
      }
      pendingBuyRef = null;
    } else {
      const tranche = pendingSells.get(fill.client_id);
      pendingSells.delete(fill.client_id);
      if (tranche === undefined) continue;
      if (fill.status === "filled") {
        if (tranche.qty === 0n) {
          // Flatten fill: the whole ladder is gone; reset it.
          tranches.length = 0;
          buyLevel = null;
          flattenPending = false;
        }
      } else if (tranche.qty === 0n) {
        // Flatten rejected: position still held, ladder intact.
        flattenPending = false;
      } else {
        // Ordinary sell rejected: the tranche is still held; put it back
        // at the front, it was the oldest.
        tranches.unshift(tranche);
      }
    }
  }

  // Update the indicators with this bar's close (Wilder RSI(14)).
  if (prevClose !== null) {
    const change = close - prevClose;
    const gain = Math.max(change, 0);
    const loss = Math.max(-change, 0);
    if (!rsiSeeded) {
      gainSum += gain;
      lossSum += loss;
      changeCount += 1;
      if (changeCount >= RSI_BARS) {
        avgGain = gainSum / RSI_BARS;
        avgLoss = lossSum / RSI_BARS;
        rsiSeeded = true;
      }
    } else {
      avgGain = (avgGain * (RSI_BARS - 1) + gain) / RSI_BARS;
      avgLoss = (avgLoss * (RSI_BARS - 1) + loss) / RSI_BARS;
    }
  }
  prevClose = close;
  closes.push(close);

  const mean = smaNow();
  const rsi = rsiNow();
  if (mean === null || rsi === null) return [];
  if (state.warmingUp) return [];

  const heldQty = state.positions.get(SYMBOL)?.qty ?? 0n;
  const stopLine = mean * (1 - STOP_BELOW_BPS / 10000);

  // Hard stop: close 1% below SMA(30) -> flatten the whole position at once.
  // Wait out any sell already in flight so the flatten cannot double-sell.
  if (!flattenPending && pendingSells.size === 0 && heldQty > 0n && close <= stopLine) {
    flattenPending = true;
    const id = state.clientId();
    pendingSells.set(id, { price: 0, qty: 0n });
    return [
      { side: "sell", symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id },
    ];
  }

  // Mean-reversion exit: each tranche carries its own sell level (18 bps
  // above its buy close — the close of the bar the buy was decided on).
  // When the close reaches a tranche's level, sell that tranche — the
  // reached one with the lowest level first, so a partial recovery banks
  // the cheapest rung while the ladder unwinds. Two tranches are always
  // kept as a drift core. One order per bar, so this returns at once.
  if (!flattenPending && pendingSells.size === 0 && tranches.length > KEEP_CORE) {
    let sellIdx = -1;
    let sellLevel = Infinity;
    for (let i = 0; i < tranches.length; i++) {
      const level = (tranches[i] as Tranche).price * (1 + SELL_STEP_BPS / 10000);
      if (close >= level && level < sellLevel) {
        sellLevel = level;
        sellIdx = i;
      }
    }
    if (sellIdx >= 0) {
      const tranche = (tranches.splice(sellIdx, 1)[0] as Tranche);
      const id = state.clientId();
      pendingSells.set(id, tranche);
      return [
        { side: "sell", symbol: SYMBOL, qty: tranche.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id },
      ];
    }
  }

  // Ladder buy: the trailing buy level follows the price upward; buy one
  // $100 tranche (the minimum notional from hello) each time the close
  // steps 13 bps below it, but only below the mean — the dip must sit
  // under SMA(30), so no pullback from a high above the mean is bought.
  // Gated on RSI(14) < 65. After a buy the level resets to that close,
  // so the next rung needs a further 13 bps step down as the dip deepens.
  if (buyLevel === null) buyLevel = mean;
  if (close > buyLevel) buyLevel = close;
  const trancheNotional = BigInt(state.hello.fees.min_notional_quote_units);
  if (
    !flattenPending &&
    pendingSells.size === 0 &&
    tranches.length + pendingBuys < MAX_TRANCHES &&
    rsi < RSI_BUY_MAX &&
    close <= mean &&
    state.cash >= trancheNotional &&
    state.weightRoom(SYMBOL) >= trancheNotional &&
    close <= buyLevel * (1 - BUY_STEP_BPS / 10000)
  ) {
    buyLevel = close;
    pendingBuys += 1;
    pendingBuyRef = close;
    return [
      { side: "buy", symbol: SYMBOL, notional_quote_units: trancheNotional, max_slippage_bps: MAX_SLIPPAGE_BPS },
    ];
  }

  return [];
}

await runBars({ onBatch });
