/**
 * Prints the ENS text records Slowtime needs, with their current values, ready to paste into the ENS app
 * (Sepolia). Read-only: it registers nothing and sends nothing.
 *
 *   ORACLE_PUBLIC_URL=https://<your-tunnel> npm run ens:records
 *
 * After setting them, agents and the dashboard find the venue through ENS: set SEPOLIA_RPC_URL in .env.
 */
import { Wallet } from "ethers";
import { deployment, env, evmKey } from "./config.ts";
import { policyHash } from "./policy.ts";

const parent = process.env.ENS_PARENT_NAME || "slowtime.eth";
const oracle = process.env.ORACLE_PUBLIC_URL || `http://localhost:${env.oraclePort}`;
const rows: [string, string, string][] = [
  [parent, "slowtime-exchange", deployment().exchange],
  [parent, "slowtime-oracle", oracle],
];
for (const role of ["maker", "sniper", "thinker"] as const) {
  const name = `${role}.${parent}`;
  rows.push([name, "ETH address (addr)", new Wallet(evmKey(role)).address]);
  rows.push([name, "hedera-account", process.env[`${role.toUpperCase()}_ACCOUNT_ID`] || "(run setup:accounts)"]);
}
rows.push([`thinker.${parent}`, "agent-endpoint", process.env.THINKER_PUBLIC_URL || "http://localhost:4031"]);
rows.push([`thinker.${parent}`, "slowtime-policy", policyHash()]);

console.log(`ENS records for ${parent} (Sepolia). Set these in the ENS app, then set SEPOLIA_RPC_URL.\n`);
console.table(rows.map(([name, record, value]) => ({ name, record, value })));
if (!process.env.ORACLE_PUBLIC_URL) console.warn("\nslowtime-oracle is a localhost URL: fine for the demo machine, set ORACLE_PUBLIC_URL for anyone else.");
