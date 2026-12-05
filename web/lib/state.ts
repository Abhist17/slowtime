/**
 * Server-side reads for the dashboard. Everything comes from public sources:
 *   - the Hedera JSON-RPC relay (contract views),
 *   - the Hedera mirror node (contract logs, the Tape HCS topic),
 *   - ENS on Sepolia (venue address, agent names, the Thinker's policy hash), when SEPOLIA_RPC_URL is set.
 * Each source has a short in-memory cache so many open tabs cost the same as one.
 */
import { createPublicClient, decodeEventLog, http, type Abi, type Hex } from "viem";
import { sepolia } from "viem/chains";
import { normalize } from "viem/ens";
import venue from "./venue.generated.json";

const abi = venue.abi as Abi;
const RPC = process.env.HEDERA_RPC_URL || "https://testnet.hashio.io/api";
const MIRROR = process.env.HEDERA_MIRROR_URL || "https://testnet.mirrornode.hedera.com";
const AGENTS = ["maker", "sniper", "thinker"] as const;
export type AgentRole = (typeof AGENTS)[number];

const hedera = createPublicClient({ transport: http(RPC, { timeout: 8_000 }) });

function cached<T>(ms: number, fn: () => Promise<T>) {
  let at = 0;
  let value: T | undefined;
  let inflight: Promise<T> | null = null;
  return async (): Promise<T> => {
    if (value !== undefined && Date.now() - at < ms) return value;
    if (!inflight)
      inflight = fn()
        .then((v) => {
          value = v;
          at = Date.now();
          return v;
        })
        .finally(() => (inflight = null));
    // serve stale data while refreshing, if we have any
    return value !== undefined ? value : inflight;
  };
}

// ------------------------------------------------------------------ ENS (identity + discovery)

export interface EnsInfo {
  enabled: boolean;
  parent: string;
  exchange: string | null; // text slowtime-exchange
  oracle: string | null; // text slowtime-oracle
  agents: Record<AgentRole, { name: string; address: string | null; hederaAccount: string | null; policy: string | null }>;
  error?: string;
}

const ens = cached<EnsInfo>(60_000, async () => {
  const parent = venue.ensParent;
  const empty = Object.fromEntries(AGENTS.map((a) => [a, { name: `${a}.${parent}`, address: null, hederaAccount: null, policy: null }])) as EnsInfo["agents"];
  if (!process.env.SEPOLIA_RPC_URL) return { enabled: false, parent, exchange: null, oracle: null, agents: empty };
  try {
    const c = createPublicClient({ chain: sepolia, transport: http(process.env.SEPOLIA_RPC_URL, { timeout: 8_000 }) });
    // Sepolia runs ENSv2: try viem's default universal resolver, then the ENSv2 UniversalResolver
    const v2 = (process.env.ENS_UNIVERSAL_RESOLVER || "0x24e1d8e068620b647ca097f961a61055f4f42d72") as Hex;
    const text = async (name: string, key: string) =>
      (await c.getEnsText({ name: normalize(name), key }).catch(() => null)) ??
      (await c.getEnsText({ name: normalize(name), key, universalResolverAddress: v2 }).catch(() => null));
    const [exchange, oracle, ...rows] = await Promise.all([
      text(parent, "slowtime-exchange"),
      text(parent, "slowtime-oracle"),
      ...AGENTS.map(async (a) => {
        const name = `${a}.${parent}`;
        const [address, hederaAccount, policy] = await Promise.all([
          c.getEnsAddress({ name: normalize(name) }).catch(() => null).then((a) => a ?? c.getEnsAddress({ name: normalize(name), universalResolverAddress: v2 }).catch(() => null)),
          text(name, "hedera-account"),
          text(name, "slowtime-policy"),
        ]);
        return [a, { name, address, hederaAccount, policy }] as const;
      }),
    ]);
    return { enabled: true, parent, exchange, oracle, agents: Object.fromEntries(rows) as EnsInfo["agents"] };
  } catch (e) {
    return { enabled: false, parent, exchange: null, oracle: null, agents: empty, error: (e as Error).message.slice(0, 120) };
  }
});

/** The venue address: from ENS when it is set up (discovery), else the deployment snapshot. */
async function exchangeAddress(): Promise<{ address: Hex; source: string }> {
  const e = await ens();
  if (e.exchange) return { address: e.exchange as Hex, source: `ENS ${e.parent}` };
  return { address: venue.exchange as Hex, source: "deployment file" };
}

// ------------------------------------------------------------------ chain views

const constants = cached(3_600_000, async () => {
  const { address } = await exchangeAddress();
  const read = (functionName: string) => hedera.readContract({ address, abi, functionName }) as Promise<bigint>;
  const [genesis, batchSeconds, bellDelay, feeBps] = await Promise.all([read("GENESIS"), read("BATCH_SECONDS"), read("BELL_DELAY"), read("feeBps")]);
  return { genesis: Number(genesis), batchSeconds: Number(batchSeconds), bellDelay: Number(bellDelay), feeBps: Number(feeBps) };
});

export interface OrderRow {
  index: number;
  trader: string;
  isBuy: boolean;
  cancelled: boolean;
  priceUsd: number;
  qtyHbar: number;
}

async function ordersIn(address: Hex, batch: number): Promise<OrderRow[]> {
  const rows = (await hedera.readContract({ address, abi, functionName: "ordersIn", args: [BigInt(batch)] })) as any[];
  return rows.map((o, i) => ({
    index: i,
    trader: (o.trader as string).toLowerCase(),
    isBuy: o.isBuy,
    cancelled: o.cancelled,
    priceUsd: Number(o.price) / 1e6,
    qtyHbar: Number(o.qty) / Number(venue.baseUnit),
  }));
}

let book = { at: 0, batch: -1, cur: [] as OrderRow[], prev: [] as OrderRow[], clockHbar: 0 };
async function liveBook(batch: number) {
  if (book.batch === batch && Date.now() - book.at < 1_500) return book;
  const { address } = await exchangeAddress();
  const [cur, prev, bal] = await Promise.all([
    ordersIn(address, batch),
    ordersIn(address, batch - 1),
    hedera.getBalance({ address }),
  ]);
  book = { at: Date.now(), batch, cur, prev, clockHbar: Number(bal) / 1e18 };
  return book;
}

// ------------------------------------------------------------------ mirror node: logs + Tape

export interface BatchPoint {
  batch: number;
  priceUsd: number;
  volumeHbar: number;
  orders: number;
  at: string; // consensus timestamp
}
export interface TickPoint {
  at: string;
  cleared: number;
  scheduled: boolean; // rung by the contract's own HIP-1215 schedule (vs a poker)
}

const logs = cached(4_000, async () => {
  const { address } = await exchangeAddress();
  const res = await fetch(`${MIRROR}/api/v1/contracts/${address}/results/logs?order=desc&limit=100`, { cache: "no-store", signal: AbortSignal.timeout(8_000) });
  if (!res.ok) throw new Error(`mirror logs ${res.status}`);
  const j = (await res.json()) as { logs: { data: Hex; topics: Hex[]; timestamp: string }[] };
  const batches: BatchPoint[] = [];
  const ticks: TickPoint[] = [];
  for (const l of j.logs) {
    try {
      const ev = decodeEventLog({ abi, data: l.data, topics: l.topics as [Hex, ...Hex[]] }) as { eventName: string; args: any };
      if (ev.eventName === "BatchCleared")
        batches.push({ batch: Number(ev.args.batchId), priceUsd: Number(ev.args.price) / 1e6, volumeHbar: Number(ev.args.volume) / Number(venue.baseUnit), orders: Number(ev.args.orders), at: l.timestamp });
      else if (ev.eventName === "Ticked")
        ticks.push({ at: l.timestamp, cleared: Number(ev.args.batchesCleared), scheduled: (ev.args.caller as string).toLowerCase() === address.toLowerCase() });
    } catch {}
  }
  batches.sort((a, b) => a.batch - b.batch);
  return { batches, ticks };
});

export interface TapeRow {
  seq: number;
  at: string;
  payer: string;
  msg: Record<string, any>;
}

const tapeRows = cached(3_000, async (): Promise<TapeRow[]> => {
  if (!venue.tapeTopic) return [];
  const res = await fetch(`${MIRROR}/api/v1/topics/${venue.tapeTopic}/messages?order=desc&limit=100`, { cache: "no-store", signal: AbortSignal.timeout(8_000) });
  if (!res.ok) throw new Error(`mirror topic ${res.status}`);
  const j = (await res.json()) as { messages: { sequence_number: number; consensus_timestamp: string; payer_account_id: string; message: string }[] };
  const out: TapeRow[] = [];
  for (const m of j.messages) {
    try {
      out.push({ seq: m.sequence_number, at: m.consensus_timestamp, payer: m.payer_account_id, msg: JSON.parse(Buffer.from(m.message, "base64").toString()) });
    } catch {}
  }
  return out;
});

// "batch:index" → agent, learned from the agents' own `place` messages on the Tape
const refToAgent = new Map<string, string>();
const addrToAgent = new Map<string, string>();

// ------------------------------------------------------------------ ThinkerVault (on-chain limits)

export interface VaultInfo {
  address: string;
  owner: string;
  agent: string;
  paused: boolean;
  maxQtyHbar: number;
  maxNotionalUsd: number;
  dailyUsd: number;
  approvalAboveUsd: number;
  holdSeconds: number;
  spentTodayUsd: number;
  holds: { id: number; isBuy: boolean; qtyHbar: number; priceUsd: number; state: "held" | "approved" | "rejected" | "expired" }[];
  freeHbar: number;
  freeUsd: number;
}

const vaultState = cached(5_000, async (): Promise<VaultInfo | null> => {
  const v = (venue as { vault?: string | null }).vault;
  if (!v) return null;
  const address = v as Hex;
  const vabi = (venue as { vaultAbi?: unknown[] }).vaultAbi as Abi;
  const read = (functionName: string, args: unknown[] = []) => hedera.readContract({ address, abi: vabi, functionName, args }) as Promise<any>;
  const [owner, agent, paused, maxQty, maxNotional, daily, above, hold, spent, n] = await Promise.all([
    read("owner"), read("agent"), read("paused"), read("maxQty"), read("maxNotional"), read("dailyNotional"),
    read("approvalAbove"), read("holdSeconds"), read("spentTodayNow"), read("heldCount"),
  ]);
  const ex = (await exchangeAddress()).address;
  const [fb, fq] = await Promise.all([
    hedera.readContract({ address: ex, abi, functionName: "freeBase", args: [address] }) as Promise<bigint>,
    hedera.readContract({ address: ex, abi, functionName: "freeQuote", args: [address] }) as Promise<bigint>,
  ]);
  const count = Number(n);
  const ids = Array.from({ length: Math.min(count, 5) }, (_, i) => count - 1 - i);
  const rows = await Promise.all(ids.map((i) => read("held", [BigInt(i)])));
  const now = Date.now() / 1000;
  const unit = Number(venue.baseUnit);
  return {
    address, owner, agent, paused,
    maxQtyHbar: Number(maxQty) / unit,
    maxNotionalUsd: Number(maxNotional) / 1e6,
    dailyUsd: Number(daily) / 1e6,
    approvalAboveUsd: Number(above) / 1e6,
    holdSeconds: Number(hold),
    spentTodayUsd: Number(spent) / 1e6,
    holds: rows.map((h: any, k) => {
      const [isBuy, price, qty, expires, state] = h as [boolean, bigint, bigint, bigint, number];
      const st = Number(state) === 2 ? "approved" : Number(state) === 3 ? "rejected" : now > Number(expires) ? "expired" : "held";
      return { id: ids[k], isBuy, qtyHbar: Number(qty) / unit, priceUsd: Number(price) / 1e6, state: st };
    }),
    freeHbar: Number(fb) / unit,
    freeUsd: Number(fq) / 1e6,
  };
});

// ------------------------------------------------------------------ the one payload the page polls

export async function dashboardState() {
  const [c, e, venueAddr] = await Promise.all([constants(), ens(), exchangeAddress()]);
  const now = Date.now() / 1000;
  const batch = Math.floor((now - c.genesis) / c.batchSeconds);
  const settled = await Promise.allSettled([liveBook(batch), logs(), tapeRows(), vaultState()]);
  const [bookR, logsR, tapeR, vaultR] = settled;
  const tape = tapeR.status === "fulfilled" ? tapeR.value : [];
  for (const t of tape) if (t.msg.kind === "place" && t.msg.ref) refToAgent.set(String(t.msg.ref), String(t.msg.agent));
  for (const [role, a] of Object.entries(e.agents)) if (a.address) addrToAgent.set(a.address.toLowerCase(), role);
  const b = bookR.status === "fulfilled" ? bookR.value : { cur: [], prev: [], clockHbar: 0 };
  const label = (batchId: number) => (o: OrderRow) => {
    const byRef = refToAgent.get(`${batchId}:${o.index}`);
    if (byRef) addrToAgent.set(o.trader, byRef);
    return { ...o, agent: byRef ?? addrToAgent.get(o.trader) ?? null };
  };
  return {
    serverNow: now,
    network: venue.network,
    exchange: venueAddr.address,
    exchangeSource: venueAddr.source,
    tapeTopic: venue.tapeTopic,
    ...c,
    batch,
    closesAt: c.genesis + (batch + 1) * c.batchSeconds,
    clockHbar: b.clockHbar,
    orders: b.cur.map(label(batch)),
    prevOrders: b.prev.map(label(batch - 1)),
    batches: logsR.status === "fulfilled" ? logsR.value.batches : [],
    ticks: logsR.status === "fulfilled" ? logsR.value.ticks.slice(0, 10) : [],
    tape,
    vault: vaultR.status === "fulfilled" ? vaultR.value : null,
    ens: e,
    errors: settled.filter((s) => s.status === "rejected").map((s) => String((s as PromiseRejectedResult).reason).slice(0, 120)),
  };
}

export type DashboardState = Awaited<ReturnType<typeof dashboardState>>;
