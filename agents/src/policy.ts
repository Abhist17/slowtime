/**
 * The Thinker's risk policy and the guardrail that enforces it.
 *
 * The policy is published: sha256(canonical JSON) goes in the ENS text record `slowtime-policy` of the
 * Thinker's name, and every Tape entry the Thinker writes carries the same hash. Anyone can check that
 * each order on the Tape obeys the published limits (replay.ts does).
 *
 * Claude proposes; this code disposes. A proposal that breaks a rule is rejected and logged, never sent.
 */
import { createHash } from "node:crypto";

export const POLICY = {
  name: "slowtime-thinker-policy",
  version: 1,
  maxQtyHbar: 5_000, // per order
  maxNotionalUsd: 250, // per order
  maxSlippageBps: 60, // limit may be at most this far through fair value (buy above / sell below)
  approvalAboveUsd: 100, // a human approves anything larger
  maxDataSpendHbarPerHour: 2, // x402 spend cap
  minConfidence: 0.55, // below this, the Thinker must skip
} as const;
export type Policy = typeof POLICY;

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as any)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v);
}

export function policyHash(p: object = POLICY): string {
  return "0x" + createHash("sha256").update(canonical(p)).digest("hex");
}

export interface Proposal {
  action: "buy" | "sell" | "skip";
  venue: "slowtime" | "saucerswap" | "none";
  qtyHbar: number;
  limitUsd: number;
  confidence: number;
  reason: string;
}

export interface GuardContext {
  fairUsd: number;
  freeQuoteUsd: number;
  freeBaseHbar: number;
  dataSpentHbarLastHour: number;
}

export interface Verdict {
  ok: boolean;
  violations: string[];
  needsApproval: boolean;
  notionalUsd: number;
}

export function checkProposal(p: Proposal, c: GuardContext, policy: Policy = POLICY): Verdict {
  const v: string[] = [];
  if (p.action === "skip") return { ok: true, violations: [], needsApproval: false, notionalUsd: 0 };
  const notional = p.qtyHbar * p.limitUsd;
  if (!(p.qtyHbar > 0) || !(p.limitUsd > 0)) v.push("quantity and limit must be positive");
  if (p.qtyHbar > policy.maxQtyHbar) v.push(`qty ${p.qtyHbar} HBAR > max ${policy.maxQtyHbar}`);
  if (notional > policy.maxNotionalUsd) v.push(`notional $${notional.toFixed(2)} > max $${policy.maxNotionalUsd}`);
  const throughBps = ((p.action === "buy" ? p.limitUsd - c.fairUsd : c.fairUsd - p.limitUsd) / c.fairUsd) * 1e4;
  if (throughBps > policy.maxSlippageBps)
    v.push(`limit $${p.limitUsd} is ${throughBps.toFixed(0)} bps through fair $${c.fairUsd.toFixed(6)} (max ${policy.maxSlippageBps})`);
  if (p.confidence < policy.minConfidence) v.push(`confidence ${p.confidence} < ${policy.minConfidence}`);
  if (p.action === "buy" && notional * 1.001 > c.freeQuoteUsd) v.push(`needs $${notional.toFixed(2)}, has $${c.freeQuoteUsd.toFixed(2)}`);
  if (p.action === "sell" && p.qtyHbar > c.freeBaseHbar) v.push(`needs ${p.qtyHbar} HBAR, has ${c.freeBaseHbar}`);
  if (c.dataSpentHbarLastHour > policy.maxDataSpendHbarPerHour) v.push(`data spend ${c.dataSpentHbarLastHour} HBAR/h over cap`);
  return { ok: v.length === 0, violations: v, needsApproval: v.length === 0 && notional > policy.approvalAboveUsd, notionalUsd: notional };
}

/** A Thinker Tape entry, as replay reads it (place: price in quote micro-units, qty in base units). */
export interface TapeEntry {
  agent?: string;
  kind: string;
  ref?: string;
  price?: string | number;
  qty?: string | number;
  approved?: boolean;
}

/**
 * Audit from the Tape alone: every Thinker order within the published size and notional caps, and every
 * order above the approval threshold preceded by a human approval (since the previous order).
 */
export function auditOrders(entries: TapeEntry[], baseUnit: number, policy: Policy = POLICY) {
  const issues: { ref: string; issue: string }[] = [];
  let approved = false;
  let orders = 0;
  for (const m of entries) {
    if (m.agent !== "thinker") continue;
    if (m.kind === "approval") approved = m.approved === true;
    if (m.kind !== "place") continue;
    orders++;
    const ref = m.ref ?? "?";
    const qty = Number(m.qty) / baseUnit;
    const notional = qty * (Number(m.price) / 1e6);
    if (qty > policy.maxQtyHbar) issues.push({ ref, issue: `qty ${qty} > ${policy.maxQtyHbar}` });
    if (notional > policy.maxNotionalUsd) issues.push({ ref, issue: `notional $${notional.toFixed(2)} > $${policy.maxNotionalUsd}` });
    if (notional > policy.approvalAboveUsd && !approved) issues.push({ ref, issue: `$${notional.toFixed(2)} without a human approval on the Tape` });
    approved = false;
  }
  return { orders, within: orders - new Set(issues.map((i) => i.ref)).size, issues: issues.map((i) => `${i.ref}: ${i.issue}`) };
}
