/**
 * SPIKE 1 — does the Belltower ring by itself on Hedera testnet?
 *
 *   npx hardhat run scripts/spike-belltower.ts --network hederaTestnet
 *
 * Places a crossing buy and sell (from the deployer, against itself), then does NOT call tick().
 * If HIP-1215 works, the network calls tick() at the batch end and the batch clears on its own.
 * Then it waits for a second batch to prove the clock re-books itself.
 * PASS = both batches cleared with no transaction from us after placing the orders.
 */
import { ethers, network } from "hardhat";
import fs from "fs";
import path from "path";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const dep = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "deployments", `${network.name}.json`), "utf8"));
  const [me] = await ethers.getSigners();
  const ex = await ethers.getContractAt("SlowtimeExchange", dep.exchange);
  const base = await ethers.getContractAt("MockToken", dep.base);
  const quote = await ethers.getContractAt("MockToken", dep.quote);
  const clockFee = await ex.clockFee();
  const value = clockFee * 10n ** 10n; // tinybars -> weibars for the relay

  if (!dep.usingHts) {
    // faucet tokens: mint and deposit
    const b = 10n * 10n ** 8n;
    const q = 2000n * 10n ** 6n;
    await (await base.mint(me.address, b)).wait();
    await (await quote.mint(me.address, q)).wait();
    await (await base.approve(dep.exchange, b)).wait();
    await (await quote.approve(dep.exchange, q)).wait();
    await (await ex.deposit(b, q)).wait();
  }

  for (let round = 1; round <= 2; round++) {
    // eth_estimateGas under-reports scheduleCall (~178k vs ~1.41M real), so set gas explicitly.
    // Hedera charges at least 80% of the gas limit, so keep it tight when no bell is needed.
    const gasLimit = async () => ((await ex.needsBell()) ? 2_500_000n : 500_000n);
    const r1 = await (await ex.placeOrder(true, 101n * 10n ** 6n, 10n ** 8n, { value, gasLimit: await gasLimit() })).wait();
    await (await ex.placeOrder(false, 99n * 10n ** 6n, 10n ** 8n, { value, gasLimit: await gasLimit() })).wait();
    // The relay's eth_call reads the latest block, which trails consensus by ~2 s: take the batch id
    // from the OrderPlaced event, not from currentBatch().
    const placed = r1!.logs.map((l) => { try { return ex.interface.parseLog(l); } catch { return null; } }).find((e) => e?.name === "OrderPlaced");
    const batch: bigint = placed!.args.batchId;
    const end = await ex.batchEnd(batch);
    console.log(`round ${round}: orders in batch ${batch} (tx ${r1!.hash}), batch ends at ${end}`);
    console.log("   not calling tick(). Waiting for the network to ring the bell...");
    let cleared = false;
    // the bell rings BELL_DELAY (3 s) after the batch closes; allow for testnet latency
    for (let i = 0; i < 30 && !cleared; i++) {
      await sleep(3000);
      cleared = (await ex.results(batch)).cleared;
    }
    const r = await ex.results(batch);
    console.log(cleared ? `   PASS: batch ${batch} cleared at price ${r.price}, volume ${r.volume}` : `   FAIL: batch ${batch} not cleared after 90 s`);
    if (!cleared) {
      console.log("   Check the contract's HBAR balance and the TickScheduleFailed events on HashScan:");
      break;
    }
  }
  console.log(dep.hashscan);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
