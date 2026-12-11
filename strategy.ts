// Selective confirmation bot for the pump.fun bonding-curve replay.
//
// The lesson this design is built around: buying every fresh launch is a
// slow bleed (bundled launches dump into the first buyers, and 1.25% curve
// fees plus a fixed tx fee on each side tax every round trip). So this bot
// does the opposite of a sniper. It watches a launch for a while first and
// only pays up once strangers have already validated it:
//
//   * the curve survived its first slots without the creator selling;
//   * forty or more distinct non-creator wallets bought, and sells are
//     still at most a quarter of buys (no distribution yet);
//   * real SOL reserves reached 8 SOL, so the 1%-of-reserve order cap
//     allows a ticket that counts toward the 20-coin round-trip bar, and
//     the exit will not be into an empty curve;
//   * price is up 40% to 2.5x from creation but not vertical (a coin already up 5x in
//     minutes is somebody else's exit liquidity);
//   * recent flow is still net positive with fresh buyers arriving.
//
// Tickets are tiny against the 10 SOL bankroll (about 0.04 SOL, a little
// more on the strongest setups) and at most five positions are open, so a
// bad hour costs a few tenths of a percent. Exits are mechanical: a hard
// stop, half banked into strength, a trailing stop on the rest, an
// immediate exit if the creator sells or a whale dumps, and a time stop so
// dead coins cannot squat on a position slot. If the bot falls behind the
// pace needed for 20 round trips in six hours, the entry filters loosen a
// notch (smaller tickets) rather than forfeiting the minimum bar; if the
// bankroll is down materially, tickets shrink instead of doubling down.
//
// Deterministic: no clock, no randomness, no network, no environment. All
// state comes from the batch stream, iterated in insertion order.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// Entry filters (normal mode).
const MIN_AGE = 25; // slots since CreateEvent before an entry is allowed
const MAX_AGE = 900; // after this a launch is somebody else's trade
const MIN_REAL_SOL = 8.0;
const MAX_REAL_SOL = 70;
const MIN_BUYERS = 40;
const MIN_TRADES = 60;
const MAX_SELL_RATIO = 0.25; // sold SOL / bought SOL so far
const MAX_CREATOR_BUY_SOL = 3.0;
const MIN_RUNUP = 1.4; // price now / price at creation
const MAX_RUNUP = 2.5;
const FLOW_WINDOW = 120; // slots of recent tape that must stay net positive
const MIN_FLOW_SOL = 2.0;
const MIN_RECENT_BUYERS = 15;

// Loose mode, only when behind the round-trip pace (see paceDeficit).
const LOOSE_MIN_AGE = 8;
const LOOSE_MAX_AGE = 1500;
const LOOSE_MIN_REAL_SOL = 1.2;
const LOOSE_MIN_BUYERS = 6;
const LOOSE_MAX_SELL_RATIO = 0.5;
const LOOSE_MIN_RUNUP = 0.9;
const LOOSE_MAX_RUNUP = 6.0;

// Sizing. The order cap is 1% of real reserves; a ticket must clear the
// 0.01 SOL round-trip bar with room for the buy to land smaller.
const TICKET_SOL = 0.04;
const STRONG_TICKET_SOL = 0.06;
const LOOSE_TICKET_SOL = 0.012;
const MIN_TICKET_SOL = 0.011;
const MAX_OPEN = 5;
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 10_000; // an exit that must happen, happens

// Exits, as multiples of position cost (liquidation value, fees included).
const STOP_LOSS = 0.75;
const BANK_AT = 2.2; // sell half here
const BANK_SHARE = 0.5;
const TRAIL_ARM = 1.8; // trailing stop arms once value reached this
const TRAIL_GIVEBACK = 0.7; // ...and exits at this share of the peak value
const STALE_SLOTS = 1200; // if not meaningfully up by then, leave
const STALE_MIN = 1.05;
const MAX_HOLD_SLOTS = 3600;
const BIG_SELL_SHARE = 0.15; // one sell this big vs reserves: leave with it
// Creator-sell and big-sell alarms override every other exit rule: they are
// checked first, before stops, banking, trailing, or the time stop.

// Pace: 20 round trips inside a six-hour window (~54,000 slots). The
// selective entries alone clear that pace on the dev window, so loose
// entries only fill a genuine shortfall, never lead.
const WINDOW_SLOTS = 54_000;
const PACE_TARGET = 18;

interface Tape {
  creator: Pubkey;
  createdSlot: number;
  createPrice: number; // virtual SOL per virtual token at creation
  buyers: Set<Pubkey>;
  trades: number;
  buySol: number;
  sellSol: number;
  creatorBuySol: number;
  creatorSold: boolean;
  recent: { slot: number; net: number; buyer: Pubkey | null }[];
  attempted: boolean;
  attempts: number;
}

interface Held {
  entrySlot: number;
  peakRatio: number;
  banked: boolean;
  exiting: boolean;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
let firstSlot = -1;
let roundTrips = 0; // positions fully exited (or completed by the harness)
const counted = new Set<Pubkey>();

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

/** What selling `tokens` would roughly return, curve fees included. */
function liquidationSol(state: BotState, mint: Pubkey, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokens === 0n) return 0;
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  if (vt <= 0 || vq <= 0) return 0;
  const t = Number(tokens);
  const gross = vq - (vt * vq) / (vt + t);
  return (gross * 0.9875) / SOL; // protocol + creator fee, about 1.25%
}

function noteEvents(batch: Batch): Set<Pubkey> {
  const touched = new Set<Pubkey>();
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      tapes.set(e.mint, {
        creator: e.creator,
        createdSlot: e.slot,
        createPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        buyers: new Set(),
        trades: 0,
        buySol: 0,
        sellSol: 0,
        creatorBuySol: 0,
        creatorSold: false,
        recent: [],
        attempted: false,
        attempts: 0,
      });
      continue;
    }
    if (e.event !== 'TradeEvent') continue;
    touched.add(e.mint);
    const tape = tapes.get(e.mint);
    if (!tape) continue;
    const sol = Number(BigInt(e.quote_amount)) / SOL;
    tape.trades += 1;
    if (e.is_buy) {
      tape.buySol += sol;
      if (e.user === tape.creator) tape.creatorBuySol += sol;
      else tape.buyers.add(e.user);
      tape.recent.push({ slot: e.slot, net: sol, buyer: e.user === tape.creator ? null : e.user });
    } else {
      tape.sellSol += sol;
      if (e.user === tape.creator) tape.creatorSold = true;
      tape.recent.push({ slot: e.slot, net: -sol, buyer: null });
    }
    // Keep only the flow window; older tape is summarised in the totals.
    while (tape.recent.length > 0 && tape.recent[0].slot < e.slot - FLOW_WINDOW) tape.recent.shift();
  }
  return touched;
}

/** Round trips still owed to stay on pace for the minimum bar. */
function paceDeficit(state: BotState): number {
  if (firstSlot < 0) return 0;
  const elapsed = Math.max(0, state.slot - firstSlot);
  const expected = (elapsed / WINDOW_SLOTS) * PACE_TARGET;
  const done = roundTrips + state.committedPositionCount();
  return expected - done;
}

/** Equity versus the 10 SOL start, marking open positions at liquidation. */
function equitySol(state: BotState): number {
  let total = Number(state.cash) / SOL;
  for (const [mint, pos] of state.positions) total += liquidationSol(state, mint, pos.token_amount);
  return total;
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  // A rejected or failed sell frees the position to try again next batch.
  for (const f of batch.fills) {
    if (f.side === 'sell' && f.status !== 'filled') {
      const h = held.get(f.mint);
      if (h) h.exiting = false;
    }
    if (f.side === 'buy' && f.status !== 'filled') {
      const tape = tapes.get(f.mint);
      if (tape && tape.attempts < 2) tape.attempted = false; // one retry
    }
  }
  // Creator sells and whale dumps on coins we hold: leave in the same reply.
  const alarm = new Set<Pubkey>();
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent' || e.is_buy || !held.has(e.mint)) continue;
    const tape = tapes.get(e.mint);
    const curve = state.curves.get(e.mint);
    const sol = Number(BigInt(e.quote_amount)) / SOL;
    const real = curve ? Number(curve.real_quote_reserves) / SOL : 0;
    if ((tape && e.user === tape.creator) || (real > 0 && sol >= BIG_SELL_SHARE * (real + sol))) {
      alarm.add(e.mint);
    }
  }
  for (const [mint, pos] of state.positions) {
    let h = held.get(mint);
    if (!h) {
      h = { entrySlot: state.slot, peakRatio: 1, banked: false, exiting: false };
      held.set(mint, h);
    }
    if (h.exiting) continue;
    const cost = Number(pos.cost_lamports) / SOL;
    if (cost <= 0) continue;
    const ratio = liquidationSol(state, mint, pos.token_amount) / cost;
    if (ratio > h.peakRatio) h.peakRatio = ratio;
    const age = state.slot - h.entrySlot;
    const curve = state.curves.get(mint);
    let share = 0;
    if (alarm.has(mint) || (curve && curve.complete)) share = 1;
    else if (ratio <= STOP_LOSS) share = 1;
    else if (h.peakRatio >= TRAIL_ARM && ratio <= h.peakRatio * TRAIL_GIVEBACK) share = 1;
    else if (age >= MAX_HOLD_SLOTS) share = 1;
    else if (age >= STALE_SLOTS && ratio < STALE_MIN) share = 1;
    else if (!h.banked && ratio >= BANK_AT) share = BANK_SHARE;
    if (share === 0) continue;
    const tokens = share >= 1 ? pos.token_amount : (pos.token_amount * BigInt(Math.round(share * 100))) / 100n;
    if (tokens === 0n) continue;
    orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SELL_SLIPPAGE_BPS });
    if (share >= 1) h.exiting = true;
    else h.banked = true;
  }
  // Positions that vanished (sold, completed, flattened) close the books.
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && ![...state.pending.values()].some((p) => p.order.mint === mint)) {
      held.delete(mint);
      if (!counted.has(mint)) {
        counted.add(mint);
        roundTrips += 1;
      }
    }
  }
  return orders;
}

function entryOrders(state: BotState, touched: Set<Pubkey>, room: number): OrderInput[] {
  const orders: OrderInput[] = [];
  if (room <= 0) return orders;
  const loose = paceDeficit(state) > 2;
  const equity = equitySol(state);
  if (equity < 9.55) return orders; // badly down: stop digging
  const shrink = equity < 9.85 ? 0.6 : 1;
  let free = state.freeCashLamports();
  const tx = state.txFeeLamports();
  for (const mint of touched) {
    if (orders.length >= room) break;
    const tape = tapes.get(mint);
    const curve = state.curves.get(mint);
    if (!tape || !curve || curve.complete || tape.attempted) continue;
    if (state.positions.has(mint) || held.has(mint)) continue;
    const age = state.slot - tape.createdSlot;
    const realSol = Number(curve.real_quote_reserves) / SOL;
    const runup = tape.createPrice > 0 ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) / tape.createPrice : 0;
    const sellRatio = tape.buySol > 0 ? tape.sellSol / tape.buySol : 1;
    if (tape.creatorSold || tape.creatorBuySol > MAX_CREATOR_BUY_SOL) continue;
    if (loose) {
      if (age < LOOSE_MIN_AGE || age > LOOSE_MAX_AGE) continue;
      if (realSol < LOOSE_MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
      if (tape.buyers.size < LOOSE_MIN_BUYERS || sellRatio > LOOSE_MAX_SELL_RATIO) continue;
      if (runup < LOOSE_MIN_RUNUP || runup > LOOSE_MAX_RUNUP) continue;
    } else {
      if (age < MIN_AGE || age > MAX_AGE) continue;
      if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
      if (tape.buyers.size < MIN_BUYERS || tape.trades < MIN_TRADES) continue;
      if (sellRatio > MAX_SELL_RATIO) continue;
      if (runup < MIN_RUNUP || runup > MAX_RUNUP) continue;
      let flow = 0;
      const recentBuyers = new Set<Pubkey>();
      for (const r of tape.recent) {
        flow += r.net;
        if (r.buyer) recentBuyers.add(r.buyer);
      }
      if (flow < MIN_FLOW_SOL || recentBuyers.size < MIN_RECENT_BUYERS) continue;
    }
    const capSol = Number(state.maxBuyLamports(mint)) / SOL;
    const strong = realSol >= 10 && tape.buyers.size >= 30 && sellRatio <= 0.2;
    const want = (loose ? LOOSE_TICKET_SOL : strong ? STRONG_TICKET_SOL : TICKET_SOL) * shrink;
    const amountSol = Math.min(want, capSol);
    if (amountSol < MIN_TICKET_SOL) continue;
    const amount = BigInt(Math.floor(amountSol * SOL));
    if (free < amount + tx) continue;
    orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
    tape.attempted = true;
    tape.attempts += 1;
    free -= amount + tx;
  }
  return orders;
}

export function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot < 0) firstSlot = batch.slot;
  const touched = noteEvents(batch);
  const exits = exitOrders(state, batch);
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const slotsFree = Math.min(MAX_OPEN, state.hello.caps.max_open_positions) - state.committedPositionCount();
  const entries = entryOrders(state, touched, Math.min(slotsFree, maxOrders - exits.length));
  // Forget launches too old to enter and not held, so memory stays flat.
  if (batch.seq % 200 === 0) {
    for (const [mint, tape] of tapes) {
      if (state.slot - tape.createdSlot > LOOSE_MAX_AGE + FLOW_WINDOW && !held.has(mint) && !state.positions.has(mint)) {
        tapes.delete(mint);
      }
    }
  }
  return [...exits, ...entries].slice(0, maxOrders);
}
