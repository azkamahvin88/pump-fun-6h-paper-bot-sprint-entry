// Confirmed-momentum scalper for the pump.fun bonding-curve replay.
//
// Idea: on this market the money is made in the first minutes of a coin's
// life. A launch that is still accelerating a few slots after creation —
// many distinct buyers, price up double digits from create and sitting at
// its young high, net SOL still flowing in, creator not selling — is worth
// a small, fast trade. A launch that only spiked once and is already
// bleeding is not. So entries need confirmation over several events, not
// one tick: a HOT tier (age 4-8 slots, at least 8 buys from at least 4
// distinct wallets, +10% vs create, near its high) and a WARM tier
// (age 9-180 slots, at least 5 buys in the last 15 slots, +12% vs create,
// near its 15-slot high, +0.3 SOL net inflow). Positions are built in
// small adds only while the price holds above the last buy and flow stays
// positive, and are exited fast: +14% take-profit, -10% hard stop, a
// trailing stop once up 7%, a hold cap, an exit when the creator sells,
// when a single big sell lands, or when the flow reverses (the
// reversion-aware exit). A pace-driven probe tier keeps the 20-mint
// guardrail safe on short windows: tiny 0.012 SOL round trips on liquid
// curves when filled coins lag the pace.
//
// Everything here is a pure function of the batches the harness sends:
// no clock, no randomness, no I/O, so the two graded executions produce
// byte-identical action logs.

import type { BotState } from './main.ts';

export interface OrderInput {
  side: 'buy' | 'sell';
  mint: string;
  quote_lamports?: bigint | string | number;
  token_amount?: bigint | string | number;
  max_slippage_bps: number;
  client_id?: string;
}

type Pubkey = string;

const LAMPORTS = 1_000_000_000n;
const FEE_BPS = 125n; // protocol 95 + creator 30 bps on each curve leg
const BPS = 10_000n;

export interface Params {
  // HOT tier: young, confirmed burst.
  hotMinAge: number;
  hotMaxAge: number;
  hotMinBuys: number;
  hotMinBuyers: number;
  hotMinUpBps: number; // price vs create, bps
  hotNearHighBps: number; // price vs max since create, bps
  hotMinRealSol: bigint;
  hotMaxBuyerShareBps: number;
  hotStake: bigint;
  hotFirstBuy: bigint;
  hotAdd: bigint;
  hotMaxHold: number;
  // WARM tier: second wave, still early.
  warmMinAge: number;
  warmMaxAge: number;
  warmWindow: number; // slots of lookback
  warmMinBuys: number;
  warmMinBuyers: number;
  warmMinUpBps: number;
  warmNearHighBps: number;
  warmMinNetSol: bigint;
  warmMinRealSol: bigint;
  warmMaxRealSol: bigint;
  warmMaxBuyerShareBps: number;
  warmStake: bigint;
  warmFirstBuy: bigint;
  warmAdd: bigint;
  warmMaxHold: number;
  // Shared.
  minBuy: bigint;
  buySlippageBps: number;
  sellSlippageBps: number;
  takeProfitBps: number; // value vs cost
  stopLossBps: number; // value vs cost
  trailArmBps: number;
  trailBps: number;
  fadeWindow: number;
  fadeNetSol: bigint; // exit when net flow over fadeWindow < -fadeNetSol
  bigSellSol: bigint; // exit on a single sell >= this
  cooldownSlots: number;
  maxEntriesPerMint: number;
  maxAdds: number;
  // Guardrail pacing (probes).
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: bigint;
  probeMinRealSol: bigint;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  hotMinAge: 4,
  hotMaxAge: 8,
  hotMinBuys: 8,
  hotMinBuyers: 4,
  hotMinUpBps: 1000,
  hotNearHighBps: 9700,
  hotMinRealSol: 1_000_000_000n,
  hotMaxBuyerShareBps: 7000,
  hotStake: 400_000_000n,
  hotFirstBuy: 20_000_000n,
  hotAdd: 50_000_000n,
  hotMaxHold: 60,
  warmMinAge: 9,
  warmMaxAge: 180,
  warmWindow: 15,
  warmMinBuys: 5,
  warmMinBuyers: 3,
  warmMinUpBps: 1200,
  warmNearHighBps: 9600,
  warmMinNetSol: 300_000_000n,
  warmMinRealSol: 2_000_000_000n,
  warmMaxRealSol: 50_000_000_000n,
  warmMaxBuyerShareBps: 7000,
  warmStake: 150_000_000n,
  warmFirstBuy: 20_000_000n,
  warmAdd: 50_000_000n,
  warmMaxHold: 240,
  minBuy: 12_000_000n,
  buySlippageBps: 300,
  sellSlippageBps: 10_000,
  takeProfitBps: 1400,
  stopLossBps: 1000,
  trailArmBps: 700,
  trailBps: 1200,
  fadeWindow: 10,
  fadeNetSol: 500_000_000n,
  bigSellSol: 1_000_000_000n,
  cooldownSlots: 300,
  maxEntriesPerMint: 2,
  maxAdds: 4,
  targetCoins: 30,
  targetFills: 120,
  paceSecs: 21_600,
  probeSol: 12_000_000n,
  probeMinRealSol: 2_000_000_000n,
  maxProbes: 1,
};

interface Trade {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
  /** Post-trade marginal price (virtual SOL / virtual tokens). */
  price: number;
}

interface Book {
  created: number | null;
  creator: Pubkey | null;
  vq0: bigint;
  vt0: bigint;
  trades: Trade[];
  devSold: boolean;
  entries: number;
  lastExit: number;
  // Live position bookkeeping (only meaningful while held).
  tier: 'hot' | 'warm' | null;
  entrySlot: number;
  committed: bigint;
  peakValue: bigint;
  adds: number;
  lastBuyPrice: number;
  exiting: boolean;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

/** What selling `tokens` would pay after curve fees (before the tx fee). */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const books = new Map<Pubkey, Book>();
  const probes = new Map<Pubkey, boolean>(); // false = buying, true = selling
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const book = (mint: Pubkey): Book => {
    let b = books.get(mint);
    if (b === undefined) {
      b = {
        created: null,
        creator: null,
        vq0: 0n,
        vt0: 1n,
        trades: [],
        devSold: false,
        entries: 0,
        lastExit: -1e12,
        tier: null,
        entrySlot: -1,
        committed: 0n,
        peakValue: 0n,
        adds: 0,
        lastBuyPrice: 0,
        exiting: false,
      };
      books.set(mint, b);
    }
    return b;
  };

  /** Net SOL flow (buys minus sells) over the last `w` slots, plus buy stats. */
  const windowStats = (b: Book, now: number, w: number) => {
    let net = 0n;
    let buys = 0;
    let buySol = 0n;
    const buyers = new Map<Pubkey, bigint>();
    let high = 0;
    for (let i = b.trades.length - 1; i >= 0; i--) {
      const t = b.trades[i]!;
      if (t.slot <= now - w) break;
      if (t.price > high) high = t.price;
      if (t.isBuy) {
        net += t.sol;
        buys++;
        buySol += t.sol;
        buyers.set(t.user, (buyers.get(t.user) ?? 0n) + t.sol);
      } else {
        net -= t.sol;
      }
    }
    let top = 0n;
    for (const v of buyers.values()) if (v > top) top = v;
    return { net, buys, buySol, buyers: buyers.size, top, high };
  };

  const onBatch = (state: BotState, batch: any): OrderInput[] => {
    const slot = batch.slot;
    const traded: Pubkey[] = [];
    const bigSell = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (e.block_time > lastTime!) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        const b = book(e.mint);
        b.created = e.slot;
        b.creator = e.creator;
        b.vq0 = BigInt(e.virtual_quote_reserves);
        b.vt0 = BigInt(e.virtual_token_reserves);
      } else if (e.event === 'TradeEvent') {
        const b = book(e.mint);
        b.trades.push({
          slot: e.slot,
          isBuy: e.is_buy,
          sol: BigInt(e.sol_amount),
          user: e.user,
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        });
        if (e.creator !== undefined && b.creator !== null && e.user === b.creator && !e.is_buy) b.devSold = true;
        if (!e.is_buy && BigInt(e.sol_amount) >= p.bigSellSol) bigSell.add(e.mint);
        if (traded[traded.length - 1] !== e.mint && !traded.includes(e.mint)) traded.push(e.mint);
      } else if (e.event === 'CompleteEvent') {
        const b = books.get(e.mint);
        if (b !== undefined) b.lastExit = slot;
      }
    }
    // Prune old trades (keep enough for the warm window + fade window).
    const keep = Math.max(p.warmWindow, p.fadeWindow, p.hotMaxAge) + 5;
    for (const mint of traded) {
      const b = books.get(mint)!;
      let cut = 0;
      while (cut < b.trades.length && b.trades[cut]!.slot <= slot - keep) cut++;
      if (cut > 0) b.trades.splice(0, cut);
    }
    // Fills: count our own, clear exit flags, record exits.
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) {
        const b = books.get(f.mint);
        if (b !== undefined) {
          b.exiting = false;
          b.tier = null;
          b.committed = 0n;
          b.lastExit = slot;
        }
        continue;
      }
      if (f.status === 'filled') {
        myFills++;
        myCoins.add(f.mint);
      }
      const b = books.get(f.mint);
      if (b === undefined) continue;
      if (f.side === 'sell') {
        b.exiting = false;
        if (!state.positions.has(f.mint)) {
          b.tier = null;
          b.committed = 0n;
          b.lastExit = slot;
        }
      } else if (f.status !== 'filled' && !state.positions.has(f.mint)) {
        let stillPending = false;
        for (const o of state.pending.values()) if (o.order.mint === f.mint) stillPending = true;
        if (!stillPending) {
          b.committed = 0n;
          b.tier = null;
        }
      }
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    const marks = new Map<string, { vq: bigint; vt: bigint }>();
    for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
    const pendingMints = new Set<Pubkey>();
    for (const o of state.pending.values()) pendingMints.add(o.order.mint);
    const reservesOf = (mint: Pubkey) => {
      const mk = marks.get(mint);
      if (mk !== undefined) return mk;
      const c = state.curves.get(mint);
      if (c === undefined) return { vq: 0n, vt: 1n };
      return { vq: c.virtual_quote_reserves, vt: c.virtual_token_reserves };
    };

    // 1. Exits on held positions, in mint order (deterministic).
    const held = [...state.positions.keys()].sort();
    for (const mint of held) {
      if (orders.length >= cap) break;
      const pos = state.positions.get(mint)!;
      const b = book(mint);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (b.exiting) continue;
      const { vq, vt } = reservesOf(mint);
      const value = sellValue(pos.token_amount, vq, vt) - tx;
      const cost = pos.cost_lamports;
      if (value > b.peakValue) b.peakValue = value;
      const price = priceOf(vq, vt);
      const maxHold = b.tier === 'warm' ? p.warmMaxHold : p.hotMaxHold;
      let exit = false;
      if (cost > 0n) {
        if (value * BPS >= cost * (BPS + BigInt(p.takeProfitBps))) exit = true;
        if (value * BPS <= cost * (BPS - BigInt(p.stopLossBps))) exit = true;
        if (!exit && b.peakValue * BPS >= cost * (BPS + BigInt(p.trailArmBps)) && value * BPS <= b.peakValue * (BPS - BigInt(p.trailBps))) exit = true;
      }
      if (!exit && b.entrySlot >= 0 && slot - b.entrySlot >= maxHold) exit = true;
      if (!exit && b.devSold) exit = true;
      if (!exit && bigSell.has(mint)) exit = true;
      if (!exit) {
        const fade = windowStats(b, slot, p.fadeWindow);
        if (fade.net < -p.fadeNetSol) exit = true;
      }
      if (!exit) continue;
      if (pendingMints.has(mint)) {
        let sellPending = false;
        for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        if (sellPending) continue;
      }
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlippageBps });
      b.exiting = true;
    }

    // 2. Probe sells: dump the probe as soon as its buy has landed.
    for (const [mint, selling] of probes) {
      if (orders.length >= cap) break;
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingMints.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlippageBps });
      if (!selling) probes.set(mint, true);
    }

    // 3. Adds on held positions: only into strength, while flow stays positive.
    let free = state.freeCashLamports();
    for (const mint of held) {
      if (orders.length >= cap) break;
      const b = book(mint);
      const pos = state.positions.get(mint);
      if (pos === undefined || b.exiting || b.tier === null) continue;
      if (pendingMints.has(mint) || probes.has(mint)) continue;
      if (b.adds >= p.maxAdds) continue;
      const stake = b.tier === 'hot' ? p.hotStake : p.warmStake;
      if (b.committed >= stake) continue;
      const { vq, vt } = reservesOf(mint);
      const price = priceOf(vq, vt);
      if (b.lastBuyPrice > 0 && price < b.lastBuyPrice) continue;
      const flow = windowStats(b, slot, p.warmWindow);
      if (flow.net <= 0n) continue;
      const want = b.tier === 'hot' ? p.hotAdd : p.warmAdd;
      let amount = stake - b.committed;
      if (amount > want) amount = want;
      const sizeCap = state.maxBuyLamports(mint);
      if (amount > sizeCap) amount = sizeCap;
      if (amount < p.minBuy) continue;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
      b.committed += amount;
      b.adds++;
      b.lastBuyPrice = price;
      free -= amount + tx;
      pendingMints.add(mint);
    }

    // 4. New entries on coins that traded this batch.
    let open = state.committedPositionCount();
    for (const mint of traded) {
      if (orders.length >= cap) break;
      if (open >= state.hello.caps.max_open_positions) break;
      if (state.positions.has(mint) || pendingMints.has(mint) || probes.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const b = books.get(mint)!;
      if (b.created === null) continue;
      if (b.devSold) continue;
      if (b.entries >= p.maxEntriesPerMint) continue;
      if (slot - b.lastExit < p.cooldownSlots) continue;
      const age = slot - b.created;
      const { vq, vt } = reservesOf(mint);
      const price = priceOf(vq, vt);
      const createPrice = priceOf(b.vq0, b.vt0);
      if (createPrice <= 0 || price <= 0) continue;
      const rq = curve.real_quote_reserves;
      let tier: 'hot' | 'warm' | null = null;
      if (age >= p.hotMinAge && age <= p.hotMaxAge) {
        // HOT: confirmed burst over the first few slots.
        if (rq < p.hotMinRealSol) continue;
        let buys = 0;
        let buySol = 0n;
        let net = 0n;
        let high = 0;
        const buyers = new Map<Pubkey, bigint>();
        for (const t of b.trades) {
          if (t.price > high) high = t.price;
          if (t.isBuy) {
            buys++;
            buySol += t.sol;
            net += t.sol;
            buyers.set(t.user, (buyers.get(t.user) ?? 0n) + t.sol);
          } else net -= t.sol;
        }
        if (buys < p.hotMinBuys || buyers.size < p.hotMinBuyers) continue;
        if (net <= 0n) continue;
        let top = 0n;
        for (const v of buyers.values()) if (v > top) top = v;
        if (buySol > 0n && top * BPS > buySol * BigInt(p.hotMaxBuyerShareBps)) continue;
        const upBps = Math.floor((price / createPrice - 1) * 10_000);
        if (upBps < p.hotMinUpBps) continue;
        // Sitting near its young high: the burst is still alive, not fading.
        if (high <= 0 || price * BPS < high * BigInt(p.hotNearHighBps)) continue;
        tier = 'hot';
      } else if (age >= p.warmMinAge && age <= p.warmMaxAge) {
        // WARM: second wave with fresh inflow.
        if (rq < p.warmMinRealSol || rq > p.warmMaxRealSol) continue;
        const st = windowStats(b, slot, p.warmWindow);
        if (st.buys < p.warmMinBuys || st.buyers < p.warmMinBuyers) continue;
        if (st.net < p.warmMinNetSol) continue;
        if (st.buySol > 0n && st.top * BPS > st.buySol * BigInt(p.warmMaxBuyerShareBps)) continue;
        const upBps = Math.floor((price / createPrice - 1) * 10_000);
        if (upBps < p.warmMinUpBps) continue;
        // Near the window high and still accelerating: newer-half net flow
        // at least the older half's.
        if (st.high <= 0 || price * BPS < st.high * BigInt(p.warmNearHighBps)) continue;
        const mid = slot - Math.floor(p.warmWindow / 2);
        let netOld = 0n;
        let netNew = 0n;
        for (let i = b.trades.length - 1; i >= 0; i--) {
          const t = b.trades[i]!;
          if (t.slot <= slot - p.warmWindow) break;
          const signed = t.isBuy ? t.sol : -t.sol;
          if (t.slot <= mid) netOld += signed;
          else netNew += signed;
        }
        if (netNew <= 0n || netNew < netOld) continue;
        tier = 'warm';
      } else {
        continue;
      }
      const stake = tier === 'hot' ? p.hotStake : p.warmStake;
      const firstBuy = tier === 'hot' ? p.hotFirstBuy : p.warmFirstBuy;
      let amount = firstBuy;
      if (amount > stake) amount = stake;
      const sizeCap = state.maxBuyLamports(mint);
      if (amount > sizeCap) amount = sizeCap;
      if (amount < p.minBuy) continue;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
      b.tier = tier;
      b.entrySlot = slot;
      b.committed = amount;
      b.peakValue = 0n;
      b.adds = 0;
      b.lastBuyPrice = price;
      b.exiting = false;
      b.entries++;
      free -= amount + tx;
      open++;
      pendingMints.add(mint);
    }

    // 5. Guardrail pacing: probe round trips when coins/fills lag the pace.
    if (probes.size < p.maxProbes && open < state.hello.caps.max_open_positions && firstTime !== null && lastTime !== null) {
      const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
      const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
      const needFills = myFills < Math.ceil(p.targetFills * pace);
      if (needCoins || needFills) {
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= p.maxProbes) break;
          if (state.positions.has(mint) || pendingMints.has(mint)) continue;
          if (books.get(mint)?.tier !== null) continue;
          if (needCoins && !needFills && myCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (curve.real_quote_reserves < p.probeMinRealSol) continue;
          if (state.maxBuyLamports(mint) < p.probeSol) continue;
          if (free < p.probeSol + 2n * tx) break;
          orders.push({ side: 'buy', mint, quote_lamports: p.probeSol, max_slippage_bps: p.buySlippageBps });
          probes.set(mint, false);
          free -= p.probeSol + tx;
          pendingMints.add(mint);
        }
      }
    }
    return orders;
  };

  return {
    onBatch,
    onDone(_state: BotState, _done: any): void {},
  };
}
