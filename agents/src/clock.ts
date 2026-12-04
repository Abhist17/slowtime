/**
 * The batch clock, computed locally from the contract's GENESIS and BATCH_SECONDS plus the offset
 * between this machine and the chain's block time (so agents don't spend an RPC call per check).
 */
import { IS_HEDERA } from "./config.ts";
import type { Exchange } from "./exchange.ts";

export class BatchClock {
  private constructor(
    readonly genesis: number,
    readonly batchSeconds: number,
    private offsetMs: number,
  ) {}

  static async of(x: Exchange) {
    const [g, bs, block] = await Promise.all([x.ex.GENESIS(), x.ex.BATCH_SECONDS(), x.provider.getBlock("latest")]);
    // Hedera: blocks every ~2 s and block time trails consensus slightly, so start from the latest block.
    // Local hardhat node: the latest block may be old (idle) or ahead (bursts of txs need strictly
    // increasing timestamps), so start at wall time and let observe() catch up from receipts.
    const lag = Number(block!.timestamp) * 1000 - Date.now();
    const offset = IS_HEDERA ? Math.min(lag, 0) : Math.max(lag, 0);
    return new BatchClock(Number(g), Number(bs), offset);
  }

  /** Re-anchor on a fresh receipt's block timestamp: the chain's time is at least that. */
  observe(blockTimestampS: number) {
    this.offsetMs = Math.max(this.offsetMs, blockTimestampS * 1000 - Date.now());
  }

  nowS() {
    return (Date.now() + this.offsetMs) / 1000;
  }
  batch() {
    return Math.floor((this.nowS() - this.genesis) / this.batchSeconds);
  }
  /** Seconds left in the open batch. */
  left() {
    const end = this.genesis + (this.batch() + 1) * this.batchSeconds;
    return end - this.nowS();
  }
  /** Seconds into the open batch. */
  into() {
    return this.batchSeconds - this.left();
  }
}
