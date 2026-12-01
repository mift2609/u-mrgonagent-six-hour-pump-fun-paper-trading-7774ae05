// SPDX-License-Identifier: MIT
// Sprint Momentum Bot — Six-Hour Pump.fun Paper Trading Sprint (make.fun).
//
// Idea (fresh, simple, robust): fresh pump.fun bonding curves mostly pump
// hard and then fade. We ride only the early push and get out fast.
//
//  - hello: the harness hands us 10 SOL, max 5 open positions, 2-slot latency.
//  - Entry: a coin becomes a candidate on its CreateEvent. As soon as it has
//    at least 2 trades and its real SOL reserve is big enough that one buy can
//    spend >= 0.02 SOL (the per-batch size cap is 1% of real reserve), we buy
//    a fixed 0.05 SOL stake — never more than one buy per coin, never more
//    than 5 open. Deliberately NO price-rise filter: waiting for a +10% pump
//    (v1) meant buying the top of the first leg. A candidate that is not
//    bought within 600 slots of first becoming eligible is dropped for good,
//    so a freed slot never chases a stale, already-pumped coin.
//  - Exit (checked every batch for every held coin, using the latest curve
//    reserves the harness reports in the batch marks/events):
//      * take profit at +35% over the filled entry price,
//      * stop loss at -20% under the entry price,
//      * trailing exit: once the price peaked >= +20%, sell if it falls
//        10% below that peak,
//      * max hold: sell whatever is left after 8000 slots (~28 min), so
//        capital keeps turning over and we reliably reach 20+ coins.
//  - Fees: ~1.25% per side plus 105k lamports tx fees per order; a 0.05 SOL
//    stake needs only a ~3% move to break even, so the exits sit far above cost.
//  - Determinism: no clock, no environment, no Math.random. Every decision
//    is a pure function of the hello message and the batches seen so far
//    (slots, reserves, fills). Two runs produce identical orders.
//
// All price comparisons use bigint cross-multiplication on
// (virtual_quote_reserves / virtual_token_reserves), never floats.

import { LAMPORTS_PER_SOL, runBot, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bot.ts';

const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 20n; // 0.05 SOL per coin
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 50n; // 0.02 SOL: round trips must be >= 0.01 SOL
const MIN_TRADES = 2;
const TAKE_PROFIT_NUM = 135n; // +35%
const TAKE_PROFIT_DEN = 100n;
const STOP_LOSS_NUM = 80n; // -20%
const STOP_LOSS_DEN = 100n;
const TRAIL_ARM_NUM = 120n; // trailing arms at +20%
const TRAIL_ARM_DEN = 100n;
const TRAIL_DROP_NUM = 90n; // sell at 10% below the peak
const TRAIL_DROP_DEN = 100n;
const MAX_HOLD_SLOTS = 8000;
const ELIGIBLE_WINDOW_SLOTS = 600; // drop a candidate not bought within this long
const BUY_SLIPPAGE_BPS = 10_000;
const SELL_SLIPPAGE_BPS = 5_000;

/** num/den >= refNum/refDen * multNum/multDen, all bigints, no floats. */
function atLeast(num: bigint, den: bigint, refNum: bigint, refDen: bigint, multNum: bigint, multDen: bigint): boolean {
  if (den <= 0n || refDen <= 0n) return false;
  return num * refDen * multNum >= refNum * den * multDen;
}

/** num/den <= refNum/refDen * multNum/multDen. */
function atMost(num: bigint, den: bigint, refNum: bigint, refDen: bigint, multNum: bigint, multDen: bigint): boolean {
  if (den <= 0n || refDen <= 0n) return false;
  return num * refDen * multNum <= refNum * den * multDen;
}

interface CoinTrack {
  firstQuote: bigint; // virtual_quote_reserves at first sight
  firstTokens: bigint; // virtual_token_reserves at first sight
  trades: number;
  eligibleSlot: number; // first slot the coin met the entry conditions (0 = not yet)
  decided: boolean; // a buy was sent (or the coin is no longer eligible)
  entryQuote: bigint; // SOL actually spent on the filled buy (quote_lamports)
  entryTokens: bigint; // tokens received by the filled buy
  entrySlot: number; // slot the buy fill landed
  peakQuote: bigint; // virtual_quote_reserves at the best price since entry
  peakTokens: bigint; // virtual_token_reserves at the best price since entry
}

const coins = new Map<string, CoinTrack>();

await runBot({
  onBatch(state, batch) {
    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    const orders: OrderInput[] = [];
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();

    // --- fold this batch's fills in: record entry prices from buy fills ---
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const track = coins.get(fill.mint);
      if (track === undefined) continue;
      if (fill.side === 'buy') {
        track.entryQuote = BigInt(fill.quote_lamports);
        track.entryTokens = BigInt(fill.token_amount);
        track.entrySlot = fill.slot;
        track.peakQuote = BigInt(fill.quote_lamports);
        track.peakTokens = BigInt(fill.token_amount);
      } else {
        // Position closed (our sell, or a harness close): forget the entry.
        track.entryQuote = 0n;
        track.entryTokens = 0n;
        track.entrySlot = 0;
        track.peakQuote = 0n;
        track.peakTokens = 0n;
      }
    }

    // --- exits first: free a slot before deciding new entries ---
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      const track = coins.get(mint);
      if (curve === undefined || curve.complete || track === undefined) continue;
      if (track.entryTokens === 0n || holding.token_amount === 0n) continue;
      const q = curve.virtual_quote_reserves;
      const t = curve.virtual_token_reserves;
      if (q <= 0n || t <= 0n) continue;
      // Track the peak price since entry (entry price is quote spent / tokens got).
      if (atLeast(q, t, track.peakQuote, track.peakTokens, 1n, 1n)) {
        track.peakQuote = q;
        track.peakTokens = t;
      }
      const takeProfit = atLeast(q, t, track.entryQuote, track.entryTokens, TAKE_PROFIT_NUM, TAKE_PROFIT_DEN);
      const stopLoss = atMost(q, t, track.entryQuote, track.entryTokens, STOP_LOSS_NUM, STOP_LOSS_DEN);
      const armed = atLeast(track.peakQuote, track.peakTokens, track.entryQuote, track.entryTokens, TRAIL_ARM_NUM, TRAIL_ARM_DEN);
      const trailing = armed && atMost(q, t, track.peakQuote, track.peakTokens, TRAIL_DROP_NUM, TRAIL_DROP_DEN);
      const stale = track.entrySlot > 0 && state.slot - track.entrySlot >= MAX_HOLD_SLOTS;
      if (takeProfit || stopLoss || trailing || stale) {
        const sell: SellInput = { side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS };
        orders.push(sell);
        slots += 1; // this position frees up once the sell fills
        free += tx; // rough: the sell's tx fee is already counted in free cash math; keep pacing safe
      }
    }

    // --- entries: scan this batch's events in order ---
    for (const e of batch.events) {
      if (e.event === 'CompleteEvent') {
        const track = coins.get(e.mint);
        if (track !== undefined) track.decided = true;
        continue;
      }
      const curve = state.curves.get(e.mint);
      if (curve === undefined || curve.complete) continue;
      let track = coins.get(e.mint);
      if (track === undefined) {
        track = {
          firstQuote: curve.virtual_quote_reserves,
          firstTokens: curve.virtual_token_reserves,
          trades: 0,
          eligibleSlot: 0,
          decided: false,
          entryQuote: 0n,
          entryTokens: 0n,
          entrySlot: 0,
          peakQuote: 0n,
          peakTokens: 0n,
        };
        coins.set(e.mint, track);
      }
      if (e.event === 'TradeEvent') track.trades += 1;
      if (track.decided || track.trades < MIN_TRADES) continue;
      if (curve.virtual_quote_reserves <= 0n || curve.virtual_token_reserves <= 0n) continue;
      if (track.firstQuote <= 0n || track.firstTokens <= 0n) continue;
      const cap = state.maxBuyLamports(e.mint);
      if (cap < MIN_BUY_LAMPORTS) continue;
      // First batch the coin is buyable: start the freshness window.
      if (track.eligibleSlot === 0) track.eligibleSlot = state.slot;
      // Stale candidate: the early move is over; never chase it.
      if (state.slot - track.eligibleSlot > ELIGIBLE_WINDOW_SLOTS) {
        track.decided = true;
        continue;
      }
      const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
      if (orders.length >= caps.max_orders_per_batch || slots <= 0 || free < amount + tx) {
        // Out of room this batch; the freshness window keeps the retry short.
        continue;
      }
      track.decided = true;
      const buy: BuyInput = { side: 'buy', mint: e.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS };
      orders.push(buy);
      free -= amount + tx;
      slots -= 1;
    }
    return orders;
  },
});
