/**
 * The demo, in one command:
 *   oracle → Tape mirror → Maker quotes → Sniper + Thinker watch → news shock early in a batch →
 *   wait for the batches to clear → replay the Tape → latency.json.
 *
 *   npm run scenario                 (SLOWTIME_NETWORK=localhost for an offline run with the poker bell)
 *
 * The Thinker runs with this terminal's stdin, so its approval prompt appears here.
 */
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { IS_HEDERA, ROOT, env, sleep } from "./config.ts";
import { BatchClock } from "./clock.ts";
import { Exchange } from "./exchange.ts";

const SHOCK_PCT = Number(process.env.SHOCK_PCT ?? 3);
const HEADLINE = process.env.SHOCK_HEADLINE ?? "Scenario: a large custodian announces an HBAR treasury allocation";
const children: ChildProcess[] = [];

function run(script: string, extraEnv: Record<string, string> = {}, interactive = false) {
  const c = spawn("npx", ["tsx", path.join(ROOT, "agents", "src", script)], {
    cwd: path.join(ROOT, "agents"),
    env: { ...process.env, ...extraEnv },
    stdio: interactive ? "inherit" : ["ignore", "inherit", "inherit"],
  });
  children.push(c);
  return c;
}

const exited = (c: ChildProcess) => new Promise<number>((r) => (c.exitCode !== null ? r(c.exitCode) : c.on("exit", (code) => r(code ?? 0))));

async function waitFor(url: string, ms = 30_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {}
    await sleep(500);
  }
  throw new Error(`timeout waiting for ${url}`);
}

async function main() {
  const oracle = `http://localhost:${env.oraclePort}`;
  run("oracle-server.ts");
  await waitFor(`${oracle}/health`);
  if (IS_HEDERA) run("tape.ts");
  if (!IS_HEDERA || process.env.BELL === "poker") run("bell.ts");

  const x = new Exchange("operator");
  const clock = await BatchClock.of(x);

  const maker = run("maker.ts", { MAKER_BATCHES: process.env.MAKER_BATCHES ?? "5" });
  // let the maker fund itself and quote the first batch
  await sleep(IS_HEDERA ? 25_000 : 8_000);
  const sniper = run("sniper.ts", { SNIPER_RUN_SECONDS: "45" });
  const thinker = run("thinker.ts", { THINKER_ROUNDS: "2", THINKER_POLL_MS: "5000" }, true);
  await sleep(IS_HEDERA ? 15_000 : 5_000);

  // shock early in a fresh batch so the maker's 2 s reaction still lands in the same batch
  while (!(clock.into() > 0.5 && clock.into() < 1.5)) await sleep(100);
  console.log(`\n[scenario] batch ${clock.batch()}: injecting news shock ${SHOCK_PCT > 0 ? "+" : ""}${SHOCK_PCT}%\n`);
  await fetch(`${oracle}/admin/shock`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pct: SHOCK_PCT, headline: HEADLINE }) });

  await Promise.all([exited(maker), exited(sniper), exited(thinker)]);
  await sleep(IS_HEDERA ? 12_000 : 3_000); // last bell + Tape mirror + mirror-node lag
  const replay = run("replay.ts");
  await exited(replay);
  for (const c of children) if (c.exitCode === null) c.kill("SIGTERM");
  process.exit(0);
}

process.on("SIGINT", () => {
  for (const c of children) c.kill("SIGTERM");
  process.exit(130);
});

main().catch((e) => {
  console.error(e);
  for (const c of children) c.kill("SIGTERM");
  process.exit(1);
});
