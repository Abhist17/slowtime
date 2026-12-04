/**
 * Fallback bell (the "poker"): calls tick() just after each batch closes if a batch is waiting.
 * Only needed if HIP-1215 scheduling fails (spike 1) and on a local chain, where 0x16b does not exist.
 * tick() is public by design, so this needs no special rights.
 */
import { hashscanTx, sleep } from "./config.ts";
import { BatchClock } from "./clock.ts";
import { Exchange } from "./exchange.ts";

async function main() {
  const x = new Exchange("operator");
  const clock = await BatchClock.of(x);
  console.log(`[bell] poking ${x.address} after each batch closes`);
  let lastRung = -1;
  for (;;) {
    const b = clock.batch();
    if (b !== lastRung && clock.into() > 4) {
      lastRung = b;
      try {
        const pending: bigint = await x.ex.pendingCount();
        const head = pending > 0n ? await x.ex.pendingHead() : 0n;
        if (pending > 0n) {
          const h = await x.tick();
          console.log(`[bell] tick (pending ${pending}, head ${head}) ${hashscanTx(h)}`);
        }
      } catch (e) {
        console.error(`[bell] ${(e as Error).message.slice(0, 120)}`);
      }
    }
    await sleep(500);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
