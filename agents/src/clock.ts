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
    // Hedera: consensus time is real UTC, and the relay's "latest block" trails it by 2-4 s, so use this
    // machine's (NTP-synced) wall clock. Anchoring on the relay's block once put a news shock 6 s into a
    // batch when the clock said 4 s, and the Maker's cancel missed the batch by 0.9 s.
    // Local hardhat node: the latest block may be old (idle) or ahead (bursts of txs need strictly
    // increasing timestamps), so start at wall time and let observe() catch up from receipts.
    const lag = Number(block!.timestamp) * 1000 - Date.now();
    const offset = IS_HEDERA ? 0 : Math.max(lag, 0);
    return new BatchClock(Number(g), Number(bs), offset);
  }

  /** Local chain only: re-anchor on the latest block (a no-op on Hedera, where the wall clock is the clock). */
  async sync(x: Exchange) {
    if (IS_HEDERA) return;
    const block = await x.provider.getBlock("latest");
    if (block) this.observe(Number(block.timestamp));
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
