/**
 * The Tape: every order, cancel, fill, decision and cost goes to one HCS topic, so anyone can replay the
 * market from the mirror node and recompute the latency tax. Off Hedera it appends to a local JSONL file.
 *
 *   import { tape } from "./tape.ts"; await tape("maker").write({ kind: "place", ... })
 *   npm run tape   → mirrors the contract's Fill / BatchCleared / Tick events to the topic
 */
import fs from "node:fs";
import path from "node:path";
import { Contract, JsonRpcProvider } from "ethers";
import { EXCHANGE_ABI, IS_HEDERA, RPC_URL, ROOT, deployment, env, hashscanTopic, sleep, type Role } from "./config.ts";
import { createTopic, submitMessage } from "./hedera.ts";

export const LOCAL_TAPE = path.join(ROOT, "agents", ".tape", "local.jsonl");
const MAX_BYTES = 1000; // one HCS chunk (1024 bytes): the mirror node then needs no reassembly

export type TapeKind =
  | "place" | "cancel" | "fill" | "batch" | "tick" | "decision" | "guardrail" | "approval" | "held" | "shock" | "cost" | "pnl" | "note";

export interface TapeMsg {
  kind: TapeKind;
  [k: string]: unknown;
}

function compact(agent: string, msg: TapeMsg): string {
  const body: Record<string, unknown> = { v: 1, agent, sentAt: Date.now(), ...msg };
  let s = JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  if (Buffer.byteLength(s) > MAX_BYTES && typeof body.reason === "string") {
    const over = Buffer.byteLength(s) - MAX_BYTES + 3;
    body.reason = (body.reason as string).slice(0, Math.max(0, (body.reason as string).length - over)) + "...";
    s = JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  }
  return s;
}

export function topicId(): string {
  return process.env.TAPE_TOPIC_ID || env.tapeTopic;
}

export function tape(agent: Role | "oracle") {
  const role: Role = agent === "oracle" ? "operator" : agent;
  return {
    async write(msg: TapeMsg): Promise<string | null> {
      const line = compact(agent, msg);
      if (!IS_HEDERA || !topicId()) {
        fs.mkdirSync(path.dirname(LOCAL_TAPE), { recursive: true });
        fs.appendFileSync(LOCAL_TAPE, JSON.stringify({ consensusAt: Date.now(), msg: JSON.parse(line) }) + "\n");
        return null;
      }
      try {
        return await submitMessage(role, topicId(), line);
      } catch (e) {
        console.error(`[tape] ${agent} submit failed: ${(e as Error).message}`);
        return null;
      }
    },
  };
}

// ---------------------------------------------------------------- mirror the contract's own events
async function main() {
  if (IS_HEDERA && !topicId()) {
    const id = await createTopic("Slowtime Tape: orders, fills, decisions");
    console.log(`created Tape topic ${id} → add TAPE_TOPIC_ID=${id} to .env\n${hashscanTopic(id)}`);
    process.env.TAPE_TOPIC_ID = id;
  }
  const dep = deployment();
  const provider = new JsonRpcProvider(RPC_URL, undefined, { batchMaxCount: 1, cacheTimeout: -1 });
  const ex = new Contract(dep.exchange, EXCHANGE_ABI, provider);
  const w = tape("operator");
  let from = -1;
  for (let i = 0; from < 0; i++) {
    try {
      from = (await provider.getBlockNumber()) - 1;
    } catch (err) {
      if (i >= 10) throw err;
      console.error(`[tape] relay: ${(err as Error).message.slice(0, 80)}; retrying`);
      await sleep(2000);
    }
  }
  console.log(`[tape] mirroring ${dep.exchange} from block ${from} to ${topicId() || LOCAL_TAPE}`);
  for (;;) {
    try {
      const to = await provider.getBlockNumber();
      if (to >= from) {
        const logs = await provider.getLogs({ address: dep.exchange, fromBlock: from, toBlock: to });
        for (const l of logs) {
          const e = ex.interface.parseLog(l);
          if (!e) continue;
          const a = e.args;
          if (e.name === "Fill")
            await w.write({ kind: "fill", batch: a.batchId, index: a.index, trader: a.trader, isBuy: a.isBuy, qty: a.filled, price: a.price, tx: l.transactionHash });
          else if (e.name === "BatchCleared")
            await w.write({ kind: "batch", batch: a.batchId, price: a.price, volume: a.volume, orders: a.orders, tx: l.transactionHash });
          else if (e.name === "Ticked")
            await w.write({ kind: "tick", at: a.atSecond, cleared: a.batchesCleared, caller: a.caller, tx: l.transactionHash });
          else if (e.name === "TickScheduleFailed") await w.write({ kind: "note", text: `bell booking failed for ${a.forSecond}`, tx: l.transactionHash });
          console.log(`[tape] ${e.name} ${l.transactionHash}`);
        }
        from = to + 1;
      }
    } catch (err) {
      console.error(`[tape] ${(err as Error).message}`);
    }
    await sleep(2000);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main();
