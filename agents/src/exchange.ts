/**
 * Typed wrapper over SlowtimeExchange for agents.
 *
 * Hedera specifics handled here:
 *  - msg.value: the relay takes weibars (1 HBAR = 1e18) and the EVM sees tinybars (1e8): ×1e10.
 *  - gas: eth_estimateGas under-reports the HIP-1215 scheduleCall (~178k reported, ~1.41M real), and
 *    Hedera charges at least 80% of the limit. So: estimate, then add the real bell cost when
 *    needsBell() is true. We skip eth_estimateGas and budget from the contract's own state instead
 *    (see orderGasLimit), which also saves a round trip per order.
 *  - nonces: the relay's eth_getTransactionCount lags consensus by a second or two, so two quick
 *    transactions from one account can get the same nonce. We keep a local counter as a floor.
 *  - latency: ethers polls for receipts every 4 s by default; we poll every 500 ms.
 */
import { Contract, JsonRpcProvider, Wallet, type ContractTransactionReceipt } from "ethers";
import { EXCHANGE_ABI, IS_HEDERA, RPC_URL, TOKEN_ABI, deployment, evmKey, type Role } from "./config.ts";

const BELL_EXTRA_GAS = 1_400_000n; // real scheduleCall cost the estimate misses
const TINYBAR_TO_WEIBAR = 10n ** 10n;

export interface PlacedOrder {
  batchId: bigint;
  index: bigint;
  txHash: string;
  gasUsed: bigint;
  blockTimestamp: number;
}

export class Exchange {
  readonly provider: JsonRpcProvider;
  readonly wallet: Wallet;
  readonly ex: Contract;
  readonly base: Contract;
  readonly quote: Contract;
  readonly baseUnit: bigint;
  readonly batchSeconds: number;
  readonly address: string;

  constructor(role: Role, exchangeAddress?: string) {
    const dep = deployment();
    this.provider = new JsonRpcProvider(RPC_URL, undefined, { batchMaxCount: 1, cacheTimeout: -1, polling: true });
    this.provider.pollingInterval = 500; // receipts: ethers polls every 4 s by default
    this.wallet = new Wallet(evmKey(role), this.provider);
    this.address = exchangeAddress ?? dep.exchange;
    this.ex = new Contract(this.address, EXCHANGE_ABI, this.wallet);
    this.base = new Contract(dep.base, TOKEN_ABI, this.wallet);
    this.quote = new Contract(dep.quote, TOKEN_ABI, this.wallet);
    this.baseUnit = BigInt(dep.baseUnit);
    this.batchSeconds = dep.batchSeconds;
  }

  get me() {
    return this.wallet.address;
  }

  private gas(limit: bigint) {
    return IS_HEDERA ? { gasLimit: limit } : {};
  }

  private nextNonce = -1;

  /** Send one transaction with a nonce no lower than the last one we used + 1. */
  private async send(fn: (overrides: { nonce: number }) => Promise<any>): Promise<ContractTransactionReceipt> {
    const chain = await this.provider.getTransactionCount(this.me, "pending");
    const nonce = Math.max(chain, this.nextNonce);
    try {
      const tx = await fn({ nonce });
      this.nextNonce = nonce + 1;
      return (await tx.wait()) as ContractTransactionReceipt;
    } catch (e) {
      // rejected before it was used (or reverted after): resync from the chain next time
      if (!/CALL_EXCEPTION|reverted/i.test(String((e as Error).message))) this.nextNonce = -1;
      throw e;
    }
  }

  /** Faucet tokens (testnet only): mint, approve and deposit in one go. */
  async faucetAndDeposit(baseAmount: bigint, quoteAmount: bigint) {
    const g = this.gas(120_000n);
    if (baseAmount > 0n) {
      await this.send((o) => this.base.mint(this.me, baseAmount, { ...g, ...o }));
      await this.send((o) => this.base.approve(this.address, baseAmount, { ...g, ...o }));
    }
    if (quoteAmount > 0n) {
      await this.send((o) => this.quote.mint(this.me, quoteAmount, { ...g, ...o }));
      await this.send((o) => this.quote.approve(this.address, quoteAmount, { ...g, ...o }));
    }
    const r = await this.send((o) => this.ex.deposit(baseAmount, quoteAmount, { ...this.gas(250_000n), ...o }));
    return r.hash;
  }

  async balances() {
    const [b, q] = await Promise.all([this.ex.freeBase(this.me), this.ex.freeQuote(this.me)]);
    return { base: b as bigint, quote: q as bigint };
  }

  async currentBatch(): Promise<bigint> {
    return this.ex.currentBatch();
  }

  async batchEnd(batchId: bigint): Promise<bigint> {
    return this.ex.batchEnd(batchId);
  }

  async ordersIn(batchId: bigint) {
    const rows = await this.ex.ordersIn(batchId);
    return rows.map((o: any, i: number) => ({
      index: i,
      trader: o.trader as string,
      isBuy: o.isBuy as boolean,
      cancelled: o.cancelled as boolean,
      price: o.price as bigint,
      qty: o.qty as bigint,
    }));
  }

  async result(batchId: bigint) {
    const r = await this.ex.results(batchId);
    return { cleared: r.cleared as boolean, price: r.price as bigint, volume: r.volume as bigint, orders: Number(r.orders) };
  }

  private clockFeeCache: bigint | null = null;

  /**
   * Gas limit for placeOrder, from one parallel round of reads:
   *  - base cost of an order (~220k measured),
   *  - the bell (~1.4M) if needsBell(),
   *  - clearing the previous batch if it is closed but not cleared yet (placeOrder clears due batches
   *    first): ~150k + 55k per order (32 orders measured at 1.68M).
   * Hedera charges at least 80% of the limit, so this stays tight instead of padding everything.
   */
  async orderGasLimit(currentBatch?: bigint): Promise<bigint> {
    if (!IS_HEDERA) return 3_000_000n;
    const prev = (currentBatch ?? (await this.currentBatch())) - 1n;
    const [needsBell, prevResult, prevOrders] = await Promise.all([
      this.ex.needsBell() as Promise<boolean>,
      this.ex.results(prev),
      this.ex.ordersIn(prev) as Promise<unknown[]>,
    ]);
    let limit = 300_000n;
    if (needsBell) limit += BELL_EXTRA_GAS;
    if (!prevResult.cleared && prevOrders.length > 0) limit += 150_000n + 55_000n * BigInt(prevOrders.length);
    return limit > 6_000_000n ? 6_000_000n : limit;
  }

  /** Place a limit order. Pass the open batch id from a local BatchClock to save a round trip. */
  async placeOrder(isBuy: boolean, price: bigint, qty: bigint, openBatch?: bigint): Promise<PlacedOrder> {
    if (this.clockFeeCache === null) this.clockFeeCache = await this.ex.clockFee();
    const value = IS_HEDERA ? this.clockFeeCache! * TINYBAR_TO_WEIBAR : this.clockFeeCache!;
    const gasLimit = await this.orderGasLimit(openBatch);
    const r = await this.send((o) => this.ex.placeOrder(isBuy, price, qty, { value, gasLimit, ...o }));
    const ev = r.logs
      .map((l) => {
        try {
          return this.ex.interface.parseLog(l);
        } catch {
          return null;
        }
      })
      .find((e) => e?.name === "OrderPlaced");
    if (!ev) throw new Error(`placeOrder ${r.hash}: no OrderPlaced event`);
    const block = await this.provider.getBlock(r.blockNumber);
    return { batchId: ev.args.batchId, index: ev.args.index, txHash: r.hash, gasUsed: r.gasUsed, blockTimestamp: Number(block?.timestamp ?? 0) };
  }

  async cancelOrder(batchId: bigint, index: bigint) {
    const r = await this.send((o) => this.ex.cancelOrder(batchId, index, { ...this.gas(150_000n), ...o }));
    return r.hash;
  }

  async tick() {
    const r = await this.send((o) => this.ex.tick({ ...this.gas(3_500_000n), ...o }));
    return r.hash;
  }

  /** Seconds until the open batch closes, from the chain's own clock. */
  async secondsToClose(): Promise<number> {
    const [batch, block] = await Promise.all([this.currentBatch(), this.provider.getBlock("latest")]);
    const end = await this.batchEnd(batch);
    return Number(end) - Number(block!.timestamp);
  }

  // price helpers: price = quote smallest units per ONE whole base token
  usdToPrice(usd: number, quoteDecimals = 6): bigint {
    return BigInt(Math.round(usd * 10 ** quoteDecimals));
  }
  priceToUsd(p: bigint, quoteDecimals = 6): number {
    return Number(p) / 10 ** quoteDecimals;
  }
  hbarToQty(hbar: number): bigint {
    return BigInt(Math.round(hbar * Number(this.baseUnit)));
  }
}
