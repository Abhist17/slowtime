/**
 * ThinkerVault, the owner's side: the Thinker's funds and its on-chain limits.
 *
 *   npm run vault -- info                 limits, today's tally, held orders, balances
 *   npm run vault -- fund [hbar] [usd]    faucet test tokens to the owner and move them into the vault
 *   npm run vault -- approve <id>         send a held order to the open batch
 *   npm run vault -- reject <id>
 *   npm run vault -- pause | unpause
 *   npm run vault -- attack [hbar] [usd]  with the Thinker's own key, skip the code guardrail and ask the
 *                                         vault for 50,000 HBAR: the chain refuses (OverMaxQty)
 *
 * The owner is the account that deployed the vault (HEDERA_EVM_PRIVATE_KEY); the agent key can only
 * submit and cancel Slowtime orders through it.
 */
import { Contract, Interface } from "ethers";
import { pathToFileURL } from "node:url";
import { VAULT_ABI, deployment, hashscanTx } from "./config.ts";
import { Exchange } from "./exchange.ts";
import { policyHash } from "./policy.ts";
import { tape } from "./tape.ts";

export function vaultAddress(): string | null {
  return deployment().vault ?? null;
}

/** The owner's handle on the vault (the operator account). */
export function ownerVault() {
  const addr = vaultAddress();
  if (!addr) throw new Error("no vault in the deployment file: run contracts/scripts/deploy-vault.ts");
  const x = new Exchange("operator");
  const vault = new Contract(addr, VAULT_ABI, x.wallet);
  return { x, vault };
}

/** Owner approves a held order: the vault re-checks the limits and sends it to the open batch. */
export async function ownerApprove(id: bigint) {
  const { x, vault } = ownerVault();
  const gas = (await x.orderGasLimit()) + 200_000n;
  const r = await x.exec(vault, "approve", [id], gas);
  const ev = r.events.find((e) => e.name === "HeldApproved");
  const batchId: bigint = r.result ? r.result[0] : ev!.args.batchId;
  const index: bigint = r.result ? r.result[1] : ev!.args.index;
  return { batchId, index, txHash: r.txId };
}

/** Owner mints faucet test tokens and moves them into the vault (testnet: the tokens are faucet ERC-20s). */
export async function ownerFund(base: bigint, quote: bigint) {
  const { x, vault } = ownerVault();
  const g = 150_000n;
  if (base > 0n) {
    await x.exec(x.base, "mint", [x.me, base], g);
    await x.exec(x.base, "approve", [vault.target, base], g);
  }
  if (quote > 0n) {
    await x.exec(x.quote, "mint", [x.me, quote], g);
    await x.exec(x.quote, "approve", [vault.target, quote], g);
  }
  return (await x.exec(vault, "fund", [base, quote], 400_000n)).txId;
}

export async function ownerReject(id: bigint) {
  const { x, vault } = ownerVault();
  return (await x.exec(vault, "reject", [id], 120_000n)).txId;
}

/** OverMaxQty(5000000000000, 500000000000) → "qty 50,000 HBAR > vault max 5,000 HBAR". */
export function humanize(err: string): string {
  const m = err.match(/^(\w+)\(([^)]*)\)$/);
  if (!m) return err;
  const [a, b] = m[2].split(",").map((v) => BigInt(v.trim() || "0"));
  const hb = (v: bigint) => `${(Number(v) / 1e8).toLocaleString("en-US")} HBAR`;
  const us = (v: bigint) => `$${(Number(v) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
  switch (m[1]) {
    case "OverMaxQty":
      return `OverMaxQty: qty ${hb(a)} > vault max ${hb(b)}`;
    case "OverMaxNotional":
      return `OverMaxNotional: ${us(a)} > vault max ${us(b)}`;
    case "OverDailyCap":
      return `OverDailyCap: today would be ${us(a)} > ${us(b)}`;
    default:
      return err;
  }
}

/** A revert's custom error, by name, from an RPC or SDK error message. */
export function vaultError(e: unknown): string | null {
  const text = e instanceof Error ? e.message : String(e);
  const data = (e as any)?.data;
  if (typeof data === "string" && data.length >= 10) {
    try {
      const err = new Interface(VAULT_ABI).parseError(data);
      if (err) return `${err.name}(${err.args.map(String).join(", ")})`;
    } catch {}
  }
  const named = text.match(/reverted:? (?:with custom error )?'?(\w+)\(/);
  if (named) return named[1];
  const iface = new Interface(VAULT_ABI);
  for (const sel of text.match(/0x[0-9a-f]{8}[0-9a-f]*/gi) ?? []) {
    try {
      const err = iface.parseError(sel);
      if (err) return `${err.name}(${err.args.map(String).join(", ")})`;
    } catch {}
  }
  return null;
}

async function main() {
  const [cmd = "info", a1, a2] = process.argv.slice(2);
  const { x, vault } = ownerVault();
  const usd = (v: bigint) => `$${x.priceToUsd(v).toFixed(2)}`;
  const hb = (v: bigint) => `${Number(v) / 1e8} HBAR`;
  switch (cmd) {
    case "info": {
      const [owner, agent, paused, maxQty, maxNotional, daily, above, hold, spent, n] = await Promise.all([
        vault.owner(),
        vault.agent(),
        vault.paused(),
        vault.maxQty(),
        vault.maxNotional(),
        vault.dailyNotional(),
        vault.approvalAbove(),
        vault.holdSeconds(),
        vault.spentTodayNow(),
        vault.heldCount(),
      ]);
      const [fb, fq] = await Promise.all([x.ex.freeBase(vault.target), x.ex.freeQuote(vault.target)]);
      console.log(`ThinkerVault ${vault.target}${paused ? " (PAUSED)" : ""}\n  owner ${owner}\n  agent ${agent}`);
      console.log(`  per order ≤ ${hb(maxQty)} and ≤ ${usd(maxNotional)}; per day ≤ ${usd(daily)} (today ${usd(spent)}); above ${usd(above)} held ${hold} s for the owner`);
      console.log(`  on the exchange: ${hb(fb)}, ${usd(fq)} free`);
      for (let i = 0n; i < n; i++) {
        const h = await vault.held(i);
        const state = ["", "HELD", "approved", "rejected"][Number(h.state)];
        const expired = Number(h.state) === 1 && Date.now() / 1000 > Number(h.expires) ? " (expired)" : "";
        console.log(`  hold #${i} ${h.isBuy ? "BUY" : "SELL"} ${hb(h.qty)} @ $${x.priceToUsd(h.price)} ${state}${expired}`);
      }
      break;
    }
    case "fund": {
      const base = x.hbarToQty(Number(a1 ?? 5000));
      const quote = x.usdToPrice(Number(a2 ?? 1000));
      const t = { txId: await ownerFund(base, quote) };
      console.log(`funded the vault with ${hb(base)} and ${usd(quote)} ${hashscanTx(t.txId)}`);
      break;
    }
    case "approve": {
      const r = await ownerApprove(BigInt(a1));
      console.log(`approved hold #${a1} → batch #${r.batchId}, order #${r.index} ${hashscanTx(r.txHash)}`);
      break;
    }
    case "reject":
      console.log(`rejected hold #${a1} ${hashscanTx(await ownerReject(BigInt(a1)))}`);
      break;
    case "pause":
    case "unpause":
      console.log(`${cmd}d ${hashscanTx((await x.exec(vault, "setPaused", [cmd === "pause"], 100_000n)).txId)}`);
      break;
    case "attack": {
      // the Thinker's own key, straight to the vault, no code guardrail in between
      const t = new Exchange("thinker");
      if (!t.vault) throw new Error("the Thinker has no vault (THINKER_VAULT=off?)");
      const qty = x.hbarToQty(Number(a1 ?? 50_000));
      const price = x.usdToPrice(Number(a2 ?? 0.09));
      try {
        const o = await t.placeOrder(true, price, qty, undefined, undefined, 300_000n);
        console.log(`!! the vault let it through: ${hashscanTx(o.txHash)}`);
        process.exitCode = 1;
      } catch (e) {
        const why =
          vaultError(e) ??
          (await vault.check(price, qty).then(
            () => "reverted",
            (err: unknown) => vaultError(err) ?? String(err).slice(0, 120),
          ));
        const id = (e as any).txId as string | undefined;
        const plain = humanize(why);
        console.log(`refused on-chain by the vault: ${plain}${id ? ` ${hashscanTx(id)}` : ""}`);
        await tape("thinker").write({
          kind: "guardrail",
          ok: false,
          stage: "vault (on-chain)",
          violations: [`${plain}: the Thinker's own key sent this straight to ThinkerVault, skipping the code guardrail`],
          tx: id,
          policy: policyHash(),
        });
      }
      break;
    }
    default:
      throw new Error(`unknown command ${cmd}: info | fund | approve | reject | pause | unpause | attack`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  main()
    .then(() => process.exit(process.exitCode ?? 0))
    .catch((e) => {
      console.error(vaultError(e) ?? e);
      process.exit(1);
    });
