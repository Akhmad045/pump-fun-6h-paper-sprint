// DipBuyer — buy the dip on pump.fun bonding curves, sell the bounce.
//
// Idea: new pump.fun coins spike hard in their first minutes and then give
// a large part of the move back. Chasing the spike buys the top (the bot
// only sees end-of-slot prices and fills two slots later). Instead we wait
// for a coin that has already fallen a good way from its recent high while
// buyers are still stepping in, buy a fixed tranche, and sell the whole
// position on a partial rebound, a stop, or when the trade goes stale.
// Breadth matters more than picking winners: many small positions across
// many coins, one buy per coin, no pyramiding, no shorts, no leverage.
//
// Everything is a pure function of the batches the harness sends plus slot
// numbers: no clock, no randomness, no I/O, so the two graded executions
// produce byte-identical action logs.

import type { Batch, BotState, Mark, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Lookback (slots) for the recent high the drawdown is measured from. */
  highWindow: number;
  /** Enter when the price is at least this far below the recent high. */
  dipMin: number;
  /** ...and no further than this (a collapse, not a dip). */
  dipMax: number;
  /** The curve must hold at least this much real SOL at decision time. */
  minRealSol: bigint;
  /** Trades examined for buyer flow at entry. */
  flowTrades: number;
  /** Of those, at least this many must be buys. */
  minFlowBuys: number;
  /** Net SOL bought over the flow window must be at least this (lamports). */
  minNetFlow: bigint;
  /** The most recent trade must be a buy. */
  lastTradeBuy: boolean;
  /** Lamports per buy (capped by the per-reply size cap). */
  tranche: bigint;
  /** Smallest buy worth sending (a tx fee is 105k lamports per order). */
  minBuy: bigint;
  /** Take profit: sell when liquidation value >= cost * (1 + takeProfit). */
  takeProfit: number;
  /** Stop loss: sell when liquidation value <= cost * (1 - stopLoss). */
  stopLoss: number;
  /** Rebound exit: sell when the price has recovered this share of the
   *  gap between entry price and the recent high, with a small gain. */
  recoverShare: number;
  /** Smallest gain (fraction of cost) that lets a rebound exit fire. */
  recoverMinGain: number;
  /** Exit after holding this many slots regardless. */
  maxHoldSlots: number;
  /** After an exit, ignore the coin for this many slots. */
  cooldownSlots: number;
  /** Slippage tolerance on buys and on sells (bps). */
  buySlippageBps: number;
  sellSlippageBps: number;
  /** Most new entries per reply. */
  maxEntriesPerBatch: number;
  /** Most trades kept per coin (ring buffer). */
  maxTradesKept: number;
  /**
   * Bounce confirmation (0 = off): enter only after the price has recovered
   * this fraction from the window low, i.e. buy the turn, not the fall.
   * The dip is then measured high -> low, not high -> current price.
   */
  bounceMin: number;
  /** Minimum trades observed on the coin before it may be entered. */
  minTrades: number;
  /** Minimum slots since the coin's creation before it may be entered. */
  minAgeSlots: number;
  /**
   * Floor mode (0 = off): enter when the price sits within this fraction
   * above the window low, instead of after a dip from the high. The
   * bonding-curve price cannot fall below its creation price, so the floor
   * is the cheapest possible entry; the coin must also have risen at least
   * `minRise` above the low before (proof of interest).
   */
  nearFloor: number;
  minRise: number;
  /**
   * Trailing exit: once the position is up at least `trailArm` (fraction of
   * cost), sell when the price has given back `trailGiveback` from the
   * highest price since entry. 0 disables the trailing exit.
   */
  trailArm: number;
  trailGiveback: number;
  /**
   * Launch mode (0 = off): buy a young coin that has already run
   * `runMin`..`runMax` above its first observed price, while it is still
   * younger than `maxAgeSlots`. Buys the early rise with a survival
   * filter instead of the dip.
   */
  launchMode: number;
  runMin: number;
  runMax: number;
  maxAgeSlots: number;
}

// Starting point: launch mode — buy a young coin (<=45 slots old) that has
// already run 22-40% above its first price with at least 5 SOL real
// reserves and 5 buys in its last 8 trades; exit on +30% TP, -20% SL, a
// 20% rebound toward the recent high, or a 600-slot hold. Tuned on the
// full dev window: +0.285 SOL, 119 mints (worst 6h quarter 20), max
// drawdown 0.016. See the run note for the sweep.
export const DEFAULT_PARAMS: Params = {
  highWindow: 1500,
  dipMin: 0.25,
  dipMax: 0.55,
  minRealSol: 5_000_000_000n,
  flowTrades: 8,
  minFlowBuys: 5,
  minNetFlow: 0n,
  lastTradeBuy: true,
  tranche: 110_000_000n,
  minBuy: 10_000_000n,
  takeProfit: 0.3,
  stopLoss: 0.2,
  recoverShare: 0.2,
  recoverMinGain: 0.03,
  maxHoldSlots: 600,
  cooldownSlots: 300,
  buySlippageBps: 500,
  sellSlippageBps: 3000,
  maxEntriesPerBatch: 4,
  maxTradesKept: 300,
  bounceMin: 0,
  minTrades: 0,
  minAgeSlots: 0,
  nearFloor: 0,
  minRise: 0,
  trailArm: 0,
  trailGiveback: 0,
  launchMode: 1,
  runMin: 0.22,
  runMax: 0.4,
  maxAgeSlots: 45,
};

interface Trade {
  slot: number;
  /** virtual SOL / virtual tokens: the marginal price. */
  price: number;
  realSol: bigint;
  buy: boolean;
  sol: bigint;
}

interface Coin {
  trades: Trade[];
  createdSlot: number;
  /** Price of the first trade observed on this coin. */
  firstPrice: number;
  entryPrice: number;
  entrySlot: number;
  entryHigh: number;
  /** Highest price seen since the current entry (for the trailing exit). */
  peakPrice: number;
  /** Lamports committed to buys on this position (sent, filled or not). */
  committed: bigint;
  /** Slot until which the coin is ignored after an exit. */
  coolUntil: number;
  /** A sell is in flight: do not send another. */
  exiting: boolean;
}

const FEE_BPS = 125n;
const BPS = 10_000n;

/** Size cap on this mint now, with a margin for our own flow shifting reserves. */
function buyCap(state: BotState, mint: Pubkey): bigint {
  return (state.maxBuyLamports(mint) * 97n) / 100n;
}

/** What selling `tokens` would pay, curve fees deducted, against the marks. */
function liquidationValue(mark: Mark | undefined, tokens: bigint): bigint {
  if (mark === undefined) return 0n;
  const vq = BigInt(mark.virtual_quote_reserves);
  const vt = BigInt(mark.virtual_token_reserves);
  const rq = BigInt(mark.real_quote_reserves);
  if (vt + tokens === 0n) return 0n;
  let q = (tokens * vq) / (vt + tokens);
  if (q > rq) q = rq;
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

/** Recent high over the lookback window, from the coin's trade history. */
function recentHigh(coin: Coin, slot: number, window: number): number {
  let hi = 0;
  for (let i = coin.trades.length - 1; i >= 0; i--) {
    const t = coin.trades[i]!;
    if (slot - t.slot > window) break;
    if (t.price > hi) hi = t.price;
  }
  return hi;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<Pubkey, Coin>();
  const coin = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = { trades: [], createdSlot: -1, firstPrice: 0, entryPrice: 0, entrySlot: -1, entryHigh: 0, peakPrice: 0, committed: 0n, coolUntil: -1, exiting: false };
      coins.set(mint, c);
    }
    return c;
  };

  return function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const touched: Pubkey[] = [];
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coin(e.mint).createdSlot = slot;
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      const c = coin(e.mint);
      const vt = BigInt(e.virtual_token_reserves);
      const price = vt === 0n ? 0 : Number(BigInt(e.virtual_quote_reserves)) / Number(vt);
      if (c.firstPrice === 0) c.firstPrice = price;
      c.trades.push({ slot, price, realSol: BigInt(e.real_quote_reserves), buy: e.is_buy, sol: BigInt(e.sol_amount) });
      if (c.trades.length > p.maxTradesKept) c.trades.splice(0, c.trades.length - p.maxTradesKept);
      if (touched[touched.length - 1] !== e.mint && !touched.includes(e.mint)) touched.push(e.mint);
    }
    // A sell that resolved clears the position; a buy that never filled forgets the entry.
    for (const f of batch.fills) {
      const c = coins.get(f.mint);
      if (c === undefined) continue;
      if (f.side === 'sell') {
        c.exiting = false;
        if (!state.positions.has(f.mint)) {
          c.committed = 0n;
          c.entrySlot = -1;
          c.coolUntil = slot + p.cooldownSlots;
        }
      } else if (f.status !== 'filled' && !state.positions.has(f.mint)) {
        let stillPending = false;
        for (const o of state.pending.values()) if (o.order.mint === f.mint) stillPending = true;
        if (!stillPending) {
          c.committed = 0n;
          c.entrySlot = -1;
        }
      }
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    const marks = new Map<Pubkey, Mark>();
    for (const m of batch.marks) marks.set(m.mint, m);
    const pendingMints = new Set<Pubkey>();
    for (const o of state.pending.values()) pendingMints.add(o.order.mint);

    // 1. Exits on held positions, in mint order (deterministic).
    const held = [...state.positions.keys()].sort();
    for (const mint of held) {
      if (orders.length >= cap) break;
      const h = state.positions.get(mint)!;
      const c = coin(mint);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (c.exiting || pendingMints.has(mint)) continue;
      const value = liquidationValue(marks.get(mint), h.token_amount);
      const trades = c.trades;
      const price = trades.length > 0 ? trades[trades.length - 1]!.price : 0;
      if (price > c.peakPrice) c.peakPrice = price;
      const entrySlot = c.entrySlot < 0 ? slot : c.entrySlot;
      const gain = h.cost_lamports > 0n ? Number(value - h.cost_lamports) / Number(h.cost_lamports) : 0;
      const reboundTarget = c.entryPrice + p.recoverShare * (c.entryHigh - c.entryPrice);
      const tp = gain >= p.takeProfit;
      const sl = gain <= -p.stopLoss;
      const rebound = p.recoverShare > 0 && price >= reboundTarget && gain >= p.recoverMinGain;
      const trail =
        p.trailArm > 0 &&
        gain >= p.trailArm &&
        c.peakPrice > 0 &&
        price <= c.peakPrice * (1 - p.trailGiveback);
      const stale = slot - entrySlot >= p.maxHoldSlots;
      if (tp || sl || rebound || trail || stale) {
        orders.push({ side: 'sell', mint, token_amount: h.token_amount, max_slippage_bps: p.sellSlippageBps });
        c.exiting = true;
      }
    }

    // 2. New entries on coins that traded this slot.
    let entries = 0;
    for (const mint of touched) {
      if (orders.length >= cap || entries >= p.maxEntriesPerBatch) break;
      if (state.committedPositionCount() >= state.hello.caps.max_open_positions) break;
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const c = coin(mint);
      if (slot < c.coolUntil) continue;
      const trades = c.trades;
      if (trades.length < p.flowTrades) continue;
      if (trades.length < p.minTrades) continue;
      if (p.minAgeSlots > 0 && (c.createdSlot < 0 || slot - c.createdSlot < p.minAgeSlots)) continue;
      const last = trades[trades.length - 1]!;
      if (last.realSol < p.minRealSol) continue;
      const hi = recentHigh(c, slot, p.highWindow);
      if (hi <= 0) continue;
      let dip: number;
      if (p.launchMode > 0) {
        // Launch mode: young coin already running above its first price.
        if (c.createdSlot < 0 || slot - c.createdSlot > p.maxAgeSlots) continue;
        if (c.firstPrice <= 0) continue;
        const run = last.price / c.firstPrice - 1;
        if (run < p.runMin || run > p.runMax) continue;
        dip = 1 - last.price / hi;
      } else if (p.nearFloor > 0) {
        // Floor mode: buy near the window low, after the coin has shown
        // it can rise (hi/lo >= 1 + minRise).
        let lo = Number.POSITIVE_INFINITY;
        for (let i = trades.length - 1; i >= 0; i--) {
          const t = trades[i]!;
          if (slot - t.slot > p.highWindow) break;
          if (t.price < lo) lo = t.price;
        }
        if (!Number.isFinite(lo) || lo <= 0) continue;
        if (hi < lo * (1 + p.minRise)) continue;
        if (last.price > lo * (1 + p.nearFloor)) continue;
        dip = 1 - last.price / hi;
      } else if (p.bounceMin > 0) {
        // Buy the turn: the low over the window must sit dipMin..dipMax
        // below the high, and the price must already have bounced off it.
        let lo = Number.POSITIVE_INFINITY;
        for (let i = trades.length - 1; i >= 0; i--) {
          const t = trades[i]!;
          if (slot - t.slot > p.highWindow) break;
          if (t.price < lo) lo = t.price;
        }
        if (!Number.isFinite(lo) || lo <= 0) continue;
        dip = 1 - lo / hi;
        if (dip < p.dipMin || dip > p.dipMax) continue;
        if (last.price < lo * (1 + p.bounceMin)) continue;
      } else {
        dip = 1 - last.price / hi;
        if (dip < p.dipMin || dip > p.dipMax) continue;
      }
      // Buyers still stepping in: enough buys and net buying over the flow window.
      let buys = 0;
      let net = 0n;
      for (let i = trades.length - p.flowTrades; i < trades.length; i++) {
        const t = trades[i]!;
        if (t.buy) {
          buys++;
          net += t.sol;
        } else {
          net -= t.sol;
        }
      }
      if (buys < p.minFlowBuys || net < p.minNetFlow) continue;
      if (p.lastTradeBuy && !last.buy) continue;
      let amount = p.tranche;
      const sizeCap = buyCap(state, mint);
      if (amount > sizeCap) amount = sizeCap;
      if (amount < p.minBuy) continue;
      if (state.freeCashLamports() - amount - tx < 0n) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
      c.entryPrice = last.price;
      c.entrySlot = slot;
      c.entryHigh = hi;
      c.peakPrice = last.price;
      c.committed = amount;
      c.exiting = false;
      pendingMints.add(mint);
      entries++;
    }
    return orders;
  };
}
