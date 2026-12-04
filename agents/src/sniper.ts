/**
 * Sniper: a fast bot. Polls the free ticker every 100 ms; when fair value jumps past a threshold it
 * immediately sends an order priced to lift the maker's stale quote. On a continuous book that is
 * profitable. On Slowtime its order lands in the same batch as the maker's cancel and earns nothing,
 * and it logs exactly that.
 */
import { env, hashscanTx, markReady, sleep } from "./config.ts";
import { resolveVenue } from "./ens.ts";
import { Exchange } from "./exchange.ts";
import { tape } from "./tape.ts";

const RUN_SECONDS = Number(process.env.SNIPER_RUN_SECONDS ?? 120);
const SNIPER_GAS = 2_200_000n; // bell (1.4M) + clearing a 5-order batch + the order itself; 80% is charged

async function main() {
  const venue = await resolveVenue();
  const x = new Exchange("sniper", venue.exchange);
  const log = tape("sniper");
  console.log(`[sniper] ${x.me} watching ${venue.oracle}/tick every 100 ms`);

  const qtyHbar = env.makerQtyHbar;
  const bal = await x.balances();
  if (bal.quote < x.usdToPrice(qtyHbar * 0.2) || bal.base < x.hbarToQty(qtyHbar)) {
    const h = await x.faucetAndDeposit(x.hbarToQty(qtyHbar * 5), x.usdToPrice(qtyHbar * 0.1 * 5));
    console.log(`[sniper] deposited ${hashscanTx(h)}`);
  }
  const start = await x.balances();
  await x.warm();
  markReady("sniper");

  let last = 0;
  const stopAt = Date.now() + RUN_SECONDS * 1000;
  const shots: { batch: bigint; index: bigint; isBuy: boolean; price: bigint }[] = [];
  while (Date.now() < stopAt) {
    try {
      const r = await fetch(`${venue.oracle}/tick`, { signal: AbortSignal.timeout(1000) });
      const fair = ((await r.json()) as any).fairUsd as number;
      if (last > 0) {
        const moveBps = ((fair - last) / last) * 1e4;
        if (Math.abs(moveBps) > env.sniperThresholdBps) {
          // lift the stale ask (or hit the stale bid) with a limit just inside the new fair value
          const isBuy = moveBps > 0;
          const price = x.usdToPrice(isBuy ? fair * 0.998 : fair * 1.002);
          const t0 = Date.now();
          // fire first, log after: no reads, a fixed gas budget big enough to book the bell and clear a batch
          const o = await x.placeOrder(isBuy, price, x.hbarToQty(qtyHbar), undefined, undefined, SNIPER_GAS);
          await log.write({ kind: "note", text: `saw ${moveBps.toFixed(0)} bps jump, fired at once; confirmed in ${Date.now() - t0} ms` });
          await log.write({ kind: "place", ref: `${o.batchId}:${o.index}`, isBuy, price, qty: x.hbarToQty(qtyHbar), batch: o.batchId, tx: o.txHash, reactMs: 100 });
          console.log(`[sniper] ${isBuy ? "BUY" : "SELL"} ${qtyHbar} @ ${x.priceToUsd(price).toFixed(6)} in batch ${o.batchId} (${Date.now() - t0} ms to confirm) ${hashscanTx(o.txHash)}`);
          shots.push({ batch: o.batchId, index: o.index, isBuy, price });
        }
      }
      last = fair;
    } catch (e) {
      console.error(`[sniper] ${(e as Error).message.slice(0, 120)}`);
    }
    await sleep(100);
  }

  // what did speed buy?
  for (const s of shots) {
    let r = await x.result(s.batch);
    for (let i = 0; i < 20 && !r.cleared; i++) {
      await sleep(2000);
      r = await x.result(s.batch);
    }
    console.log(`[sniper] batch ${s.batch}: cleared=${r.cleared} at ${x.priceToUsd(r.price).toFixed(6)}, volume ${Number(r.volume) / 1e8}`);
  }
  const end = await x.balances();
  const dBase = Number(end.base - start.base) / 1e8;
  const dQuote = x.priceToUsd(end.quote - start.quote);
  const msg = `sniper result on Slowtime: ${dBase >= 0 ? "+" : ""}${dBase} HBAR, ${dQuote >= 0 ? "+" : ""}$${dQuote.toFixed(4)} after ${shots.length} shot(s)`;
  console.log(`[sniper] ${msg}`);
  await log.write({ kind: "pnl", dBaseHbar: dBase, dQuoteUsd: dQuote, shots: shots.length, text: msg });
}

main()
  .then(() => process.exit(0)) // the Hedera SDK client keeps sockets open
  .catch((e) => {
  console.error(e);
  process.exit(1);
});
