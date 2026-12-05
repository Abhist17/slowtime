/**
 * Deploy ThinkerVault next to an existing SlowtimeExchange and record it in deployments/<network>.json.
 *
 *   npx hardhat run scripts/deploy-vault.ts --network hederaTestnet
 *
 * The deployer becomes the owner (the human). The agent is the Thinker's EVM address: THINKER_EVM_ADDRESS,
 * else derived from THINKER_EVM_PRIVATE_KEY (only the address is used), else Hardhat account 3 locally.
 *
 * Limits default to the Thinker's published policy (agents/src/policy.ts) plus a daily cap:
 *   5,000 HBAR and $250 per order, $1,000 a day, owner approval above $100, holds expire after 120 s.
 * Then it funds the vault with faucet test tokens (VAULT_FUND_HBAR / VAULT_FUND_USD, default 5,000 / $1,000).
 */
import { ethers, network } from "hardhat";
import fs from "fs";
import path from "path";

async function main() {
  const signers = await ethers.getSigners();
  const owner = signers[0];
  const file = path.join(__dirname, "..", "deployments", `${network.name}.json`);
  const dep = JSON.parse(fs.readFileSync(file, "utf8"));

  const agent =
    process.env.THINKER_EVM_ADDRESS ??
    (network.name === "hederaTestnet"
      ? new ethers.Wallet(process.env.THINKER_EVM_PRIVATE_KEY ?? "").address
      : signers[3].address);

  const baseUnit = BigInt(dep.baseUnit);
  const usd = (x: number) => BigInt(Math.round(x * 1e6));
  const hbar = (x: number) => BigInt(x) * baseUnit;
  const limits = [
    hbar(Number(process.env.VAULT_MAX_HBAR ?? 5000)),
    usd(Number(process.env.VAULT_MAX_USD ?? 250)),
    usd(Number(process.env.VAULT_DAILY_USD ?? 1000)),
    usd(Number(process.env.VAULT_APPROVAL_USD ?? 100)),
    BigInt(process.env.VAULT_HOLD_SECONDS ?? 120),
  ] as const;

  const Vault = await ethers.getContractFactory("ThinkerVault");
  const vault = await Vault.deploy(dep.exchange, agent, ...limits);
  await vault.waitForDeployment();
  const addr = await vault.getAddress();
  console.log(`ThinkerVault ${addr}: owner ${owner.address}, agent ${agent}`);

  // fund it: faucet tokens to the owner, approve, vault.fund (pulls them in and deposits on the exchange)
  const fundBase = hbar(Number(process.env.VAULT_FUND_HBAR ?? 5000));
  const fundQuote = usd(Number(process.env.VAULT_FUND_USD ?? 1000));
  const gas = network.name === "hederaTestnet" ? { gasLimit: 150_000 } : {};
  const base = await ethers.getContractAt("MockToken", dep.base);
  const quote = await ethers.getContractAt("MockToken", dep.quote);
  await (await base.mint(owner.address, fundBase, gas)).wait();
  await (await base.approve(addr, fundBase, gas)).wait();
  await (await quote.mint(owner.address, fundQuote, gas)).wait();
  await (await quote.approve(addr, fundQuote, gas)).wait();
  const f = await vault.fund(fundBase, fundQuote, network.name === "hederaTestnet" ? { gasLimit: 400_000 } : {});
  await f.wait();
  console.log(`funded with ${Number(fundBase) / Number(baseUnit)} sHBAR and $${Number(fundQuote) / 1e6} sUSD (tx ${f.hash})`);

  dep.vault = addr;
  dep.vaultHashscan = `https://hashscan.io/testnet/contract/${addr}`;
  fs.writeFileSync(file, JSON.stringify(dep, null, 2));
  console.log(`recorded in ${path.relative(process.cwd(), file)}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
