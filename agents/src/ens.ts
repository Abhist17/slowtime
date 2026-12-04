/**
 * Discovery and identity through ENS (Sepolia).
 *
 *   slowtime.eth           text `slowtime-exchange` = Hedera EVM address of the venue
 *                          text `slowtime-oracle`   = x402 data URL
 *   <agent>.slowtime.eth   text `hedera-account`    = 0.0.x
 *                          text `agent-endpoint`    = where the agent listens (Thinker: approvals)
 *                          text `slowtime-policy`   = sha256 of the agent's risk policy (Thinker)
 *
 * Agents find the venue and the oracle here; nothing about the venue is hard-coded in agents.
 * Off ENS (local chain, or before the names exist) they fall back to the deployment file and say so.
 */
import { createPublicClient, http } from "viem";
import { sepolia } from "viem/chains";
import { normalize } from "viem/ens";
import { IS_HEDERA, deployment, env } from "./config.ts";

const parent = () => process.env.ENS_PARENT_NAME || "slowtime.eth";
const ensEnabled = () => Boolean(process.env.SEPOLIA_RPC_URL);

function client() {
  return createPublicClient({ chain: sepolia, transport: http(process.env.SEPOLIA_RPC_URL) });
}

export async function ensText(name: string, key: string): Promise<string | null> {
  return client().getEnsText({ name: normalize(name), key });
}

export interface Venue {
  exchange: string;
  oracle: string;
  source: string;
}

export async function resolveVenue(): Promise<Venue> {
  if (ensEnabled()) {
    const name = parent();
    const [exchange, oracle] = await Promise.all([ensText(name, "slowtime-exchange"), ensText(name, "slowtime-oracle")]);
    if (!exchange || !oracle) throw new Error(`ENS ${name} is missing slowtime-exchange or slowtime-oracle text records`);
    return { exchange, oracle, source: `ENS ${name} (Sepolia)` };
  }
  const dep = deployment();
  if (IS_HEDERA) console.warn("[ens] SEPOLIA_RPC_URL not set: using the deployment file (development only)");
  return { exchange: dep.exchange, oracle: `http://localhost:${env.oraclePort}`, source: "deployment file (no ENS)" };
}

export async function agentRecord(label: string, key: string): Promise<string | null> {
  if (!ensEnabled()) return null;
  return ensText(`${label}.${parent()}`, key);
}

export function agentName(label: string) {
  return `${label}.${parent()}`;
}
