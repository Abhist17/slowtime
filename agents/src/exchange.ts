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
import { EXCHANGE_ABI, IS_HEDERA, RPC_URL, TOKEN_ABI, VAULT_ABI, deployment, evmKey, type Role } from "./config.ts";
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
  /** vault only: the order was over the approval line and is held for the owner (batchId/index unset) */
  heldId?: bigint;
}

/** Extra gas when an order goes through ThinkerVault (limit checks, the day's tally, one external call). */
const VAULT_EXTRA_GAS = 150_000n;
const VAULT_HOLD_GAS = 250_000n;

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
  /** The Thinker trades through its ThinkerVault when one is deployed (THINKER_VAULT=off to trade directly). */
  readonly vault: Contract | null;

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
    const useVault = role === "thinker" && dep.vault && process.env.THINKER_VAULT !== "off";
    this.vault = useVault ? new Contract(dep.vault!, VAULT_ABI, this.wallet) : null;
  }

  /** The address that owns orders and balances on the exchange: the vault if there is one. */
  get trader(): string {
    return this.vault ? (this.vault.target as string) : this.me;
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
    if (this.vault) throw new Error(`the Thinker's funds live in its vault ${this.trader}; the owner funds it: npm run vault -- fund`);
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
    const [b, q] = await this.read(() => Promise.all([this.ex.freeBase(this.trader), this.ex.freeQuote(this.trader)]));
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
    if (this.vault) return this.viaVault(isBuy, price, qty, openBatch, closesInS, fixedGas);
    const gasLimit = fixedGas ?? (await this.orderGasLimit(openBatch, closesInS));
    if (NATIVE) {
      const { bytes, txId, consensusS } = await this.native("placeOrder", [isBuy, price, qty], gasLimit, this.clockFeeCache!);
      const [batchId, index] = this.ex.interface.decodeFunctionResult("placeOrder", bytes);
      // block.timestamp is the block's start: up to ~2 s before this transaction's consensus time
      return { batchId, index, txHash: txId, gasUsed: gasLimit, blockTimestamp: consensusS - 2 };
    }
    const value = IS_HEDERA ? this.clockFeeCache! * TINYBAR_TO_WEIBAR : this.clockFeeCache!;
    const r = await this.send((o) => this.ex.placeOrder(isBuy, price, qty, { value, gasLimit, ...o }));
    const ev = this.events(r, this.ex).find((e) => e.name === "OrderPlaced");
    if (!ev) throw new Error(`placeOrder ${r.hash}: no OrderPlaced event`);
    const block = await this.provider.getBlock(r.blockNumber);
    return { batchId: ev.args.batchId, index: ev.args.index, txHash: r.hash, gasUsed: r.gasUsed, blockTimestamp: Number(block?.timestamp ?? 0) };
  }

  /**
   * Through ThinkerVault: the vault checks the per-order and daily limits and either forwards the order
   * to the exchange or holds it for the owner. A breach reverts on-chain with the rule's name.
   * A read of vault.check() first tells us which, so a hold isn't charged a full order's gas.
   */
  private async viaVault(isBuy: boolean, price: bigint, qty: bigint, openBatch?: bigint, closesInS?: number, fixedGas?: bigint): Promise<PlacedOrder> {
    const vault = this.vault!;
    let willHold = false;
    try {
      const [outcome] = await this.read(() => vault.check(price, qty));
      willHold = Number(outcome) === 1;
    } catch {
      // the vault will refuse it: send anyway (cheaply) so the refusal is on-chain and on HashScan
      fixedGas ??= VAULT_HOLD_GAS;
    }
    const gasLimit = fixedGas ?? (willHold ? VAULT_HOLD_GAS : (await this.orderGasLimit(openBatch, closesInS)) + VAULT_EXTRA_GAS);
    if (NATIVE) {
      const { bytes, txId, consensusS } = await this.native("submit", [isBuy, price, qty], gasLimit, this.clockFeeCache!, true, vault);
      const [placed, idOrBatch, index] = vault.interface.decodeFunctionResult("submit", bytes);
      return placed
        ? { batchId: idOrBatch, index, txHash: txId, gasUsed: gasLimit, blockTimestamp: consensusS - 2 }
        : { batchId: -1n, index: -1n, heldId: idOrBatch, txHash: txId, gasUsed: gasLimit, blockTimestamp: consensusS - 2 };
    }
    const value = IS_HEDERA ? this.clockFeeCache! * TINYBAR_TO_WEIBAR : this.clockFeeCache!;
    const r = await this.send((o) => vault.submit(isBuy, price, qty, { value, gasLimit, ...o }));
    const evs = this.events(r, vault);
    const block = await this.provider.getBlock(r.blockNumber);
    const ts = Number(block?.timestamp ?? 0);
    const held = evs.find((e) => e.name === "OrderHeld");
    if (held) return { batchId: -1n, index: -1n, heldId: held.args.id, txHash: r.hash, gasUsed: r.gasUsed, blockTimestamp: ts };
    const sub = evs.find((e) => e.name === "Submitted");
    if (!sub) throw new Error(`vault.submit ${r.hash}: no Submitted event`);
    return { batchId: sub.args.batchId, index: sub.args.index, txHash: r.hash, gasUsed: r.gasUsed, blockTimestamp: ts };
  }

  private events(r: ContractTransactionReceipt, c: Contract) {
    return r.logs
      .filter((l) => l.address.toLowerCase() === (c.target as string).toLowerCase())
      .map((l) => {
        try {
          return c.interface.parseLog(l);
        } catch {
          return null;
        }
      })
      .filter((e): e is NonNullable<typeof e> => e !== null);
  }

  /** Load the clock fee and the SDK client up front, so the first order sends without extra round trips. */
  async warm() {
    if (this.clockFeeCache === null) this.clockFeeCache = await this.ex.clockFee();
    if (NATIVE) await hederaClient(this.role);
  }

  /** Returns a HashScan-able id: an EVM hash (relay) or a Hedera transaction id (native). */
  async cancelOrder(batchId: bigint, index: bigint): Promise<string> {
    if (this.vault) {
      if (NATIVE) return (await this.native("cancel", [batchId, index], 200_000n, 0n, false, this.vault)).txId;
      const r = await this.send((o) => this.vault!.cancel(batchId, index, { ...this.gas(200_000n), ...o }));
      return r.hash;
    }
    if (NATIVE) return (await this.native("cancelOrder", [batchId, index], 150_000n, 0n, false)).txId;
    const r = await this.send((o) => this.ex.cancelOrder(batchId, index, { ...this.gas(150_000n), ...o }));
    return r.hash;
  }

  /** Native ContractExecuteTransaction, paid by this agent's own account. Throws unless SUCCESS. */
  private async native(fn: string, args: unknown[], gas: bigint, tinybars: bigint, wantResult = true, target: Contract = this.ex) {
    const { client } = await hederaClient(this.role);
    const data = target.interface.encodeFunctionData(fn, args);
    let tx = new ContractExecuteTransaction()
      .setContractId(ContractId.fromEvmAddress(0, 0, target.target as string))
      .setGas(Number(gas))
      .setFunctionParameters(Buffer.from(data.slice(2), "hex"));
    if (tinybars > 0n) tx = tx.setPayableAmount(Hbar.fromTinybars(tinybars.toString()));
    const resp = await tx.execute(client);
    const txId = resp.transactionId.toString();
    try {
      if (!wantResult) {
        await resp.getReceipt(client); // consensus + status only: faster than a record query
        return { bytes: new Uint8Array(), txId, consensusS: Date.now() / 1000 };
      }
      const rec = await resp.getRecord(client); // waits for consensus; throws on a failed status
      const ts = rec.consensusTimestamp;
      return {
        bytes: rec.contractFunctionResult?.bytes ?? new Uint8Array(),
        txId,
        consensusS: Number(ts.seconds) + ts.nanos.toNumber() / 1e9,
      };
    } catch (e) {
      (e as any).txId = txId; // a reverted transaction is still on HashScan
      throw e;
    }
  }

  /**
   * Any contract call from this role: native on Hedera, relay locally. Returns a HashScan-able id, the
   * decoded return value (native) and the target's events (relay).
   */
  async exec(target: Contract, fn: string, args: unknown[], gas: bigint, tinybars = 0n) {
    if (NATIVE) {
      const { bytes, txId } = await this.native(fn, args, gas, tinybars, true, target);
      return { txId, result: bytes.length ? target.interface.decodeFunctionResult(fn, bytes) : undefined, events: [] as ReturnType<Exchange["events"]> };
    }
    const value = IS_HEDERA ? tinybars * TINYBAR_TO_WEIBAR : tinybars;
    const c = target.connect(this.wallet) as Contract;
    const r = await this.send((o) => c.getFunction(fn)(...args, { ...this.gas(gas), value, ...o }));
    return { txId: r.hash, result: undefined, events: this.events(r, target) };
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
