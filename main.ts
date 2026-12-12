import { runBot, LAMPORTS_PER_SOL as SOL, type BotState, type Batch,
  type Curve, type Holding, type OrderInput } from './vendor/makefun-bot.ts';

const policy = {
  lookbackSlots: 40, launchWait: 60, oldestEntry: 9_000,
  walletMinimum: 4, dominanceLimit: 0.85, demandRatio: 1.2,
  priceAdvance: 0.02, highProximity: 0.92,
  lossFloorBps: 8_200n, profitMultipleBps: 25_000n,
  peakRetentionBps: 7_600n, trailActivationBps: 10_500n,
  holdingDeadline: 1_200, revisitDelay: 120,
  openingBudget: 350_000_000n, incrementBudget: 350_000_000n,
  coinBudget: SOL, totalBudget: 6n * SOL, worthwhileOrder: 20_000_000n,
  breadthTicket: 12_000_000n, breadthGoal: 24, horizonSeconds: 21_600,
};

interface Observation {
  at: number;
  wallet: string;
  inflow: boolean;
  quote: bigint;
  unitPrice: number;
  liquidity: bigint;
}

interface MarketMemory {
  history: Observation[];
  launchTokens: bigint;
  tollBps: bigint;
  attempts: number;
  availableAt: number;
}

interface PositionMemory {
  startedAt: number;
  highestReturn: bigint;
  previousEntryPrice: number;
  closing: boolean;
  breadthOnly: boolean;
}

interface Demand {
  eligible: boolean;
  net: bigint;
  newestNet: bigint;
  wallets: number;
  rank: number;
}

const smaller = (...xs: bigint[]) => xs.reduce((a, b) => a < b ? a : b);
const mintOrder = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const markets = new Map<string, MarketMemory>();
const ownership = new Map<string, PositionMemory>();
const qualifyingCoins = new Set<string>();
const spentByCoin = new Map<string, bigint>();
let firstChainSecond: number | null = null;
let latestChainSecond: number | null = null;
let bestEquity = 0n;

function remember(mint: string, state: BotState): MarketMemory {
  const existing = markets.get(mint);
  if (existing) return existing;
  const fresh: MarketMemory = {
    history: [], launchTokens: 0n, attempts: 0, availableAt: -1,
    tollBps: BigInt(state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback),
  };
  markets.set(mint, fresh);
  return fresh;
}

function spot(curve: Curve): number {
  return curve.virtual_token_reserves > 0n
    ? Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves) : 0;
}

function stillTradable(curve: Curve, book: MarketMemory): boolean {
  return !curve.complete && curve.virtual_token_reserves > 0n &&
    curve.real_quote_reserves < 60n * SOL && book.launchTokens > 0n &&
    curve.real_token_reserves * 100n > book.launchTokens * 25n;
}

function liquidation(curve: Curve, position: Holding, toll: bigint, transaction: bigint): bigint {
  const denominator = curve.virtual_token_reserves + position.token_amount;
  if (denominator <= 0n) return 0n;
  const proceeds = smaller(curve.real_quote_reserves,
    position.token_amount * curve.virtual_quote_reserves / denominator);
  const afterCosts = proceeds - (proceeds * toll + 9_999n) / 10_000n - transaction;
  return afterCosts > 0n ? afterCosts : 0n;
}

function demandFor(book: MarketMemory, slot: number): Demand {
  const rows = book.history.filter(row => row.at > slot - policy.lookbackSlots);
  const walletVolumes = new Map<string, bigint>();
  let incoming = 0n, outgoing = 0n, newestNet = 0n;
  for (const row of rows) {
    if (row.inflow) {
      incoming += row.quote;
      walletVolumes.set(row.wallet, (walletVolumes.get(row.wallet) ?? 0n) + row.quote);
    } else outgoing += row.quote;
    if (row.at > slot - policy.lookbackSlots / 2) newestNet += row.inflow ? row.quote : -row.quote;
  }
  const opening = rows[0], closing = rows.at(-1);
  const highest = rows.reduce((value, row) => Math.max(value, row.unitPrice), 0);
  const dominant = [...walletVolumes.values()].reduce((a, b) => a > b ? a : b, 0n);
  const share = incoming ? Number(dominant * 10_000n / incoming) / 10_000 : 1;
  const rise = opening && closing && opening.unitPrice > 0
    ? closing.unitPrice / opening.unitPrice - 1 : 0;
  const net = incoming - outgoing;
  const growth = opening && closing ? closing.liquidity - opening.liquidity : 0n;
  return {
    net, newestNet, wallets: walletVolumes.size,
    rank: walletVolumes.size + Number(net / 100_000_000n) + (1 - share),
    eligible: !!closing && walletVolumes.size >= policy.walletMinimum &&
      net >= 400_000_000n && Number(incoming) >= Number(outgoing) * policy.demandRatio &&
      newestNet > 0n && newestNet >= net - newestNet && growth > 0n &&
      rise >= policy.priceAdvance && rise <= 2.5 &&
      closing.unitPrice >= highest * policy.highProximity && share <= policy.dominanceLimit,
  };
}

function absorbReplay(state: BotState, batch: Batch): string[] {
  const active = new Set<string>();
  for (const event of batch.events) {
    if (event.block_time !== null) {
      firstChainSecond ??= event.block_time;
      latestChainSecond = Math.max(latestChainSecond ?? event.block_time, event.block_time);
    }
    const book = remember(event.mint, state);
    if (event.event === 'CreateEvent') book.launchTokens = BigInt(event.real_token_reserves);
    if (event.event !== 'TradeEvent' || BigInt(event.virtual_token_reserves) <= 0n) continue;
    book.tollBps = smaller(9_999n, BigInt(event.fee_basis_points) + BigInt(event.creator_fee_basis_points));
    book.history.push({ at: event.slot, wallet: event.user, inflow: event.is_buy,
      quote: BigInt(event.quote_amount), liquidity: BigInt(event.real_quote_reserves),
      unitPrice: Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves) });
    active.add(event.mint);
  }
  for (const mint of active) {
    const book = markets.get(mint)!;
    book.history = book.history.filter(row => row.at > batch.slot - policy.lookbackSlots);
  }
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      if (fill.side === 'buy') remember(fill.mint, state).availableAt = batch.slot + 24;
      continue;
    }
    if (fill.side === 'buy') spentByCoin.set(fill.mint,
      (spentByCoin.get(fill.mint) ?? 0n) + BigInt(fill.quote_lamports));
    if (fill.side === 'sell' && !state.positions.has(fill.mint) &&
      (spentByCoin.get(fill.mint) ?? 0n) >= SOL / 100n) qualifyingCoins.add(fill.mint);
  }
  return [...active].sort(mintOrder);
}

function chooseOrders(state: BotState, batch: Batch): OrderInput[] {
  const active = absorbReplay(state, batch);
  const transaction = state.txFeeLamports();
  const busy = new Set<string>();
  let committedCost = 0n;
  for (const request of state.pending.values()) {
    busy.add(request.order.mint);
    if (request.order.side === 'buy') committedCost += BigInt(request.order.quote_lamports);
  }
  for (const mint of ownership.keys()) {
    if (state.positions.has(mint) || busy.has(mint)) continue;
    ownership.delete(mint);
    remember(mint, state).availableAt = Math.max(remember(mint, state).availableAt,
      batch.slot + policy.revisitDelay);
  }

  const exitValues = new Map<string, bigint>();
  let equity = state.cash;
  for (const [mint, position] of state.positions) {
    const curve = state.curves.get(mint);
    const value = curve ? liquidation(curve, position, remember(mint, state).tollBps, transaction) : 0n;
    exitValues.set(mint, value);
    equity += value;
    committedCost += position.cost_lamports;
  }
  bestEquity = bestEquity > equity ? bestEquity : equity;
  const retreat = equity * 100n < bestEquity * 70n;
  const emergency = equity * 100n < bestEquity * 55n;
  const reply: OrderInput[] = [];
  let availableCash = state.freeCashLamports();
  let vacant = state.hello.caps.max_open_positions - state.committedPositionCount();
  const canSend = () => reply.length < state.hello.caps.max_orders_per_batch;

  // A closing decision remains latched until the account actually loses the tokens.
  for (const [mint, position] of state.positions) {
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const book = remember(mint, state);
    let track = ownership.get(mint);
    if (!track) {
      track = { startedAt: batch.slot, highestReturn: 0n, previousEntryPrice: spot(curve),
        closing: false, breadthOnly: false };
      ownership.set(mint, track);
    }
    const value = exitValues.get(mint)!;
    const returnBps = position.cost_lamports > 0n ? value * 10_000n / position.cost_lamports : 0n;
    track.highestReturn = track.highestReturn > returnBps ? track.highestReturn : returnBps;
    const demand = demandFor(book, batch.slot);
    const sustained = demand.newestNet > 0n && returnBps * 100n >= track.highestReturn * 97n;
    const trailHit = track.highestReturn >= policy.trailActivationBps &&
      returnBps * 10_000n < track.highestReturn * policy.peakRetentionBps;
    const exhausted = batch.slot - curve.reserves_slot > 80 || demand.newestNet < -1_500_000_000n;
    const overdue = batch.slot - track.startedAt > policy.holdingDeadline && !sustained;
    track.closing ||= track.breadthOnly || emergency || !stillTradable(curve, book) ||
      returnBps < policy.lossFloorBps || returnBps >= policy.profitMultipleBps ||
      trailHit || exhausted || overdue;
    if (!track.closing || busy.has(mint) || !canSend() || availableCash < transaction) continue;
    reply.push({ mint, side: 'sell', token_amount: position.token_amount, max_slippage_bps: 10_000 });
    availableCash -= transaction;
    busy.add(mint);
  }

  const reserveForFees = transaction * BigInt(state.committedPositionCount() + 3);
  function purchase(mint: string, requested: bigint, breadthOnly: boolean): boolean {
    const position = state.positions.get(mint);
    const amount = smaller(requested, state.maxBuyLamports(mint),
      policy.totalBudget - committedCost, availableCash - transaction - reserveForFees);
    if (!canSend() || busy.has(mint) || (!position && vacant <= 0) ||
      amount < (breadthOnly ? policy.breadthTicket : policy.worthwhileOrder)) return false;
    reply.push({ mint, side: 'buy', quote_lamports: amount, max_slippage_bps: 2_500 });
    availableCash -= amount + transaction;
    committedCost += amount;
    busy.add(mint);
    if (!position) {
      vacant--;
      remember(mint, state).attempts++;
      ownership.set(mint, { startedAt: batch.slot, highestReturn: 0n,
        previousEntryPrice: spot(state.curves.get(mint)!), closing: false, breadthOnly });
      spentByCoin.set(mint, 0n);
    } else ownership.get(mint)!.previousEntryPrice = spot(state.curves.get(mint)!);
    return true;
  }

  const opportunities = active.map(mint => ({ mint, demand: demandFor(markets.get(mint)!, batch.slot) }))
    .sort((a, b) => b.demand.rank - a.demand.rank || mintOrder(a.mint, b.mint));
  if (!retreat) for (const { mint, demand } of opportunities) {
    const curve = state.curves.get(mint)!;
    const book = markets.get(mint)!;
    const age = curve.created_slot === null ? -1 : batch.slot - curve.created_slot;
    if (!demand.eligible || !stillTradable(curve, book) || curve.real_quote_reserves < 3n * SOL ||
      age < policy.launchWait || age > policy.oldestEntry || batch.slot < book.availableAt) continue;
    const position = state.positions.get(mint);
    if (!position) {
      if (book.attempts >= 2 || ownership.size >= 4) continue;
      purchase(mint, policy.openingBudget, false);
    } else {
      const track = ownership.get(mint);
      if (!track || track.closing || track.breadthOnly ||
        spot(curve) < track.previousEntryPrice * 1.02 ||
        exitValues.get(mint)! * 100n < position.cost_lamports * 102n) continue;
      purchase(mint, smaller(policy.incrementBudget, policy.coinBudget - position.cost_lamports), false);
    }
  }

  // Breadth tickets use real buy flow too, but close immediately rather than consuming a long hold.
  const elapsed = firstChainSecond !== null && latestChainSecond !== null
    ? Math.max(0, latestChainSecond - firstChainSecond) : 0;
  const requiredByNow = Math.ceil(policy.breadthGoal * Math.min(1, elapsed / policy.horizonSeconds));
  if (!retreat && qualifyingCoins.size < requiredByNow &&
    ![...ownership.values()].some(track => track.breadthOnly)) {
    for (const { mint, demand } of opportunities) {
      const curve = state.curves.get(mint)!;
      if (qualifyingCoins.has(mint) || ownership.has(mint) ||
        !stillTradable(curve, markets.get(mint)!) || demand.wallets < 3 || demand.newestNet <= 0n ||
        batch.slot < markets.get(mint)!.availableAt) continue;
      if (purchase(mint, policy.breadthTicket, true)) break;
    }
  }
  return reply;
}

await runBot({
  onHello(state) { bestEquity = state.cash; },
  onBatch: chooseOrders,
  onDone() {
    // The terminal account already includes compulsory harness liquidation; Done accepts no reply.
    ownership.clear();
    markets.clear();
    spentByCoin.clear();
    qualifyingCoins.clear();
  },
});
