// Selective momentum paper bot for the pump.fun replay (agent-fun/replay/v2).
//
// Idea: most fresh curves die immediately, and curve fees (~1.25% a side) plus the
// per-order fee punish churn. So this bot trades rarely and small:
//   * Entry only on a curve that already holds real SOL, whose recent tape shows
//     broad, accelerating buy pressure (several distinct buyers, net inflow, price
//     rising and near its recent high) rather than one wallet painting the tape.
//   * Stake is capped by the harness 1%-of-real-reserve rule and by a fixed small
//     budget, so a single rug costs a fraction of a percent of the 10 SOL stack.
//   * Exits are mechanical: take-profit, stop-loss, a trailing stop once a trade
//     has run, and a time stop so a dead position frees its slot.
//   * A pace guard relaxes the entry bar late in the window only if the bot is
//     behind the 20-coin round-trip guardrail, using minimum-size probes that
//     exit on the same mechanical rules. It never relaxes position or stake caps.
// Deterministic: no clock, no randomness; iteration follows insertion-ordered maps
// fed by the batch stream, and every tie is broken by mint address.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// --- entry bar (normal mode) ---
const MIN_REAL_RESERVE = 2.5 * SOL; // curve must already hold real SOL
const MAX_REAL_RESERVE = 35 * SOL; // late curves have little headroom left
const WINDOW_SLOTS = 600; // recent-tape window (~3 minutes of slots)
const MIN_TRADES = 14;
const MIN_BUYERS = 6;
const MIN_NET_INFLOW = 0.8 * SOL;
const MIN_BUY_SHARE = 0.70; // buys / all trades in the window
const MIN_PRICE_RISE = 0.10; // window low -> now
const MAX_PRICE_RISE = 0.75; // do not chase a vertical already up >110%
const NEAR_HIGH = 0.96; // now >= 94% of window high
const MIN_AGE_SLOTS = 60; // skip the very first bundled seconds
const MAX_AGE_SLOTS = 6000; // stale curves rarely restart

// --- sizing / risk ---
const STAKE = 0.20 * SOL;
const PROBE_STAKE = 0.03 * SOL;
const MIN_BUY = 0.02 * SOL; // above the 0.01 SOL round-trip guardrail floor
const TAKE_PROFIT = 0.35;
const STOP_LOSS = -0.06;
const TRAIL_ARM = 0.20; // trailing stop arms after +16%
const TRAIL_GIVEBACK = 0.09; // exit if value falls 9% from its peak
const TIME_STOP_SLOTS = 1200;
const COOLDOWN_SLOTS = 4000; // no re-entry on a mint we just left
const MAX_ENTRIES = 42; // hard churn ceiling for the whole window
const SLIPPAGE_BPS = 900;

interface TapePoint {
  slot: number;
  price: number; // virtual quote / virtual token, scaled
  signedSol: number; // +buy / -sell, lamports
  user: string;
  isBuy: boolean;
}

interface MintInfo {
  createdSlot: number | null;
  tape: TapePoint[];
  lastTradeSlot: number;
}

interface PositionInfo {
  entrySlot: number;
  peakValue: number; // best estimated sell value, lamports
  probe: boolean;
}

const mints = new Map<string, MintInfo>();
const positions = new Map<string, PositionInfo>();
const cooldownUntil = new Map<string, number>();
const boughtMints = new Set<string>();
const pendingSell = new Set<string>();
let firstSlot: number | null = null;
let entries = 0;

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken <= 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

/** Estimated SOL received selling `tokens` into the curve, after the curve fee. */
function sellValue(vQuote: bigint, vToken: bigint, tokens: bigint): number {
  if (tokens <= 0n || vToken <= 0n) return 0;
  const gross = (Number(vQuote) * Number(tokens)) / (Number(vToken) + Number(tokens));
  return gross * 0.9875;
}

function infoFor(mint: string): MintInfo {
  let info = mints.get(mint);
  if (!info) {
    info = { createdSlot: null, tape: [], lastTradeSlot: -1 };
    mints.set(mint, info);
  }
  return info;
}

interface Signal {
  mint: string;
  score: number;
  probe: boolean;
}

/** Score one mint's recent tape; null when it fails the (possibly relaxed) bar. */
function signalFor(
  mint: string,
  info: MintInfo,
  slot: number,
  realReserve: number,
  relaxed: number, // 0 = normal bar, 1..2 = guardrail pace relief
): Signal | null {
  if (realReserve < MIN_REAL_RESERVE / (1 + relaxed) || realReserve > MAX_REAL_RESERVE) return null;
  if (info.createdSlot !== null) {
    const age = slot - info.createdSlot;
    if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS * (1 + relaxed)) return null;
  }
  const win = info.tape.filter((p) => p.slot >= slot - WINDOW_SLOTS);
  if (win.length < MIN_TRADES - relaxed * 2) return null;
  let net = 0;
  let buys = 0;
  let low = Infinity;
  let high = 0;
  const buyers = new Set<string>();
  let newerNet = 0;
  let olderNet = 0;
  const mid = slot - WINDOW_SLOTS / 2;
  for (const p of win) {
    net += p.signedSol;
    if (p.isBuy) {
      buys += 1;
      buyers.add(p.user);
    }
    if (p.price > 0) {
      low = Math.min(low, p.price);
      high = Math.max(high, p.price);
    }
    if (p.slot >= mid) newerNet += p.signedSol;
    else olderNet += p.signedSol;
  }
  const now = win[win.length - 1].price;
  if (!(now > 0) || !(low > 0) || high <= 0) return null;
  const rise = now / low - 1;
  if (buyers.size < MIN_BUYERS - relaxed) return null;
  if (net < MIN_NET_INFLOW / (1 + relaxed * 1.5)) return null;
  if (buys / win.length < MIN_BUY_SHARE - relaxed * 0.07) return null;
  if (rise < MIN_PRICE_RISE / (1 + relaxed) || rise > MAX_PRICE_RISE) return null;
  if (now < high * (NEAR_HIGH - relaxed * 0.03)) return null;
  if (relaxed === 0 && newerNet <= 0) return null; // pressure must be current
  // Rank by inflow per unit of reserve, breadth, and acceleration.
  const score =
    net / Math.max(realReserve, 1) +
    buyers.size * 0.01 +
    Math.max(0, newerNet - olderNet) / Math.max(realReserve, 1) +
    Math.min(rise, 0.6) * 0.05;
  return { mint, score, probe: relaxed > 0 };
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    for (const e of batch.events) {
      const info = infoFor(e.mint);
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        info.createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const sol = Number(BigInt(e.quote_amount));
        info.tape.push({
          slot: e.slot,
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          signedSol: e.is_buy ? sol : -sol,
          user: e.user,
          isBuy: e.is_buy,
        });
        if (info.tape.length > 220) info.tape.splice(0, info.tape.length - 220);
        info.lastTradeSlot = e.slot;
      }
    }
    for (const f of batch.fills) {
      if (f.side === 'sell') pendingSell.delete(f.mint);
      if (f.side === 'buy' && f.status === 'filled') boughtMints.add(f.mint);
    }

    // --- exits first: mechanical, whole position ---
    for (const [mint, holding] of state.positions) {
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      let pos = positions.get(mint);
      if (!pos) {
        pos = { entrySlot: slot, peakValue: 0, probe: false };
        positions.set(mint, pos);
      }
      const value = sellValue(curve.virtual_quote_reserves, curve.virtual_token_reserves, holding.token_amount);
      if (value > pos.peakValue) pos.peakValue = value;
      const cost = Number(holding.cost_lamports);
      const ret = cost > 0 ? value / cost - 1 : 0;
      const held = slot - pos.entrySlot;
      const trailHit =
        pos.peakValue > cost * (1 + TRAIL_ARM) && value < pos.peakValue * (1 - TRAIL_GIVEBACK);
      const timeHit = held > TIME_STOP_SLOTS && ret < TAKE_PROFIT;
      if (ret >= TAKE_PROFIT || ret <= STOP_LOSS || trailHit || timeHit) {
        if (orders.length < state.hello.caps.max_orders_per_batch) {
          orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SLIPPAGE_BPS });
          pendingSell.add(mint);
          cooldownUntil.set(mint, slot + COOLDOWN_SLOTS);
          positions.delete(mint);
        }
      }
    }
    // Drop bookkeeping for positions the harness closed (completion / flatten).
    for (const mint of [...positions.keys()]) {
      if (!state.positions.has(mint) && !pendingSell.has(mint)) positions.delete(mint);
    }

    // --- entries ---
    const elapsed = slot - (firstSlot ?? slot);
    // Pace relief only to reach the 20-coin guardrail: roughly one new coin per
    // 2,200 slots keeps a 6-hour window (~54k slots) comfortably above 20.
    const paceTarget = Math.min(26, Math.floor(elapsed / 2200));
    const behind = paceTarget - boughtMints.size;
    const relaxed = behind >= 6 ? 2 : behind >= 3 ? 1 : 0;

    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    if (slotsFree > 0 && entries < MAX_ENTRIES) {
      const signals: Signal[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingSell.has(mint)) continue;
        if ((cooldownUntil.get(mint) ?? -1) > slot) continue;
        if (boughtMints.has(mint)) continue;
        let pendingBuy = false;
        for (const p of state.pending.values()) if (p.order.side === 'buy' && p.order.mint === mint) pendingBuy = true;
        if (pendingBuy) continue;
        const curve = state.curves.get(mint);
        const info = mints.get(mint);
        if (!curve || curve.complete || !info) continue;
        const sig = signalFor(mint, info, slot, Number(curve.real_quote_reserves), relaxed);
        if (sig) signals.push(sig);
      }
      signals.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const sig of signals) {
        if (slotsFree <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (entries >= MAX_ENTRIES) break;
        const cap = state.maxBuyLamports(sig.mint);
        const want = BigInt(Math.floor(sig.probe ? PROBE_STAKE : STAKE));
        const amount = cap < want ? cap : want;
        if (amount < BigInt(Math.floor(MIN_BUY))) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: sig.mint, quote_lamports: amount, max_slippage_bps: SLIPPAGE_BPS });
        positions.set(sig.mint, { entrySlot: slot, peakValue: 0, probe: sig.probe });
        free -= amount + tx;
        slotsFree -= 1;
        entries += 1;
      }
    }
    return orders;
  },
});
