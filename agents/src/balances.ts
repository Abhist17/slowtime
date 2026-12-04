/** HBAR left on each agent account and on the Belltower (the contract pays its own scheduled ticks). */
import { JsonRpcProvider, Wallet } from "ethers";
import { RPC_URL, deployment, evmKey, type Role } from "./config.ts";

const unit = 1e18; // the relay reports weibars, Hardhat reports wei
const p = new JsonRpcProvider(RPC_URL);
for (const r of ["operator", "maker", "sniper", "thinker", "oracle"] as const) {
  try {
    const a = new Wallet(evmKey(r as Role)).address;
    console.log(`${r.padEnd(9)} ${a}  ${(Number(await p.getBalance(a)) / unit).toFixed(2)} HBAR`);
  } catch (e) {
    console.log(`${r.padEnd(9)} (no key: ${(e as Error).message.slice(0, 60)})`);
  }
}
const ex = deployment().exchange;
console.log(`${"clock".padEnd(9)} ${ex}  ${(Number(await p.getBalance(ex)) / unit).toFixed(2)} HBAR`);
