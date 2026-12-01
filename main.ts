// SPDX-License-Identifier: MIT
// Sprint Momentum Bot — Six-Hour Pump.fun Paper Trading Sprint (make.fun).
//
// Design (fresh, from analysis of the kit's published dev dataset — not a
// copy of any baseline or pilot):
//
//   The replay fills an order 2 slots after it is decided, against the
//   reserves after that slot's last trade, and a hot fresh curve trades
//   dozens of times per slot. So any "buy the pump" entry pays a pumped
//   price, and the dev data shows every directional rule loses after the
//   ~2.7% round-trip fees plus 105k-lamport tx fees. The house pilots
//   confirm it on the same data: momentum -9.60 SOL, reversion -3.94 SOL,
//   sniper -0.49 SOL, buy-and-hold -0.02 SOL over 5 coins (no guardrail).
//   There is no free edge here — so this bot is built to lose the least
//   while clearing the guardrails, and to keep its powder dry:
//
//   - hello: the harness hands us 10 SOL, max 5 open positions, 2-slot latency.
//   - Entry: buy each fresh coin at the EARLIEST moment the size cap allows
//     a minimum-size buy — real SOL reserve >= 1 SOL, so the per-batch cap
//     (1% of real reserve) is >= 0.01 SOL — with a fixed stake of exactly
//     0.01 SOL, one buy per coin, never more than 5 open. Smallest stake
//     keeps fee bleed per trade minimal (~0.0006 SOL in the dev replay).
//     A candidate not bought within 300 slots of first becoming buyable is
//     dropped for good: a freed slot must never chase a stale, pumped coin.
//   - Exit (checked every batch for every held coin, from the latest curve
//     reserves the harness reports in the batch marks/events):
//       * take profit at +25% over the filled entry price,
//       * stop loss at -12% under the entry price,
//       * trailing exit: once the price peaked >= +15%, sell on an 8%
//         pullback from the peak,
//       * max hold: sell whatever is left after 8000 slots (~28 min), so
//         capital keeps turning over and the bot reliably reaches 20+ coins
//         (the dev replay trades ~700 coins this way; a 6h window ~150+).
//   - Determinism: no clock, no environment, no Math.random. Every decision
//     is a pure function of the hello message and the batches seen so far
//     (slots, reserves, fills). Two runs produce identical orders.
//
// All price comparisons use bigint cross-multiplication on
// (virtual_quote_reserves / virtual_token_reserves), never floats.

import { LAMPORTS_PER_SOL, runBot, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bot.ts';

const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 100n; // 0.01 SOL per coin: the minimum round-trip size
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 100n; // 0.01 SOL: round trips must be >= 0.01 SOL
const MIN_TRADES = 1;
const TAKE_PROFIT_NUM = 125n; // +25%
const TAKE_PROFIT_DEN = 100n;
const STOP_LOSS_NUM = 88n; // -12%
const STOP_LOSS_DEN = 100n;
const TRAIL_ARM_NUM = 115n; // trailing arms at +15%
const TRAIL_ARM_DEN = 100n;
const TRAIL_DROP_NUM = 92n; // sell at 8% below the peak
const TRAIL_DROP_DEN = 100n;
const MAX_HOLD_SLOTS = 8000;
const ELIGIBLE_WINDOW_SLOTS = 300; // drop a candidate not bought within this long
const BUY_SLIPPAGE_BPS = 10_000; // wide open: a buy is never refused for the price moving in the latency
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
      // Earliest buyable moment: the size cap (1% of real reserve) must allow
      // the minimum 0.01 SOL stake, i.e. real reserve >= 1 SOL.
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
