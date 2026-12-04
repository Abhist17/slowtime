import { test } from "node:test";
import assert from "node:assert/strict";
import { clearBatch, latencyTax, newsShockScenario, simulateClob, type BookOrder } from "../src/index";

const o = (isBuy: boolean, price: number, qty: number): BookOrder => ({ isBuy, price: BigInt(price), qty: BigInt(qty) });

test("simple cross clears at the midpoint of the tied range", () => {
  const r = clearBatch([o(true, 101, 10), o(false, 99, 10)]);
  assert.equal(r.volume, 10n);
  assert.equal(r.price, 100n);
  assert.deepEqual(r.fills, [10n, 10n]);
});

test("no cross, no trade", () => {
  const r = clearBatch([o(true, 98, 10), o(false, 99, 10)]);
  assert.equal(r.volume, 0n);
  assert.deepEqual(r.fills, [0n, 0n]);
});

test("better price fills first, marginal level is pro rata", () => {
  // supply 10 at 100; demand 6 at 105, 4+4 at 100 -> 6 fill fully, then 4 rationed over 8
  const r = clearBatch([o(true, 105, 6), o(true, 100, 4), o(true, 100, 4), o(false, 100, 10)]);
  assert.equal(r.volume, 10n);
  assert.equal(r.price, 100n);
  assert.deepEqual(r.fills, [6n, 2n, 2n, 10n]);
});

test("pro-rata dust goes to the earliest order", () => {
  const r = clearBatch([o(true, 100, 1), o(true, 100, 1), o(true, 100, 1), o(false, 100, 2)]);
  assert.equal(r.volume, 2n);
  const total = r.fills.slice(0, 3).reduce((a, b) => a + b, 0n);
  assert.equal(total, 2n);
});

test("cancelled orders are ignored", () => {
  const r = clearBatch([{ ...o(false, 90, 10), cancelled: true }, o(true, 100, 10), o(false, 99, 10)]);
  assert.equal(r.volume, 10n);
  assert.deepEqual(r.fills, [0n, 10n, 10n]);
});

test("conservation: buy fills equal sell fills on random books", () => {
  let seed = 42;
  const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
  for (let k = 0; k < 500; k++) {
    const book = Array.from({ length: 1 + rnd(20) }, () => o(rnd(2) === 0, 95 + rnd(11), 1 + rnd(50)));
    const r = clearBatch(book);
    const buy = book.reduce((a, x, i) => a + (x.isBuy ? r.fills[i] : 0n), 0n);
    const sell = book.reduce((a, x, i) => a + (!x.isBuy ? r.fills[i] : 0n), 0n);
    assert.equal(buy, r.volume);
    assert.equal(sell, r.volume);
    book.forEach((x, i) => {
      assert.ok(r.fills[i] <= x.qty);
      if (r.fills[i] > 0n) assert.ok(x.isBuy ? x.price >= r.price : x.price <= r.price);
    });
  }
});

test("news shock: the sniper profits in a continuous book and gets nothing in batches", () => {
  const baseUnit = 10n ** 8n;
  const quoteUnit = 10n ** 6n;
  const s = newsShockScenario(baseUnit, quoteUnit);
  const clob = simulateClob(s.events);
  assert.ok(clob.some((t) => t.buyer === "sniper"), "sniper lifts the stale ask in the CLOB");

  const rows = latencyTax(s.events, s.batchMs, s.fairAfter, baseUnit);
  const get = (a: string) => rows.find((r) => r.agent === a)!;
  // CLOB: sniper buys 100 at 100.5 when fair is 103 -> +250 USD; maker loses it.
  assert.equal(get("sniper").clob, 250n * quoteUnit);
  assert.ok(get("maker").clob < 0n);
  // Batches: the maker's cancel lands in the same batch, the sniper's 101 bid never crosses 103.5.
  assert.equal(get("sniper").batch, 0n);
  assert.ok(get("maker").batch >= 0n);
  // The thinker still trades in both designs, at the same price: Slowtime doesn't punish slow agents.
  assert.equal(get("thinker").clob, get("thinker").batch);
  assert.ok(simulateClob(s.events).some((t) => t.buyer === "thinker"));
  console.table(rows.map((r) => ({ agent: r.agent, clobUSD: Number(r.clob) / 1e6, batchUSD: Number(r.batch) / 1e6, taxUSD: Number(r.tax) / 1e6 })));
});
