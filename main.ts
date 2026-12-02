// Stocks race (24h) — hybrid dip ladder + trend-following bot for four
// tokenized US stocks (NVDAX, QQQX, SPYX, TSLAX) on 1-minute xStocks bars.
//
// What the dev window (1 Dec 04:00 UTC – 2 Dec 04:00 UTC) taught us:
//
// 1. These are SLOW markets. Per-minute return std is 0.4–3.2 bps and
//    53–88% of bars are flat, while a full-size round trip costs ~42 bps
//    (10 fee + 5 slippage + ~6 impact each way). Chasing wiggles loses:
//    every kit baseline that trades often is deep in the red on the dev
//    window (momentum −$36.40, ema-cross −$64.77, rsi-bollinger −$31.87,
//    adx-momentum −$54.51). Buy-and-hold makes only +$1.96. The money is
//    in the few real swings: NVDAX ran +531 bps over 240 bars in the US
//    session, TSLAX +224 bps; SPYX barely moved (+61 bps best 240-bar).
// 2. A dip ladder alone (the BTC-race design, re-tuned: 50 bps steps below
//    the 60-bar high, $120 tranches, +200/−300 bps exits, 240-bar hold)
//    makes +$8.47. A trend follower alone (buy on 60/120-bar momentum
//    confirmation, $300, trailing stop) makes +$5.05 with only 12 trades
//    and a much smaller drawdown. Together they make +$18.85: the ladder
//    harvests the dips inside the trend, the trend position rides the big
//    move the ladder's +200 bps TP would cut short.
// 3. The window's second half is a slow grind down (NVDAX −312 bps from
//    its peak to the close). Two rules protect the downside: no new
//    entries after bar 1200 (a tranche opened later cannot complete its
//    cycle before the forced flatten), and a wide stop (−300 bps, not a
//    tight trailing stop — tight exits were tested and lose: they turn
//    recoverable dips into realised losses plus re-entry fees).
// 4. Mean-reversion scalps are a pure tax here (standalone −$4 to −$12
//    across four parameter sets), the same lesson as the BTC race's paced
//    clips. There is no clip engine in this bot except the guardrail
//    insurance below.
// 5. Guardrail insurance: the race needs ≥ 20 trades. On the dev window
//    this bot makes 38, but a dead race day could starve it, so if it is
//    short of 20 trades after bar 1200 it runs small $60 clips on the
//    strongest symbol (TP +40 / SL −25 bps, 10-bar hold) until it reaches
//    20 trades or bar 1380. It never fires on the dev window; on the
//    second half run as a standalone window it lifts the trade count
//    from 14 to 22 for about $0.69.
//
// Evidence (Python replica, exact engine math from harness-src
// sim/bars/engine.ts; the replica reproduces the kit's buy-and-hold grade
// to the cent: +$1.959454, fees $2.002965, max DD 1.4772874%):
//   full dev window: +$18.85, 38 trades, fees $5.78, max DD 0.97%
//   first half (0–720): +$22.90, 18 trades
//   second half (720–1440): −$5.60, 22 trades (with insurance; −$4.91/14
//     without — the insurance costs ~$0.69 and buys the 20-trade bar)
//   middle window (360–1080): −$1.61, 27 trades
//   at 2x fees: +$13.05, 38 trades — the edge is not fee-fragile.
// Honest caveat: the dev window is one up-day. A race day that grinds
// down all day will lose money (the second half shows −$5.60); the bot
// is built to lose less than a buy-and-hold there and win more on an
// up day, not to predict the day's direction.
//
// Everything is integer arithmetic (bigint; prices at 10^-7 USD, quote
// amounts at 10^-6 USDC). No clock, no randomness, no network, no file
// reads: the same bars always produce the same orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------------------
// All strategy numbers in one place.
// ---------------------------------------------------------------------------

const BPS = 10000n;
const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Symbol = (typeof SYMBOLS)[number];

const LADDER = {
  // Dip ladder: buy $120 tranches at widening depths below the 60-bar high.
  highLookbackBars: 60,
  levelsBps: [50, 100, 150, 200, 250],
  trancheNotional: 120_000_000n,
  maxOpenTranches: 4,
  takeProfitBps: 200n,
  stopLossBps: 300n,
  buyCooldownBars: 5,
  minReturn240Bps: -300n,
  crashLookbackBars: 60,
  crashReturnBps: -100n,
  maxHoldBars: 240,
  lateStopBar: 1200,
  // Rally chase: one shot per symbol when the market runs with no dip filled.
  rallyNotional: 150_000_000n,
  rallyTakeProfitBps: 100n,
  rallyStopLossBps: 80n,
  rallyMinReturn60Bps: 80n,
  rallyMinReturn240Bps: 60n,
  rallyMinHistoryBars: 240,
  // Guardrail insurance: small clips if short of 20 trades late in the window.
  insuranceNotional: 60_000_000n,
  insuranceEarliestBar: 1200,
  insuranceEndBar: 1380,
  insuranceTakeProfitBps: 40n,
  insuranceStopLossBps: 25n,
  insuranceMaxHoldBars: 10,
  insuranceMinTrades: 20,
  insuranceCooldownBars: 24,
};

const TREND = {
  // Trend position: buy a confirmed uptrend in size, ride it, exit fast.
  symbols: ['NVDAX', 'TSLAX'] as const,
  entryReturn60Bps: 40n,
  entryReturn120Bps: 20n,
  notional: 300_000_000n,
  takeProfitBps: 400n,
  stopLossBps: 200n,
  trailBps: 120n,
  exitReturn60Bps: -40n,
  maxHoldBars: 720,
  cooldownBars: 30,
  lateStopBar: 1200,
};

const MAX_SLIPPAGE_BPS = 300;

// ---------------------------------------------------------------------------
// Bookkeeping types.
// ---------------------------------------------------------------------------

type PendingKind = 'buy-dip' | 'buy-rally' | 'buy-trend' | 'buy-clip' | 'sell-dip' | 'sell-trend' | 'sell-clip';

interface PendingOrder {
  id: string;
  kind: PendingKind;
  symbol: Symbol;
  level: number;
  qty: bigint;
}

interface OpenTranche {
  symbol: Symbol;
  qty: bigint;
  entry: bigint;
  best: bigint;
  level: number;
  fillBar: number;
  isRally: boolean;
  isTrend: boolean;
}

interface OpenClip {
  symbol: Symbol;
  qty: bigint;
  entry: bigint;
  fillBar: number;
}

interface Desk {
  buy(kind: PendingKind, symbol: Symbol, notional: bigint, level?: number): OrderInput;
  sell(kind: PendingKind, symbol: Symbol, qty: bigint): OrderInput;
}

// ---------------------------------------------------------------------------
// Run state.
// ---------------------------------------------------------------------------

const closes: Record<Symbol, bigint[]> = { NVDAX: [], QQQX: [], SPYX: [], TSLAX: [] };
const highs: Record<Symbol, bigint[]> = { NVDAX: [], QQQX: [], SPYX: [], TSLAX: [] };
const tranches: Record<Symbol, OpenTranche[]> = { NVDAX: [], QQQX: [], SPYX: [], TSLAX: [] };
const trendPos: Record<string, OpenTranche | null> = { NVDAX: null, TSLAX: null };
let openClip: OpenClip | null = null;
const tranchesAwaitingSell = new Map<string, OpenTranche>();
const trendAwaitingSell = new Map<string, OpenTranche>();
let clipAwaitingSell: OpenClip | null = null;
const pendingOrders = new Map<string, PendingOrder>();
let nextLadderNo = 1;
let nextTrendNo = 1;
const lastDipFillBar: Record<Symbol, number> = { NVDAX: -1000000, QQQX: -1000000, SPYX: -1000000, TSLAX: -1000000 };
const rallyDone: Record<Symbol, boolean> = { NVDAX: false, QQQX: false, SPYX: false, TSLAX: false };
const lastTrendExitBar: Record<string, number> = { NVDAX: -1000000, TSLAX: -1000000 };
let lastClipSellBar = -1000000;
let totalFilledTrades = 0;

// ---------------------------------------------------------------------------
// Small pure helpers over the price history.
// ---------------------------------------------------------------------------

function returnBps(now: bigint, reference: bigint): bigint {
  return ((now - reference) * BPS) / reference;
}

function highestHigh(symbol: Symbol, lookbackBars: number): bigint {
  const h = highs[symbol];
  let peak = 0n;
  const firstBar = h.length - lookbackBars < 0 ? 0 : h.length - lookbackBars;
  for (let i = firstBar; i < h.length; i++) {
    if (h[i]! > peak) peak = h[i]!;
  }
  return peak;
}

function returnOverBars(symbol: Symbol, lookbackBars: number): bigint | null {
  const c = closes[symbol];
  if (c.length <= lookbackBars) return null;
  return returnBps(c[c.length - 1]!, c[c.length - 1 - lookbackBars]!);
}

// ---------------------------------------------------------------------------
// Fill settlement: apply what happened to the orders sent on the last reply.
// ---------------------------------------------------------------------------

function settleFills(state: BarsState, batch: Batch): void {
  if (pendingOrders.size === 0) return;
  for (const fill of batch.fills) {
    const order = pendingOrders.get(fill.client_id);
    if (order === undefined) continue;
    pendingOrders.delete(fill.client_id);
    if (fill.status === 'filled') {
      totalFilledTrades++;
      if (order.kind === 'buy-dip' || order.kind === 'buy-rally') {
        tranches[order.symbol].push({
          symbol: order.symbol,
          qty: BigInt(fill.qty),
          entry: BigInt(fill.price),
          best: BigInt(fill.price),
          level: order.level,
          fillBar: state.seq,
          isRally: order.kind === 'buy-rally',
          isTrend: false,
        });
      } else if (order.kind === 'buy-trend') {
        trendPos[order.symbol] = {
          symbol: order.symbol,
          qty: BigInt(fill.qty),
          entry: BigInt(fill.price),
          best: BigInt(fill.price),
          level: -2,
          fillBar: state.seq,
          isRally: false,
          isTrend: true,
        };
      } else if (order.kind === 'buy-clip') {
        openClip = {
          symbol: order.symbol,
          qty: BigInt(fill.qty),
          entry: BigInt(fill.price),
          fillBar: state.seq,
        };
      } else if (order.kind === 'sell-dip') {
        tranchesAwaitingSell.delete(fill.client_id);
      } else if (order.kind === 'sell-trend') {
        trendAwaitingSell.delete(fill.client_id);
      } else if (order.kind === 'sell-clip') {
        lastClipSellBar = state.seq;
        clipAwaitingSell = null;
      }
    } else {
      // Rejected: a sell goes back to its open position.
      if (order.kind === 'sell-dip') {
        const tranche = tranchesAwaitingSell.get(fill.client_id);
        if (tranche !== undefined) {
          tranchesAwaitingSell.delete(fill.client_id);
          tranches[tranche.symbol].push(tranche);
        }
      } else if (order.kind === 'sell-trend') {
        const trend = trendAwaitingSell.get(fill.client_id);
        if (trend !== undefined) {
          trendAwaitingSell.delete(fill.client_id);
          trendPos[trend.symbol] = trend;
        }
      } else if (order.kind === 'sell-clip' && clipAwaitingSell !== null) {
        openClip = clipAwaitingSell;
        clipAwaitingSell = null;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Per-bar bookkeeping: fold the new bars into history.
// Returns false when the batch is warm-up (record but do not trade).
// ---------------------------------------------------------------------------

function recordBars(state: BarsState, batch: Batch): boolean {
  for (const bar of batch.bars) {
    const symbol = bar.symbol as Symbol;
    if (!SYMBOLS.includes(symbol)) continue;
    closes[symbol].push(BigInt(bar.c));
    highs[symbol].push(BigInt(bar.h));
  }
  return !state.warmingUp;
}

// ---------------------------------------------------------------------------
// Exits: clip first, then every ladder tranche and trend position due.
// ---------------------------------------------------------------------------

function exitDue(state: BarsState, desk: Desk): OrderInput[] {
  const orders: OrderInput[] = [];
  if (openClip !== null) {
    const clip = openClip;
    const close = state.close(clip.symbol);
    if (close !== null) {
      const ret = returnBps(close, clip.entry);
      if (
        ret >= LADDER.insuranceTakeProfitBps ||
        ret <= -LADDER.insuranceStopLossBps ||
        state.seq - clip.fillBar >= LADDER.insuranceMaxHoldBars
      ) {
        clipAwaitingSell = clip;
        openClip = null;
        orders.push(desk.sell('sell-clip', clip.symbol, clip.qty));
      }
    }
  }
  for (const symbol of SYMBOLS) {
    const close = state.close(symbol);
    if (close === null) continue;
    const list = tranches[symbol];
    for (let i = list.length - 1; i >= 0; i--) {
      const tranche = list[i]!;
      if (close > tranche.best) tranche.best = close;
      const ret = returnBps(close, tranche.entry);
      const tp = tranche.isRally ? LADDER.rallyTakeProfitBps : LADDER.takeProfitBps;
      const sl = tranche.isRally ? LADDER.rallyStopLossBps : LADDER.stopLossBps;
      if (ret >= tp || ret <= -sl || state.seq - tranche.fillBar >= LADDER.maxHoldBars) {
        list.splice(i, 1);
        const order = desk.sell('sell-dip', symbol, tranche.qty);
        tranchesAwaitingSell.set(order.client_id!, tranche);
        orders.push(order);
      }
    }
    const trend = trendPos[symbol];
    if (trend !== null && (TREND.symbols as readonly string[]).includes(symbol)) {
      if (close > trend.best) trend.best = close;
      const ret = returnBps(close, trend.entry);
      const ret60 = returnOverBars(symbol, 60);
      const trailHit = returnBps(close, trend.best) <= -TREND.trailBps;
      if (
        ret >= TREND.takeProfitBps ||
        ret <= -TREND.stopLossBps ||
        trailHit ||
        (ret60 !== null && ret60 <= TREND.exitReturn60Bps) ||
        state.seq - trend.fillBar >= TREND.maxHoldBars
      ) {
        trendPos[symbol] = null;
        lastTrendExitBar[symbol] = state.seq;
        const order = desk.sell('sell-trend', symbol, trend.qty);
        trendAwaitingSell.set(order.client_id!, trend);
        orders.push(order);
      }
    }
  }
  return orders;
}

// ---------------------------------------------------------------------------
// Entries: trend first (one per bar), then the ladder (one per bar).
// ---------------------------------------------------------------------------

function tryTrendEntry(state: BarsState, desk: Desk): OrderInput[] | null {
  if (state.seq >= TREND.lateStopBar) return null;
  for (const symbol of TREND.symbols) {
    if (trendPos[symbol] !== null) continue;
    if (state.seq - lastTrendExitBar[symbol]! < TREND.cooldownBars) continue;
    if (closes[symbol].length <= 120) continue;
    const close = state.close(symbol);
    if (close === null) continue;
    const ret60 = returnOverBars(symbol, 60);
    const ret120 = returnOverBars(symbol, 120);
    if (ret60 === null || ret120 === null) continue;
    if (ret60 < TREND.entryReturn60Bps || ret120 < TREND.entryReturn120Bps) continue;
    if (state.cash < TREND.notional) continue;
    return [desk.buy('buy-trend', symbol, TREND.notional)];
  }
  return null;
}

function tryLadderEntry(state: BarsState, desk: Desk): OrderInput[] | null {
  for (const symbol of SYMBOLS) {
    const close = state.close(symbol);
    if (close === null) continue;
    // Rally chase: one shot per symbol, only with no tranche open.
    if (!rallyDone[symbol] && tranches[symbol].length === 0 && closes[symbol].length > LADDER.rallyMinHistoryBars) {
      const ret60 = returnOverBars(symbol, 60);
      const ret240 = returnOverBars(symbol, 240);
      if (
        ret60 !== null && ret240 !== null &&
        ret60 >= LADDER.rallyMinReturn60Bps && ret240 >= LADDER.rallyMinReturn240Bps
      ) {
        rallyDone[symbol] = true;
        lastDipFillBar[symbol] = state.seq;
        return [desk.buy('buy-rally', symbol, LADDER.rallyNotional)];
      }
    }
    // Dip ladder.
    if (closes[symbol].length < LADDER.highLookbackBars) continue;
    if (tranches[symbol].length >= LADDER.maxOpenTranches) continue;
    const recentHigh = highestHigh(symbol, LADDER.highLookbackBars);
    if (recentHigh === 0n) continue;
    const dipBps = ((recentHigh - close) * BPS) / recentHigh;
    const ret240 = returnOverBars(symbol, 240);
    const ret60 = returnOverBars(symbol, LADDER.crashLookbackBars);
    if (ret240 !== null && ret240 < LADDER.minReturn240Bps) continue;
    if (ret60 !== null && ret60 < LADDER.crashReturnBps) continue;
    if (state.seq >= LADDER.lateStopBar) continue;
    let deepestOpen = -1;
    for (const level of LADDER.levelsBps) {
      const alreadyHeld = tranches[symbol].some((t) => t.level === level);
      if (dipBps >= BigInt(level) && !alreadyHeld) deepestOpen = level;
    }
    if (deepestOpen < 0) continue;
    if (state.seq - lastDipFillBar[symbol] < LADDER.buyCooldownBars) continue;
    if (state.cash < LADDER.trancheNotional) continue;
    lastDipFillBar[symbol] = state.seq;
    return [desk.buy('buy-dip', symbol, LADDER.trancheNotional, deepestOpen)];
  }
  // Guardrail insurance: small clips if short of 20 trades late in the window.
  if (
    openClip === null &&
    totalFilledTrades < LADDER.insuranceMinTrades &&
    state.seq >= LADDER.insuranceEarliestBar &&
    state.seq < LADDER.insuranceEndBar &&
    state.seq - lastClipSellBar >= LADDER.insuranceCooldownBars &&
    state.cash >= LADDER.insuranceNotional
  ) {
    let best: Symbol | null = null;
    let bestReturn: bigint | null = null;
    for (const symbol of SYMBOLS) {
      const ret240 = returnOverBars(symbol, 240);
      if (ret240 === null) continue;
      if (bestReturn === null || ret240 > bestReturn) {
        best = symbol;
        bestReturn = ret240;
      }
    }
    if (best !== null) {
      return [desk.buy('buy-clip', best, LADDER.insuranceNotional)];
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Main loop: settle fills, record the bars, then exits before entries.
// ---------------------------------------------------------------------------

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    settleFills(state, batch);

    const desk: Desk = {
      buy(kind, symbol, notional, level = 0) {
        const prefix = kind === 'buy-trend' ? 'T' : 'L';
        const id = prefix + (kind === 'buy-trend' ? nextTrendNo++ : nextLadderNo++);
        pendingOrders.set(id, { id, kind, symbol, level, qty: 0n });
        return {
          side: 'buy',
          symbol,
          notional_quote_units: notional,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: id,
        };
      },
      sell(kind, symbol, qty) {
        const id = `S${nextLadderNo++}`;
        pendingOrders.set(id, { id, kind, symbol, level: 0, qty });
        return {
          side: 'sell',
          symbol,
          qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: id,
        };
      },
    };

    if (!recordBars(state, batch)) return [];

    const exits = exitDue(state, desk);
    if (exits.length > 0) return exits;

    const trend = tryTrendEntry(state, desk);
    if (trend !== null) return trend;

    const ladder = tryLadderEntry(state, desk);
    if (ladder !== null) return ladder;

    return [];
  },
});
