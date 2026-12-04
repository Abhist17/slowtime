/**
 * Typed wrapper over SlowtimeExchange for agents.
 *
 * Hedera specifics handled here:
 *  - msg.value: the relay takes weibars (1 HBAR = 1e18) and the EVM sees tinybars (1e8): ×1e10.
 *  - gas: eth_estimateGas under-reports the HIP-1215 scheduleCall (~178k reported, ~1.41M real), and
 *    Hedera charges at least 80% of the limit. So: estimate, then add the real bell cost when
 *    needsBell() is true, plus a margin. Never rely on the estimate alone.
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
    this.provider = new JsonRpcProvider(RPC_URL, undefined, { batchMaxCount: 1, cacheTimeout: -1 });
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

  /** Faucet tokens (testnet only): mint, approve and deposit in one go. */
  async faucetAndDeposit(baseAmount: bigint, quoteAmount: bigint) {
    const g = this.gas(120_000n);
    if (baseAmount > 0n) {
      await (await this.base.mint(this.me, baseAmount, g)).wait();
      await (await this.base.approve(this.address, baseAmount, g)).wait();
    }
    if (quoteAmount > 0n) {
      await (await this.quote.mint(this.me, quoteAmount, g)).wait();
      await (await this.quote.approve(this.address, quoteAmount, g)).wait();
    }
    const r = await (await this.ex.deposit(baseAmount, quoteAmount, this.gas(250_000n))).wait();
    return r?.hash as string;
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

  /** Gas limit for placeOrder: estimate (covers clearing a due batch) + the bell's real cost if needed. */
  async orderGasLimit(isBuy: boolean, price: bigint, qty: bigint, value: bigint): Promise<bigint> {
    if (!IS_HEDERA) return 3_000_000n;
    const needsBell: boolean = await this.ex.needsBell();
    let est: bigint;
    try {
      est = await this.ex.placeOrder.estimateGas(isBuy, price, qty, { value });
    } catch {
      est = 400_000n;
    }
    const limit = ((est + (needsBell ? BELL_EXTRA_GAS : 0n)) * 12n) / 10n;
    return limit < 300_000n ? 300_000n : limit > 6_000_000n ? 6_000_000n : limit;
  }

  async placeOrder(isBuy: boolean, price: bigint, qty: bigint): Promise<PlacedOrder> {
    const clockFee: bigint = await this.ex.clockFee();
    const value = IS_HEDERA ? clockFee * TINYBAR_TO_WEIBAR : clockFee;
    const gasLimit = await this.orderGasLimit(isBuy, price, qty, value);
    const tx = await this.ex.placeOrder(isBuy, price, qty, { value, gasLimit });
    const r = (await tx.wait()) as ContractTransactionReceipt;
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
    const r = await (await this.ex.cancelOrder(batchId, index, this.gas(150_000n))).wait();
    return r?.hash as string;
  }

  async tick() {
    const r = await (await this.ex.tick(this.gas(3_500_000n))).wait();
    return r?.hash as string;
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
