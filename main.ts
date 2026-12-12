// Momentum with discipline for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// The bot reads each curve's recent tape off the batch stream and only buys a young coin while
// real buy flow is arriving: several distinct buyers, net SOL inflow, a buy/sell ratio above 1,
// the price near its window high and still accelerating, and a curve that is neither empty nor
// close to completing. Stakes scale with hello.caps (max_open_positions, max_orders_per_batch and
// the per-reply size cap state.maxBuyLamports), and a position is pyramided into strength.
//
// Every position carries hard exits: a stop loss against cost, a take profit, a trailing stop
// once it is in profit, a fade exit when net flow turns against it, a big-sell exit, and a time
// limit. A curve that is still climbing is ridden, and everything is flattened when the replay
// ends. Tiny probe round trips keep the guardrail pace (round trips on at least 20 coins) when the
// main strategy is quiet.
//
// Deterministic by construction: no clock, no randomness, no I/O besides the SDK protocol; all
// state is fed by the batch stream in insertion order.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- parameters

const LAMPORTS = 1_000_000_000;
const CURVE_FEE = 0.0125; // protocol 95 bps + creator 30 bps
const BPS_PER_UNIT = 10_000;

/** Entry window, in slots. */
const WINDOW = 40;
/** Slots after CreateEvent before an entry is allowed (fresh curves are usually bundled dumps). */
const MIN_AGE = 60;
const MIN_BUYS = 4;
const MIN_BUYERS = 4;
/** Net buy SOL (buys minus sells) over the window. */
const MIN_NET_SOL = 0.4;
/** Buys must outweigh sells over the window. */
const MIN_BUY_SELL_RATIO = 1.2;
const MIN_PRICE_UP = 0.02;
const MAX_PRICE_UP = 2.5;
const NEAR_HIGH = 0.92;
const ACCEL = 1;
const MAX_TOP_BUYER_SHARE = 0.85;
/** Curve real SOL bounds at entry: liquid enough to size an order, far from completion. */
const MIN_RQ_SOL = 3;
const MAX_RQ_SOL = 60;

/** Stake sizing (SOL). The caps of the competition always apply on top. */
const INITIAL_SOL = 0.35;
const ADD_SOL = 0.35;
const MAX_STAKE_SOL = 1;
const MAX_CHUNK_SOL = 0.6;
const MIN_BUY_SOL = 0.02;
const MAX_MAIN = 4;
const MAX_EXPOSURE_SOL = 6;

/** Exits. */
const STOP_LOSS = 0.18;
const TAKE_PROFIT = 2.5;
const TRAIL = 0.28;
const TRAIL_ARM = 0.05;
const FADE_WINDOW = 20;
const FADE_NET_SOL = 1.5;
const BIG_SELL_SOL = 2;
const MAX_HOLD = 1200;
const RIDE_RQ_SOL = 65;
const COOLDOWN = 120;
const MAX_ENTRIES = 2;

/** Guardrail pacing: a probe round trip every so often until enough coins are traded. */
const TARGET_COINS = 24;
const TARGET_FILLS = 48;
const PACE_SECONDS = 21_600;
const PROBE_SOL = 0.012;
const MAX_PROBES = 1;

const BUY_SLIPPAGE_BPS = 2500;
const SELL_SLIPPAGE_BPS = 10_000;

// ---------------------------------------------------------------- bookkeeping

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  /** Close value at the latest batch (SOL, curve and tx fees deducted). */
  lastValue: number;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
/** Probe round trips in flight: false while buying, true once selling. */
const probes = new Map<Pubkey, boolean>();
/** Filled buy lamports per mint, for the round-trip guardrail. */
const bought = new Map<Pubkey, number>();
/** Mints with at least one round trip of 0.01 SOL or more. */
const roundTripped = new Set<Pubkey>();
let myFills = 0;
let firstTime: number | null = null;
let lastTime: number | null = null;
let peakEquity = 0;

const tapeOf = (mint: Pubkey): Tape => {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
    tapes.set(mint, t);
  }
  return t;
};

/** Net recorded SOL (buys minus sells) over the last `w` slots. */
const flow = (t: Tape, now: number, w: number): number => {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
};

/** Entry signal on a curve's tape at slot `now`. */
const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
  if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) return false;
  if (t.created === null || now - t.created < MIN_AGE) return false;
  const from = now - WINDOW;
  const mid = now - WINDOW / 2;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let netOld = 0;
  let netNew = 0;
  let startPrice = -1;
  let high = 0;
  let last = 0;
  const byUser = new Map<string, number>();
  for (const tr of t.trades) {
    if (tr.slot <= from) {
      startPrice = tr.price;
      continue;
    }
    if (startPrice < 0) startPrice = tr.price;
    const signed = tr.buy ? tr.sol : -tr.sol;
    if (tr.slot <= mid) netOld += signed;
    else netNew += signed;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
    } else sellSol += tr.sol;
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  if (buys < MIN_BUYS || byUser.size < MIN_BUYERS) return false;
  if (buySol - sellSol < MIN_NET_SOL) return false;
  if (buySol < MIN_BUY_SELL_RATIO * sellSol) return false;
  if (startPrice <= 0) return false;
  const up = last / startPrice - 1;
  if (up < MIN_PRICE_UP || up > MAX_PRICE_UP) return false;
  if (last < high * NEAR_HIGH) return false;
  if (netNew <= 0 || netNew < ACCEL * netOld) return false;
  let top = 0;
  for (const v of byUser.values()) if (v > top) top = v;
  if (top > MAX_TOP_BUYER_SHARE * buySol) return false;
  return true;
};

// ---------------------------------------------------------------- the bot

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const caps = state.hello.caps;
    const tx = Number(state.txFeeLamports()) / LAMPORTS;

    // Fills: guardrail counters and round trips.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const sol = Number(f.quote_lamports) / LAMPORTS;
      if (f.side === 'buy') {
        if (!f.client_id.startsWith('_')) myFills++;
        bought.set(f.mint, (bought.get(f.mint) ?? 0) + sol);
      } else {
        if (!f.client_id.startsWith('_')) myFills++;
        if ((bought.get(f.mint) ?? 0) >= 0.01) roundTripped.add(f.mint);
      }
    }

    // Events: tapes, big sells, traded set.
    const bigSell = new Set<Pubkey>();
    const traded = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        tapeOf(e.mint).created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        const sol = Number(e.sol_amount) / LAMPORTS;
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol,
          user: e.user,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
        });
        traded.add(e.mint);
        if (!e.is_buy && sol >= BIG_SELL_SOL) bigSell.add(e.mint);
      }
    }
    const keep = Math.max(WINDOW, FADE_WINDOW) + 5;
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }

    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pendingByMint = new Map<Pubkey, number>();
    let sellPending = new Set<Pubkey>();
    for (const po of state.pending.values()) {
      pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      if (po.order.side === 'sell') sellPending.add(po.order.mint);
    }

    const orders: OrderInput[] = [];
    const capOrders = caps.max_orders_per_batch;

    // Equity for the drawdown guard: cash plus every position's close value.
    let equity = Number(state.cash) / LAMPORTS;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined) continue;
      const mk = marks.get(mint);
      const vq = Number(mk ? mk.virtual_quote_reserves : curve.virtual_quote_reserves);
      const vt = Number(mk ? mk.virtual_token_reserves : curve.virtual_token_reserves);
      const tokens = Number(pos.token_amount);
      equity += ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE);
    }
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? (peakEquity - equity) / peakEquity : 0;
    const panic = drawdown > 0.45;
    const noNewEntries = drawdown > 0.3;

    // Exits first: hard stops, take profit, trailing stop, fade, big sell, time limit.
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          const t = tapeOf(mint);
          if (h.filled) t.lastExit = now;
          else t.entries--;
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const mk = marks.get(mint);
      const vq = Number(mk ? mk.virtual_quote_reserves : curve.virtual_quote_reserves);
      const vt = Number(mk ? mk.virtual_token_reserves : curve.virtual_token_reserves);
      const rqSol = Number(mk ? mk.real_quote_reserves : curve.real_quote_reserves) / LAMPORTS;
      const tokens = Number(pos.token_amount);
      const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peakValue) h.peakValue = value;
      h.lastValue = value;
      let exit = h.exiting || panic;
      const t = tapeOf(mint);
      const riding = rqSol >= RIDE_RQ_SOL || (flow(t, now, WINDOW) > 0 && value >= h.peakValue * 0.97);
      if (!exit && value < cost * (1 - STOP_LOSS)) exit = true;
      if (!exit && value >= cost * TAKE_PROFIT) exit = true;
      if (!exit && !riding && h.peakValue >= cost * (1 + TRAIL_ARM) && value < h.peakValue * (1 - TRAIL)) exit = true;
      if (!exit && !riding && flow(t, now, FADE_WINDOW) < -FADE_NET_SOL) exit = true;
      if (!exit && !riding && bigSell.has(mint)) exit = true;
      if (!exit && now - h.opened > MAX_HOLD && value < cost * (1 + TRAIL_ARM)) exit = true;
      if (!exit) continue;
      h.exiting = true;
      if (sellPending.has(mint)) continue;
      if (orders.length >= capOrders) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      sellPending.add(mint);
    }

    // Probe round trips: sell the whole probe as soon as its buy has landed.
    for (const [mint, selling] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      if (orders.length >= capOrders) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      sellPending.add(mint);
      if (!selling) probes.set(mint, true);
    }

    // Entries and adds.
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = caps.max_open_positions - state.committedPositionCount();
    let mainLeft = MAX_MAIN - held.size;
    let exposure = 0;
    for (const [mint, h] of held) {
      exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
    }
    for (const mint of traded) {
      if (orders.length >= capOrders) break;
      if (noNewEntries && !held.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint) || probes.has(mint)) continue;
      const t = tapes.get(mint)!;
      const h = held.get(mint);
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
      let want: number;
      if (h === undefined) {
        if (slotsLeft <= 0 || mainLeft <= 0) continue;
        if (t.entries >= MAX_ENTRIES || now - t.lastExit < COOLDOWN) continue;
        if (!entrySignal(t, now, rqSol)) continue;
        want = INITIAL_SOL;
      } else {
        // Pyramid into strength only: the position is up, price stepped up, flow still positive.
        if (h.exiting || !h.filled || h.invested >= MAX_STAKE_SOL - MIN_BUY_SOL) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        if (price < h.lastAddPrice) continue;
        if (h.lastValue < (Number(pos.cost_lamports) / LAMPORTS) * 1.02) continue;
        if (flow(t, now, WINDOW) < MIN_NET_SOL) continue;
        if (!entrySignal(t, now, rqSol)) continue;
        want = Math.min(ADD_SOL, MAX_STAKE_SOL - h.invested);
      }
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      let amount = Math.min(capSol, want, MAX_CHUNK_SOL, MAX_EXPOSURE_SOL - exposure);
      if (amount > free - tx) amount = free - tx;
      if (amount < MIN_BUY_SOL) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      free -= amount + tx;
      exposure += amount;
      if (h === undefined) {
        held.set(mint, {
          opened: now,
          peakValue: 0,
          invested: amount,
          exiting: false,
          filled: false,
          lastAddPrice: price,
          lastValue: 0,
        });
        t.entries++;
        slotsLeft--;
        mainLeft--;
      } else {
        h.invested += amount;
        h.lastAddPrice = price;
      }
    }

    // Guardrail pacing: a probe round trip when coins or fills lag the clock, until 20 coins.
    if (!panic && probes.size < MAX_PROBES && slotsLeft > 0 && roundTripped.size < TARGET_COINS && firstTime !== null && lastTime !== null) {
      const pace = Math.min(1, (lastTime - firstTime) / PACE_SECONDS);
      const needCoins = roundTripped.size < Math.ceil(TARGET_COINS * pace);
      const needFills = myFills < Math.ceil(TARGET_FILLS * pace);
      if (needCoins || needFills) {
        const minRq = (PROBE_SOL * BPS_PER_UNIT) / caps.max_order_bps_of_real_reserve;
        for (const mint of traded) {
          if (orders.length >= capOrders || probes.size >= MAX_PROBES) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          if (needCoins && !needFills && roundTripped.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
          if (free < PROBE_SOL + 2 * tx) break;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          probes.set(mint, false);
          free -= PROBE_SOL + tx;
        }
      }
    }

    return orders;
  },
});
