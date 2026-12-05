/**
 * Trade on Slowtime from any agent: the open venue.
 *
 * Bring a Hedera testnet ECDSA account (portal.hedera.com gives one with HBAR) and put its hex key in
 * .env as GUEST_EVM_PRIVATE_KEY. Everything else is discovered: the venue through ENS (slowtime.eth), the
 * batch clock from the contract. Orders go to the Tape like everyone else's, so the replay counts them.
 *
 *   npm run join -- info                     venue, open batch, time left, the book, your balances
 *   npm run join -- fund [hbar] [usd]        faucet test tokens and deposit (default 5000 sHBAR, $500 sUSD)
 *   npm run join -- buy <hbar> <limitUsd>    one limit order for the open batch, then wait for the bell
 *   npm run join -- sell <hbar> <limitUsd>
 *   npm run join -- cancel <batch> <index>   only while that batch is open
 *   npm run join -- withdraw                 everything free back to your wallet
 *
 * Programmatic use: import { Exchange } from "./exchange.ts" and new Exchange("guest", venue.exchange).
 */
import { hashscanTx, sleep } from "./config.ts";
import { BatchClock } from "./clock.ts";
import { resolveVenue } from "./ens.ts";
import { Exchange } from "./exchange.ts";
import { tape } from "./tape.ts";

const [cmd = "info", a1, a2] = process.argv.slice(2);

async function main() {
  const venue = await resolveVenue();
  const x = new Exchange("guest", venue.exchange);
  const clock = await BatchClock.of(x);
  const log = tape("guest");
  const usd = (p: bigint) => `$${x.priceToUsd(p).toFixed(6)}`;
  const showBalances = async () => {
    const b = await x.balances();
    console.log(`free: ${Number(b.base) / 1e8} sHBAR, $${x.priceToUsd(b.quote).toFixed(2)} sUSD`);
  };

  switch (cmd) {
    case "info": {
      const b = BigInt(clock.batch());
      const [book, prev, prevOrders] = await Promise.all([x.ordersIn(b), x.result(b - 1n), x.ordersIn(b - 1n)]);
      console.log(`venue ${venue.exchange} (${venue.source}); you are ${x.me}`);
      console.log(`batch #${b}, ${clock.batchSeconds} s long, closes in ${clock.left().toFixed(1)} s; the bell clears it 3 s later`);
      console.log(`previous batch #${b - 1n}: ${prevOrders.length === 0 ? "no orders" : prev.cleared ? (prev.volume > 0n ? `${Number(prev.volume) / 1e8} HBAR at ${usd(prev.price)}` : "no cross") : "waiting for the bell"}`);
      for (const o of book) console.log(`  #${o.index} ${o.isBuy ? "BUY " : "SELL"} ${Number(o.qty) / 1e8} @ ${usd(o.price)}${o.cancelled ? " (cancelled)" : ""}`);
      if (book.length === 0) console.log("  (no orders yet in this batch)");
      await showBalances();
      break;
    }
    case "fund": {
      const hbar = Number(a1 ?? 5000);
      const dollars = Number(a2 ?? 500);
      const h = await x.faucetAndDeposit(x.hbarToQty(hbar), x.usdToPrice(dollars));
      console.log(`deposited ${hbar} sHBAR and $${dollars} sUSD ${hashscanTx(h)}`);
      await showBalances();
      break;
    }
    case "buy":
    case "sell": {
      const qty = Number(a1);
      const limit = Number(a2);
      if (!(qty > 0) || !(limit > 0)) throw new Error(`usage: npm run join -- ${cmd} <hbar> <limitUsd>`);
      const isBuy = cmd === "buy";
      const price = x.usdToPrice(limit);
      const o = await x.placeOrder(isBuy, price, x.hbarToQty(qty), BigInt(clock.batch()), clock.left());
      console.log(`${cmd} ${qty} HBAR @ $${limit} → batch #${o.batchId}, order #${o.index} ${hashscanTx(o.txHash)}`);
      await log.write({ kind: "place", ref: `${o.batchId}:${o.index}`, isBuy, price, qty: x.hbarToQty(qty), batch: o.batchId, tx: o.txHash, guest: x.me });
      let r = await x.result(o.batchId);
      for (let i = 0; i < 30 && !r.cleared; i++) {
        await sleep(2000);
        r = await x.result(o.batchId);
      }
      console.log(r.cleared ? `batch #${o.batchId} cleared: ${r.volume > 0n ? `${Number(r.volume) / 1e8} HBAR at ${usd(r.price)}` : "no cross, no trade"}` : "not cleared yet: check later with info");
      await showBalances();
      break;
    }
    case "cancel": {
      const h = await x.cancelOrder(BigInt(a1), BigInt(a2));
      await log.write({ kind: "cancel", ref: `${a1}:${a2}`, tx: h, guest: x.me });
      console.log(`cancelled ${a1}:${a2} ${hashscanTx(h)}`);
      break;
    }
    case "withdraw": {
      const b = await x.balances();
      const h = await x.withdraw(b.base, b.quote);
      console.log(`withdrew ${Number(b.base) / 1e8} sHBAR and $${x.priceToUsd(b.quote).toFixed(2)} sUSD ${hashscanTx(h)}`);
      break;
    }
    default:
      throw new Error(`unknown command ${cmd}: info | fund | buy | sell | cancel | withdraw`);
  }
}

main()
  .then(() => process.exit(0)) // the Hedera SDK client keeps sockets open
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
