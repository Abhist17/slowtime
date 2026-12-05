/**
 * Typed wrapper over SlowtimeExchange for agents.
 *
 * Hedera specifics handled here (see also NATIVE below):
 *  - msg.value: the relay takes weibars (1 HBAR = 1e18) and the EVM sees tinybars (1e8): ×1e10.
 *  - gas: eth_estimateGas under-reports the HIP-1215 scheduleCall (~178k reported, ~1.41M real), and
 *    Hedera charges at least 80% of the limit. So: estimate, then add the real bell cost when
 *    needsBell() is true. We skip eth_estimateGas and budget from the contract's own state instead
 *    (see orderGasLimit), which also saves a round trip per order.
 *  - nonces: the relay's eth_getTransactionCount lags consensus by a second or two, so two quick
 *    transactions from one account can get the same nonce. We keep a local counter as a floor.
 *  - latency: ethers polls for receipts every 4 s by default; we poll every 500 ms.
 */
import { ContractExecuteTransaction, ContractId, Hbar } from "@hiero-ledger/sdk";
import { Contract, JsonRpcProvider, Wallet, type ContractTransactionReceipt } from "ethers";
import { EXCHANGE_ABI, IS_HEDERA, RPC_URL, TOKEN_ABI, deployment, evmKey, type Role } from "./config.ts";
import { hederaClient } from "./hedera.ts";

/**
 * Orders and cancels on Hedera go as native ContractExecuteTransactions by default: ~2 s to consensus
 * instead of 8-12 s through the JSON-RPC relay, and no nonce, so a maker can send bid and ask at once.
 * msg.sender stays the account's EVM alias (checked with probe-native.ts), so balances are shared with
 * relay transactions. SLOWTIME_TX=relay switches back.
 */
const NATIVE = IS_HEDERA && process.env.SLOWTIME_TX !== "relay";

const BELL_EXTRA_GAS = 1_400_000n; // real scheduleCall cost (eth_estimateGas reports ~178k)
const ROLL_RISK_S = Number(process.env.ROLL_RISK_S ?? (process.env.SLOWTIME_TX === "relay" ? 12 : 3));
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

  readonly role: Role;

  constructor(role: Role, exchangeAddress?: string) {
    this.role = role;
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

  /** Native transactions carry no nonce, so one agent may have several in flight. */
  get parallel() {
    return NATIVE;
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

  /** The public relay sometimes fails a read (timeouts, "FAIL_INVALID"): retry reads, never writes. */
  private async read<T>(fn: () => Promise<T>, tries = 3): Promise<T> {
    for (let i = 1; ; i++) {
      try {
        return await fn();
      } catch (e) {
        if (i >= tries) throw e;
        await new Promise((r) => setTimeout(r, 400 * i));
      }
    }
  }

  async withdraw(baseAmount: bigint, quoteAmount: bigint) {
    const r = await this.send((o) => this.ex.withdraw(baseAmount, quoteAmount, { ...this.gas(200_000n), ...o }));
    return r.hash;
  }

  async balances() {
    const [b, q] = await this.read(() => Promise.all([this.ex.freeBase(this.me), this.ex.freeQuote(this.me)]));
    return { base: b as bigint, quote: q as bigint };
  }

  async currentBatch(): Promise<bigint> {
    return this.ex.currentBatch();
  }

  async batchEnd(batchId: bigint): Promise<bigint> {
    return this.ex.batchEnd(batchId);
  }

  async ordersIn(batchId: bigint) {
    const rows = await this.read(() => this.ex.ordersIn(batchId));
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
    const r = await this.read(() => this.ex.results(batchId));
    return { cleared: r.cleared as boolean, price: r.price as bigint, volume: r.volume as bigint, orders: Number(r.orders) };
  }

  private clockFeeCache: bigint | null = null;

  /**
   * Gas limit for placeOrder, from one parallel round of reads:
   *  - a plain order (~220k measured),
   *  - the bell (~1.4M) if needsBell(),
   *  - clearing a closed batch first (placeOrder clears due batches): ~150k + 55k per order
   *    (32 orders measured at 1.68M).
   * If the batch may close before the order executes (`closesInS` below ROLL_RISK_S), the open batch will
   * be the one to clear and the bell will need booking, so budget for that too. Hedera charges at least
   * 80% of the limit, so this stays tight instead of padding every order.
   */
  async orderGasLimit(openBatch?: bigint, closesInS?: number): Promise<bigint> {
    if (!IS_HEDERA) return 3_000_000n;
    const cur = openBatch ?? (await this.currentBatch());
    const [needsBell, prevResult, prevOrders, curOrders] = await Promise.all([
      this.ex.needsBell() as Promise<boolean>,
      this.ex.results(cur - 1n),
      this.ex.ordersIn(cur - 1n) as Promise<unknown[]>,
      this.ex.ordersIn(cur) as Promise<unknown[]>,
    ]);
    const clearing = (n: number) => (n > 0 ? 150_000n + 55_000n * BigInt(n) : 0n);
    let limit = 300_000n;
    const mayRoll = closesInS !== undefined && closesInS < ROLL_RISK_S;
    // An empty open batch means the bell may have just rung and found nothing to re-book for: the next
    // order to land books it. Reads lag execution by a second or two, so the first orders of a batch all
    // carry the bell budget (testnet: the ones that didn't failed out of gas, reported by Hedera as
    // NO_SCHEDULING_ALLOWED_AFTER_SCHEDULED_RECURSION).
    if (needsBell || mayRoll || curOrders.length === 0) limit += BELL_EXTRA_GAS;
    if (!prevResult.cleared) limit += clearing(prevOrders.length);
    if (mayRoll) limit += clearing(curOrders.length + 1);
    return limit > 6_000_000n ? 6_000_000n : limit;
  }

  /**
   * Place a limit order. Pass the open batch id and seconds-to-close from a local BatchClock: that saves
   * a round trip and lets the gas budget cover a batch that closes while the order is in flight.
   */
  async placeOrder(isBuy: boolean, price: bigint, qty: bigint, openBatch?: bigint, closesInS?: number, fixedGas?: bigint): Promise<PlacedOrder> {
    if (this.clockFeeCache === null) this.clockFeeCache = await this.ex.clockFee();
    const gasLimit = fixedGas ?? (await this.orderGasLimit(openBatch, closesInS));
    if (NATIVE) {
      const { bytes, txId, consensusS } = await this.native("placeOrder", [isBuy, price, qty], gasLimit, this.clockFeeCache!);
      const [batchId, index] = this.ex.interface.decodeFunctionResult("placeOrder", bytes);
      // block.timestamp is the block's start: up to ~2 s before this transaction's consensus time
      return { batchId, index, txHash: txId, gasUsed: gasLimit, blockTimestamp: consensusS - 2 };
    }
    const value = IS_HEDERA ? this.clockFeeCache! * TINYBAR_TO_WEIBAR : this.clockFeeCache!;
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

  /** Load the clock fee and the SDK client up front, so the first order sends without extra round trips. */
  async warm() {
    if (this.clockFeeCache === null) this.clockFeeCache = await this.ex.clockFee();
    if (NATIVE) await hederaClient(this.role);
  }

  /** Returns a HashScan-able id: an EVM hash (relay) or a Hedera transaction id (native). */
  async cancelOrder(batchId: bigint, index: bigint): Promise<string> {
    if (NATIVE) return (await this.native("cancelOrder", [batchId, index], 150_000n, 0n, false)).txId;
    const r = await this.send((o) => this.ex.cancelOrder(batchId, index, { ...this.gas(150_000n), ...o }));
    return r.hash;
  }

  /** Native ContractExecuteTransaction, paid by this agent's own account. Throws unless SUCCESS. */
  private async native(fn: string, args: unknown[], gas: bigint, tinybars: bigint, wantResult = true) {
    const { client } = await hederaClient(this.role);
    const data = this.ex.interface.encodeFunctionData(fn, args);
    let tx = new ContractExecuteTransaction()
      .setContractId(ContractId.fromEvmAddress(0, 0, this.address))
      .setGas(Number(gas))
      .setFunctionParameters(Buffer.from(data.slice(2), "hex"));
    if (tinybars > 0n) tx = tx.setPayableAmount(Hbar.fromTinybars(tinybars.toString()));
    const resp = await tx.execute(client);
    if (!wantResult) {
      await resp.getReceipt(client); // consensus + status only: faster than a record query
      return { bytes: new Uint8Array(), txId: resp.transactionId.toString(), consensusS: Date.now() / 1000 };
    }
    const rec = await resp.getRecord(client); // waits for consensus; throws on a failed status
    const ts = rec.consensusTimestamp;
    return {
      bytes: rec.contractFunctionResult?.bytes ?? new Uint8Array(),
      txId: resp.transactionId.toString(),
      consensusS: Number(ts.seconds) + ts.nanos.toNumber() / 1e9,
    };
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
