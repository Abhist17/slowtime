/**
 * Replay the Tape and measure the latency tax with real data.
 *
 * Reads every message from the HCS topic via the mirror node (or the local JSONL tape), rebuilds the
 * order flow with consensus timestamps, and runs it through packages/clearing:
 *   - continuous: the same orders on a price-time-priority book (what a CLOB would have done)
 *   - slowtime (rule): the same orders through the on-chain batch rule
 *   - slowtime (actual): the fills the contract really made (from the Tape's Fill messages)
 * P&L is marked to fair value after the shock. Also checks every Thinker order carries the policy hash.
 *
 * Writes web/public/latency.json for the dashboard (latency-local.json for local runs).
 */
import fs from "node:fs";
import path from "node:path";
import { pnlByAgent, simulateBatches, simulateClob, type TapeEvent } from "../../packages/clearing/src/index.ts";
import { IS_HEDERA, MIRROR_URL, ROOT, deployment, hashscanTopic } from "./config.ts";
import { POLICY, policyHash } from "./policy.ts";
import { LOCAL_TAPE, topicId } from "./tape.ts";

interface Row {
  consensusMs: number;
  seq: number;
  msg: any;
}

async function readTape(): Promise<Row[]> {
  if (!IS_HEDERA || !topicId()) {
    if (!fs.existsSync(LOCAL_TAPE)) return [];
    return fs
      .readFileSync(LOCAL_TAPE, "utf8")
      .trim()
      .split("\n")
      .map((l, i) => {
        const j = JSON.parse(l);
        return { consensusMs: j.consensusAt, seq: i, msg: j.msg };
      })
      .filter((r) => r.consensusMs >= Number(process.env.REPLAY_FROM ?? 0) * 1000);
  }
  const rows: Row[] = [];
  let url: string | null = `${MIRROR_URL}/api/v1/topics/${topicId()}/messages?limit=100&order=asc`;
  if (process.env.REPLAY_FROM) url += `&timestamp=gte:${process.env.REPLAY_FROM}`;
  while (url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`mirror ${res.status}`);
    const j = (await res.json()) as any;
    for (const m of j.messages) {
      try {
        const [s, ns] = String(m.consensus_timestamp).split(".");
        rows.push({ consensusMs: Number(s) * 1000 + Math.floor(Number(ns) / 1e6), seq: m.sequence_number, msg: JSON.parse(Buffer.from(m.message, "base64").toString()) });
      } catch {}
    }
    url = j.links?.next ? `${MIRROR_URL}${j.links.next}` : null;
  }
  return rows;
}

async function main() {
  const dep = deployment();
  const baseUnit = BigInt(dep.baseUnit);
  const batchMs = dep.batchSeconds * 1000;
  const genesisMs = Number(process.env.GENESIS_S ?? 0) * 1000 || (await genesis()) * 1000;
  const rows = await readTape();
  console.log(`[replay] ${rows.length} Tape messages from ${IS_HEDERA && topicId() ? hashscanTopic(topicId()) : LOCAL_TAPE}`);

  // fair value after the last shock (USD per HBAR → quote units)
  const shock = [...rows].reverse().find((r) => r.msg.kind === "shock");
  const fairUsd: number = shock?.msg.fairUsd ?? Number(process.env.FAIR_USD ?? 0);
  if (!fairUsd) throw new Error("no shock on the Tape and FAIR_USD unset");
  const fair = BigInt(Math.round(fairUsd * 1e6));

  // order flow, time = consensus ms since GENESIS, clamped into the order's real on-chain batch
  const agentOf = new Map<string, string>();
  const events: TapeEvent[] = [];
  for (const r of rows) {
    const m = r.msg;
    if (m.kind !== "place" && m.kind !== "cancel") continue;
    const [b] = String(m.ref).split(":").map(BigInt);
    let t = r.consensusMs - genesisMs;
    const lo = Number(b) * batchMs;
    t = Math.min(Math.max(t, lo), lo + batchMs - 1);
    if (m.kind === "place") {
      agentOf.set(m.ref, m.agent);
      events.push({ t, agent: m.agent, kind: "place", ref: m.ref, isBuy: m.isBuy, price: BigInt(m.price), qty: BigInt(m.qty) });
    } else events.push({ t, agent: m.agent, kind: "cancel", ref: m.ref });
  }

  // Slowtime orders live one batch and agents re-quote each batch. On the continuous book the same
  // agent would replace its quote, so each order expires there at the end of its batch too.
  const clobEvents: TapeEvent[] = [...events];
  for (const e of events) {
    if (e.kind !== "place") continue;
    const b = Math.floor(e.t / batchMs);
    clobEvents.push({ t: (b + 1) * batchMs - 0.5, agent: e.agent, kind: "cancel", ref: e.ref });
  }
  const clob = pnlByAgent(simulateClob(clobEvents), fair, baseUnit);
  const rule = pnlByAgent(simulateBatches(events, batchMs), fair, baseUnit);
  const agents = [...new Set(events.map((e) => e.agent))].sort();
  const tax = agents.map((agent) => ({ agent, clob: clob.get(agent) ?? 0n, batch: rule.get(agent) ?? 0n }));

  // actual on-chain fills, marked to the same fair value
  const actual = new Map<string, bigint>();
  for (const r of rows) {
    const m = r.msg;
    if (m.kind !== "fill") continue;
    const agent = agentOf.get(`${m.batch}:${m.index}`) ?? m.trader;
    const edge = ((fair - BigInt(m.price)) * BigInt(m.qty)) / baseUnit;
    actual.set(agent, (actual.get(agent) ?? 0n) + (m.isBuy ? edge : -edge));
  }

  const usd = (x: bigint) => Number(x) / 1e6;
  const table = tax.map((r) => ({ agent: r.agent, continuousUsd: usd(r.clob), slowtimeRuleUsd: usd(r.batch), slowtimeActualUsd: usd(actual.get(r.agent) ?? 0n) }));
  console.table(table.map((r) => ({ agent: r.agent, continuous: r.continuousUsd.toFixed(4), "slowtime (rule)": r.slowtimeRuleUsd.toFixed(4), "slowtime (on-chain)": r.slowtimeActualUsd.toFixed(4) })));

  // policy audit: every Thinker order and decision must carry the published policy hash
  const hash = policyHash();
  const thinkerMsgs = rows.filter((r) => r.msg.agent === "thinker" && ["place", "decision", "guardrail", "approval"].includes(r.msg.kind));
  const bad = thinkerMsgs.filter((r) => r.msg.policy !== hash);
  console.log(`[replay] policy audit: ${thinkerMsgs.length - bad.length}/${thinkerMsgs.length} Thinker entries carry policy ${hash.slice(0, 14)}...`);

  // limits audit, from the Tape alone: every Thinker order within the published size and notional caps,
  // and every order above the approval threshold preceded by a human approval
  const unit = Number(dep.baseUnit);
  const limitIssues: string[] = [];
  let approvedPending = false;
  let thinkerOrders = 0;
  for (const r of rows) {
    if (r.msg.agent !== "thinker") continue;
    if (r.msg.kind === "approval") approvedPending = r.msg.approved === true;
    if (r.msg.kind !== "place") continue;
    thinkerOrders++;
    const qty = Number(r.msg.qty) / unit;
    const notional = qty * (Number(r.msg.price) / 1e6);
    if (qty > POLICY.maxQtyHbar) limitIssues.push(`${r.msg.ref}: qty ${qty} > ${POLICY.maxQtyHbar}`);
    if (notional > POLICY.maxNotionalUsd) limitIssues.push(`${r.msg.ref}: notional $${notional.toFixed(2)} > $${POLICY.maxNotionalUsd}`);
    if (notional > POLICY.approvalAboveUsd && !approvedPending) limitIssues.push(`${r.msg.ref}: $${notional.toFixed(2)} without a human approval on the Tape`);
    approvedPending = false;
  }
  console.log(
    `[replay] limits audit: ${thinkerOrders - new Set(limitIssues.map((s) => s.split(":")[0])).size}/${thinkerOrders} Thinker orders within the published limits` +
      (limitIssues.length ? `; issues: ${limitIssues.join("; ")}` : ""),
  );

  const out = {
    generatedAt: new Date().toISOString(),
    network: dep.network,
    topic: topicId() || null,
    topicUrl: topicId() ? hashscanTopic(topicId()) : null,
    exchange: dep.exchange,
    fairUsd,
    batchSeconds: dep.batchSeconds,
    events: events.length,
    rows: table,
    policy: { hash, checked: thinkerMsgs.length, mismatched: bad.length, ordersChecked: thinkerOrders, limitIssues },
    decisions: rows.filter((r) => ["decision", "guardrail", "approval", "pnl", "shock"].includes(r.msg.kind)).map((r) => ({ at: r.consensusMs, ...r.msg })),
  };
  // the dashboard shows testnet results; a local run writes beside them instead of over them
  const file = path.join(ROOT, "web", "public", IS_HEDERA ? "latency.json" : "latency-local.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(out, null, 2));
  console.log(`[replay] wrote ${file}`);
}

async function genesis(): Promise<number> {
  const { Exchange } = await import("./exchange.ts");
  const x = new Exchange("operator");
  return Number(await x.ex.GENESIS());
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
