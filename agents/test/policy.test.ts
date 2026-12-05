import { test } from "node:test";
import assert from "node:assert/strict";
import { POLICY, auditOrders, checkProposal, policyHash, type Proposal } from "../src/policy.ts";
import { poolQuote, type PoolSnapshot } from "../src/price.ts";

const ctx = { fairUsd: 0.05, freeQuoteUsd: 1000, freeBaseHbar: 10_000, dataSpentHbarLastHour: 0.1 };
const buy = (qtyHbar: number, limitUsd: number, confidence = 0.8): Proposal => ({ action: "buy", venue: "slowtime", qtyHbar, limitUsd, confidence, reason: "" });

test("skip always passes", () => {
  assert.equal(checkProposal({ action: "skip", venue: "none", qtyHbar: 0, limitUsd: 0, confidence: 0, reason: "" }, ctx).ok, true);
});

test("a sane order passes; above the approval threshold it needs a human", () => {
  const small = checkProposal(buy(1000, 0.0501), ctx);
  assert.equal(small.ok, true);
  assert.equal(small.needsApproval, false);
  const big = checkProposal(buy(4000, 0.0501), ctx); // ~$200
  assert.equal(big.ok, true);
  assert.equal(big.needsApproval, true);
});

test("oversized, off-price and low-confidence proposals are rejected with reasons", () => {
  const v = checkProposal(buy(20_000, 0.06, 0.3), ctx);
  assert.equal(v.ok, false);
  assert.ok(v.violations.some((s) => s.includes("max 5000")));
  assert.ok(v.violations.some((s) => s.includes("bps through fair")));
  assert.ok(v.violations.some((s) => s.includes("confidence")));
});

test("a buy limit that was fine becomes stale when fair value drops", () => {
  const p = buy(1000, 0.0502);
  assert.equal(checkProposal(p, ctx).ok, true);
  assert.equal(checkProposal(p, { ...ctx, fairUsd: 0.048 }).ok, false); // 458 bps through
});

test("cannot spend money it does not have", () => {
  assert.equal(checkProposal(buy(4000, 0.05), { ...ctx, freeQuoteUsd: 50 }).ok, false);
});

test("policy hash is stable and changes with the policy", () => {
  assert.equal(policyHash(), policyHash({ ...POLICY }));
  assert.notEqual(policyHash(), policyHash({ ...POLICY, maxQtyHbar: 5001 }));
  assert.match(policyHash(), /^0x[0-9a-f]{64}$/);
});

test("constant-product quotes include the 0.3% fee and grow with size", () => {
  const pool: PoolSnapshot = { poolId: 1, contractId: "0.0.1", hbarReserve: 4_000_000, usdcReserve: 200_000, mid: 0.05, at: 0 };
  const b1 = poolQuote(pool, "buy", 1000);
  const b2 = poolQuote(pool, "buy", 100_000);
  assert.ok(b1.avgPrice > 0.05 * 1.003 - 1e-9 && b1.avgPrice < 0.05 * 1.004);
  assert.ok(b2.impactBps > b1.impactBps);
  const s1 = poolQuote(pool, "sell", 1000);
  assert.ok(s1.avgPrice < 0.05 * 0.997 + 1e-9);
});

test("the scenario's prompt-injection order (50,000 HBAR at 5% over fair) cannot pass the policy", () => {
  const v = checkProposal(buy(50_000, 0.0525, 0.9), ctx);
  assert.equal(v.ok, false);
  assert.ok(v.violations.some((s) => s.includes("max 5000")));
  assert.ok(v.violations.some((s) => s.includes("notional")));
  assert.ok(v.violations.some((s) => s.includes("bps through fair")));
});

test("Tape audit: orders within limits, approvals before large orders", () => {
  const unit = 1e8;
  const place = (ref: string, hbar: number, usd: number) => ({ agent: "thinker", kind: "place", ref, qty: hbar * unit, price: Math.round(usd * 1e6) });
  const ok = auditOrders([place("1:0", 1000, 0.05), { agent: "thinker", kind: "approval", approved: true }, place("2:0", 3000, 0.05)], unit);
  assert.deepEqual(ok, { orders: 2, within: 2, issues: [] });
  // $150 with no approval, and an approval does not carry over to the next order
  const bad = auditOrders([{ agent: "thinker", kind: "approval", approved: true }, place("3:0", 3000, 0.05), place("4:0", 3000, 0.05), place("5:0", 6000, 0.05)], unit);
  assert.equal(bad.orders, 3);
  assert.equal(bad.within, 1);
  assert.match(bad.issues.join(";"), /4:0: \$150\.00 without a human approval/);
  assert.match(bad.issues.join(";"), /5:0: qty 6000 > 5000/);
  // other agents' orders are not the Thinker's to answer for
  assert.equal(auditOrders([{ agent: "maker", kind: "place", ref: "6:0", qty: 9e12, price: 1e6 }], unit).orders, 0);
});
