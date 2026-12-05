// Everything together, one command:  npm start
//
//   1. the dashboard (web/, Next.js) on DASHBOARD_PORT (default 3000), or reuse one already running
//   2. the whole agent demo (agents/ scenario: oracle, Tape, Maker, Sniper, Thinker, shock, replay)
//   3. the dashboard keeps running afterwards; Ctrl-C stops everything
//
// Options:  npm start -- --loop     run the scenario again after each one finishes (Ctrl-C to stop)
//           npm start -- --web      dashboard only
//           npm start -- --local    agents on a local Hardhat chain: no keys, no HBAR (the default when
//                                   .env has no HEDERA_EVM_PRIVATE_KEY). The dashboard still shows testnet.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
try {
  process.loadEnvFile(path.join(root, ".env")); // existing variables win
} catch {}
const port = Number(process.env.DASHBOARD_PORT ?? 3000);
const args = new Set(process.argv.slice(2));
const children = [];
const local = args.has("--local") || process.env.SLOWTIME_NETWORK === "localhost" || !process.env.HEDERA_EVM_PRIVATE_KEY;

const up = async (url) => {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(3000) })).ok;
  } catch {
    return false;
  }
};

function stopAll(code = 0) {
  for (const c of children) if (c.exitCode === null) c.kill("SIGTERM");
  process.exit(code);
}
process.on("SIGINT", () => stopAll(0));
process.on("SIGTERM", () => stopAll(0));

// Next 16 allows one `next dev` per directory and records it in web/.next/dev/lock: reuse that one.
async function running() {
  const candidates = [`http://localhost:${port}`];
  try {
    const lock = JSON.parse(fs.readFileSync(path.join(root, "web", ".next", "dev", "lock"), "utf8"));
    if (lock.appUrl) candidates.unshift(lock.appUrl);
  } catch {}
  for (const u of candidates) if (await up(`${u}/api/state`)) return u;
  return null;
}

async function dashboard() {
  const existing = await running();
  if (existing) {
    console.log(`[start] dashboard already running at ${existing}`);
    return existing;
  }
  const url = `http://localhost:${port}`;
  for (const dir of ["web", "agents"]) {
    if (!fs.existsSync(path.join(root, dir, "node_modules"))) {
      console.log(`[start] installing ${dir}/ dependencies...`);
      await new Promise((res, rej) => spawn("npm", ["install"], { cwd: path.join(root, dir), stdio: "inherit" }).on("exit", (c) => (c === 0 ? res() : rej(new Error(`npm install in ${dir} failed`)))));
    }
  }
  fs.mkdirSync(path.join(root, "agents", ".tape"), { recursive: true });
  const logFile = path.join(root, "agents", ".tape", "dashboard.log");
  const out = fs.openSync(logFile, "a");
  const web = spawn("npm", ["run", "dev"], { cwd: path.join(root, "web"), env: { ...process.env, PORT: String(port) }, stdio: ["ignore", out, out] });
  children.push(web);
  let exited = null;
  web.on("exit", (code) => (exited = code ?? 1));
  for (let i = 0; i < 120; i++) {
    if (await up(`${url}/api/state`)) {
      console.log(`[start] dashboard: ${url}   (log: ${path.relative(root, logFile)})`);
      return url;
    }
    if (exited !== null) {
      const other = await running(); // started elsewhere meanwhile, or on another port
      if (other) {
        console.log(`[start] dashboard already running at ${other}`);
        return other;
      }
      console.error(`[start] dashboard exited (${exited}); see ${logFile}. Running the agents anyway.`);
      return url;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  console.error(`[start] dashboard not answering after 120 s; see ${logFile}. Running the agents anyway.`);
  return url;
}

const rpc = async (method, params = []) => {
  try {
    const r = await fetch("http://127.0.0.1:8545", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(2000),
    });
    return (await r.json()).result;
  } catch {
    return undefined;
  }
};

/** A local Hardhat node with the exchange deployed (reuses a running node and a live deployment). */
async function localChain() {
  const contracts = path.join(root, "contracts");
  let started = false;
  if ((await rpc("eth_chainId")) === undefined) {
    const out = fs.openSync(path.join(root, "agents", ".tape", "hardhat.log"), "a");
    children.push(spawn("npx", ["hardhat", "node"], { cwd: contracts, stdio: ["ignore", out, out] }));
    for (let i = 0; i < 60 && (await rpc("eth_chainId")) === undefined; i++) await new Promise((r) => setTimeout(r, 1000));
    if ((await rpc("eth_chainId")) === undefined) throw new Error("hardhat node did not start; see agents/.tape/hardhat.log");
    started = true;
    console.log("[start] local Hardhat node on http://127.0.0.1:8545 (log: agents/.tape/hardhat.log)");
  }
  const depFile = path.join(contracts, "deployments", "localhost.json");
  const dep = fs.existsSync(depFile) ? JSON.parse(fs.readFileSync(depFile, "utf8")) : null;
  const live = dep && !started && ((await rpc("eth_getCode", [dep.exchange, "latest"])) ?? "0x") !== "0x";
  if (!live) {
    console.log("[start] deploying Slowtime to the local chain...");
    if ((await run("npx", ["hardhat", "run", "scripts/deploy.ts", "--network", "localhost"], contracts)) !== 0) throw new Error("local deploy failed");
  }
  // the Thinker trades through its ThinkerVault (on-chain limits); deploy one next to a fresh exchange
  const dep2 = JSON.parse(fs.readFileSync(depFile, "utf8"));
  const vaultLive = dep2.vault && ((await rpc("eth_getCode", [dep2.vault, "latest"])) ?? "0x") !== "0x";
  if (!vaultLive) {
    console.log("[start] deploying the Thinker's vault to the local chain...");
    if ((await run("npx", ["hardhat", "run", "scripts/deploy-vault.ts", "--network", "localhost"], contracts)) !== 0) throw new Error("local vault deploy failed");
  }
}

function scenario() {
  return new Promise((resolve) => {
    // inherit stdio: the Thinker's approval prompt needs this terminal
    const env = local
      ? { ...process.env, SLOWTIME_NETWORK: "localhost", ...(process.env.THINKER_BRAIN || process.env.ANTHROPIC_API_KEY ? {} : { THINKER_BRAIN: "rules" }) } // with a key, the scenario checks Claude and falls back to rules locally
      : process.env;
    // node itself, not npm: a SIGTERM from stopAll reaches the scenario, which stops its agents
    const c = spawn(process.execPath, ["--import", "tsx", "src/scenario.ts"], { cwd: path.join(root, "agents"), stdio: "inherit", env });
    children.push(c);
    c.on("exit", (code) => resolve(code ?? 1));
  });
}

// The agents read the contract ABI from contracts/artifacts (not in git): compile once on a fresh clone.
const run = (cmd, args, cwd, env = process.env) =>
  new Promise((res) => spawn(cmd, args, { cwd, env, stdio: "inherit" }).on("exit", (c) => res(c ?? 1)));
if (!args.has("--web") && !fs.existsSync(path.join(root, "contracts", "artifacts", "contracts", "SlowtimeExchange.sol"))) {
  const contracts = path.join(root, "contracts");
  if (!fs.existsSync(path.join(contracts, "node_modules"))) await run("npm", ["install"], contracts);
  console.log("[start] compiling the contracts (first run)...");
  if ((await run("npx", ["hardhat", "compile"], contracts)) !== 0) await run("npx", ["hardhat", "compile"], contracts, { ...process.env, SOLC_LOCAL: "1" });
}

const url = await dashboard();
if (local && !args.has("--web")) {
  fs.mkdirSync(path.join(root, "agents", ".tape"), { recursive: true });
  console.log("[start] LOCAL mode: agents trade on a local Hardhat chain (no keys, no HBAR). The dashboard shows the");
  console.log("        live testnet venue; this run's results print here and go to web/public/latency-local.json.");
  await localChain();
}
if (args.has("--web")) {
  console.log("[start] dashboard only; Ctrl-C to stop");
} else {
  do {
    console.log(local ? "\n[start] running the agent scenario locally\n" : `\n[start] running the agent scenario on testnet (watch it live at ${url})\n`);
    const code = await scenario();
    console.log(`\n[start] scenario finished (exit ${code}). Dashboard still live at ${url}.`);
  } while (args.has("--loop"));
  const mine = children.filter((c) => c.exitCode === null && c.signalCode === null);
  console.log(mine.length ? "[start] Ctrl-C to stop the dashboard and the local chain this command started." : "[start] done (the dashboard was already running and keeps running).");
}
