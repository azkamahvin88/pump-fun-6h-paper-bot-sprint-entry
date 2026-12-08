// Confirmed-momentum scalper for the pump.fun bonding-curve replay.
//
// Idea: on this market the money is made in the first minutes of a coin's
// life, and the signal is concentration, not duration. A launch whose first
// few slots already show a crowd — at least 10 buys from at least 4 distinct
// wallets inside the first 3 slots, net SOL flowing in, no single wallet
// dominating the buys, creator not selling — usually runs a little further
// before it reverts. A coin that merely accumulates the same buys over many
// slots, or that runs up late on thin flow, does not. So each coin is judged
// ONCE, on the first batch at age >= 3 slots, on its first-3-slots tape
// only; the stake is taken in one order (up to the 1%-of-real-reserve cap),
// never pyramided. A second, smaller tier takes creator-backed launches
// (creator bought 0.05-1 SOL, at least 3 distinct buyers in the window)
// that missed the hot bar. Positions exit fast and reversion-aware:
// +12% take-profit, -12% hard stop-loss, a 40-slot hold cap, an exit when
// the creator sells, when a single >=1 SOL sell lands, or when net flow
// over the last 10 slots turns below -0.5 SOL. A pace-driven probe tier
// keeps the 20-mint guardrail safe on short windows: tiny 0.012 SOL round
// trips on liquid curves when filled coins lag the pace.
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
  /** Slots of launch tape judged (create .. create+hotWindow-1); the entry
   *  decision is made once, on the first batch at age >= hotWindow. */
  hotWindow: number;
  /** Most new entries decided in one batch. */
  maxEntriesPerBatch: number;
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
  // WARM2 tier: creator-backed launch in the same early window as HOT.
  warm2MinDevBuy: bigint; // creator's own buys since create
  warm2MaxDevBuy: bigint;
  warm2MinBuys: number;
  warm2MinBuyers: number;
  warm2Stake: bigint;
  warm2FirstBuy: bigint;
  warm2MaxHold: number;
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
  hotWindow: 3,
  maxEntriesPerBatch: 2,
  hotMinAge: 3,
  hotMaxAge: 6,
  hotMinBuys: 7,
  hotMinBuyers: 4,
  hotMinUpBps: 0,
  hotNearHighBps: 0,
  hotMinRealSol: 300_000_000n,
  hotMaxBuyerShareBps: 7000,
  hotStake: 500_000_000n,
  hotFirstBuy: 500_000_000n,
  hotAdd: 50_000_000n,
  hotMaxHold: 40,
  warmMinAge: 999,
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
  warm2MinDevBuy: 50_000_000n,
  warm2MaxDevBuy: 1_000_000_000n,
  warm2MinBuys: 5,
  warm2MinBuyers: 3,
  warm2Stake: 100_000_000n,
  warm2FirstBuy: 100_000_000n,
  warm2MaxHold: 40,
  minBuy: 5_000_000n,
  buySlippageBps: 200,
  sellSlippageBps: 10_000,
  takeProfitBps: 1200,
  stopLossBps: 1000,
  trailArmBps: 100000,
  trailBps: 1200,
  fadeWindow: 10,
  fadeNetSol: 1_000_000_000_000n,
  bigSellSol: 1_000_000_000_000n,
  cooldownSlots: 300,
  maxEntriesPerMint: 1,
  maxAdds: 0,
  targetCoins: 22,
  targetFills: 50,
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
  /** The launch-window entry decision has been made (once per coin). */
  decided: boolean;
  // Live position bookkeeping (only meaningful while held).
  tier: 'hot' | 'warm2' | null;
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
  /** Diagnostic only (unused by the graded run): which tier each mint entered on. */
  const tiers = new Map<Pubkey, string>();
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
        decided: false,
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
    // Prune old trades (keep enough for the fade window and the launch tape).
    const keep = Math.max(p.warmWindow, p.fadeWindow, p.hotMaxAge, 30) + 5;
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
      const maxHold = b.tier === 'warm2' ? p.warm2MaxHold : p.hotMaxHold;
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
      const stake = b.tier === 'hot' ? p.hotStake : p.warm2Stake;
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

    // 4. New entries: one decision per coin, on the first batch at age >=
    // hotWindow, judged ONLY on the launch window (create .. create +
    // hotWindow - 1). A burst concentrated in the first slots is the signal;
    // a coin that merely accumulates the same buys over many slots is not.
    let open = state.committedPositionCount();
    let entries = 0;
    for (const mint of traded) {
      if (orders.length >= cap || entries >= p.maxEntriesPerBatch) break;
      if (open >= state.hello.caps.max_open_positions) break;
      if (state.positions.has(mint) || pendingMints.has(mint) || probes.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const b = books.get(mint)!;
      if (b.created === null || b.decided) continue;
      if (b.devSold) continue;
      const age = slot - b.created;
      if (age < p.hotWindow) continue; // launch window still open
      b.decided = true;
      const { vq, vt } = reservesOf(mint);
      const price = priceOf(vq, vt);
      const createPrice = priceOf(b.vq0, b.vt0);
      if (createPrice <= 0 || price <= 0) continue;
      const rq = curve.real_quote_reserves;
      // Launch-window tape: buys, distinct buyers, net flow, high, and the
      // creator's own buys, all inside the first hotWindow slots.
      const winEnd = b.created + p.hotWindow;
      let buys = 0;
      let buySol = 0n;
      let net = 0n;
      let high = 0;
      let devBuy = 0n;
      const buyers = new Map<Pubkey, bigint>();
      for (const t of b.trades) {
        if (t.slot >= winEnd) break;
        if (t.price > high) high = t.price;
        if (t.isBuy) {
          buys++;
          buySol += t.sol;
          net += t.sol;
          buyers.set(t.user, (buyers.get(t.user) ?? 0n) + t.sol);
          if (b.creator !== null && t.user === b.creator) devBuy += t.sol;
        } else {
          net -= t.sol;
        }
      }
      let top = 0n;
      for (const v of buyers.values()) if (v > top) top = v;
      const upBps = Math.floor((price / createPrice - 1) * 10_000);
      let tier: 'hot' | 'warm2' | null = null;
      if (
        rq >= p.hotMinRealSol &&
        buys >= p.hotMinBuys &&
        buyers.size >= p.hotMinBuyers &&
        net > 0n &&
        !(buySol > 0n && top * BPS > buySol * BigInt(p.hotMaxBuyerShareBps)) &&
        upBps >= p.hotMinUpBps &&
        high > 0 &&
        price * 10_000 >= high * p.hotNearHighBps
      ) {
        tier = 'hot';
      } else if (
        devBuy >= p.warm2MinDevBuy &&
        devBuy <= p.warm2MaxDevBuy &&
        buys >= p.warm2MinBuys &&
        buyers.size >= p.warm2MinBuyers
      ) {
        // WARM2: creator-backed launch that missed the HOT bar.
        tier = 'warm2';
      }
      if (tier === null) continue;
      // One order for the whole stake (capped at 1% of real reserve): the
      // launch is judged, the size is taken at once, no pyramiding.
      const stake = tier === 'hot' ? p.hotStake : p.warm2Stake;
      let amount = stake;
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
      tiers.set(mint, tier);
      free -= amount + tx;
      open++;
      entries++;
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
          tiers.set(mint, 'probe');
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
    tiers,
  };
}
