/**
 * Shared config: one .env at the repo root, the deployment file written by contracts/scripts/deploy.ts,
 * and the contract ABIs from the Hardhat build.
 *
 * SLOWTIME_NETWORK=hederaTestnet (default) or localhost (a `npx hardhat node` for offline runs).
 */
import dotenv from "dotenv";
import { HDNodeWallet } from "ethers";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, "..", "..");
dotenv.config({ path: path.join(ROOT, ".env"), quiet: true });

export const NETWORK = process.env.SLOWTIME_NETWORK || "hederaTestnet";
export const IS_HEDERA = NETWORK === "hederaTestnet";
export const RPC_URL = IS_HEDERA ? (process.env.HEDERA_RPC_URL || "https://testnet.hashio.io/api") : "http://127.0.0.1:8545";
export const MIRROR_URL = process.env.HEDERA_MIRROR_URL || "https://testnet.mirrornode.hedera.com";

export interface Deployment {
  network: string;
  exchange: string;
  base: string;
  quote: string;
  baseUnit: string;
  batchSeconds: number;
  feeBps: number;
  hashscan?: string;
  /** ThinkerVault (contracts/scripts/deploy-vault.ts): holds the Thinker's funds, enforces its limits on-chain */
  vault?: string;
}

export function deployment(): Deployment {
  const file = path.join(ROOT, "contracts", "deployments", `${NETWORK}.json`);
  if (!fs.existsSync(file)) throw new Error(`no deployment for ${NETWORK}: run contracts/scripts/deploy.ts first (${file})`);
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function artifact(rel: string) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, "contracts", "artifacts", "contracts", rel), "utf8")).abi;
}
export const EXCHANGE_ABI = artifact("SlowtimeExchange.sol/SlowtimeExchange.json");
export const TOKEN_ABI = artifact("test/Mocks.sol/MockToken.json");
export const VAULT_ABI = artifact("ThinkerVault.sol/ThinkerVault.json");

// Hardhat's public test mnemonic (local chain only): account i = m/44'/60'/0'/0/i. Index 0 deploys.
const HARDHAT_MNEMONIC = "test test test test test test test test test test test junk";
const ROLE_INDEX = { operator: 0, maker: 1, sniper: 2, thinker: 3, oracle: 4, guest: 5 } as const; // guest: any outside agent (npm run join)
export type Role = keyof typeof ROLE_INDEX;

export function evmKey(role: Role): string {
  if (!IS_HEDERA) return HDNodeWallet.fromPhrase(HARDHAT_MNEMONIC, undefined, `m/44'/60'/0'/0/${ROLE_INDEX[role]}`).privateKey;
  const name = role === "operator" ? "HEDERA_EVM_PRIVATE_KEY" : `${role.toUpperCase()}_EVM_PRIVATE_KEY`;
  const k = process.env[name];
  if (!k) throw new Error(`${name} is not set in .env (run npm run setup:accounts after setting the operator)`);
  return k;
}

export const env = {
  oraclePort: Number(process.env.ORACLE_PORT ?? 4021),
  facilitatorUrl: process.env.X402_FACILITATOR_URL ?? "self",
  x402: (process.env.X402 ?? (IS_HEDERA ? "on" : "off")) === "on",
  tapeTopic: process.env.TAPE_TOPIC_ID || "",
  makerReactionMs: Number(process.env.MAKER_REACTION_MS ?? 2000),
  makerSpreadBps: Number(process.env.MAKER_SPREAD_BPS ?? 40),
  makerQtyHbar: Number(process.env.MAKER_QTY_HBAR ?? 3000),
  sniperThresholdBps: Number(process.env.SNIPER_THRESHOLD_BPS ?? 50),
};

export const PRICE_TINYBAR = Number(process.env.X402_PRICE_TINYBAR ?? 1_000_000); // x402: 0.01 HBAR per call

/** Readiness signal for the scenario runner: agents touch agents/.tape/ready-<role>. */
export function markReady(role: string) {
  const dir = path.join(ROOT, "agents", ".tape");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `ready-${role}`), String(Date.now()));
}
export function readyPath(role: string) {
  return path.join(ROOT, "agents", ".tape", `ready-${role}`);
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** EVM tx hash (0x...) or Hedera transaction id (0.0.x@seconds.nanos) → HashScan URL. */
export const hashscanTx = (id: string) =>
  !IS_HEDERA
    ? `local tx ${id}`
    : id.includes("@")
      ? `https://hashscan.io/testnet/transactionsById/${id.replace("@", "-").replace(/\.(\d+)$/, "-$1")}`
      : `https://hashscan.io/testnet/transaction/${id}`;
export const hashscanTopic = (id: string) => `https://hashscan.io/testnet/topic/${id}`;
