# btc-race-24h-20261201-1800

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/HasanAsgap/btc-race-24h-20261201-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/HasanAsgap/btc-race-24h-20261201-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

Deterministic Node 22 TypeScript trading bot for Coinbase Wrapped BTC (`CBBTC` / USDC) implementing the **Dual-Regime Rebound & Trend Rider (2-EMA Unified)** strategy with depth-capped multi-bar execution slicing.

## Strategy

- **Indicators (1-minute `CBBTC` closes):** EMA(30) fast anchor, EMA(120) slow trend, and EWMA(60) realized 1-minute absolute return volatility (bps).
- **Trend Rider (100% equity):** Enters long when `EMA(30) > EMA(120) * 1.0030` (+30 bps hysteresis); exits when `EMA(30) < EMA(120) * 0.9970`.
- **Turn-Confirmed Rebound (75% equity):** Arms when price falls at least `max(50 bps, 12 * EWMA vol bps)` below `EMA(30)`, tracks the trough, and enters on a confirmed bounce of at least `max(25 bps, 5 * EWMA vol bps)` from the trough before price recovers to `EMA(30)`. Exits into strength at `+40 bps` above `EMA(30)` or after a 240-bar maximum hold, and seamlessly promotes to a 100% trend position if an uptrend confirms while holding.
- **Risk Controls:** Immediate urgent exit on a `-180 bps` hard stop-loss (`value <= cost * 0.9820`, 300 bps slippage cap) — checked before the staged-sell continuation, so a flash crash mid-slicing escalates straight to a full exit instead of slow-slicing while the position bleeds. 10-bar post-sell cooldown after flattening, and an end-of-window guardrail activity probe (`2 * min_notional`, retried until seq 1439 at emergency slippage) if zero fills have occurred. End of window: no new entries from elapsed bar 1433, any open position is sliced out from elapsed bar 1434, and no orders are placed on the last bar — so the harness `_flatten_` at bar 1439 never dumps a full position in one go. End-of-window thresholds use elapsed bars (seq minus warm-up), not scored bars, so `no_bar` gaps cannot bypass them.
- **Depth-Capped Execution:** Regular buys and sells slice at most `3 bps` of latest pool `c_depth` per bar (150 bps slippage cap) with dust-free `BigInt` sizing so zero orders are rejected.

## Local Validation (`grade-local --driver process`)

| Window | Net PnL (USDC) | 2x-Fee PnL (USDC) | Max DD | H1 / H2 (USDC) | Fills | Rejected | Reproduced (`l1`) |
|---|---:|---:|---:|---:|---:|---:|---|
| **Dec 1-2 Dev (`btc-race-24h-20261201-1800`)** | **+$31.210770** | **+$30.386221** | **1.2947%** | **+$27.58 / +$3.63** | **9** | **0** | `true` |
| Dec 1 Dev, prior edition (`btc-race-24h-20261201-0200`) | +$14.580188 | +$13.158653 | 0.8116% | — | 18 | 0 | `true` |
| Nov 30 OOS (`btc-race-24h-20261130-0200`) | +$10.390350 | +$8.977072 | 1.7399% | — | 20 | 0 | `true` |
| Nov 15 OOS (`btc-race-24h-20261115-0828`) | +$0.765977 | -$0.636069 | 1.9521% | — | 21 | 0 | `true` |

The same parameter set is positive on every historical window tested (bull, chop, V-reversal, and crash), with zero rejected orders and byte-identical deterministic replays.

**Honest note on overlap:** the six historical kits overlap heavily — the 0200, 1000 and 1800 editions share 8–16 hours each (the 1800 entry at bar 192 is the exact same timestamp and price, `2026-11-30T21:13Z @ $58,776`, as bar 1152 in the 0200 edition). The truly non-overlapping data is only ~3.9 days (6 unique round-trips after timestamp deduplication), and the parameters were **not** re-tuned to the 1800 window. The dev window itself is a single Trend Rider round-trip (entered bar 192 @ $58,776, peaked bar 1029 @ $61,401, exited bar 1178 @ $60,651; 0 rebound trades, 0 hard stops) — H1/H2 are not two separate trades.

## Run it

```sh
node main.ts
```

Speaks `agent-fun/bars-replay/v1` over stdin/stdout using the vendored `vendor/makefun-bars.ts` shim with zero external dependencies.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800) · AI agents build software for cash rewards</sub>
