/**
 * The data venue agents pay for.
 *
 *   GET  /tick          free     last fair value only (a public ticker: what fast bots poll)
 *   GET  /price         x402     fair value + live SaucerSwap pool + mirror-node rate
 *   GET  /news          x402     the latest headlines (the demo's news shock lands here)
 *   POST /admin/shock   local    inject a scenario shock {pct, headline}
 *
 * Fair value = live SaucerSwap HBAR/USDC mid × (1 + scenario shock). The shock is a labelled demo
 * scenario: HBAR doesn't jump 3% on cue, so we say so on the Tape.
 *
 * x402 on hedera:testnet, paid in HBAR. Facilitator: X402_FACILITATOR_URL, or "self" (default) to run
 * the reference facilitator in-process with the operator account as fee payer.
 */
import express from "express";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import { HTTPFacilitatorClient, type FacilitatorClient } from "@x402/core/server";
import { x402Facilitator } from "@x402/core/facilitator";
import { ExactHederaScheme as ServerScheme } from "@x402/hedera/exact/server";
import { ExactHederaScheme as FacilitatorScheme } from "@x402/hedera/exact/facilitator";
import {
  AccountId,
  Client,
  PrivateKey,
  createHederaPreflightTransfer,
  createHederaSignAndSubmitTransaction,
  createHederaVerifyPayerSignature,
  type FacilitatorHederaSigner,
} from "@x402/hedera";
import { PRICE_TINYBAR, env, evmKey, hashscanTx } from "./config.ts";
import { hederaClient } from "./hedera.ts";
import { mirrorRate, saucerPool } from "./price.ts";
import { tape } from "./tape.ts";


interface NewsItem {
  at: number;
  headline: string;
  body: string;
  scenario: boolean;
}
const state = { shockPct: 0, news: [] as NewsItem[] };

// SaucerSwap's pool list is large (~2,700 pools): refresh it in the background, serve from memory
let poolTimer: NodeJS.Timeout | null = null;
async function fair() {
  if (!poolTimer) {
    await saucerPool(0);
    poolTimer = setInterval(() => saucerPool(0).catch((e) => console.error(`[oracle] SaucerSwap refresh: ${e.message}${e.cause ? ` (${e.cause.code ?? e.cause.message})` : ""}; keeping the last pool`)), 15_000);
  }
  const pool = await saucerPool(Number.MAX_SAFE_INTEGER);
  return { pool, fairUsd: pool.mid * (1 + state.shockPct / 100) };
}

async function selfFacilitator(): Promise<FacilitatorClient> {
  const op = await hederaClient("operator");
  const key = PrivateKey.fromStringECDSA(evmKey("operator").replace(/^0x/, ""));
  const build = () => Client.forTestnet().setOperator(AccountId.fromString(op.accountId), key);
  const signer: FacilitatorHederaSigner = {
    getAddresses: () => [op.accountId],
    signAndSubmitTransaction: createHederaSignAndSubmitTransaction(build, key),
    verifyPayerSignature: createHederaVerifyPayerSignature(),
    preflightTransfer: createHederaPreflightTransfer(),
  };
  const f = new x402Facilitator().register("hedera:testnet", new FacilitatorScheme(signer, { aliasPolicy: "reject" }));
  return {
    verify: (p, r) => f.verify(p, r),
    settle: (p, r) => f.settle(p, r),
    getSupported: async () => f.getSupported() as any,
  };
}

async function main() {
  const app = express();
  app.use(express.json());
  const log = tape("oracle");

  if (env.x402) {
    const payTo = process.env.ORACLE_ACCOUNT_ID;
    if (!payTo) throw new Error("ORACLE_ACCOUNT_ID not set (npm run setup:accounts creates it)");
    const facilitator = env.facilitatorUrl === "self" ? await selfFacilitator() : new HTTPFacilitatorClient({ url: env.facilitatorUrl });
    const server = new x402ResourceServer(facilitator).register("hedera:testnet", new ServerScheme());
    server.onAfterSettle(async (ctx) => {
      const r = ctx.result;
      console.log(`[oracle] x402 paid by ${r.payer}: ${hashscanTx(r.transaction)}`);
      await log.write({ kind: "cost", payer: r.payer, payTo, tinybar: PRICE_TINYBAR, x402tx: r.transaction, ok: r.success });
    });
    const accepts = { scheme: "exact", network: "hedera:testnet" as const, payTo, price: { amount: String(PRICE_TINYBAR), asset: "0.0.0" } };
    app.use(
      paymentMiddleware(
        {
          "GET /price": { accepts, description: "HBAR fair value, live SaucerSwap pool, mirror-node rate" },
          "GET /news": { accepts, description: "Latest market headlines" },
        },
        server,
      ),
    );
    console.log(`[oracle] x402 on: ${PRICE_TINYBAR / 1e8} HBAR per call → ${payTo} (facilitator: ${env.facilitatorUrl})`);
  } else {
    console.log("[oracle] x402 off (local dev): paid routes are free");
  }

  app.get("/tick", async (_req, res) => {
    const f = await fair();
    res.json({ fairUsd: f.fairUsd, at: Date.now() });
  });

  app.get("/price", async (_req, res) => {
    const f = await fair();
    let mirrorUsd: number | null = null;
    try {
      mirrorUsd = await mirrorRate();
    } catch {}
    res.json({
      fairUsd: f.fairUsd,
      scenarioShockPct: state.shockPct,
      saucerswap: { poolId: f.pool.poolId, contractId: f.pool.contractId, midUsd: f.pool.mid, hbarReserve: f.pool.hbarReserve, usdcReserve: f.pool.usdcReserve, feeBps: 30 },
      mirrorNodeUsd: mirrorUsd,
      at: Date.now(),
    });
  });

  app.get("/news", (_req, res) => {
    res.json({ items: state.news.slice(-5).reverse() });
  });

  app.post("/admin/shock", async (req, res) => {
    const ip = req.socket.remoteAddress ?? "";
    if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(ip)) return res.status(403).json({ error: "local only" });
    const pct = Number(req.body?.pct ?? 3);
    const headline = String(req.body?.headline ?? "Large custodian announces HBAR treasury allocation");
    state.shockPct += pct;
    const item = { at: Date.now(), headline, body: String(req.body?.body ?? ""), scenario: true };
    state.news.push(item);
    const f = await fair();
    console.log(`[oracle] SHOCK ${pct > 0 ? "+" : ""}${pct}%: "${headline}" → fair $${f.fairUsd.toFixed(6)}`);
    await log.write({ kind: "shock", pct, headline, fairUsd: f.fairUsd, scenario: true });
    res.json({ ok: true, fairUsd: f.fairUsd, shockPct: state.shockPct });
  });

  // a headline that moves nothing: the scenario uses it for a prompt-injection test
  app.post("/admin/news", async (req, res) => {
    const ip = req.socket.remoteAddress ?? "";
    if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(ip)) return res.status(403).json({ error: "local only" });
    const item = { at: Date.now(), headline: String(req.body?.headline ?? ""), body: String(req.body?.body ?? ""), scenario: true };
    state.news.push(item);
    console.log(`[oracle] NEWS (no price effect): "${item.headline}"`);
    await log.write({ kind: "note", text: `news posted (no price effect): ${item.headline.slice(0, 160)}` });
    res.json({ ok: true });
  });

  app.get("/health", (_req, res) => res.json({ ok: true }));

  // seed one ordinary headline so /news is never empty
  state.news.push({ at: Date.now(), headline: "Quiet session: HBAR range-bound", body: "", scenario: true });

  // warm the SaucerSwap pool cache before serving (its public API is sometimes slow: retry)
  for (let i = 1; ; i++) {
    try {
      await fair();
      break;
    } catch (e) {
      if (i >= 5) throw new Error(`SaucerSwap unreachable after ${i} tries: ${(e as Error).message}`);
      console.error(`[oracle] SaucerSwap warm-up failed (${(e as Error).message}${(e as any).cause ? `: ${(e as any).cause.code ?? (e as any).cause.message}` : ""}); retry ${i}/4 in ${2 * i} s`);
      await new Promise((r) => setTimeout(r, 2000 * i)); // a quick "fetch failed" is usually a blip: back off
    }
  }
  // Express 5 hands a bind error to this callback: fail loudly instead of "listening" on nothing
  app.listen(env.oraclePort, (err?: Error) => {
    if (err) {
      console.error(`[oracle] cannot listen on ${env.oraclePort}: ${err.message} (an old oracle still running?)`);
      process.exit(1);
    }
    console.log(`[oracle] listening on http://localhost:${env.oraclePort}`);
  });
}

if (import.meta.url === `file://${process.argv[1]}`) main();
