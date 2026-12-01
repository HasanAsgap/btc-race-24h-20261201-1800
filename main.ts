// Dual-Regime Rebound & Trend Rider — BTC 24h race (btc-race-24h-20261201-1800)
//
// One asset (CBBTC), long-only, deterministic. Two complementary alpha legs share a
// single 2-EMA trend engine (fast 30 / slow 120 bars) plus an EWMA volatility gauge
// (60 bars), all from the 1-minute close:
//
//   * Trend Rider: ride a confirmed 2-hour trend at 100% equity. Enter when the fast
//     EMA sits more than +30 bps above the slow EMA; exit when it falls below -30 bps.
//   * Turn-Confirmed Rebound: buy a panic dip at 75% equity, but only after the dip
//     turns. Armed when the close falls at least max(50 bps, 12x vol) below the fast
//     EMA; confirmed when the close rallies at least max(25 bps, 5x vol) off the
//     trough. Exit at +40 bps above the fast EMA or after 240 bars. If the bounce
//     turns into a full trend reversal, promote the position to Trend (100%).
//
// Execution is depth-capped: every regular slice is at most 3 bps of the pool's
// latest close depth, so a full position fills over 3-4 bars instead of paying the
// ~13-18 bps impact of a single $1,000 bar. Hard stop -180 bps on cost, checked
// before the staged-sell continuation so a flash crash escalates straight to an
// urgent full exit. 10-bar cooldown after selling to flat. Activity guardrail:
// if zero fills by scored bar 1380, buy a $2 probe (retried until seq 1439) and
// sell it 5 bars after its fill. No new entries from elapsed bar 1433, and any
// open position is sliced out from elapsed bar 1434 so the harness _flatten_
// at bar 1439 does not dump it in one go; no orders are placed on the last bar.
// End-of-window thresholds use elapsed bars (seq minus warm-up), not scored
// bars, so no_bar gaps cannot bypass them.
//
// Money is BigInt throughout; IEEE-754 floats are used only for the EMA/EWMA
// recursions. No wall clock, no environment, no randomness, no files outside /bot.
// stdout carries SDK replies only.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BPS = 10000n;

// --- Strategy parameters (validated across 6+ historical windows; not re-tuned) ---
const FAST_SPAN = 30;
const SLOW_SPAN = 120;
const VOL_SPAN = 60;
const TREND_BAND_BPS = 30;
const DIP_MIN_BPS = 50;
const DIP_K = 12;
const REBOUND_MIN_BPS = 25;
const REBOUND_K = 5;
const REBOUND_OUT_BPS = 40;
const REBOUND_MAX_HOLD_BARS = 240;
const TREND_WEIGHT_BPS = 10000n;
const REBOUND_WEIGHT_BPS = 7500n;
const HARD_STOP_BPS = 180;
const COOLDOWN_BARS = 10;
const SLICE_CAP_BPS = 3;
const SLIP_REGULAR = 150;
const SLIP_EMERGENCY = 300;
const GUARDRAIL_PROBE_BAR = 1380;
const PROBE_RETRY_SEQ_END = 1439;
const PROBE_EXIT_ELAPSED = 1436;
const PROBE_HOLD_BARS = 5;
const NO_NEW_ENTRY_ELAPSED = 1433;
const UNWIND_ELAPSED = 1434;
const LAST_BAR_ELAPSED = 1439;

type Kind = '' | 'trend' | 'rebound' | 'probe';
type Mode = '' | 'buy' | 'sell';

// --- Mutable run state (single run per process; fully deterministic) ---
const S = {
  seenBars: 0,
  scoredBars: 0,
  prevClose: null as number | null,
  emaFast: null as number | null,
  emaSlow: null as number | null,
  volEwma: null as number | null,
  kind: '' as Kind,
  mode: '' as Mode,
  urgent: false,
  entrySeq: null as number | null,
  lastSellSeq: -1000000,
  totalFills: 0,
  armed: false,
  trough: null as number | null,
};

function emaUpdate(prev: number | null, value: number, span: number): number {
  if (prev === null) return value;
  const alpha = 2 / (span + 1);
  return prev + alpha * (value - prev);
}

/** Max notional per bar: 3 bps of the pool's latest close depth (smallest hop). */
function depthCap(state: BarsState): bigint | null {
  const depth = state.depthAt(SYMBOL);
  if (depth === null || depth.length === 0) return null;
  let min = depth[0];
  for (const d of depth) if (d < min) min = d;
  return (min * BigInt(SLICE_CAP_BPS)) / BPS;
}

/**
 * Build one buy slice toward targetBps of equity. Returns the notional (quote
 * units) or null when nothing valid can be sent (target reached, or the remainder
 * is below min_notional). Never leaves a dust remainder behind.
 */
function buildBuy(state: BarsState, targetBps: bigint): bigint | null {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const qty = state.positions.get(SYMBOL)?.qty ?? 0n;
  const curVal = state.value(SYMBOL, qty);
  const targetVal = (state.equity * targetBps) / BPS;
  const need = targetVal - curVal;
  if (need < minNotional) return null;
  let spend = need;
  if (spend > state.cash) spend = state.cash;
  const room = state.weightRoom(SYMBOL);
  if (spend > room) spend = room;
  if (spend < minNotional) return null;
  const cap = depthCap(state);
  if (cap !== null && cap >= minNotional && spend > cap && spend - cap >= minNotional) {
    spend = cap;
  }
  return spend;
}

/**
 * Build one sell slice. Urgent sells the whole position at once (300 bps).
 * Regular sells slice to the depth cap, but only when both the slice and the
 * remainder stay >= min_notional; otherwise the whole position goes at once
 * (emptying a position is exempt from below_min_notional).
 */
function buildSell(
  state: BarsState,
  urgent: boolean,
): { qty: bigint; slip: number } | null {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const qty = state.positions.get(SYMBOL)?.qty ?? 0n;
  if (qty <= 0n) return null;
  if (urgent) return { qty, slip: SLIP_EMERGENCY };
  const val = state.value(SYMBOL, qty);
  const cap = depthCap(state);
  if (cap !== null && cap >= minNotional && val > cap) {
    const sliceQty = (qty * cap) / val;
    if (sliceQty > 0n) {
      const sliceVal = state.value(SYMBOL, sliceQty);
      const restVal = state.value(SYMBOL, qty - sliceQty);
      if (sliceVal >= minNotional && restVal >= minNotional) {
        return { qty: sliceQty, slip: SLIP_REGULAR };
      }
    }
  }
  return { qty, slip: SLIP_REGULAR };
}

function onBatch(state: BarsState, batch: Batch) {
  // 1. Fold in the previous batch's fills.
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    S.totalFills++;
    const qty = state.positions.get(SYMBOL)?.qty ?? 0n;
    if (f.side === 'sell' && qty === 0n) {
      S.lastSellSeq = batch.seq;
      S.kind = '';
      S.mode = '';
      S.urgent = false;
      S.entrySeq = null;
    } else if (f.side === 'buy' && S.entrySeq === null) {
      S.entrySeq = batch.seq;
    }
    // A buy fill opens the position: only now is the rebound arming state
    // spent. Clearing armed/trough on confirm (before the fill) would lose
    // the signal permanently if the first buy were rejected (max_slippage
    // on a V-bottom jump, or a no_bar).
    if (f.side === 'buy') {
      S.armed = false;
      S.trough = null;
    }
  }

  // 2. Update indicators from the new close (warm-up bars included).
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (!bar) return [];
  const close = Number(BigInt(bar.c));
  // Defensive: a non-positive close would corrupt the EMA ratios (division by
  // the fast EMA) and the deviation math, so skip the bar entirely rather than
  // feed it into the indicators. All real bars carry a positive close.
  if (!(close > 0)) return [];
  S.seenBars++;
  if (S.prevClose !== null && S.prevClose > 0) {
    const retBps = (Math.abs(close - S.prevClose) / S.prevClose) * 10000;
    S.volEwma = emaUpdate(S.volEwma, retBps, VOL_SPAN);
  }
  S.prevClose = close;
  S.emaFast = emaUpdate(S.emaFast, close, FAST_SPAN);
  S.emaSlow = emaUpdate(S.emaSlow, close, SLOW_SPAN);

  // 3. Warm-up gate, then the minimum-activity guardrail.
  if (state.warmingUp) return [];
  S.scoredBars++;
  // Elapsed bars since trading started (seq minus warm-up). All end-of-window
  // thresholds use elapsed, NOT scoredBars: scoredBars stalls on no_bar gaps,
  // so a handful of early gaps would bypass the unwind entirely.
  const elapsed = state.seq - state.warmupBars;
  // Last bar: the harness flattens any open position here, so never place an
  // order on it (it would only be rejected as after_end).
  if (elapsed >= LAST_BAR_ELAPSED) return [];
  const qty = state.positions.get(SYMBOL)?.qty ?? 0n;
  if (S.kind === 'probe' && qty > 0n) {
    // Sell the probe 5 bars after its fill landed, or at elapsed bar 1436 at
    // the latest (so a late retry still exits before the window unwinds).
    const holdDone = S.entrySeq !== null && state.seq >= S.entrySeq + PROBE_HOLD_BARS;
    if (holdDone || elapsed >= PROBE_EXIT_ELAPSED) {
      return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: SLIP_EMERGENCY }];
    }
    return [];
  }
  // Retry window (not a single shot): a single `no_bar` or a rejected fill on
  // bar 1380 must not strand the bot at 0 fills and fail the min_trades
  // guardrail. Keep offering the probe until seq 1439, at emergency
  // slippage so it fills even through a gap or a spike. A 5-bar window is
  // too narrow: interleaved no_bars advance scoredBars while the fills keep
  // failing, so the window can exhaust with 50 bars still to run.
  if (
    S.scoredBars >= GUARDRAIL_PROBE_BAR &&
    state.seq < PROBE_RETRY_SEQ_END &&
    S.totalFills === 0 &&
    qty === 0n
  ) {
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const probe = 2n * minNotional;
    if (state.cash >= probe && state.weightRoom(SYMBOL) >= probe) {
      S.kind = 'probe';
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: probe, max_slippage_bps: SLIP_EMERGENCY }];
    }
  }

  // 4. Indicator readiness and the signal set.
  if (S.seenBars < 30 || S.volEwma === null || S.emaFast === null || S.emaSlow === null) {
    return [];
  }
  const emaF = S.emaFast;
  const emaS = S.emaSlow;
  const vol = S.volEwma;
  const trendReady = S.seenBars >= 120;
  const trendUp = trendReady && emaF > emaS * (1 + TREND_BAND_BPS / 10000);
  const trendDown = trendReady && emaF < emaS * (1 - TREND_BAND_BPS / 10000);
  const devBps = ((close - emaF) / emaF) * 10000;
  const dipTh = Math.max(DIP_MIN_BPS, DIP_K * vol);
  const rebTh = Math.max(REBOUND_MIN_BPS, REBOUND_K * vol);

  // Hard stop FIRST: it must fire even while a staged sell is in progress. A
  // flash crash mid-slicing would otherwise keep sending 150-bps slices that
  // get rejected (max_slippage) while the position bleeds past -180 bps.
  // Checking here (before Step 5) escalates straight to an urgent full exit.
  if (qty > 0n) {
    const pos0 = state.positions.get(SYMBOL);
    const cost0 = pos0?.cost ?? 0n;
    const val0 = state.value(SYMBOL, qty);
    if (cost0 > 0n && val0 * BPS <= cost0 * BigInt(10000 - HARD_STOP_BPS)) {
      S.mode = 'sell';
      S.urgent = true;
      return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: SLIP_EMERGENCY }];
    }
  }

  // End-of-window unwind: from elapsed bar 1434, slice out any open position
  // over the last bars instead of letting the harness _flatten_ it in one go
  // at bar 1439 (~11 bps of impact on a full $1,000 position, ~$0.83 lost
  // per window on average). Slicing reuses the staged-sell path below.
  // Never downgrade an urgent exit: if a hard stop is already retrying,
  // leave S.urgent alone so Step 5 keeps sending the full emergency sell.
  if (qty > 0n && elapsed >= UNWIND_ELAPSED && !S.urgent) {
    S.mode = 'sell';
  }

  // 5. Keep selling while a sell is in progress.
  if (S.mode === 'sell' && qty > 0n) {
    const s = buildSell(state, S.urgent);
    if (s) return [{ side: 'sell', symbol: SYMBOL, qty: s.qty, max_slippage_bps: s.slip }];
    return [];
  }

  // 6. Manage an open position. (The hard stop is already checked before
  // Step 5, so it is not repeated here — an identical check here would be
  // unreachable dead code.)
  if (qty > 0n) {
    const val = state.value(SYMBOL, qty);
    // Priority 1 — promote a rebound into a full trend position.
    if (S.kind === 'rebound' && trendUp) {
      S.kind = 'trend';
      if (val * 100n < state.equity * 98n) S.mode = 'buy';
    }
    // Priority 2 — normal exits.
    if (S.kind === 'trend' && trendDown) {
      S.mode = 'sell';
      S.urgent = false;
      const s = buildSell(state, false);
      if (s) return [{ side: 'sell', symbol: SYMBOL, qty: s.qty, max_slippage_bps: s.slip }];
      return [];
    }
    if (S.kind === 'rebound') {
      const held = S.entrySeq === null ? 0 : state.seq - S.entrySeq;
      if (held >= REBOUND_MAX_HOLD_BARS || devBps >= REBOUND_OUT_BPS) {
        S.mode = 'sell';
        S.urgent = false;
        const s = buildSell(state, false);
        if (s) return [{ side: 'sell', symbol: SYMBOL, qty: s.qty, max_slippage_bps: s.slip }];
        return [];
      }
    }
    // Priority 3 — keep accumulating toward the target weight.
    if (S.mode === 'buy') {
      const target = S.kind === 'trend' ? TREND_WEIGHT_BPS : REBOUND_WEIGHT_BPS;
      const spend = buildBuy(state, target);
      if (spend !== null) {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: SLIP_REGULAR }];
      }
      S.mode = '';
      return [];
    }
    return [];
  }

  // 7. Flat: look for a new entry.
  S.mode = '';
  S.urgent = false;
  S.kind = '';
  // No new entries in the last bars: a position opened here would be
  // flattened at bar 1439 before it can earn anything.
  if (elapsed >= NO_NEW_ENTRY_ELAPSED) return [];
  if (state.seq - S.lastSellSeq < COOLDOWN_BARS) {
    S.armed = false;
    S.trough = null;
    return [];
  }
  // Entry priority 1 — Trend Rider.
  if (trendUp) {
    S.armed = false;
    S.trough = null;
    S.kind = 'trend';
    S.mode = 'buy';
    const spend = buildBuy(state, TREND_WEIGHT_BPS);
    if (spend !== null) {
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: SLIP_REGULAR }];
    }
    S.mode = '';
    S.kind = '';
    return [];
  }
  // Entry priority 2 — Turn-Confirmed Rebound.
  if (devBps <= -dipTh) S.armed = true;
  if (S.armed) {
    if (S.trough === null || close < S.trough) S.trough = close;
    if (devBps >= 0) {
      S.armed = false;
      S.trough = null;
    } else if (S.trough !== null && close >= S.trough * (1 + rebTh / 10000)) {
      // Confirmed bounce. Do NOT clear armed/trough here: they are spent only
      // when the first buy fill lands (Step 1). If this buy is rejected the
      // signal survives and the entry is retried on the next bar.
      S.kind = 'rebound';
      S.mode = 'buy';
      const spend = buildBuy(state, REBOUND_WEIGHT_BPS);
      if (spend !== null) {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: SLIP_REGULAR }];
      }
      S.mode = '';
      S.kind = '';
    }
  }
  return [];
}

await runBars({ onBatch });
