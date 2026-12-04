/**
 * Live reference prices, no API key needed:
 *  - SaucerSwap V1 HBAR/USDC pool reserves (Hedera mainnet, public REST). Constant-product math gives an
 *    exact quote for any size, so the Thinker can compare "trade N HBAR on SaucerSwap" with Slowtime.
 *  - Hedera mirror node exchange rate (the network's own HBAR/USD rate) as a cross-check.
 *
 * We read the hak-saucerswap-plugin source: its quote tool calls the same SaucerSwap REST API but
 * requires an API key, so we use the public pool endpoint directly.
 */
const SAUCER_API = "https://api.saucerswap.finance";
const USDC = "0.0.456858";
const WHBAR = "0.0.1456986";
const POOL_FEE = 0.003; // SaucerSwap V1 swap fee

export interface PoolSnapshot {
  poolId: number;
  contractId: string;
  hbarReserve: number; // whole HBAR
  usdcReserve: number; // whole USDC
  mid: number; // USDC per HBAR
  at: number;
}

let cache: PoolSnapshot | null = null;

/** Deepest V1 HBAR/USDC pool. Cached for `maxAgeMs`. */
export async function saucerPool(maxAgeMs = 5_000): Promise<PoolSnapshot> {
  if (cache && Date.now() - cache.at < maxAgeMs) return cache;
  const res = await fetch(`${SAUCER_API}/pools`, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`SaucerSwap /pools ${res.status}`);
  const pools = (await res.json()) as any[];
  let best: PoolSnapshot | null = null;
  for (const p of pools) {
    const ids = [p.tokenA?.id, p.tokenB?.id];
    if (!(ids.includes(USDC) && ids.includes(WHBAR))) continue;
    const aIsUsdc = p.tokenA.id === USDC;
    const usdc = Number(aIsUsdc ? p.tokenReserveA : p.tokenReserveB) / 1e6;
    const hbar = Number(aIsUsdc ? p.tokenReserveB : p.tokenReserveA) / 1e8;
    if (!best || usdc > best.usdcReserve) {
      best = { poolId: p.id, contractId: p.contractId, hbarReserve: hbar, usdcReserve: usdc, mid: usdc / hbar, at: Date.now() };
    }
  }
  if (!best) throw new Error("no SaucerSwap HBAR/USDC pool found");
  cache = best;
  return best;
}

/** Average USDC per HBAR for buying (`side`="buy") or selling `hbar` HBAR against the pool, fee included. */
export function poolQuote(pool: PoolSnapshot, side: "buy" | "sell", hbar: number) {
  const x = pool.hbarReserve;
  const y = pool.usdcReserve;
  if (side === "sell") {
    // HBAR in, USDC out
    const inAfterFee = hbar * (1 - POOL_FEE);
    const out = (y * inAfterFee) / (x + inAfterFee);
    return { avgPrice: out / hbar, usdc: out, impactBps: ((pool.mid - out / hbar) / pool.mid) * 1e4 };
  }
  // USDC in, HBAR out (exact output): usdc needed for `hbar` out
  if (hbar >= x) throw new Error("size exceeds pool");
  const usdcIn = (y * hbar) / (x - hbar) / (1 - POOL_FEE);
  return { avgPrice: usdcIn / hbar, usdc: usdcIn, impactBps: ((usdcIn / hbar - pool.mid) / pool.mid) * 1e4 };
}

/** The network's own HBAR/USD rate from the mirror node. */
export async function mirrorRate(mirrorUrl = "https://mainnet.mirrornode.hedera.com"): Promise<number> {
  const res = await fetch(`${mirrorUrl}/api/v1/network/exchangerate`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`mirror exchangerate ${res.status}`);
  const j = (await res.json()) as any;
  return j.current_rate.cent_equivalent / j.current_rate.hbar_equivalent / 100;
}
