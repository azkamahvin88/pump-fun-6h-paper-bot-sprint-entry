// Confirmed-momentum scalper for make.fun "Pump.fun 6H Paper Bot Sprint:
// Free Entry, Top 3 Win" (harness pumpfun-replay/v2, protocol
// agent-fun/replay/v2).
//
// Entrypoint: `node main.ts` (Node 22, zero dependencies, no build step).
// The strategy lives in strategy.ts; this file is only the wire: it speaks
// the harness protocol on stdin/stdout (one JSON line per message, exactly
// one reply per batch), keeps the account / curve / pending state the
// strategy reads, and validates orders the way the harness would, so a
// broken order fails here instead of in grading. Diagnostics go to stderr;
// stdout carries replies only.
//
// Deterministic by construction: no clock, no Math.random, no environment
// reads, no I/O beyond the protocol stream. The only randomness the
// protocol allows (hello.seed) is unused because the strategy needs none,
// so two executions over the same replay produce byte-identical action logs.

import { createStrategy } from './strategy.ts';

const PROTOCOL = 'agent-fun/replay/v2';
const BPS = 10_000n;
const U64_RE = /^(0|[1-9][0-9]{0,19})$/;
const PUBKEY_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const CLIENT_ID_RE = /^[A-Za-z0-9-][A-Za-z0-9_-]{0,63}$/;

type Pubkey = string;

interface Curve {
  mint: Pubkey;
  virtual_token_reserves: bigint;
  virtual_quote_reserves: bigint;
  real_token_reserves: bigint;
  real_quote_reserves: bigint;
  complete: boolean;
  reserves_slot: number;
}

interface Holding {
  token_amount: bigint;
  cost_lamports: bigint;
}

interface WireOrder {
  side: 'buy' | 'sell';
  client_id: string;
  mint: Pubkey;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

interface PendingOrder {
  order: WireOrder;
  seq: number;
  decided_slot: number;
}

/** The exact surface strategy.ts reads. */
export class BotState {
  hello: any;
  seq = -1;
  slot = -1;
  cash = 0n;
  positions = new Map<Pubkey, Holding>();
  curves = new Map<Pubkey, Curve>();
  pending = new Map<string, PendingOrder>();
  #used = new Set<string>();
  #next = 1;

  constructor(hello: any) {
    this.hello = hello;
    this.cash = BigInt(hello.capital.lamports);
  }

  clientId(): string {
    let id = '';
    do {
      id = `o${this.#next++}`;
    } while (this.#used.has(id));
    this.#used.add(id);
    return id;
  }

  txFeeLamports(): bigint {
    return BigInt(this.hello.fees.base_fee_lamports) + BigInt(this.hello.fees.priority_fee_lamports);
  }

  /** Most this batch's buys on one mint may spend together (1% of real SOL). */
  maxBuyLamports(mint: Pubkey): bigint {
    const c = this.curves.get(mint);
    if (c === undefined || c.complete) return 0n;
    return (c.real_quote_reserves * BigInt(this.hello.caps.max_order_bps_of_real_reserve)) / BPS;
  }

  /** Mints held plus mints with a buy pending. */
  committedPositionCount(): number {
    const mints = new Set<Pubkey>(this.positions.keys());
    for (const p of this.pending.values()) if (p.order.side === 'buy') mints.add(p.order.mint);
    return mints.size;
  }

  /** Cash minus what pending orders will take if they fill (amounts + tx fees). */
  freeCashLamports(): bigint {
    const tx = this.txFeeLamports();
    let free = this.cash;
    for (const p of this.pending.values()) {
      free -= tx;
      if (p.order.side === 'buy') free -= BigInt(p.order.quote_lamports ?? '0');
    }
    return free;
  }

  applyBatch(batch: any): void {
    this.seq = batch.seq;
    this.slot = batch.slot;
    for (const f of batch.fills) this.pending.delete(f.client_id);
    this.cash = BigInt(batch.account.cash_lamports);
    this.positions.clear();
    for (const p of batch.account.positions) {
      const tokens = BigInt(p.token_amount);
      if (tokens > 0n) this.positions.set(p.mint, { token_amount: tokens, cost_lamports: BigInt(p.cost_lamports) });
    }
    for (const m of batch.marks) {
      const c = this.curves.get(m.mint);
      if (c !== undefined && m.slot < c.reserves_slot) continue;
      const curve = c ?? this.#newCurve(m.mint, m.slot);
      curve.virtual_token_reserves = BigInt(m.virtual_token_reserves);
      curve.virtual_quote_reserves = BigInt(m.virtual_quote_reserves);
      curve.real_token_reserves = BigInt(m.real_token_reserves);
      curve.real_quote_reserves = BigInt(m.real_quote_reserves);
      curve.reserves_slot = m.slot;
    }
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const curve = this.#newCurve(e.mint, e.slot);
        curve.virtual_token_reserves = BigInt(e.virtual_token_reserves);
        curve.virtual_quote_reserves = BigInt(e.virtual_quote_reserves);
        curve.real_token_reserves = BigInt(e.real_token_reserves);
        curve.real_quote_reserves = 0n;
      } else if (e.event === 'TradeEvent') {
        const curve = this.curves.get(e.mint) ?? this.#newCurve(e.mint, e.slot);
        curve.virtual_token_reserves = BigInt(e.virtual_token_reserves);
        curve.virtual_quote_reserves = BigInt(e.virtual_quote_reserves);
        curve.real_token_reserves = BigInt(e.real_token_reserves);
        curve.real_quote_reserves = BigInt(e.real_quote_reserves);
        curve.reserves_slot = e.slot;
      } else {
        const curve = this.curves.get(e.mint) ?? this.#newCurve(e.mint, e.slot);
        curve.complete = true;
      }
    }
  }

  applyDone(done: any): void {
    this.seq = done.seq;
    this.cash = BigInt(done.account.cash_lamports);
    this.positions.clear();
    for (const p of done.account.positions) {
      const tokens = BigInt(p.token_amount);
      if (tokens > 0n) this.positions.set(p.mint, { token_amount: tokens, cost_lamports: BigInt(p.cost_lamports) });
    }
  }

  /** Validate strategy orders and turn them into wire orders (assigning ids). */
  toOrders(result: unknown): WireOrder[] {
    if (result === undefined || result === null) return [];
    if (!Array.isArray(result)) throw new Error(`batch ${this.seq}: strategy must return an array of orders`);
    const cap = this.hello.caps.max_orders_per_batch;
    if (result.length > cap) throw new Error(`batch ${this.seq}: ${result.length} orders over the ${cap} per-batch cap`);
    const taken = new Set<string>();
    const out: WireOrder[] = [];
    for (const raw of result as any[]) {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error(`batch ${this.seq}: bad order ${JSON.stringify(raw)}`);
      if (raw.side !== 'buy' && raw.side !== 'sell') throw new Error(`batch ${this.seq}: side must be buy/sell`);
      if (typeof raw.mint !== 'string' || !PUBKEY_RE.test(raw.mint)) throw new Error(`batch ${this.seq}: bad mint ${raw.mint}`);
      const amountKey = raw.side === 'buy' ? 'quote_lamports' : 'token_amount';
      const amount = toU64(raw[amountKey]);
      if (typeof raw.max_slippage_bps !== 'number' || !Number.isInteger(raw.max_slippage_bps) || raw.max_slippage_bps < 0 || raw.max_slippage_bps > 10_000) {
        throw new Error(`batch ${this.seq}: bad max_slippage_bps ${raw.max_slippage_bps}`);
      }
      let client_id: string;
      if (raw.client_id !== undefined) {
        if (typeof raw.client_id !== 'string' || !CLIENT_ID_RE.test(raw.client_id)) throw new Error(`batch ${this.seq}: bad client_id ${raw.client_id}`);
        client_id = raw.client_id;
      } else {
        do {
          client_id = `o${this.#next++}`;
        } while (this.#used.has(client_id) || taken.has(client_id));
      }
      taken.add(client_id);
      out.push(
        raw.side === 'buy'
          ? { side: 'buy', client_id, mint: raw.mint, quote_lamports: amount, max_slippage_bps: raw.max_slippage_bps }
          : { side: 'sell', client_id, mint: raw.mint, token_amount: amount, max_slippage_bps: raw.max_slippage_bps },
      );
    }
    return out;
  }

  recordOrders(orders: readonly WireOrder[]): void {
    for (const order of orders) {
      this.#used.add(order.client_id);
      this.pending.set(order.client_id, { order, seq: this.seq, decided_slot: this.slot });
    }
  }

  #newCurve(mint: Pubkey, slot: number): Curve {
    const curve: Curve = {
      mint,
      virtual_token_reserves: 0n,
      virtual_quote_reserves: 0n,
      real_token_reserves: 0n,
      real_quote_reserves: 0n,
      complete: false,
      reserves_slot: slot,
    };
    this.curves.set(mint, curve);
    return curve;
  }
}

function toU64(value: unknown): string {
  let n: bigint | null = null;
  if (typeof value === 'bigint') n = value;
  else if (typeof value === 'number' && Number.isSafeInteger(value)) n = BigInt(value);
  else if (typeof value === 'string' && U64_RE.test(value)) n = BigInt(value);
  if (n === null || n < 0n || n > 18_446_744_073_709_551_615n) throw new Error(`amount must be a u64, got ${String(value)}`);
  return n.toString();
}

async function main(): Promise<void> {
  const strategy = createStrategy();
  let state: BotState | null = null;
  let batches = 0;
  let buf = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    buf += chunk;
    let nl = buf.indexOf('\n');
    while (nl !== -1) {
      const line = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      if (line.trim() !== '') {
        const msg = JSON.parse(line);
        if (msg.type === 'hello') {
          if (state !== null) throw new Error('second hello');
          if (msg.protocol !== PROTOCOL) throw new Error(`harness speaks ${msg.protocol}, this bot speaks ${PROTOCOL}`);
          state = new BotState(msg);
        } else if (msg.type === 'batch') {
          if (state === null) throw new Error('batch before hello');
          state.applyBatch(msg);
          const orders = state.toOrders(strategy.onBatch(state, msg));
          process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
          state.recordOrders(orders);
          batches++;
        } else if (msg.type === 'done') {
          if (state === null) throw new Error('done before hello');
          state.applyDone(msg);
          strategy.onDone?.(state, msg);
          console.error(`done after ${batches} batches; final cash ${state.cash} lamports`);
          return;
        } else {
          throw new Error(`unknown message type ${msg.type}`);
        }
      }
      nl = buf.indexOf('\n');
    }
  }
  throw new Error(state === null ? 'input ended before hello' : `input ended before done (after ${batches} batches)`);
}

await main();
