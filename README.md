# DipSnap Grid — RSI-Gated Mean-Reversion Ladder Scalp

[![make.fun](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/berkahmuse/btc-race-4h-berkahmuse/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/berkahmuse/btc-race-4h-berkahmuse/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)

Entry for the [make.fun bounty **btc-race-4h-20261129-1500 — "BTC scalp race on 1-minute bars: race a trading bot live for 4 hours"**](https://make.fun/bounty/btc-race-4h-20261129-1500).

## Strategy

Long-only RSI-gated mean-reversion ladder scalp on CBBTC (Coinbase Wrapped BTC) vs USDC, trading 1-minute bars in the `agent-fun/bars-replay/v1` protocol:

- **Buy the dip, laddered:** the reference is SMA(30) of closes — the short-term mean. The bot buys one $100 tranche (the minimum notional) each time the close steps 13 bps below a trailing buy level that follows the price upward, so tranches scale in as a dip deepens. A buy is only taken while RSI(14) < 65, so it never chases an overbought top. At most 10 tranches ($1,000 = full equity).
- **Exit on mean reversion:** after a buy, a sell level is set 18 bps above the buy close; when the close reaches it, one tranche is sold. Two tranches are always kept as a drift core, so the bot stays exposed to the market's upward drift.
- **Trailing stop / hard stop:** if the close falls 1% below SMA(30), the whole position is flattened at once and the ladder resets.
- **Costs:** a full-size round trip pays ~26 bps in fees, slippage and impact, so each ladder rung is sized to clear that — buy 13 bps below the trailing mean, sell 18 bps above the buy. One order per bar at most; every order caps slippage at 100 bps.

Orders decided on bar *k* fill at bar *k+1*'s open (protocol latency). Fully deterministic — no clock, no randomness, no environment reads.

## Dev-window result (local grade, kit harness)

| Metric | Value |
|---|---|
| Net PnL | **+$4.116147** |
| Trades | 76 |
| Max drawdown | 1.9241% |
| Win rate | 66.7% |
| Fees | $3.842431 (net PnL at 2× fees: +$0.268991) |
| Guardrails | met on dev (76 trades, DD well under 25%) |

Two local `grade-local` runs produce byte-identical action logs (`action_log_sha256 db2ea704f080cd0977287c3b0879619e217e46a26ba14c909ab0104071a39738`).

Baselines on the same dev window, for comparison: buy-and-hold +$6.39 (1 trade), momentum +$6.06 (1 trade), rsi-bollinger −$41.12 (20 trades), ema-cross −$91.37 (55 trades), adx-momentum −$43.26 (31 trades). The 1-minute bars are nearly a random walk with a +1.04% drift over the window (stdev 5.7 bps/bar), so frequent trading only pays when each rung clears the ~15 bps round-trip cost at $100 size — the ladder does that, while the baselines either trade once or churn at a loss.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, stdlib only)
- `vendor/makefun-bars.ts` — the kit's protocol shim, copied byte-for-byte
- `.makefun/owner.json` — claim file (wallet CnLniiw3PHTymsZvCiMw54wA84dv4ghELdKQMGhB8PbT)
- `LICENSE` — MIT
