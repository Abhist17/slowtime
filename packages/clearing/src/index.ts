/**
 * @slowtime/clearing — the reference engine.
 *
 * 1. clearBatch(): the exact uniform-price rule SlowtimeExchange.sol runs on-chain
 *    (same tie-breaks, same pro-rata dust rule). A differential test keeps them identical.
 * 2. simulateClob(): a continuous limit order book (price-time priority) over the same events.
 * 3. simulateBatches(): the same events grouped into batch windows and cleared with clearBatch().
 * 4. latencyTax(): per-agent P&L under both designs, marked to a fair value.
 *
 * All amounts are bigint in the contract's units:
 *   qty   = base smallest units
 *   price = quote smallest units per ONE whole base token (baseUnit base units)
 */

export interface BookOrder {
  isBuy: boolean;
  price: bigint;
  qty: bigint;
  cancelled?: boolean;
}

export interface BatchClear {
  price: bigint;
  volume: bigint;
  fills: bigint[]; // per order index, base units filled
}

const live = (o: BookOrder) => !o.cancelled;

function demandSupply(orders: BookOrder[], p: bigint): [bigint, bigint] {
  let d = 0n;
  let s = 0n;
  for (const o of orders) {
    if (!live(o)) continue;
    if (o.isBuy) {
      if (o.price >= p) d += o.qty;
    } else if (o.price <= p) s += o.qty;
  }
  return [d, s];
}

const min = (a: bigint, b: bigint) => (a < b ? a : b);
const absDiff = (a: bigint, b: bigint) => (a > b ? a - b : b - a);

/** Price that maximises matched volume; ties → smallest imbalance → midpoint of tied range if it keeps the volume, else lowest. */
export function clearingPrice(orders: BookOrder[]): { price: bigint; volume: bigint } {
  let volume = 0n;
  let bestImb: bigint | null = null;
  let lo = 0n;
  let hi = 0n;
  for (const c of orders) {
    if (!live(c)) continue;
    const p = c.price;
    const [d, s] = demandSupply(orders, p);
    const v = min(d, s);
    if (v === 0n) continue;
    const imb = absDiff(d, s);
    if (v > volume || (v === volume && (bestImb === null || imb < bestImb))) {
      volume = v;
      bestImb = imb;
      lo = p;
      hi = p;
    } else if (v === volume && imb === bestImb) {
      if (p < lo) lo = p;
      if (p > hi) hi = p;
    }
  }
  if (volume === 0n) return { price: 0n, volume: 0n };
  let price = lo;
  if (hi > lo) {
    const mid = (lo + hi) / 2n;
    const [d, s] = demandSupply(orders, mid);
    if (min(d, s) === volume) price = mid;
  }
  return { price, volume };
}

function allocate(orders: BookOrder[], buys: boolean, price: bigint, volume: bigint, fills: bigint[]) {
  let remaining = volume;
  const eligible = orders
    .map((o, i) => ({ o, i }))
    .filter(({ o }) => live(o) && o.isBuy === buys && (buys ? o.price >= price : o.price <= price));
  const levels = [...new Set(eligible.map(({ o }) => o.price))].sort((a, b) =>
    buys ? (a > b ? -1 : a < b ? 1 : 0) : a < b ? -1 : a > b ? 1 : 0,
  );
  for (const level of levels) {
    if (remaining === 0n) break;
    const atLevel = eligible.filter(({ o }) => o.price === level);
    const levelQty = atLevel.reduce((acc, { o }) => acc + o.qty, 0n);
    if (levelQty <= remaining) {
      for (const { o, i } of atLevel) fills[i] += o.qty;
      remaining -= levelQty;
    } else {
      const share = new Map<number, bigint>();
      let allocated = 0n;
      for (const { o, i } of atLevel) {
        const sh = (o.qty * remaining) / levelQty;
        share.set(i, sh);
        allocated += sh;
      }
      let dust = remaining - allocated;
      for (const { o, i } of atLevel) {
        if (dust === 0n) break;
        if (share.get(i)! < o.qty) {
          share.set(i, share.get(i)! + 1n);
          dust -= 1n;
        }
      }
      for (const [i, sh] of share) fills[i] += sh;
      remaining = 0n;
    }
  }
}

/** The on-chain rule, off-chain. */
export function clearBatch(orders: BookOrder[]): BatchClear {
  const fills = orders.map(() => 0n);
  const { price, volume } = clearingPrice(orders);
  if (volume > 0n) {
    allocate(orders, true, price, volume, fills);
    allocate(orders, false, price, volume, fills);
  }
  return { price, volume, fills };
}

// ---------------------------------------------------------------------------- simulations

export type TapeEvent =
  | { t: number; agent: string; kind: "place"; ref: string; isBuy: boolean; price: bigint; qty: bigint }
  | { t: number; agent: string; kind: "cancel"; ref: string };

export interface Trade {
  buyer: string;
  seller: string;
  price: bigint;
  qty: bigint;
  t: number;
}

/** Continuous limit order book, price-time priority, trades at the resting order's price. */
export function simulateClob(events: TapeEvent[]): Trade[] {
  type Resting = { ref: string; agent: string; isBuy: boolean; price: bigint; qty: bigint; seq: number };
  const book: Resting[] = [];
  const trades: Trade[] = [];
  let seq = 0;
  const ordered = [...events].sort((a, b) => a.t - b.t);
  for (const e of ordered) {
    if (e.kind === "cancel") {
      const i = book.findIndex((r) => r.ref === e.ref);
      if (i >= 0) book.splice(i, 1);
      continue;
    }
    let qty = e.qty;
    const opposite = book
      .filter((r) => r.isBuy !== e.isBuy && (e.isBuy ? r.price <= e.price : r.price >= e.price))
      .sort((a, b) => (a.price === b.price ? a.seq - b.seq : e.isBuy ? (a.price < b.price ? -1 : 1) : a.price > b.price ? -1 : 1));
    for (const r of opposite) {
      if (qty === 0n) break;
      const q = min(qty, r.qty);
      trades.push({ buyer: e.isBuy ? e.agent : r.agent, seller: e.isBuy ? r.agent : e.agent, price: r.price, qty: q, t: e.t });
      r.qty -= q;
      qty -= q;
      if (r.qty === 0n) book.splice(book.indexOf(r), 1);
    }
    if (qty > 0n) book.push({ ref: e.ref, agent: e.agent, isBuy: e.isBuy, price: e.price, qty, seq: seq++ });
  }
  return trades;
}

/** Same events, grouped into windows of batchMs, cleared with the on-chain rule. Orders live one batch. */
export function simulateBatches(events: TapeEvent[], batchMs: number): Trade[] {
  const byBatch = new Map<number, TapeEvent[]>();
  for (const e of events) {
    const b = Math.floor(e.t / batchMs);
    if (!byBatch.has(b)) byBatch.set(b, []);
    byBatch.get(b)!.push(e);
  }
  const trades: Trade[] = [];
  for (const b of [...byBatch.keys()].sort((x, y) => x - y)) {
    const evs = byBatch.get(b)!.sort((x, y) => x.t - y.t);
    const orders: (BookOrder & { ref: string; agent: string })[] = [];
    for (const e of evs) {
      if (e.kind === "place") orders.push({ ref: e.ref, agent: e.agent, isBuy: e.isBuy, price: e.price, qty: e.qty });
      else {
        const o = orders.find((x) => x.ref === e.ref);
        if (o) o.cancelled = true; // cancels inside the open batch always land in time
      }
    }
    const res = clearBatch(orders);
    if (res.volume === 0n) continue;
    // Pair fills into trades for P&L purposes (all at the uniform price).
    const t = (b + 1) * batchMs;
    const buys = orders.map((o, i) => ({ o, f: res.fills[i] })).filter((x) => x.o.isBuy && x.f > 0n);
    const sells = orders.map((o, i) => ({ o, f: res.fills[i] })).filter((x) => !x.o.isBuy && x.f > 0n);
    let si = 0;
    for (const bq of buys) {
      let left = bq.f;
      while (left > 0n && si < sells.length) {
        const q = min(left, sells[si].f);
        trades.push({ buyer: bq.o.agent, seller: sells[si].o.agent, price: res.price, qty: q, t });
        left -= q;
        sells[si].f -= q;
        if (sells[si].f === 0n) si++;
      }
    }
  }
  return trades;
}

export interface AgentPnl {
  agent: string;
  clob: bigint; // quote units, marked to fair value
  batch: bigint;
  tax: bigint; // batch - clob: what continuous trading cost (+) or paid (-) this agent
}

/** Mark every trade to `fair` (quote per whole base). P&L in quote smallest units. */
export function pnlByAgent(trades: Trade[], fair: bigint, baseUnit: bigint): Map<string, bigint> {
  const pnl = new Map<string, bigint>();
  const add = (a: string, v: bigint) => pnl.set(a, (pnl.get(a) ?? 0n) + v);
  for (const tr of trades) {
    const edge = ((fair - tr.price) * tr.qty) / baseUnit;
    add(tr.buyer, edge);
    add(tr.seller, -edge);
  }
  return pnl;
}

export function latencyTax(events: TapeEvent[], batchMs: number, fair: bigint, baseUnit: bigint): AgentPnl[] {
  const c = pnlByAgent(simulateClob(events), fair, baseUnit);
  const b = pnlByAgent(simulateBatches(events, batchMs), fair, baseUnit);
  const agents = [...new Set([...events.map((e) => e.agent)])].sort();
  return agents.map((agent) => {
    const clob = c.get(agent) ?? 0n;
    const batch = b.get(agent) ?? 0n;
    return { agent, clob, batch, tax: batch - clob };
  });
}

// ---------------------------------------------------------------------------- demo scenario

/**
 * The 3-minute demo, as data. Fair value 100 → news at t=5s → fair value 103.
 * Maker quotes 99.5 / 100.5. Sniper reacts in 50 ms. Maker (an LLM) re-quotes after 2 s.
 * Thinker (an LLM) buys after reading the news for 6 s.
 */
export function newsShockScenario(baseUnit: bigint, quoteUnit: bigint) {
  const px = (x: number) => (BigInt(Math.round(x * 100)) * quoteUnit) / 100n;
  const q = (x: number) => BigInt(x) * baseUnit;
  const events: TapeEvent[] = [
    { t: 0, agent: "maker", kind: "place", ref: "m-bid-1", isBuy: true, price: px(99.5), qty: q(100) },
    { t: 0, agent: "maker", kind: "place", ref: "m-ask-1", isBuy: false, price: px(100.5), qty: q(100) },
    // news hits at t = 5000 ms; fair value is now 103
    { t: 5050, agent: "sniper", kind: "place", ref: "s-buy-1", isBuy: true, price: px(101), qty: q(100) },
    { t: 7000, agent: "maker", kind: "cancel", ref: "m-bid-1" },
    { t: 7000, agent: "maker", kind: "cancel", ref: "m-ask-1" },
    { t: 7001, agent: "maker", kind: "place", ref: "m-bid-2", isBuy: true, price: px(102.5), qty: q(100) },
    { t: 7001, agent: "maker", kind: "place", ref: "m-ask-2", isBuy: false, price: px(103.5), qty: q(100) },
    // next batch opens at t = 10 s: the maker re-quotes (orders live one batch on Slowtime)
    { t: 10200, agent: "maker", kind: "cancel", ref: "m-bid-2" },
    { t: 10200, agent: "maker", kind: "cancel", ref: "m-ask-2" },
    { t: 10201, agent: "maker", kind: "place", ref: "m-bid-3", isBuy: true, price: px(102.5), qty: q(100) },
    { t: 10201, agent: "maker", kind: "place", ref: "m-ask-3", isBuy: false, price: px(103.5), qty: q(100) },
    { t: 11000, agent: "thinker", kind: "place", ref: "t-buy-1", isBuy: true, price: px(103.5), qty: q(20) },
  ];
  return { events, fairAfter: px(103), batchMs: 10_000 };
}
