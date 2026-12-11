// Early-momentum paper-trading strategy for pump.fun bonding curves.
//
// What the dev data actually says (found by replaying the kit's 24h dev
// window through a faithful model of the harness, not by looking at raw
// trade prints): most new coins spike in a burst and then bleed out, and
// 34% of (slot, mint) groups contain several trades, so a bot only ever sees
// end-of-slot prices — intra-slot spikes are untradable. Two-slot latency is
// mostly harmless (fills land at decision prices), but chasing a burst is
// fatal: the edge, such as it is, sits in coins that are *still* rising
// several trades after creation, with real buy volume behind them, and it is
// small — so the strategy is selective, takes small quick profits, cuts
// losses fast, and never pyramids into a rising price beyond the first
// couple of trades.
//
// Rules (VARIANT_A, the tuned set):
// - Entry: a mint with 5-12 trades, price up >= 10% from its first trade's
//   price, still rising over its last 7 trades, buys >= 60% of its traded
//   SOL, and >= 10 SOL of buy volume so far. Strongest gain first; a mint
//   is traded at most once.
// - Sizing: each position is built toward 0.25 SOL in tranches capped at
//   100 bps of the mint's real SOL reserve (the harness cap). Tranches stack
//   only while the mint has made <= 2 further trades since entry, within
//   300 slots, and at a price within +8% of the entry price — stacking at
//   the entry price, never chasing a pump.
// - Exits: take-profit +15%, stop-loss -6%, trailing exit (arms at +15%
//   peak, sells on a 10-point pullback), and a hard exit 15 trades after
//   entry. A sell already pending for a mint is never duplicated.
// - Rotation: at most 5 open positions; selling frees a slot for the next
//   early mover, spreading the bot across 20+ distinct coins (the guardrail
//   needs at least 20 round trips of >= 0.01 SOL).
//
// Determinism: every decision is a pure function of the hello message, the
// batch stream (slot, events, marks, fills, account) and the constants
// below. No clock, no environment, no Math.random. The same hello seed and
// the same batch stream therefore always produce the same orders.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface StrategyConfig {
  /** SOL (lamports) a full position should reach, built in tranches. */
  targetLamports: bigint;
  /** Smallest single buy worth paying the per-order tx fee for. */
  minBuyLamports: bigint;
  /** Trades a mint needs before it can qualify for entry. */
  entryMinTrades: number;
  /** Last trade count at which a mint can still qualify for entry. */
  entryMaxTrades: number;
  /** Price gain vs the mint's first trade price (bps) needed to enter. */
  entryGainBps: number;
  /** Share of the mint's traded SOL that must be buys (percent, 0-100). */
  entryMinBuySharePct: number;
  /** Minimum cumulative buy volume (SOL) a mint needs before entry. */
  entryMinBuyVolSol: number;
  /** Take-profit vs average entry price (bps). */
  takeProfitBps: number;
  /** Stop-loss vs average entry price (bps). */
  stopLossBps: number;
  /** Peak return (bps) after which the trailing exit arms. */
  trailArmBps: number;
  /** Drop from the peak return (bps) that triggers the trailing exit. */
  trailDropBps: number;
  /** Hard exit this many trades after the first buy, win or lose. */
  maxHoldTrades: number;
  /** Stacking: only while this many trades have passed since entry. */
  stackMaxTrades: number;
  /** Stacking: only within this many slots of entry. */
  stackMaxSlots: number;
  /** Stacking: only at a price within this (bps over entry price). */
  stackMaxPxBps: number;
  /** Buy slippage allowance (bps). */
  buySlippageBps: number;
  /** Sell slippage allowance (bps). */
  sellSlippageBps: number;
}

/** Tuned set: selective early momentum, quick +15% / -6% exits. */
export const VARIANT_A: StrategyConfig = {
  targetLamports: 250_000_000n,
  minBuyLamports: 10_000_000n,
  entryMinTrades: 5,
  entryMaxTrades: 12,
  entryGainBps: 1000,
  entryMinBuySharePct: 60,
  entryMinBuyVolSol: 10,
  takeProfitBps: 1500,
  stopLossBps: 600,
  trailArmBps: 1500,
  trailDropBps: 1000,
  maxHoldTrades: 15,
  stackMaxTrades: 2,
  stackMaxSlots: 300,
  stackMaxPxBps: 800,
  buySlippageBps: 400,
  sellSlippageBps: 800,
};

/** Wider take-profit (+40%) with the same selective entry, for A/B. */
export const VARIANT_B: StrategyConfig = {
  targetLamports: 250_000_000n,
  minBuyLamports: 10_000_000n,
  entryMinTrades: 5,
  entryMaxTrades: 12,
  entryGainBps: 1000,
  entryMinBuySharePct: 60,
  entryMinBuyVolSol: 10,
  takeProfitBps: 4000,
  stopLossBps: 600,
  trailArmBps: 1500,
  trailDropBps: 1000,
  maxHoldTrades: 15,
  stackMaxTrades: 2,
  stackMaxSlots: 300,
  stackMaxPxBps: 800,
  buySlippageBps: 400,
  sellSlippageBps: 800,
};

interface MintTrack {
  /** Price at the mint's first trade (post-trade reserves). */
  firstPrice: number;
  trades: number;
  buySol: number;
  sellSol: number;
  /** Last few end-of-batch trade prices, oldest first (max 10). */
  hist: number[];
  /** Slot of the first buy we decided on this mint. */
  entrySlot: number;
  /** Trade count at the first buy we decided on this mint. */
  entryTrades: number;
  /** Price at the first buy we decided on this mint. */
  entryPx: number;
  /** Best return (bps) seen since entry, for the trailing exit. */
  peakRetBps: number;
  /** True once we have ever bought this mint (never re-enter it). */
  traded: boolean;
}

/** Price of one token in SOL, from a curve's virtual reserves. */
function curvePrice(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0;
  const tokens = Number(curve.virtual_token_reserves);
  const quote = Number(curve.virtual_quote_reserves);
  if (tokens <= 0 || quote <= 0) return 0;
  return quote / tokens;
}

/** Return of a held position in bps: (price / avgCost - 1) * 10000. */
function positionRetBps(state: BotState, mint: string): number {
  const holding = state.positions.get(mint);
  if (holding === undefined || holding.token_amount === 0n) return 0;
  const price = curvePrice(state, mint);
  if (price <= 0) return 0;
  const avgCost = Number(holding.cost_lamports) / Number(holding.token_amount);
  if (avgCost <= 0) return 0;
  return Math.round((price / avgCost - 1) * 10000);
}

/** SOL already committed to a mint: held cost plus buy orders still pending. */
function committedLamports(state: BotState, mint: string): bigint {
  let total = 0n;
  const holding = state.positions.get(mint);
  if (holding !== undefined) total += holding.cost_lamports;
  for (const pending of state.pending.values()) {
    if (pending.order.side === 'buy' && pending.order.mint === mint) {
      total += BigInt(pending.order.quote_lamports);
    }
  }
  return total;
}

export class MomentumStrategy {
  private readonly cfg: StrategyConfig;
  private readonly tracks = new Map<string, MintTrack>();

  constructor(cfg: StrategyConfig) {
    this.cfg = cfg;
  }

  /** Fold one batch's events into the per-mint counters. */
  private observe(batch: Batch): void {
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        // Do NOT anchor on the create price: the first trade already moves
        // the price ~+10% on median, so a gain measured from create is met
        // by nearly every mint and carries no signal. The anchor is the
        // first trade's post-trade price, set in the TradeEvent branch.
        this.tracks.set(event.mint, this.tracks.get(event.mint) ?? this.freshTrack());
      } else if (event.event === 'TradeEvent') {
        const track = this.tracks.get(event.mint) ?? this.freshTrack();
        const tokens = Number(BigInt(event.virtual_token_reserves));
        const quote = Number(BigInt(event.virtual_quote_reserves));
        const price = tokens > 0 && quote > 0 ? quote / tokens : 0;
        if (track.firstPrice === 0 && price > 0) track.firstPrice = price;
        track.trades += 1;
        if (price > 0) {
          track.hist.push(price);
          if (track.hist.length > 10) track.hist.shift();
        }
        const sol = Number(BigInt(event.sol_amount)) / 1e9;
        if (event.is_buy) track.buySol += sol;
        else track.sellSol += sol;
        this.tracks.set(event.mint, track);
      } else if (event.event === 'CompleteEvent') {
        // Curve migrated: no further orders are possible; keep the track so
        // the mint is never re-entered.
        const track = this.tracks.get(event.mint) ?? this.freshTrack();
        this.tracks.set(event.mint, track);
      }
    }
  }

  private freshTrack(): MintTrack {
    return {
      firstPrice: 0,
      trades: 0,
      buySol: 0,
      sellSol: 0,
      hist: [],
      entrySlot: -1,
      entryTrades: -1,
      entryPx: 0,
      peakRetBps: 0,
      traded: false,
    };
  }

  /**
   * Decide the orders for one batch: exits first, then fresh entries, then
   * stacking tranches for positions still under target. Returns the orders
   * to send in this batch's reply.
   */
  decide(state: BotState, batch: Batch): OrderInput[] {
    this.observe(batch);
    const cfg = this.cfg;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const slot = batch.slot;

    // Cash we can still spend this batch, net of orders already decided here.
    let spendable = state.freeCashLamports();
    const txFee = state.txFeeLamports();

    // --- 1. Exits: sell every position that hit a rule. ---
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      // Never send a second sell while one is already pending for the mint:
      // the first fill removes the position, and the duplicate would only
      // come back rejected (insufficient_tokens).
      let sellPending = false;
      for (const pending of state.pending.values()) {
        if (pending.order.side === 'sell' && pending.order.mint === mint) {
          sellPending = true;
          break;
        }
      }
      if (sellPending) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const track = this.tracks.get(mint);
      const retBps = positionRetBps(state, mint);
      if (track !== undefined && retBps > track.peakRetBps) {
        track.peakRetBps = retBps;
      }
      const heldTrades =
        track !== undefined && track.entryTrades >= 0 ? track.trades - track.entryTrades : 0;
      const hitTakeProfit = retBps >= cfg.takeProfitBps;
      const hitStopLoss = retBps <= -cfg.stopLossBps;
      const hitTrailing =
        track !== undefined &&
        track.peakRetBps >= cfg.trailArmBps &&
        retBps <= track.peakRetBps - cfg.trailDropBps;
      const hitTimeLimit = heldTrades >= cfg.maxHoldTrades;
      if (hitTakeProfit || hitStopLoss || hitTrailing || hitTimeLimit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: cfg.sellSlippageBps,
        });
        spendable -= txFee;
        if (track !== undefined) track.peakRetBps = 0;
      }
    }

    // --- 2. Fresh entries: strongest early momentum first. ---
    const maxPositions = state.hello.caps.max_open_positions;
    const candidates: { mint: string; gainBps: number }[] = [];
    for (const [mint, track] of this.tracks) {
      if (track.traded) continue;
      if (track.trades < cfg.entryMinTrades || track.trades > cfg.entryMaxTrades) continue;
      if (track.firstPrice <= 0) continue;
      if (state.positions.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = curvePrice(state, mint);
      if (price <= 0) continue;
      const gainBps = Math.round((price / track.firstPrice - 1) * 10000);
      if (gainBps < cfg.entryGainBps) continue;
      // Still rising over the last 7 trades, not just one burst print.
      if (track.hist.length < 7) continue;
      const h = track.hist;
      if (!(h[h.length - 1] > h[h.length - 4] && h[h.length - 4] > h[h.length - 7])) continue;
      const totalSol = track.buySol + track.sellSol;
      if (totalSol <= 0) continue;
      const buySharePct = (track.buySol / totalSol) * 100;
      if (buySharePct < cfg.entryMinBuySharePct) continue;
      // Real buy volume behind the move, not a thin spike.
      if (track.buySol < cfg.entryMinBuyVolSol) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < cfg.minBuyLamports) continue;
      candidates.push({ mint, gainBps });
    }
    // Deterministic order: biggest gain first, mint address breaks ties.
    candidates.sort((a, b) => b.gainBps - a.gainBps || (a.mint < b.mint ? -1 : 1));

    for (const candidate of candidates) {
      if (orders.length >= maxOrders) break;
      if (state.committedPositionCount() + countNewBuys(orders) >= maxPositions) break;
      const size = buySize(state, candidate.mint, cfg);
      if (size < cfg.minBuyLamports) continue;
      if (spendable < size + txFee) continue;
      orders.push({
        side: 'buy',
        mint: candidate.mint,
        quote_lamports: size,
        max_slippage_bps: cfg.buySlippageBps,
      });
      spendable -= size + txFee;
      const track = this.tracks.get(candidate.mint);
      if (track !== undefined) {
        track.traded = true;
        track.entrySlot = slot;
        track.entryTrades = track.trades;
        track.entryPx = curvePrice(state, candidate.mint);
        track.peakRetBps = 0;
      }
    }

    // --- 3. Stacking: build open positions toward the target, but only
    // at about the entry price — within a couple of trades and 300 slots
    // of entry, and never more than +8% above it. One tranche per mint
    // per batch. Empty slots between a mint's trades make this nearly
    // free: the price does not move while no trade lands.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (holding.token_amount === 0n) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      // Skip mints we just decided to exit in this batch.
      if (orders.some((o) => o.side === 'sell' && o.mint === mint)) continue;
      const track = this.tracks.get(mint);
      if (track === undefined) continue;
      if (track.entryTrades < 0) continue;
      if (track.trades - track.entryTrades > cfg.stackMaxTrades) continue;
      if (slot - track.entrySlot > cfg.stackMaxSlots) continue;
      const price = curvePrice(state, mint);
      if (track.entryPx > 0 && price > track.entryPx * (1 + cfg.stackMaxPxBps / 10000)) continue;
      const committed = committedLamports(state, mint);
      if (committed >= cfg.targetLamports) continue;
      const remaining = cfg.targetLamports - committed;
      const cap = state.maxBuyLamports(mint);
      const size = cap < remaining ? cap : remaining;
      if (size < cfg.minBuyLamports) continue;
      if (spendable < size + txFee) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: size,
        max_slippage_bps: cfg.buySlippageBps,
      });
      spendable -= size + txFee;
    }

    return orders;
  }

  /** Mints this strategy has ever traded (for diagnostics on stderr only). */
  tradedCount(): number {
    let n = 0;
    for (const track of this.tracks.values()) if (track.traded) n += 1;
    return n;
  }
}

/** How many fresh buys are already in this batch's order list. */
function countNewBuys(orders: OrderInput[]): number {
  let n = 0;
  for (const order of orders) if (order.side === 'buy') n += 1;
  return n;
}

/** One tranche for a fresh entry: the reserve cap, bounded by the target. */
function buySize(state: BotState, mint: string, cfg: StrategyConfig): bigint {
  const cap = state.maxBuyLamports(mint);
  const committed = committedLamports(state, mint);
  const remaining = cfg.targetLamports - committed;
  if (remaining <= 0n) return 0n;
  return cap < remaining ? cap : remaining;
}
