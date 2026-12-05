// Snapshot the deployment + ABI the dashboard needs into lib/venue.generated.json (committed, so a
// hosted build works without the contracts folder). Public values only: no keys.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const web = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const root = path.dirname(web);
const out = path.join(web, "lib", "venue.generated.json");
const envFile = path.join(root, ".env");
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const network = process.env.SLOWTIME_NETWORK || "hederaTestnet";
const depFile = path.join(root, "contracts", "deployments", `${network}.json`);
const abiFile = path.join(root, "contracts", "artifacts", "contracts", "SlowtimeExchange.sol", "SlowtimeExchange.json");
if (!fs.existsSync(depFile) || !fs.existsSync(abiFile)) {
  if (fs.existsSync(out)) {
    console.log(`sync-venue: ${path.relative(root, depFile)} or artifacts missing; keeping committed snapshot`);
    process.exit(0);
  }
  throw new Error("sync-venue: no deployment/artifacts and no snapshot");
}
const dep = JSON.parse(fs.readFileSync(depFile, "utf8"));
const keep = new Set(["GENESIS", "BATCH_SECONDS", "BELL_DELAY", "ordersIn", "results", "feeBps", "scheduledFor", "pendingCount", "freeBase", "freeQuote",
  "BatchCleared", "Ticked", "Fill", "OrderPlaced", "OrderCancelled", "TickScheduled", "TickScheduleFailed"]);
const abi = JSON.parse(fs.readFileSync(abiFile, "utf8")).abi.filter((f) => keep.has(f.name));
// ThinkerVault: the Thinker's funds and its on-chain limits (views only)
const vaultAbiFile = path.join(root, "contracts", "artifacts", "contracts", "ThinkerVault.sol", "ThinkerVault.json");
const vaultKeep = new Set(["owner", "agent", "paused", "maxQty", "maxNotional", "dailyNotional", "approvalAbove", "holdSeconds", "spentTodayNow", "heldCount", "held"]);
const vaultAbi = dep.vault && fs.existsSync(vaultAbiFile) ? JSON.parse(fs.readFileSync(vaultAbiFile, "utf8")).abi.filter((f) => vaultKeep.has(f.name)) : [];
const snapshot = {
  network,
  exchange: dep.exchange,
  baseUnit: dep.baseUnit,
  batchSeconds: dep.batchSeconds,
  feeBps: dep.feeBps,
  deployedAt: dep.deployedAt,
  vault: dep.vault ?? null,
  tapeTopic: process.env.TAPE_TOPIC_ID || null,
  ensParent: process.env.ENS_PARENT_NAME || "slowtime.eth",
  abi,
  vaultAbi,
};
fs.writeFileSync(out, JSON.stringify(snapshot, null, 2) + "\n");
console.log(`sync-venue: ${network} ${dep.exchange}, tape ${snapshot.tapeTopic ?? "(none)"} → lib/venue.generated.json`);
