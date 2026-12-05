/**
 * Check the live testnet deployment against this repo, from public data only (no keys needed):
 *
 *   npm run verify:live
 *
 *   1. Bytecode: the runtime code of SlowtimeExchange and ThinkerVault on Hedera testnet (mirror node) equals
 *      this repo's compiled code, byte for byte, apart from the constructor's immutables (token addresses, batch
 *      length...), which are read back and printed instead.
 *   2. Limits: the vault's on-chain limits equal the Thinker's published policy (agents/src/policy.ts).
 *   3. Evidence: every HashScan transaction link in README.md resolves on the mirror node, and says SUCCESS
 *      (or, for the on-chain refusals we link on purpose, a revert).
 */
import fs from "node:fs";
import path from "node:path";
import { Contract, JsonRpcProvider } from "ethers";
import { EXCHANGE_ABI, MIRROR_URL, ROOT, RPC_URL, VAULT_ABI, deployment } from "./config.ts";
import { POLICY } from "./policy.ts";

let failures = 0;
const ok = (msg: string) => console.log(`  ✓ ${msg}`);
const bad = (msg: string) => {
  failures++;
  console.log(`  ✗ ${msg}`);
};

async function mirror(p: string) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(`${MIRROR_URL}/api/v1/${p}`, { signal: AbortSignal.timeout(15_000) });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`mirror ${p}: ${r.status}`);
      return (await r.json()) as any;
    } catch (e) {
      if (i >= 3) throw e;
      await new Promise((res) => setTimeout(res, 1000 * i));
    }
  }
}

/** The compiled runtime code and the byte ranges the constructor fills in (immutables). */
function compiled(name: string) {
  const dir = path.join(ROOT, "contracts", "artifacts", "build-info");
  for (const f of fs.readdirSync(dir)) {
    const info = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    for (const file of Object.values(info.output.contracts) as any[]) {
      const c = file[name];
      if (c) {
        const ranges = Object.values(c.evm.deployedBytecode.immutableReferences ?? {}).flat() as { start: number; length: number }[];
        return { code: c.evm.deployedBytecode.object as string, ranges, solc: info.solcLongVersion as string };
      }
    }
  }
  throw new Error(`${name} not compiled: run npm run setup`);
}

function mask(hex: string, ranges: { start: number; length: number }[]) {
  const b = Buffer.from(hex.replace(/^0x/, ""), "hex");
  for (const r of ranges) b.fill(0, r.start, r.start + r.length);
  return b;
}

async function checkCode(label: string, address: string, name: string) {
  const live = await mirror(`contracts/${address}`);
  if (!live?.runtime_bytecode) return bad(`${label} ${address}: not found on the mirror node`);
  const local = compiled(name);
  const a = mask(live.runtime_bytecode, local.ranges);
  const b = mask(local.code, local.ranges);
  if (a.equals(b)) ok(`${label} ${live.contract_id} (${address}): runtime code = ${name} in this repo (${b.length} bytes, ${local.ranges.length} immutable slots, ${local.solc})`);
  else bad(`${label} ${address}: runtime code differs from this repo's ${name} (${a.length} vs ${b.length} bytes)`);
}

async function main() {
  const dep = deployment();
  console.log(`Slowtime live check: ${dep.network}, from the mirror node (${MIRROR_URL})\n`);

  console.log("1. Bytecode");
  await checkCode("SlowtimeExchange", dep.exchange, "SlowtimeExchange");
  if (dep.vault) await checkCode("ThinkerVault", dep.vault, "ThinkerVault");
  const provider = new JsonRpcProvider(RPC_URL, undefined, { batchMaxCount: 1 });
  const ex = new Contract(dep.exchange, EXCHANGE_ABI, provider);
  const [bs, unit, base, quote] = await Promise.all([ex.BATCH_SECONDS(), ex.BASE_UNIT(), ex.base(), ex.quote()]);
  ok(`exchange immutables: ${bs} s batches, base unit ${unit}, base ${base}, quote ${quote}`);

  if (dep.vault) {
    console.log("\n2. The vault's limits vs the Thinker's published policy");
    const v = new Contract(dep.vault, VAULT_ABI, provider);
    const [exAddr, agent, owner, maxQty, maxNotional, above, daily, paused] = await Promise.all([
      v.exchange(), v.agent(), v.owner(), v.maxQty(), v.maxNotional(), v.approvalAbove(), v.dailyNotional(), v.paused(),
    ]);
    const u = Number(unit);
    const eq = (what: string, chain: number, policy: number) =>
      chain === policy ? ok(`${what}: ${chain} on-chain = ${policy} in policy.ts`) : bad(`${what}: ${chain} on-chain, ${policy} in policy.ts`);
    if (String(exAddr).toLowerCase() === dep.exchange.toLowerCase()) ok(`vault trades on ${dep.exchange}`);
    else bad(`vault points at ${exAddr}, not ${dep.exchange}`);
    eq("max qty per order (HBAR)", Number(maxQty) / u, POLICY.maxQtyHbar);
    eq("max notional per order ($)", Number(maxNotional) / 1e6, POLICY.maxNotionalUsd);
    eq("owner approval above ($)", Number(above) / 1e6, POLICY.approvalAboveUsd);
    ok(`daily cap $${Number(daily) / 1e6} (on-chain only); agent ${agent}; owner ${owner}${paused ? "; PAUSED" : ""}`);
  }

  console.log("\n3. Every HashScan transaction link in README.md");
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  const byId = [...new Set([...readme.matchAll(/hashscan\.io\/testnet\/transactionsById\/([0-9.]+-\d+-\d+)/g)].map((m) => m[1]))];
  const byTs = [...new Set([...readme.matchAll(/hashscan\.io\/testnet\/transaction\/(\d+\.\d+)/g)].map((m) => m[1]))];
  const results: string[] = [];
  for (const id of byId) {
    const r = await mirror(`transactions/${id}`);
    const t = r?.transactions?.[0];
    if (!t) bad(`${id}: not found`);
    else results.push(t.result);
    if (t && t.result !== "SUCCESS" && t.result !== "CONTRACT_REVERT_EXECUTED") bad(`${id}: ${t.result}`);
    if (t?.result === "CONTRACT_REVERT_EXECUTED") ok(`${id}: reverted on-chain (linked as a refusal)`);
  }
  for (const ts of byTs) {
    const r = await mirror(`transactions?timestamp=${ts}`);
    const t = r?.transactions?.[0];
    if (!t) bad(`transaction at ${ts}: not found`);
    else if (t.result !== "SUCCESS") bad(`transaction at ${ts}: ${t.result}`);
    else results.push(t.result);
  }
  ok(`${byId.length + byTs.length} links checked, ${results.filter((r) => r === "SUCCESS").length} SUCCESS`);

  console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
