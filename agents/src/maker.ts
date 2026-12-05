/**
 * Maker: an LLM-speed market maker. Quotes a bid and an ask around fair value every batch (orders live
 * one batch on Slowtime). When fair value moves, it needs MAKER_REACTION_MS (default 2 s, the time an
 * LLM takes to read and decide) before it pulls the stale side.
 *
 * On a continuous book that delay is when a sniper picks it off. On Slowtime the cancel lands in the same
 * batch as the sniper's order, and orders in one batch are simultaneous.
 *
 *   MAKER_BATCHES=6 npm run maker
 */
import fs from "node:fs";
import { IS_HEDERA, env, hashscanTx, markReady, readyPath, sleep } from "./config.ts";
import { BatchClock } from "./clock.ts";
import { resolveVenue } from "./ens.ts";
import { Exchange } from "./exchange.ts";
import { tape } from "./tape.ts";

const MAX_BATCHES = Number(process.env.MAKER_BATCHES ?? 6);
// The scenario sets this: keep quoting until this many batches after reacting to news (so a late shock still
// has a fresh market after it), up to MAX_BATCHES + 8 batches in all. 0 = stop after MAX_BATCHES.
const AFTER_REACTION = Number(process.env.MAKER_AFTER_SHOCK_BATCHES ?? 0);

interface Quote {
  batch: bigint;
  index: bigint;
  isBuy: boolean;
  price: bigint;
  live: boolean;
}

async function tick(oracle: string): Promise<number> {
  const r = await fetch(`${oracle}/tick`, { signal: AbortSignal.timeout(3000) });
  return ((await r.json()) as any).fairUsd;
}

const MAKER_GAS = 2_200_000n;
const BLOCK_LAG_S = IS_HEDERA ? 2.5 : 0;
const PRESEND_S = Number(process.env.MAKER_PRESEND_S ?? 0); // off: testnet consensus varied 1-6 s, so pre-sent quotes often landed a batch early

async function main() {
  const venue = await resolveVenue();
  const x = new Exchange("maker", venue.exchange);
  const log = tape("maker");
  console.log(`[maker] ${x.me} on ${venue.exchange} (venue from ${venue.source})`);

  const qty = x.hbarToQty(env.makerQtyHbar);
  const bal = await x.balances();
  if (bal.base < qty * 4n || bal.quote < x.usdToPrice(env.makerQtyHbar * 0.1 * 4)) {
    console.log("[maker] funding from the faucet tokens...");
    const h = await x.faucetAndDeposit(qty * 20n, x.usdToPrice(env.makerQtyHbar * 0.1 * 20));
    console.log(`[maker] deposited ${hashscanTx(h)}`);
  }
  const clock = await BatchClock.of(x);
  const start = await x.balances();

  let quotes: Quote[] = [];
  let quotedFair = 0;
  let batchesQuoted = 0;
  let reacting = false;
  let reactedAt: bigint | null = null;
  const done = (b: bigint) =>
    batchesQuoted >= MAX_BATCHES + (AFTER_REACTION ? 8 : 0) ||
    (batchesQuoted >= MAX_BATCHES && (AFTER_REACTION === 0 || (reactedAt !== null && b > reactedAt + BigInt(AFTER_REACTION))));
  let aimedAt = -1n;

  const place = async (isBuy: boolean, fair: number) => {
    const half = env.makerSpreadBps / 2 / 1e4;
    const price = x.usdToPrice(isBuy ? fair * (1 - half) : fair * (1 + half));
    // quotes go out at the start of a batch, when the bell always needs booking: a fixed budget (bell +
    // clearing the previous batch) skips four reads and gets both sides on the book ~1 s sooner
    const o = await x.placeOrder(isBuy, price, qty, undefined, undefined, x.parallel ? MAKER_GAS : undefined);
    clock.observe(o.blockTimestamp);
    const ref = `${o.batchId}:${o.index}`;
    await log.write({ kind: "place", ref, isBuy, price, qty, batch: o.batchId, tx: o.txHash, fairUsd: fair });
    console.log(`[maker] ${isBuy ? "bid" : "ask"} ${x.priceToUsd(price).toFixed(6)} x ${env.makerQtyHbar} in batch ${o.batchId} ${hashscanTx(o.txHash)}`);
    return { batch: o.batchId, index: o.index, isBuy, price, live: true } as Quote;
  };

  const quoteBoth = async (fair: number) => {
    quotedFair = fair;
    try {
      // native Hedera transactions have no nonce: send both sides at once so they land in one batch
      quotes = x.parallel ? await Promise.all([place(true, fair), place(false, fair)]) : [await place(true, fair), await place(false, fair)];
    } catch (e) {
      console.error(`[maker] quote failed: ${(e as Error).message.slice(0, 160)}`);
      await log.write({ kind: "note", text: `maker quote failed: ${(e as Error).message.slice(0, 120)}` });
    }
    batchesQuoted++;
    if (batchesQuoted === 1) markReady("maker");
    // tell the scenario both sides are on the book in this batch (it times the news shock off this)
    if (quotes.length === 2 && quotes[0].batch === quotes[1].batch) fs.writeFileSync(readyPath("maker-quotes"), String(quotes[0].batch));
  };

  for (;;) {
    let fair: number;
    try {
      fair = await tick(venue.oracle);
    } catch {
      await sleep(500);
      continue;
    }
    const b = BigInt(clock.batch());
    const current = quotes.length > 0 && quotes[0].batch === b;
    // Hedera takes 1.7-5 s to consensus. Sending the next batch's quotes PRESEND_S before it opens lands
    // them early in that batch (an order counts in the batch its consensus time falls in).
    // `aimedAt` is the batch the last quotes were sent for, wherever they landed: never quote twice for
    // one batch (fast consensus can land pre-sent quotes in the current batch instead).
    const presend = x.parallel && clock.left() < PRESEND_S && aimedAt < b + 1n;

    if (presend && !reacting) {
      if (done(b)) break;
      aimedAt = b + 1n;
      await quoteBoth(fair);
    } else if (!current && !reacting && aimedAt < b) {
      if (done(b)) break;
      // block.timestamp is the block start, up to ~2 s behind consensus: right after a batch opens the
      // contract may still see the previous batch, so wait BLOCK_LAG_S before quoting
      if (clock.left() > 3 && clock.into() > BLOCK_LAG_S) {
        aimedAt = b;
        await quoteBoth(fair);
      }
    } else if (current && !reacting && Math.abs(fair - quotedFair) / quotedFair > env.sniperThresholdBps / 2 / 1e4) {
      reacting = true;
      reactedAt = b;
      const moveBps = ((fair - quotedFair) / quotedFair) * 1e4;
      console.log(`[maker] fair moved ${moveBps.toFixed(0)} bps; thinking for ${env.makerReactionMs} ms...`);
      await sleep(env.makerReactionMs);
      // the stale side is the one a sniper would hit: the ask if fair rose, the bid if it fell
      const stale = quotes.find((q) => q.live && q.isBuy === moveBps < 0);
      if (stale && BigInt(clock.batch()) === stale.batch) {
        try {
          const h = await x.cancelOrder(stale.batch, stale.index);
          stale.live = false;
          await log.write({ kind: "cancel", ref: `${stale.batch}:${stale.index}`, tx: h });
          console.log(`[maker] pulled stale ${stale.isBuy ? "bid" : "ask"} ${hashscanTx(h)}`);
        } catch (e) {
          console.log(`[maker] cancel missed the batch: ${(e as Error).message.slice(0, 80)}`);
        }
      }
      // re-quote around the new fair in the same batch if there is time, else the next batch does it
      if (clock.left() > 3) {
        const other = quotes.find((q) => q.live && q.isBuy !== moveBps < 0);
        if (other) {
          try {
            const h = await x.cancelOrder(other.batch, other.index);
            other.live = false;
            await log.write({ kind: "cancel", ref: `${other.batch}:${other.index}`, tx: h });
          } catch {}
        }
        if (clock.left() > 3) await quoteBoth(fair).then(() => batchesQuoted--);
      }
      quotedFair = fair; // reacted to this move: do not react to it again if there was no time to re-quote
      reacting = false;
    }
    await sleep(250);
  }
  // free balances exclude what the last quotes lock: wait for their batch to clear before measuring
  const lastBatch = quotes.reduce((m, q) => (q.batch > m ? q.batch : m), 0n);
  for (let i = 0; i < 15 && lastBatch > 0n && !(await x.result(lastBatch)).cleared; i++) await sleep(2000);
  const bal2 = await x.balances();
  console.log(`[maker] done after ${batchesQuoted} batches. free: ${Number(bal2.base) / 1e8} sHBAR, $${x.priceToUsd(bal2.quote).toFixed(2)} sUSD`);
  // P&L marked to the last fair value (quotes rest one batch only, so nothing is left on the book)
  const dBase = Number(bal2.base - start.base) / 1e8;
  const dQuote = x.priceToUsd(bal2.quote - start.quote);
  const markedUsd = dQuote + dBase * quotedFair;
  const sign = (n: number) => (n >= 0 ? "+" : "-");
  const text = `maker result: ${sign(dBase)}${Math.abs(dBase)} HBAR, ${sign(dQuote)}$${Math.abs(dQuote).toFixed(4)}; marked to fair ${sign(markedUsd)}$${Math.abs(markedUsd).toFixed(4)}`;
  console.log(`[maker] ${text}`);
  await log.write({ kind: "pnl", dBaseHbar: dBase, dQuoteUsd: dQuote, markedUsd: +markedUsd.toFixed(4), batches: batchesQuoted, text });
}

main()
  .then(() => process.exit(0)) // the Hedera SDK client keeps sockets open
  .catch((e) => {
  console.error(e);
  process.exit(1);
});
