// npm run demo — prints the latency tax for the news-shock scenario.
import { latencyTax, newsShockScenario, simulateBatches, simulateClob } from "./index";

const baseUnit = 10n ** 8n; // sHBAR, 8 decimals
const quoteUnit = 10n ** 6n; // sUSD, 6 decimals
const s = newsShockScenario(baseUnit, quoteUnit);
const usd = (x: bigint) => (Number(x) / Number(quoteUnit)).toFixed(2);
const fmt = (t: { buyer: string; seller: string; price: bigint; qty: bigint; t: number }) =>
  `  t=${(t.t / 1000).toFixed(2)}s  ${t.buyer} buys ${Number(t.qty) / Number(baseUnit)} from ${t.seller} @ ${usd(t.price)}`;

console.log("Fair value after the news:", usd(s.fairAfter), "\n");
console.log("Continuous book (price-time priority):");
simulateClob(s.events).forEach((t) => console.log(fmt(t)));
console.log(`\nSlowtime (${s.batchMs / 1000}s batches, one price per batch):`);
simulateBatches(s.events, s.batchMs).forEach((t) => console.log(fmt(t)));
console.log("\nP&L marked to fair value (USD):");
console.table(
  latencyTax(s.events, s.batchMs, s.fairAfter, baseUnit).map((r) => ({
    agent: r.agent,
    continuous: usd(r.clob),
    slowtime: usd(r.batch),
    "slowtime minus continuous": usd(r.tax),
  })),
);
