// Slow cross-sectional momentum with staged entries/exits and pyramid add-ons.
//
// Idea: on 1-minute xStock bars the round trip costs ~40 bps and most minutes are
// noise, so this bot trades rarely and only into multi-hour strength:
//   - Every 60 bars it ranks the universe by trailing 240-bar log return and holds
//     the top 3 whose return clears a volatility-scaled floor (+0.10% for NVDAX,
//     less for the quieter symbols). When no symbol clears the floor it holds cash.
//   - Entries are staged: half the target size at the signal, the other half one
//     bar later if the trend is still there. Exits are staged the same way.
//   - While a held symbol keeps a strong 60-bar return it pyramids a little more
//     (up to 50% of equity in one symbol, the harness cap).
//   - A hard 2% stop-loss from the entry close caps any single bad ride.
// Everything is a pure function of the bars: no clock, no network, no files,
// no randomness, so two runs on the same data give identical orders.
//
// Target sizing: 25% of equity per new symbol (so at most ~75% invested across
// the top 3, with cash in reserve), add-ons 5% of equity each rebalance while momentum persists.

import { runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

// Rebalance every 60 bars; rank on the trailing 240-bar return.
const REBALANCE_BARS = 60;
const LOOKBACK_BARS = 240;
const TOP_N = 3;
// Entry floor: 0.10% trailing return for the most volatile symbol, scaled down
// for quieter ones (1-minute return sd is ~9.4 bps NVDAX, 5.0 TSLAX, 2.1 QQQX, 1.4 SPYX).
const MIN_RETURN = 0.001;
const VOL = new Map<string, number>([
  ['NVDAX', 1.0],
  ['TSLAX', 0.55],
  ['QQQX', 0.22],
  ['SPYX', 0.15],
]);
// Target size for a new symbol, as a share of equity.
const SIZE_NUM = 25n;
const SIZE_DEN = 100n;
// Pyramid add-on: +5% of equity per rebalance while the 60-bar return stays
// above ADDON_RETURN (vol-scaled), up to ADDON_CAP of equity in the symbol.
const ADDON_RETURN = 0.0025;
const ADDON_NUM = 5n;
const ADDON_DEN = 100n;
const ADDON_CAP_NUM = 50n;
const ADDON_CAP_DEN = 100n;
// Hard stop-loss from the entry close.
const STOP_LOSS = 0.02;
// Slippage cap on every order: 300 bps, far above any 1-minute move seen
// (largest was 78 bps on NVDAX), so a real gap still fills but a broken
// market cannot fill us at an absurd price.
const MAX_SLIPPAGE_BPS = 300;

const volOf = (symbol: string): number => VOL.get(symbol) ?? 0.5;

/** Close history per symbol in USD, one entry per batch seq (carried forward on gaps). */
const history = new Map<string, (number | null)[]>();
/** Stage-2 top-ups still owed: symbol -> [total target notional, remaining]. */
const pendBuy = new Map<string, [bigint, bigint]>();
/** Stage-2 sells still owed: symbol -> qty remaining. */
const pendSell = new Map<string, bigint>();
/** Entry close (USD) per held symbol, for the stop-loss. */
const entry = new Map<string, number>();

function closeUsd(state: BarsState, symbol: string): number | null {
  const raw = state.close(symbol);
  if (raw === null) return null;
  const scale = state.symbols.get(symbol)?.price_scale ?? 7;
  return Number(raw) / 10 ** scale;
}

/** Trailing log return over `n` bars ending at the current batch, or null. */
function logReturn(symbol: string, n: number): number | null {
  const h = history.get(symbol);
  if (h === undefined) return null;
  const seq = h.length - 1;
  if (seq < n) return null;
  const now = h[seq];
  const then = h[seq - n];
  if (now === null || then === null || now <= 0 || then <= 0) return null;
  return Math.log(now / then);
}

/** Top symbols by trailing 240-bar return that clear the entry floor, best first. */
function target(state: BarsState): string[] {
  const ranked: { symbol: string; r: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const r = logReturn(symbol, LOOKBACK_BARS);
    if (r !== null && r > MIN_RETURN * volOf(symbol)) ranked.push({ symbol, r });
  }
  // Array.prototype.sort is stable: ties keep universe order.
  ranked.sort((a, b) => (a.r > b.r ? -1 : a.r < b.r ? 1 : 0));
  return ranked.slice(0, TOP_N).map((x) => x.symbol);
}

await runBars({
  onBatch(state, batch) {
    // 1. Record this batch's closes (carried forward where a symbol had no bar).
    for (const { symbol } of state.hello.symbols) {
      const h = history.get(symbol) ?? [];
      const c = closeUsd(state, symbol);
      h.push(c !== null ? c : h.length > 0 ? h[h.length - 1]! : null);
      history.set(symbol, h);
    }
    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const orders: OrderInput[] = [];
    let cashLeft = state.cash;
    const equity = state.equity;

    const pushBuy = (symbol: string, notional: bigint): void => {
      if (orders.length >= caps.max_orders_per_bar) return;
      let amt = notional < cashLeft ? notional : cashLeft;
      const room = state.weightRoom(symbol);
      if (amt > room) amt = room;
      if (amt < minNotional) return;
      orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= amt;
    };
    const pushSell = (symbol: string, qty: bigint): void => {
      if (orders.length >= caps.max_orders_per_bar || qty <= 0n) return;
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    };

    // 2. Stage-2 top-ups: if the trend is still there, buy the remaining half.
    for (const [symbol, [_total, remaining]] of [...pendBuy]) {
      pendBuy.delete(symbol);
      const held = state.positions.get(symbol);
      const r = logReturn(symbol, LOOKBACK_BARS);
      if (held !== undefined && r !== null && r > MIN_RETURN * volOf(symbol) && remaining >= minNotional) {
        pushBuy(symbol, remaining);
      }
    }

    // 3. Stage-2 sells: sell the remaining half.
    for (const [symbol, remaining] of [...pendSell]) {
      pendSell.delete(symbol);
      const held = state.positions.get(symbol);
      if (held !== undefined) pushSell(symbol, remaining < held.qty ? remaining : held.qty);
    }

    // 4. Hard stop-loss from the entry close.
    for (const [symbol, held] of [...state.positions]) {
      const e = entry.get(symbol);
      const c = closeUsd(state, symbol);
      if (e !== undefined && c !== null && c <= e * (1 - STOP_LOSS)) {
        pushSell(symbol, held.qty);
        pendBuy.delete(symbol);
        pendSell.delete(symbol);
        entry.delete(symbol);
      }
    }

    // 5. Rebalance.
    if (state.seq >= LOOKBACK_BARS && state.seq % REBALANCE_BARS === 0) {
      const top = target(state);
      // Exits, staged: sell half now, the rest on the next bar.
      for (const [symbol, held] of [...state.positions]) {
        if (!top.includes(symbol)) {
          const half = held.qty / 2n;
          pushSell(symbol, half);
          pendSell.set(symbol, held.qty - half);
          entry.delete(symbol);
        }
      }
      // Entries, staged: half now, the rest on the next bar if the trend holds.
      const fresh = top.filter((s) => !state.positions.has(s) && !pendBuy.has(s));
      for (const symbol of fresh) {
        let total = (SIZE_NUM * equity) / SIZE_DEN;
        const perSlot = cashLeft / BigInt(fresh.length);
        if (total > perSlot) total = perSlot;
        if (total >= 2n * minNotional) {
          pushBuy(symbol, total / 2n);
          pendBuy.set(symbol, [total, total - total / 2n]);
          const c = closeUsd(state, symbol);
          if (c !== null) entry.set(symbol, c);
        }
      }
      // Pyramid add-ons for held symbols whose 60-bar momentum stays strong.
      for (const symbol of top) {
        const held = state.positions.get(symbol);
        if (held === undefined) continue;
        const r60 = logReturn(symbol, 60);
        if (r60 === null || r60 <= ADDON_RETURN * volOf(symbol)) continue;
        const curVal = state.value(symbol, held.qty);
        const cap = (ADDON_CAP_NUM * equity) / ADDON_CAP_DEN;
        const room = cap - curVal;
        let add = (ADDON_NUM * equity) / ADDON_DEN;
        if (add > room) add = room;
        if (add >= minNotional) pushBuy(symbol, add);
      }
    }

    return orders;
  },
});
