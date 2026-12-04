/**
 * Deploy Slowtime to Hedera testnet.
 *
 *   npx hardhat run scripts/deploy.ts --network hederaTestnet
 *
 * Tokens: if BASE_TOKEN / QUOTE_TOKEN are set (EVM addresses of HTS tokens, e.g. from
 * scripts/create-hts-tokens.ts), they are used and the exchange associates itself with them.
 * Otherwise two faucet ERC-20s (MockToken, public mint, testnet only) are deployed so you can
 * start trading in minutes and switch to HTS later.
 *
 * Hedera value units: msg.value inside the EVM is in TINYBARS (1 HBAR = 1e8). Through the JSON-RPC
 * relay you send WEIBARS (1 HBAR = 1e18), which the relay converts. CLOCK_FEE_TINYBAR is in tinybars.
 */
import { ethers, network } from "hardhat";
import fs from "fs";
import path from "path";

async function main() {
  const [deployer] = await ethers.getSigners();
  console.log(`network ${network.name}, deployer ${deployer.address}`);

  const batchSeconds = Number(process.env.BATCH_SECONDS ?? 10);
  const feeBps = Number(process.env.FEE_BPS ?? 5);
  const clockFeeTinybar = BigInt(process.env.CLOCK_FEE_TINYBAR ?? 0);
  const scheduledGas = BigInt(process.env.SCHEDULED_GAS_LIMIT ?? 3_500_000);

  let baseAddr = process.env.BASE_TOKEN;
  let quoteAddr = process.env.QUOTE_TOKEN;
  let baseUnit = 10n ** BigInt(process.env.BASE_DECIMALS ?? 8);
  const usingHts = Boolean(baseAddr && quoteAddr);

  if (!usingHts) {
    const Token = await ethers.getContractFactory("MockToken");
    const base = await Token.deploy("Slowtime HBAR", "sHBAR", 8);
    await base.waitForDeployment();
    const quote = await Token.deploy("Slowtime USD", "sUSD", 6);
    await quote.waitForDeployment();
    baseAddr = await base.getAddress();
    quoteAddr = await quote.getAddress();
    baseUnit = 10n ** 8n;
    console.log(`faucet tokens: sHBAR ${baseAddr}, sUSD ${quoteAddr}`);
  }

  const Ex = await ethers.getContractFactory("SlowtimeExchange");
  const ex = await Ex.deploy(baseAddr!, quoteAddr!, baseUnit, batchSeconds, feeBps, clockFeeTinybar, scheduledGas);
  await ex.waitForDeployment();
  const exAddr = await ex.getAddress();
  console.log(`SlowtimeExchange ${exAddr}`);

  if (usingHts) {
    const tx = await ex.associateTokens();
    await tx.wait();
    console.log("associated exchange with HTS tokens");
  }

  // Fund the Belltower: the contract pays for its own scheduled calls.
  const hbar = process.env.CLOCK_FUND_HBAR ?? "20";
  const fund = await deployer.sendTransaction({ to: exAddr, value: ethers.parseEther(hbar) }); // weibars via relay
  await fund.wait();
  console.log(`funded the clock with ${hbar} HBAR`);

  const out = {
    network: network.name,
    exchange: exAddr,
    base: baseAddr,
    quote: quoteAddr,
    baseUnit: baseUnit.toString(),
    batchSeconds,
    feeBps,
    usingHts,
    deployedAt: new Date().toISOString(),
    hashscan: `https://hashscan.io/testnet/contract/${exAddr}`,
  };
  const dir = path.join(__dirname, "..", "deployments");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${network.name}.json`), JSON.stringify(out, null, 2));
  console.log(out);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
