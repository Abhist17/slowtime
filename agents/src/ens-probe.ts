/**
 * Read-only ENS check: does a name resolve on Sepolia, through viem's default universal resolver and the
 * ENSv2 one? Use it right after registering slowtime.eth.   npm run ens:probe -- slowtime.eth
 */
import { createPublicClient, http } from "viem";
import { sepolia } from "viem/chains";
import { normalize } from "viem/ens";
import { ensText } from "./ens.ts";

const V2 = (process.env.ENS_UNIVERSAL_RESOLVER || "0x24e1d8e068620b647ca097f961a61055f4f42d72") as `0x${string}`;
const names = process.argv.slice(2).length ? process.argv.slice(2) : [process.env.ENS_PARENT_NAME || "slowtime.eth"];

async function main() {
  if (!process.env.SEPOLIA_RPC_URL) throw new Error("set SEPOLIA_RPC_URL in .env");
  const c = createPublicClient({ chain: sepolia, transport: http(process.env.SEPOLIA_RPC_URL) });
  const err = (e: any) => `error: ${e?.shortMessage ?? e?.message ?? e}`;
  for (const name of names) {
    const n = normalize(name);
    const [resolver, viaDefault, viaV2, exchange] = await Promise.all([
      c.getEnsResolver({ name: n }).catch(err),
      c.getEnsAddress({ name: n }).catch(err),
      c.getEnsAddress({ name: n, universalResolverAddress: V2 }).catch(err),
      ensText(name, "slowtime-exchange").catch(err),
    ]);
    console.log(`${name}\n  resolver: ${resolver}\n  address (default UR): ${viaDefault}\n  address (ENSv2 UR):  ${viaV2}\n  slowtime-exchange:   ${exchange}`);
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
