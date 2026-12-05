// Everything together, one command:  npm start
//
//   1. the dashboard (web/, Next.js) on DASHBOARD_PORT (default 3000), or reuse one already running
//   2. the whole agent demo (agents/ scenario: oracle, Tape, Maker, Sniper, Thinker, shock, replay)
//   3. the dashboard keeps running afterwards; Ctrl-C stops everything
//
// Options:  npm start -- --loop     run the scenario again after each one finishes (Ctrl-C to stop)
//           npm start -- --web      dashboard only
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const port = Number(process.env.DASHBOARD_PORT ?? 3000);
const args = new Set(process.argv.slice(2));
const children = [];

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

function scenario() {
  return new Promise((resolve) => {
    // inherit stdio: the Thinker's approval prompt needs this terminal
    const c = spawn("npm", ["run", "scenario"], { cwd: path.join(root, "agents"), stdio: "inherit" });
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
if (args.has("--web")) {
  console.log("[start] dashboard only; Ctrl-C to stop");
} else {
  do {
    console.log(`\n[start] running the agent scenario (watch it live at ${url})\n`);
    const code = await scenario();
    console.log(`\n[start] scenario finished (exit ${code}). Dashboard still live at ${url}.`);
  } while (args.has("--loop"));
  console.log("[start] Ctrl-C to stop the dashboard.");
}
