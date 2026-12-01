// Ladder-grid scalp bot for the make.fun BTC 4h race (agent-fun/bars-replay/v1).
//
// Idea: cbBTC on 1-minute bars is noisy (about 7 bps of one-minute
// standard deviation on the dev window) while a full round trip costs
// only ~13 bps on a $100 tranche (4 bps fee + 2 bps slippage each way,
// ~1 bp of pool impact at this depth). So the bot harvests the noise
// with a ladder of small lots and lets the trend do the rest:
//
//   - It buys one $100 lot each time the close falls STEP bps below the
//     close its last order was decided on (a ladder down), up to 10 lots
//     ($1,000 = the whole account).
//   - It sells the cheapest lot whose buy close is STEP bps underwater
//     the current close, i.e. each lot is flipped for about a STEP bps
//     gross move. Selling the cheapest lot first is what keeps the
//     ladder turning over in a falling market, where the oldest lot is
//     the most expensive one and would never trigger.
//   - When flat it also buys on momentum: a 30-minute rise of 50 bps
//     or more with the 8-bar mean above the 21-bar mean, so a strong
//     up-move is not sat out while waiting for a dip that never comes.
//   - Activity floor: the race needs 20 trades in 4 hours (one trade
//     per 12 bars). If filled trades fall behind one per 10 bars the
//     grid tightens to an 8 bp step until the pace recovers, so a quiet
//     window still clears the bar instead of stranding the bot flat.
//
// Risk: long only, no leverage, at most one $100 order per bar, every
// order capped at 100 bps of slippage from the latest close. A lot is
// never sold below the $100 minimum notional unless it empties the
// position. The bot holds no view across bars: every decision is a
// pure function of the closes it has been sent, in integer arithmetic,
// so two runs on the same data send the same orders.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** Grid step in bps between a lot's buy close and its sell trigger. */
const STEP_BPS = 15;
/** Tightened step while the trade pace is behind the activity floor. */
const STEP_TIGHT_BPS = 8;
/** One lot's notional: $100 in quote units (the minimum a buy may spend). */
const LOT_NOTIONAL = 100_000_000n;
/** At most this many lots open at once ($100 x 10 = the whole account). */
const MAX_LOTS = 10;
/** Momentum entry: 30-minute return at or above this, in bps. */
const MOMENTUM_BPS = 50;
/** Activity floor: aim for at least one filled trade per 10 bars. */
const PACE_BARS_PER_TRADE = 10;
/** How far behind the pace the bot may fall before tightening the grid. */
const PACE_SLACK_TRADES = 2;
/** Max slippage on any order, in bps from the latest close. */
const MAX_SLIPPAGE_BPS = 100;

interface Lot {
  /** The close the lot's buy was decided on. */
  buy: bigint;
  /** The quantity the fill actually delivered. */
  qty: bigint;
}

const closes: bigint[] = [];
const lots: Lot[] = [];
/** Buys sent but not yet filled: client_id -> the close they were decided on. */
const pendingBuys = new Map<string, bigint>();
/** Sells sent but not yet filled: client_id -> the lot they sell. */
const pendingSells = new Map<string, Lot>();
/** Close the last order (buy or sell) was decided on, null before the first. */
let ref: bigint | null = null;
/** Filled orders so far (the activity floor counts fills, not sends). */
let trades = 0;
/** Bars answered so far (closes recorded, warm-up included). */
let barsSeen = 0;

/** The 30-minute return ending at the latest close, in bps, or 0 without 31 closes. */
function ret30Bps(): bigint {
  const n = closes.length;
  if (n < 31) return 0n;
  const now = closes[n - 1];
  const then = closes[n - 31];
  return ((now - then) * 10_000n) / then;
}

/** True when the mean of the last 8 closes is above the mean of the last 21. */
function shortAboveLong(): boolean {
  const n = closes.length;
  if (n < 21) return false;
  let s8 = 0n;
  for (let i = n - 8; i < n; i++) s8 += closes[i];
  let s21 = 0n;
  for (let i = n - 21; i < n; i++) s21 += closes[i];
  return s8 * 21n > s21 * 8n;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    // Settle the previous bar's orders first: a filled buy becomes a
    // lot with the quantity the fill delivered; a rejected order simply
    // drops out of the pending maps (its lot is never created, its sell
    // never removes a lot). Every filled order counts toward the pace.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        pendingBuys.delete(fill.client_id);
        pendingSells.delete(fill.client_id);
        continue;
      }
      trades += 1;
      if (fill.side === 'buy') {
        const buy = pendingBuys.get(fill.client_id);
        if (buy !== undefined) {
          pendingBuys.delete(fill.client_id);
          lots.push({ buy, qty: BigInt(fill.qty) });
        }
      } else {
        const lot = pendingSells.get(fill.client_id);
        if (lot !== undefined) {
          pendingSells.delete(fill.client_id);
          const at = lots.indexOf(lot);
          if (at >= 0) lots.splice(at, 1);
        }
      }
    }

    if (state.warmingUp) {
      // No orders on warm-up bars, but record the close: the grid and
      // the momentum check need the history behind the scored window.
      for (const bar of batch.bars) if (bar.symbol === SYMBOL) closes.push(BigInt(bar.c));
      return [];
    }

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return []; // a gap minute: nothing to decide on
    const close = BigInt(bar.c);
    closes.push(close);
    barsSeen += 1;

    const held = state.positions.get(SYMBOL);
    const heldQty = held === undefined ? 0n : held.qty;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // The effective step: tighten while behind the activity floor so a
    // quiet stretch still turns lots over.
    const behind = trades * PACE_BARS_PER_TRADE < barsSeen - PACE_SLACK_TRADES * PACE_BARS_PER_TRADE;
    const step = behind ? STEP_TIGHT_BPS : STEP_BPS;

    // Sell the cheapest lot that is a full step in profit. One order
    // per reply: a sell and a buy never share a bar.
    const profitable = lots.filter((lot) => close * 10_000n >= lot.buy * BigInt(10_000 + step));
    if (profitable.length > 0 && heldQty > 0n) {
      let lot = profitable[0];
      for (const other of profitable) if (other.buy < lot.buy) lot = other;
      const qty = lot.qty < heldQty ? lot.qty : heldQty;
      if (qty > 0n && (qty === heldQty || state.value(SYMBOL, qty) >= minNotional)) {
        const id = state.clientId();
        pendingSells.set(id, lot);
        ref = close;
        const order: SellInput = { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id };
        return [order];
      }
    }

    // Buy one lot: on the first bar, on a step-sized dip below the last
    // order's close, or on a momentum break-out while flat.
    if (lots.length < MAX_LOTS && state.cash >= LOT_NOTIONAL) {
      const ret30 = ret30Bps();
      let buyNow = false;
      if (ref === null) buyNow = true;
      else if (close * 10_000n <= ref * BigInt(10_000 - step)) buyNow = true;
      else if (lots.length === 0 && ret30 >= BigInt(MOMENTUM_BPS) && shortAboveLong()) buyNow = true;
      if (buyNow) {
        const notional = state.cash < LOT_NOTIONAL ? state.cash : LOT_NOTIONAL;
        if (notional >= LOT_NOTIONAL) {
          const id = state.clientId();
          pendingBuys.set(id, close);
          ref = close;
          const order: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id };
          return [order];
        }
      }
    }

    return [];
  },
});
