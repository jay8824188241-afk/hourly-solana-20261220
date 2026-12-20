// Dip-and-drift: an hourly Solana paper-trading bot for bars-replay/v1.
//
// Idea: over a three-day hourly window the seven-asset universe is dominated by
// correlated beta plus short-lived overshoots. Rather than chase the asset that
// just ran (paying the spread after the move), this bot ranks assets by how far
// they have dipped below their own recent path and holds the three deepest
// relative dips, refreshing the ranking every four bars:
//
//   score = -(0.6 * log-return(4h) + 0.4 * log-return(8h))
//           - 0.2 * log(close / mean(close, 12h))
//
// A high score means "fell more than its neighbours lately and sits under its
// 12-hour mean" — the mean-reversion side of the hourly tape. Concentration in
// three names at up to ~24% of equity each is what lets it differ from an
// equal-weight hold of all seven; the uninvested remainder is a deliberate
// drawdown buffer.
//
// Mechanics, all deterministic (no clock, no randomness, no environment):
//   - First decision after 12 closes (or at the first scored bar if a warm-up
//     already supplied the history), then every 4 bars.
//   - Hysteresis: a held asset ranked in the top five is kept over a marginally
//     better newcomer, so borderline rank flips do not churn fees.
//   - Rotations sell first and buy on the next bar, because a sell's proceeds
//     cannot fund a buy in the same reply.
//   - Idle cash above a third of equity is topped into underweight targets at
//     a decision bar, respecting the per-symbol weight cap via weightRoom().
//   - Orders carry a 500 bps slippage bound: wide enough for an hourly open,
//     tight enough to refuse a disorderly gap.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const FIRST_DECISION_AFTER = 11; // seq index: 12 closes of history
const DECISION_EVERY = 4;
const HOLD_COUNT = 3;
const KEEP_RANK = 5; // hysteresis band for incumbents
const TARGET_WEIGHT = 0.24; // fraction of equity per name, under the 25% cap
const SLIPPAGE_BPS = 500;

/** Close history per symbol, one entry per batch (null until its first bar). */
const closes = new Map<string, (number | null)[]>();
let firstDecision = FIRST_DECISION_AFTER;
/** Target chosen on a sell bar; its buys go out on the following bar. */
let pendingTarget: string[] | null = null;

function logReturn(series: (number | null)[], seq: number, lookback: number): number | null {
  const now = series[seq];
  const then = series[Math.max(0, seq - lookback)];
  if (now == null || then == null || now <= 0 || then <= 0) return null;
  return Math.log(now / then);
}

function dipScore(series: (number | null)[], seq: number): number | null {
  const r4 = logReturn(series, seq, 4);
  const r8 = logReturn(series, seq, 8);
  const now = series[seq];
  if (r4 === null || r8 === null || now == null) return null;
  let sum = 0;
  let count = 0;
  for (let i = Math.max(0, seq - 11); i <= seq; i++) {
    const v = series[i];
    if (v != null) {
      sum += v;
      count++;
    }
  }
  if (count === 0) return null;
  const stretch = Math.log(now / (sum / count));
  return -(0.6 * r4 + 0.4 * r8) - 0.2 * stretch;
}

/** Ranked target set for this decision bar, incumbents protected by hysteresis. */
function chooseTarget(state: BarsState, seq: number): string[] {
  const scored: { symbol: string; score: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const score = dipScore(closes.get(symbol) ?? [], seq);
    if (score !== null) scored.push({ symbol, score });
  }
  // Best score first; symbol name breaks ties so the order is fully determined.
  scored.sort((a, b) => (b.score - a.score) || (a.symbol < b.symbol ? -1 : 1));
  const rank = new Map(scored.map((s, i) => [s.symbol, i]));
  const target = scored.slice(0, HOLD_COUNT).map((s) => s.symbol);
  for (const held of state.positions.keys()) {
    if (target.includes(held)) continue;
    if ((rank.get(held) ?? Infinity) >= KEEP_RANK) continue;
    // Swap out the weakest target we do not already hold.
    for (let i = target.length - 1; i >= 0; i--) {
      if (!state.positions.has(target[i]!)) {
        target[i] = held;
        break;
      }
    }
  }
  return target;
}

function buyOrders(state: BarsState, target: readonly string[]): OrderInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const newcomers = target.filter((s) => !state.positions.has(s) && state.close(s) !== null);
  const orders: OrderInput[] = [];
  if (newcomers.length > 0) {
    const evenShare = state.cash / BigInt(newcomers.length);
    const targetSlice = BigInt(Math.floor(Number(state.equity) * TARGET_WEIGHT));
    for (const symbol of newcomers) {
      let amount = evenShare < targetSlice ? evenShare : targetSlice;
      const room = state.weightRoom(symbol);
      if (amount > room) amount = room;
      if (amount >= minNotional && amount > 0n) {
        orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: SLIPPAGE_BPS });
      }
    }
    return orders;
  }
  // No rotation: deploy idle cash into targets sitting well under target weight.
  if (state.cash * 3n > state.equity) {
    const targetSlice = BigInt(Math.floor(Number(state.equity) * TARGET_WEIGHT));
    for (const symbol of target) {
      const held = state.positions.get(symbol);
      if (!held) continue;
      const value = state.value(symbol, held.qty);
      if (value * 4n >= targetSlice * 3n) continue; // already near target
      let amount = targetSlice - value;
      if (amount > state.cash) amount = state.cash;
      const room = state.weightRoom(symbol);
      if (amount > room) amount = room;
      if (amount >= minNotional && amount > 0n) {
        orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: SLIPPAGE_BPS });
      }
    }
  }
  return orders;
}

await runBars({
  onHello(state) {
    firstDecision = Math.max(FIRST_DECISION_AFTER, state.warmupBars);
  },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const series = closes.get(symbol) ?? [];
      const close = state.close(symbol);
      series.push(close === null ? null : Number(close));
      closes.set(symbol, series);
    }
    if (state.warmingUp) return [];
    if (pendingTarget !== null) {
      const orders = buyOrders(state, pendingTarget);
      pendingTarget = null;
      return orders;
    }
    if (batch.seq < firstDecision || (batch.seq - firstDecision) % DECISION_EVERY !== 0) return [];
    const target = chooseTarget(state, batch.seq);
    if (target.length === 0) return [];
    const sells: OrderInput[] = [...state.positions]
      .filter(([symbol]) => !target.includes(symbol))
      .map(([symbol, p]) => ({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: SLIPPAGE_BPS }));
    if (sells.length > 0) {
      pendingTarget = target;
      return sells;
    }
    return buyOrders(state, target);
  },
});
